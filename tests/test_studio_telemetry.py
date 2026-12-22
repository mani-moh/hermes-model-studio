"""Unit & API tests for the zero-core-override studio-telemetry backend plugin."""
from __future__ import annotations

from http.server import BaseHTTPRequestHandler, HTTPServer
import importlib.util
import json
from pathlib import Path
import sqlite3
import sys
import tempfile
import threading
import time
import types
import unittest
from typing import Any
from unittest.mock import patch

PLUGIN_ROOT = Path(__file__).resolve().parents[1] / "plugins" / "studio-telemetry"
if str(PLUGIN_ROOT) not in sys.path:
    sys.path.insert(0, str(PLUGIN_ROOT))

from telemetry.pricing import ModelPrice, PricingCatalog, normalize_usage_dict
from telemetry.service import TelemetryService, bind_service
from telemetry.state_reader import HermesStateReader
from telemetry.store import BudgetThresholds, TelemetryStore, percentile


def _create_sample_state_db(path: Path, *, now: float) -> None:
    conn = sqlite3.connect(str(path))
    conn.executescript(
        """
        CREATE TABLE sessions (
            id TEXT PRIMARY KEY,
            source TEXT NOT NULL,
            model TEXT,
            parent_session_id TEXT,
            started_at REAL NOT NULL,
            profile_name TEXT
        );
        CREATE TABLE session_model_usage (
            session_id TEXT NOT NULL,
            model TEXT NOT NULL,
            billing_provider TEXT NOT NULL DEFAULT '',
            billing_base_url TEXT NOT NULL DEFAULT '',
            billing_mode TEXT NOT NULL DEFAULT '',
            task TEXT NOT NULL DEFAULT '',
            api_call_count INTEGER NOT NULL DEFAULT 0,
            input_tokens INTEGER NOT NULL DEFAULT 0,
            output_tokens INTEGER NOT NULL DEFAULT 0,
            cache_read_tokens INTEGER NOT NULL DEFAULT 0,
            cache_write_tokens INTEGER NOT NULL DEFAULT 0,
            reasoning_tokens INTEGER NOT NULL DEFAULT 0,
            estimated_cost_usd REAL NOT NULL DEFAULT 0,
            actual_cost_usd REAL NOT NULL DEFAULT 0,
            cost_status TEXT,
            cost_source TEXT,
            first_seen REAL,
            last_seen REAL,
            PRIMARY KEY (session_id, model, billing_provider, billing_base_url, billing_mode, task)
        );
        CREATE TABLE async_delegations (
            delegation_id TEXT PRIMARY KEY,
            origin_session TEXT NOT NULL,
            parent_session_id TEXT,
            state TEXT NOT NULL,
            dispatched_at REAL NOT NULL,
            completed_at REAL,
            updated_at REAL NOT NULL,
            delivery_state TEXT NOT NULL DEFAULT 'pending'
        );
        CREATE TABLE resumable_subagents (
            subagent_id TEXT PRIMARY KEY,
            state TEXT NOT NULL,
            pinned INTEGER NOT NULL DEFAULT 0,
            stop_cause TEXT,
            record_json TEXT NOT NULL,
            created_at REAL NOT NULL,
            updated_at REAL NOT NULL,
            expires_at REAL
        );
        CREATE TABLE gateway_heartbeats (
            backend_id TEXT PRIMARY KEY,
            pid INTEGER NOT NULL,
            started_at REAL NOT NULL,
            last_heartbeat REAL NOT NULL,
            profile TEXT NOT NULL DEFAULT '',
            host TEXT NOT NULL DEFAULT ''
        );
        """
    )
    conn.execute(
        "INSERT INTO sessions VALUES ('sess_hist', 'cli', 'claude-sonnet-4-6', NULL, ?, 'default')",
        (now - 600,),
    )
    conn.execute(
        "INSERT INTO sessions VALUES ('sess_live', 'cli', 'claude-opus-4-6', NULL, ?, 'studio-systems')",
        (now - 300,),
    )
    # Historical-only session (should be merged)
    conn.execute(
        """INSERT INTO session_model_usage VALUES (
            'sess_hist', 'claude-sonnet-4-6', 'anthropic', 'https://api.anthropic.com', 'pay_per_token', '',
            3, 100000, 10000, 200000, 0, 2000, 0.51, 0.0, 'estimated', 'official_docs_snapshot', ?, ?
        )""",
        (now - 600, now - 500),
    )
    # Session that ALSO has live hook rows (must NOT be double-counted)
    conn.execute(
        """INSERT INTO session_model_usage VALUES (
            'sess_live', 'claude-opus-4-6', 'anthropic', 'https://api.anthropic.com', 'pay_per_token', '',
            1, 500000, 50000, 0, 0, 0, 99.0, 0.0, 'estimated', 'official_docs_snapshot', ?, ?
        )""",
        (now - 300, now - 200),
    )
    conn.execute(
        "INSERT INTO async_delegations VALUES ('del_1', 'sess_hist', 'sess_hist', 'running', ?, NULL, ?, 'pending')",
        (now - 60, now - 5),
    )
    conn.execute(
        "INSERT INTO resumable_subagents VALUES ('sub_1', 'active', 1, NULL, '{}', ?, ?, NULL)",
        (now - 120, now - 10),
    )
    conn.execute(
        "INSERT INTO gateway_heartbeats VALUES ('default@oracle:123:abc', 123, ?, ?, 'default', 'oracle-box')",
        (now - 3600, now - 5),
    )
    conn.commit()
    conn.close()


def _create_sample_kanban_db(path: Path, *, now: float) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(str(path))
    conn.executescript(
        """
        CREATE TABLE tasks (
            id TEXT PRIMARY KEY,
            title TEXT NOT NULL,
            body TEXT,
            assignee TEXT,
            status TEXT NOT NULL,
            priority INTEGER DEFAULT 0,
            created_at INTEGER NOT NULL,
            started_at INTEGER,
            completed_at INTEGER,
            workspace_kind TEXT NOT NULL DEFAULT 'worktree',
            workspace_path TEXT,
            branch_name TEXT,
            model_override TEXT,
            provider_override TEXT,
            block_kind TEXT,
            current_run_id INTEGER,
            last_heartbeat_at INTEGER,
            last_failure_error TEXT,
            session_id TEXT
        );
        CREATE TABLE task_links (
            parent_id TEXT NOT NULL,
            child_id TEXT NOT NULL,
            PRIMARY KEY (parent_id, child_id)
        );
        CREATE TABLE task_runs (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            task_id TEXT NOT NULL,
            profile TEXT,
            status TEXT NOT NULL,
            started_at INTEGER NOT NULL,
            ended_at INTEGER,
            last_heartbeat_at INTEGER,
            outcome TEXT,
            summary TEXT
        );
        CREATE TABLE task_events (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            task_id TEXT NOT NULL,
            run_id INTEGER,
            kind TEXT NOT NULL,
            payload TEXT,
            created_at INTEGER NOT NULL
        );
        """
    )
    ts = int(now)
    conn.execute(
        "INSERT INTO tasks VALUES ('t_aaa11111', 'Build backend telemetry', '', 'studio-systems', 'running', 100, ?, ?, NULL, 'worktree', '/tmp/wt1', 'feat/telemetry', 'gemini-4-neon-high', 'antigravity-oauth', NULL, 1, ?, NULL, 'sess_hist')",
        (ts - 600, ts - 500, ts - 10),
    )
    conn.execute(
        "INSERT INTO tasks VALUES ('t_bbb22222', 'QA fan-in gate', '', 'studio-qa', 'todo', 80, ?, NULL, NULL, 'worktree', '/tmp/wt2', 'feat/qa', 'gemini-4-hydrogen-high', 'antigravity-oauth', NULL, NULL, NULL, NULL, NULL)",
        (ts - 590,),
    )
    conn.execute("INSERT INTO task_links VALUES ('t_aaa11111', 't_bbb22222')")
    conn.execute(
        "INSERT INTO task_runs (task_id, profile, status, started_at, last_heartbeat_at) VALUES ('t_aaa11111', 'studio-systems', 'running', ?, ?)",
        (ts - 500, ts - 10),
    )
    conn.execute(
        "INSERT INTO task_events (task_id, run_id, kind, payload, created_at) VALUES ('t_aaa11111', 1, 'owner_admitted', ?, ?)",
        (json.dumps({"session_id": "sess_hist"}), ts - 490),
    )
    conn.commit()
    conn.close()


class PricingAndNormalizationTests(unittest.TestCase):
    def test_normalize_usage_shapes(self):
        # 1. Hermes canonical shape (post_api_request)
        u1 = normalize_usage_dict({
            "input_tokens": 1200,
            "output_tokens": 300,
            "cache_read_tokens": 4800,
            "cache_write_tokens": 500,
            "reasoning_tokens": 150,
        })
        self.assertEqual(u1["input_tokens"], 1200)
        self.assertEqual(u1["prompt_tokens"], 6500)
        self.assertEqual(u1["total_tokens"], 6800)
        self.assertEqual(u1["reasoning_tokens"], 150)

        # 2. OpenAI Chat Completions shape (prompt_tokens includes cached_tokens)
        u2 = normalize_usage_dict({
            "prompt_tokens": 10000,
            "completion_tokens": 400,
            "prompt_tokens_details": {"cached_tokens": 7500},
            "completion_tokens_details": {"reasoning_tokens": 200},
            "cost": 0.042,
        }, provider="openai", api_mode="chat_completions")
        self.assertEqual(u2["input_tokens"], 2500)
        self.assertEqual(u2["cache_read_tokens"], 7500)
        self.assertEqual(u2["prompt_tokens"], 10000)
        self.assertEqual(u2["output_tokens"], 400)
        self.assertEqual(u2["reasoning_tokens"], 200)
        self.assertAlmostEqual(u2["actual_cost_usd"], 0.042)

        # 3. Anthropic Messages shape (input_tokens is already uncached)
        u3 = normalize_usage_dict({
            "input_tokens": 1000,
            "output_tokens": 250,
            "cache_read_input_tokens": 9000,
            "cache_creation_input_tokens": 2000,
            "output_tokens_details": {"thinking_tokens": 120},
        }, provider="anthropic", api_mode="anthropic_messages")
        self.assertEqual(u3["input_tokens"], 1000)
        self.assertEqual(u3["cache_read_tokens"], 9000)
        self.assertEqual(u3["cache_write_tokens"], 2000)
        self.assertEqual(u3["prompt_tokens"], 12000)
        self.assertEqual(u3["reasoning_tokens"], 120)

    def test_cache_savings_and_actual_vs_estimated_math(self):
        catalog = PricingCatalog()
        # Claude Opus 4.6: $5/1M in, $25/1M out, $0.50/1M cache read, $6.25/1M cache write
        res = catalog.calculate_cost(
            model="anthropic/claude-opus-4.6",
            provider="openrouter",
            input_tokens=200_000,       # $1.00
            output_tokens=100_000,      # $2.50
            cache_read_tokens=1_000_000,# $0.50 (would be $5.00 -> saves $4.50)
            cache_write_tokens=400_000, # $2.50 (surcharge $1.25/1M * 0.4M = $0.50)
        )
        self.assertAlmostEqual(res.estimated_cost_usd, 6.50, places=6)
        self.assertAlmostEqual(res.effective_cost_usd, 6.50, places=6)
        self.assertIsNone(res.actual_cost_usd)
        self.assertAlmostEqual(res.cache_savings_usd, 4.50, places=6)
        self.assertAlmostEqual(res.cache_write_surcharge_usd, 0.50, places=6)
        self.assertAlmostEqual(res.net_cache_savings_usd, 4.00, places=6)
        self.assertEqual(res.cost_status, "estimated")

        # With provider-reported actual cost
        res_actual = catalog.calculate_cost(
            model="claude-opus-4-6",
            provider="openrouter",
            input_tokens=200_000,
            output_tokens=100_000,
            cache_read_tokens=1_000_000,
            cache_write_tokens=400_000,
            actual_cost_usd=6.12,
        )
        self.assertAlmostEqual(res_actual.estimated_cost_usd, 6.50, places=6)
        self.assertAlmostEqual(res_actual.actual_cost_usd, 6.12, places=6)
        self.assertAlmostEqual(res_actual.effective_cost_usd, 6.12, places=6)
        self.assertEqual(res_actual.cost_status, "actual")

    def test_discovery_catalog_and_subscription_pricing(self):
        with tempfile.TemporaryDirectory() as tmp:
            disc = Path(tmp) / "discovery.json"
            disc.write_text(json.dumps({
                "hermes:discovery:v1": {
                    "custom:myproxy": {
                        "rawById": {
                            "acme-reasoner-70b": {
                                "pricing": {
                                    "prompt": "0.000002",
                                    "completion": "0.000008",
                                    "input_cache_read": "0.0000002",
                                    "input_cache_write": "0.0000025",
                                }
                            }
                        }
                    }
                }
            }), encoding="utf-8")
            catalog = PricingCatalog(discovery_paths=[disc])
            calc = catalog.calculate_cost(
                model="acme-reasoner-70b",
                provider="custom:myproxy",
                input_tokens=500_000,
                output_tokens=250_000,
                cache_read_tokens=500_000,
            )
            # $1.00 input + $2.00 output + $0.10 cache read = $3.10
            self.assertAlmostEqual(calc.estimated_cost_usd, 3.10, places=6)
            self.assertAlmostEqual(calc.cache_savings_usd, 0.90, places=6)
            self.assertEqual(calc.cost_source, "model_studio_catalog")

            # Subscription-included route
            sub = catalog.calculate_cost(
                model="gemini-4-neon-high",
                provider="antigravity-oauth",
                input_tokens=1_000_000,
                output_tokens=100_000,
            )
            self.assertEqual(sub.cost_status, "included")
            self.assertEqual(sub.effective_cost_usd, 0.0)

            # Free tier suffix
            free = catalog.calculate_cost(
                model="deepseek-v4.1-flash:free",
                provider="experimental",
                input_tokens=500_000,
                output_tokens=100_000,
            )
            self.assertEqual(free.effective_cost_usd, 0.0)

    def test_custom_zero_price_discovery_does_not_pollute_paid_provider(self):
        with tempfile.TemporaryDirectory() as tmp:
            disc = Path(tmp) / "discovery.json"
            disc.write_text(json.dumps({
                "hermes:discovery:v1": {
                    "custom:cliproxyapi": {
                        "baseURL": "http://127.0.0.1:8317/v1",
                        "rawById": {
                            "claude-opus-4-6": {
                                "pricing": {"prompt": "0", "completion": "0", "input_cache_read": "0"}
                            }
                        },
                    },
                    '[null,"custom:utim"]': {
                        "rawById": {
                            "anthropic/claude-opus-4-6": {
                                "pricing": {"prompt": "0", "completion": "0"}
                            }
                        },
                    },
                    "openrouter": {
                        "rawById": {
                            "claude-sonnet-4-6": {
                                "pricing": {"prompt": "0", "completion": "0"}
                            }
                        },
                    },
                }
            }), encoding="utf-8")
            catalog = PricingCatalog(discovery_paths=[disc])

            # Custom proxy itself retains its $0.00 provider-scoped rate
            proxy_calc = catalog.calculate_cost(
                model="claude-opus-4-6",
                provider="custom:cliproxyapi",
                input_tokens=200_000,
                output_tokens=50_000,
                cache_read_tokens=400_000,
            )
            self.assertEqual(proxy_calc.effective_cost_usd, 0.0)
            self.assertEqual(proxy_calc.cost_source, "model_studio_catalog")

            # Paid Anthropic route MUST NOT be zeroed out by custom:cliproxyapi or [null,custom:utim]
            anth_calc = catalog.calculate_cost(
                model="claude-opus-4-6",
                provider="anthropic",
                input_tokens=200_000,
                output_tokens=100_000,
                cache_read_tokens=1_000_000,
                cache_write_tokens=400_000,
            )
            self.assertAlmostEqual(anth_calc.estimated_cost_usd, 6.50, places=6)
            self.assertAlmostEqual(anth_calc.cache_savings_usd, 4.50, places=6)
            self.assertEqual(anth_calc.cost_source, "official_docs_snapshot")

            # Bare $0.00 entry from non-custom provider must not shadow bundled paid rate either
            sonnet_calc = catalog.calculate_cost(
                model="claude-sonnet-4-6",
                provider="anthropic",
                input_tokens=100_000,
                output_tokens=10_000,
                cache_read_tokens=200_000,
            )
            self.assertGreater(sonnet_calc.estimated_cost_usd, 0.0)
            self.assertGreater(sonnet_calc.cache_savings_usd, 0.0)
            self.assertEqual(sonnet_calc.cost_source, "official_docs_snapshot")


class CollectorAggregationBurnAndBudgetTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.db_path = self.root / "telemetry.db"
        self.service = TelemetryService(
            db_path=self.db_path,
            hermes_root=self.root / "hermes",
            profile_home=self.root / "hermes",
            default_budgets=BudgetThresholds(
                soft_daily_usd=5.0,
                hard_daily_usd=10.0,
                soft_monthly_usd=100.0,
                hard_monthly_usd=200.0,
            ),
            broadcast_fn=lambda ev, payload: self.broadcasts.append((ev, payload)),
        )
        self.broadcasts: list[tuple[str, dict]] = []
        self.addCleanup(self.service.close)

    def test_wal_mode_hook_ingestion_latency_percentiles_and_attribution(self):
        health = self.service.health()
        self.assertTrue(health["ok"])
        self.assertEqual(health["database"]["journal_mode"], "wal")

        now = 1_800_000_000.0
        col = self.service.collector
        col.on_session_start(
            session_id="sess_a",
            model="claude-sonnet-4-6",
            platform="kanban",
            profile_name="studio-systems",
            subagent_role="backend-eng",
            kanban_task_id="t_ac0c0ca8",
        )

        # Ingest 4 main requests with deterministic latencies (1000, 2000, 3000, 4000 ms) and TTFTs (100, 200, 300, 400 ms)
        for i in range(1, 5):
            start = now - (50 * i)
            dur = float(i)
            first = start + (0.1 * i)
            req_id = f"req_{i}"
            col.on_pre_api_request(
                api_request_id=req_id,
                session_id="sess_a",
                model="claude-sonnet-4-6",
                provider="anthropic",
                started_at=start,
            )
            col.on_post_api_request(
                api_request_id=req_id,
                session_id="sess_a",
                model="claude-sonnet-4-6",
                provider="anthropic",
                api_duration=dur,
                started_at=start,
                ended_at=start + dur,
                first_chunk_at=first,
                finish_reason="stop",
                usage={
                    "input_tokens": 100_000,
                    "output_tokens": 20_000,
                    "reasoning_tokens": 5_000,
                    "cache_read_tokens": 300_000,
                    "cache_write_tokens": 0,
                },
            )

        # Add an auxiliary call + a 429 rate-limit error + a 500 error
        col.on_pre_auxiliary_call(aux_task="titling", api_request_id="aux_1", session_id="sess_a", model="gpt-4.1-mini", provider="openai", started_at=now - 10)
        col.on_post_auxiliary_call(
            aux_task="titling",
            api_request_id="aux_1",
            session_id="sess_a",
            model="gpt-4.1-mini",
            provider="openai",
            started_at=now - 10,
            ended_at=now - 9.5,
            api_duration=0.5,
            usage={"input_tokens": 10_000, "output_tokens": 500, "cache_read_tokens": 0, "cache_write_tokens": 0, "reasoning_tokens": 0},
        )
        col.on_api_request_error(
            api_request_id="req_err_429",
            session_id="sess_a",
            model="claude-sonnet-4-6",
            provider="anthropic",
            status_code=429,
            reason="rate_limit",
            retry_count=2,
            ended_at=now - 5,
            api_duration=0.2,
            error={"type": "RateLimitError", "message": "HTTP 429 Too Many Requests"},
        )
        col.on_api_request_error(
            api_request_id="req_err_500",
            session_id="sess_a",
            model="claude-sonnet-4-6",
            provider="anthropic",
            status_code=500,
            reason="server_error",
            ended_at=now - 2,
            api_duration=0.3,
            error={"type": "InternalServerError", "message": "500"},
        )

        # Check token breakdown & cache hit ratio
        ov = self.service.overview(window="1h", include_historical=False, now=now)
        toks = ov["tokens"]
        self.assertEqual(toks["input_tokens"], 410_000)
        self.assertEqual(toks["output_tokens"], 80_500)
        self.assertEqual(toks["reasoning_tokens"], 20_000)
        self.assertEqual(toks["cache_read_tokens"], 1_200_000)
        self.assertEqual(toks["prompt_tokens"], 1_610_000)
        self.assertAlmostEqual(toks["cache_hit_ratio"], 1_200_000 / 1_610_000, places=5)

        # Check performance & health metrics
        perf = ov["performance"]
        self.assertEqual(perf["requests_total"], 7)
        self.assertEqual(perf["error_count"], 2)
        self.assertEqual(perf["rate_limit_429_count"], 1)
        self.assertEqual(perf["retry_count"], 2)
        # Successful latencies: [500, 1000, 2000, 3000, 4000] -> p50 = 2000.0
        self.assertAlmostEqual(perf["latency_ms"]["p50"], 2000.0, places=2)
        self.assertEqual(perf["latency_ms"]["p95"], percentile([500.0, 1000.0, 2000.0, 3000.0, 4000.0], 95.0))
        # TTFTs: [100, 200, 300, 400] -> p50 = 250.0
        self.assertAlmostEqual(perf["ttft_ms"]["p50"], 250.0, places=2)
        self.assertGreater(perf["tokens_per_sec"]["weighted_avg"], 0.0)

        # Check granular attribution across all supported dimensions
        for dim, expected_key in (
            ("model", "claude-sonnet-4-6"),
            ("provider", "anthropic"),
            ("session", "sess_a"),
            ("role", "backend-eng"),
            ("task", "t_ac0c0ca8"),
            ("profile", "studio-systems"),
        ):
            attr = self.service.attribution(group_by=dim, window="1h", include_historical=False, now=now)
            keys = [item["key"] for item in attr["items"]]
            self.assertIn(expected_key, keys, f"missing {expected_key} in attribution({dim})")

        # Check auxiliary role attribution
        role_attr = self.service.attribution(group_by="role", window="1h", include_historical=False, now=now)
        self.assertIn("aux:titling", [item["key"] for item in role_attr["items"]])

    def test_burn_rate_projection_and_window_filtering(self):
        now = 1_800_100_000.0
        store = self.service.store
        # Event 30 minutes ago: $2.00
        store.record_event({
            "event_uid": "e1", "ts": now - 1800, "model": "gpt-4.1", "provider": "openai",
            "input_tokens": 100_000, "output_tokens": 10_000, "estimated_cost_usd": 2.0, "effective_cost_usd": 2.0,
        })
        # Event 6 hours ago: $4.00 (in 24h, outside 1h)
        store.record_event({
            "event_uid": "e2", "ts": now - 6 * 3600, "model": "gpt-4.1", "provider": "openai",
            "input_tokens": 200_000, "output_tokens": 20_000, "estimated_cost_usd": 4.0, "effective_cost_usd": 4.0,
        })
        # Event 3 days ago: $8.00 (in 7d, outside 24h)
        store.record_event({
            "event_uid": "e3", "ts": now - 3 * 86400, "model": "gpt-4.1", "provider": "openai",
            "input_tokens": 400_000, "output_tokens": 40_000, "estimated_cost_usd": 8.0, "effective_cost_usd": 8.0,
        })
        # Event 20 days ago: $16.00 (in 30d, outside 7d)
        store.record_event({
            "event_uid": "e4", "ts": now - 20 * 86400, "model": "gpt-4.1", "provider": "openai",
            "input_tokens": 800_000, "output_tokens": 80_000, "estimated_cost_usd": 16.0, "effective_cost_usd": 16.0,
        })
        # Event 45 days ago: $32.00 (only in 'all')
        store.record_event({
            "event_uid": "e5", "ts": now - 45 * 86400, "model": "gpt-4.1", "provider": "openai",
            "input_tokens": 1_600_000, "output_tokens": 160_000, "estimated_cost_usd": 32.0, "effective_cost_usd": 32.0,
        })

        self.assertAlmostEqual(store.summary(window="1h", now=now)["costs"]["effective_usd"], 2.0)
        self.assertAlmostEqual(store.summary(window="24h", now=now)["costs"]["effective_usd"], 6.0)
        self.assertAlmostEqual(store.summary(window="7d", now=now)["costs"]["effective_usd"], 14.0)
        self.assertAlmostEqual(store.summary(window="30d", now=now)["costs"]["effective_usd"], 30.0)
        self.assertAlmostEqual(store.summary(window="all", now=now)["costs"]["effective_usd"], 62.0)

        burn = store.burn_rate(now=now)
        self.assertEqual(burn["basis"], "24h")
        self.assertAlmostEqual(burn["spend_1h_usd"], 2.0)
        self.assertAlmostEqual(burn["spend_24h_usd"], 6.0)
        self.assertAlmostEqual(burn["usd_per_hour"], 0.25, places=6)
        self.assertAlmostEqual(burn["usd_per_day"], 6.0, places=6)
        self.assertAlmostEqual(burn["projected_7d_usd"], 42.0, places=6)
        self.assertAlmostEqual(burn["projected_30d_usd"], 180.0, places=6)
        self.assertAlmostEqual(burn["projected_30d_from_7d_usd"], 60.0, places=6)

    def test_soft_and_hard_budget_alerts_and_deduplication(self):
        now = 1_800_200_000.0
        col = self.service.collector

        # Below soft threshold ($5/day)
        col.on_post_api_request(
            api_request_id="b1",
            model="claude-opus-4-6",
            provider="anthropic",
            ended_at=now - 100,
            usage={"input_tokens": 200_000, "output_tokens": 40_000, "cache_read_tokens": 0, "cache_write_tokens": 0, "reasoning_tokens": 0},
        )  # $1 + $1 = $2.00
        ev1 = self.service.store.evaluate_budgets(now=now)
        self.assertEqual(ev1["status"], "ok")
        self.assertEqual(ev1["active_alerts"], [])

        # Cross soft threshold ($5/day -> $6.00 total)
        col.on_post_api_request(
            api_request_id="b2",
            model="claude-opus-4-6",
            provider="anthropic",
            ended_at=now - 50,
            usage={"input_tokens": 300_000, "output_tokens": 100_000, "cache_read_tokens": 0, "cache_write_tokens": 0, "reasoning_tokens": 0},
        )  # +$4.00 => $6.00
        ev2 = self.service.store.evaluate_budgets(now=now)
        self.assertEqual(ev2["status"], "soft_warning")
        self.assertEqual(len(ev2["active_alerts"]), 1)
        self.assertEqual(ev2["active_alerts"][0]["severity"], "soft")
        self.assertEqual(len(self.service.store.list_alerts()), 1)

        # Another small request still in soft band should NOT duplicate unacknowledged alert
        col.on_post_api_request(
            api_request_id="b3",
            model="claude-opus-4-6",
            provider="anthropic",
            ended_at=now - 20,
            usage={"input_tokens": 100_000, "output_tokens": 20_000, "cache_read_tokens": 0, "cache_write_tokens": 0, "reasoning_tokens": 0},
        )  # +$1.00 => $7.00
        self.assertEqual(len(self.service.store.list_alerts()), 1)

        # Cross hard threshold ($10/day -> $12.00 total)
        col.on_post_api_request(
            api_request_id="b4",
            model="claude-opus-4-6",
            provider="anthropic",
            ended_at=now - 5,
            usage={"input_tokens": 500_000, "output_tokens": 100_000, "cache_read_tokens": 0, "cache_write_tokens": 0, "reasoning_tokens": 0},
        )  # +$5.00 => $12.00
        ev3 = self.service.store.evaluate_budgets(now=now)
        self.assertEqual(ev3["status"], "hard_exceeded")
        alert_events = [a for a in self.broadcasts if a[0] == "budget.alert"]
        self.assertEqual({a[1]["severity"] for a in alert_events}, {"soft", "hard"})

        # Acknowledge alert
        first_id = self.service.store.list_alerts()[0]["id"]
        self.assertTrue(self.service.store.acknowledge_alert(first_id))
        self.assertEqual(len(self.service.store.list_alerts(unacknowledged_only=True)), 1)

        # Invalid budget ordering rejected
        with self.assertRaises(ValueError):
            BudgetThresholds(soft_daily_usd=20.0, hard_daily_usd=10.0).validate()


class StateReaderVaultBridgeAndApiTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.hermes_root = Path(self.tmp.name) / "hermes"
        self.hermes_root.mkdir(parents=True, exist_ok=True)
        self.now = time.time()

        # Populate root state.db, Kanban board, profile dirs, and vault keys.json
        _create_sample_state_db(self.hermes_root / "state.db", now=self.now)
        kb_dir = self.hermes_root / "kanban"
        kb_dir.mkdir(parents=True, exist_ok=True)
        (kb_dir / "current").write_text("hermes-model-studio\n", encoding="utf-8")
        _create_sample_kanban_db(kb_dir / "boards" / "hermes-model-studio" / "kanban.db", now=self.now)

        for prof, model in (
            ("studio-systems", "gemini-4-neon-high"),
            ("studio-frontend", "gemini-4-neon-high"),
            ("studio-qa", "gemini-4-hydrogen-high"),
        ):
            pdir = self.hermes_root / "profiles" / prof
            pdir.mkdir(parents=True, exist_ok=True)
            (pdir / "config.yaml").write_text(
                f"model:\n  provider: antigravity-oauth\n  default: {model}\n",
                encoding="utf-8",
            )

        vault_dir = self.hermes_root / "plugins" / "data" / "model-studio"
        vault_dir.mkdir(parents=True, exist_ok=True)
        (vault_dir / "keys.json").write_text(json.dumps({
            "hermes:provider-keys:v1": {
                "custom:openrouter-alt": {
                    "activeKeyId": "k_primary",
                    "rotation": "failover",
                    "keys": [
                        {"id": "k_primary", "label": "Primary", "source": "stored", "apiKey": "sk-super-secret-value-123456"},
                        {"id": "k_backup", "label": "Backup", "source": "env", "envVar": "ALT_OR_KEY"},
                    ],
                }
            }
        }), encoding="utf-8")

        self.service = TelemetryService(
            db_path=self.hermes_root / "plugins" / "data" / "studio-telemetry" / "telemetry.db",
            hermes_root=self.hermes_root,
            profile_home=self.hermes_root,
        )
        self.addCleanup(self.service.close)

    def test_historical_merge_dedupes_live_sessions_and_maps_kanban_tasks(self):
        # Record a live hook event for 'sess_live' ($1.00); state.db had $99.00 for 'sess_live' which must be ignored,
        # while 'sess_hist' ($0.51) must be merged and attributed to Kanban task 't_aaa11111'.
        self.service.store.record_event({
            "event_uid": "live_1",
            "ts": self.now - 100,
            "session_id": "sess_live",
            "model": "claude-opus-4-6",
            "provider": "anthropic",
            "input_tokens": 100_000,
            "output_tokens": 20_000,
            "estimated_cost_usd": 1.0,
            "effective_cost_usd": 1.0,
            "source": "hook",
        })
        ov = self.service.overview(window="24h", include_historical=True, now=self.now)
        # $1.00 live + $0.51 historical = $1.51 (NOT $100.51)
        self.assertAlmostEqual(ov["costs"]["effective_usd"], 1.51, places=4)

        by_task = self.service.attribution(group_by="task", window="24h", include_historical=True, now=self.now)
        task_map = {item["key"]: item for item in by_task["items"]}
        self.assertIn("t_aaa11111", task_map)
        self.assertAlmostEqual(task_map["t_aaa11111"]["costs"]["effective_usd"], 0.51, places=4)

    def test_vault_status_never_exposes_raw_secrets(self):
        vault = self.service.vault_status()
        self.assertTrue(vault["available"])
        self.assertEqual(vault["total_slots"], 2)
        self.assertEqual(vault["providers"][0]["rotation"], "failover")
        serialized = json.dumps(vault)
        self.assertNotIn("sk-super-secret-value-123456", serialized)
        self.assertNotIn("apiKey", serialized)

    def test_loopback_bridge_health_probes_loopback_only(self):
        class _Handler(BaseHTTPRequestHandler):
            def log_message(self, format, *args):
                pass

            def do_GET(self):
                if self.path == "/ok/v1/models":
                    body = json.dumps({"data": [{"id": "m1"}, {"id": "m2"}]}).encode()
                    self.send_response(200)
                    self.send_header("Content-Type", "application/json")
                    self.end_headers()
                    self.wfile.write(body)
                elif self.path == "/auth/v1/models":
                    self.send_response(401)
                    self.end_headers()
                elif self.path == "/quota/v1/models":
                    self.send_response(402)
                    self.end_headers()
                elif self.path == "/colab/v1/models":
                    if self.headers.get("Authorization") != "Bearer colab-secret-xyz":
                        self.send_response(401)
                    else:
                        self.send_response(503)
                    self.end_headers()
                else:
                    self.send_response(503)
                    self.end_headers()

        server = HTTPServer(("127.0.0.1", 0), _Handler)
        port = server.server_address[1]
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        self.addCleanup(server.shutdown)
        self.addCleanup(server.server_close)

        (self.hermes_root / ".env").write_text("COLAB_BRIDGE_KEY=colab-secret-xyz\n", encoding="utf-8")
        reader = HermesStateReader(hermes_root=self.hermes_root, profile_home=self.hermes_root)
        res = reader.probe_loopback_bridges(targets=[
            {"provider_id": "custom:ok", "name": "OK", "base_url": f"http://127.0.0.1:{port}/ok/v1"},
            {"provider_id": "custom:auth", "name": "Auth", "base_url": f"http://127.0.0.1:{port}/auth/v1"},
            {"provider_id": "custom:quota", "name": "Quota", "base_url": f"http://127.0.0.1:{port}/quota/v1"},
            {"provider_id": "custom:colab-qwen4", "name": "Colab", "base_url": f"http://127.0.0.1:{port}/colab/v1", "_inline_key": "${COLAB_BRIDGE_KEY}"},
            # Non-loopback MUST be filtered out and never probed
            {"provider_id": "custom:remote", "name": "Remote", "base_url": "https://example.invalid/v1"},
        ])
        by_id = {b["provider_id"]: b for b in res["bridges"]}
        self.assertEqual(set(by_id.keys()), {"custom:ok", "custom:auth", "custom:quota", "custom:colab-qwen4"})
        self.assertEqual(by_id["custom:ok"]["status"], "online")
        self.assertEqual(by_id["custom:ok"]["model_count"], 2)
        self.assertEqual(by_id["custom:auth"]["status"], "auth_required")
        self.assertEqual(by_id["custom:quota"]["status"], "quota_exhausted")
        # Authenticated bridge returning HTTP 503 must report degraded/503, NEVER auth_required
        self.assertEqual(by_id["custom:colab-qwen4"]["status"], "degraded")
        self.assertEqual(by_id["custom:colab-qwen4"]["status_code"], 503)
        self.assertEqual(res["online_count"], 1)

    def test_studio_state_kanban_and_roster(self):
        state = self.service.studio_state(probe_bridges=False, probe_systemd=False)
        self.assertTrue(state["kanban"]["available"])
        self.assertEqual(state["kanban"]["board"], "hermes-model-studio")
        self.assertEqual(state["kanban"]["status_counts"]["running"], 1)
        self.assertEqual(state["kanban"]["status_counts"]["todo"], 1)
        roster_by_name = {r["profile"]: r for r in state["roster"]}
        self.assertEqual(roster_by_name["studio-systems"]["status"], "active")
        self.assertEqual(roster_by_name["studio-systems"]["current_task"]["id"], "t_aaa11111")
        self.assertEqual(roster_by_name["studio-qa"]["status"], "idle")
        self.assertEqual(state["runtime"]["active_delegation_count"], 1)
        self.assertEqual(state["runtime"]["active_subagent_count"], 1)

    def test_plugin_register_and_unload(self):
        spec = importlib.util.spec_from_file_location("test_studio_telemetry_entry", PLUGIN_ROOT / "__init__.py")
        assert spec is not None and spec.loader is not None
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
        hooks, rpcs, unloads = {}, {}, []
        ctx = types.SimpleNamespace(
            profile_name="studio-systems",
            register_hook=lambda name, fn: hooks.update({name: fn}),
            register_rpc=lambda name, fn: rpcs.update({name: fn}),
            on_unload=unloads.append,
            get_config=lambda key, default=None: default,
        )
        with patch.object(mod, "TelemetryService", return_value=self.service):
            mod.register(ctx)
        self.assertEqual(
            set(hooks.keys()),
            {
                "pre_api_request", "post_api_request", "api_request_error",
                "pre_auxiliary_call", "post_auxiliary_call",
                "on_session_start", "on_session_end",
            },
        )
        self.assertEqual(set(rpcs.keys()), {"overview", "attribution", "studio_state"})
        self.assertTrue(rpcs["overview"]({"window": "24h"})["tokens"])
        self.assertEqual(len(unloads), 1)
        unloads[0]()
        bind_service(None)

    def test_fastapi_rest_and_sse_endpoints(self):
        from fastapi import FastAPI
        from fastapi.testclient import TestClient

        spec = importlib.util.spec_from_file_location(
            "test_studio_telemetry_api", PLUGIN_ROOT / "dashboard" / "plugin_api.py"
        )
        assert spec is not None and spec.loader is not None
        api = importlib.util.module_from_spec(spec)
        sys.modules[spec.name] = api
        self.addCleanup(sys.modules.pop, spec.name, None)
        spec.loader.exec_module(api)

        self.service.collector.on_post_api_request(
            api_request_id="api_req_1",
            session_id="sess_api",
            model="claude-sonnet-4-6",
            provider="anthropic",
            api_duration=1.2,
            started_at=self.now - 10,
            ended_at=self.now - 8.8,
            first_chunk_at=self.now - 9.7,
            usage={
                "input_tokens": 50_000,
                "output_tokens": 10_000,
                "cache_read_tokens": 150_000,
                "cache_write_tokens": 0,
                "reasoning_tokens": 1_000,
            },
        )

        app = FastAPI()
        app.include_router(api.router, prefix="/api/plugins/studio-telemetry")
        with patch.object(api, "get_service", return_value=self.service), TestClient(app) as client:
            self.assertEqual(client.get("/api/plugins/studio-telemetry/health").status_code, 200)
            ov = client.get("/api/plugins/studio-telemetry/overview?window=24h")
            self.assertEqual(ov.status_code, 200)
            self.assertIn("burn_rate", ov.json())
            self.assertIn("budgets", ov.json())

            toks = client.get("/api/plugins/studio-telemetry/tokens?window=24h")
            self.assertEqual(toks.status_code, 200)
            self.assertIn("timeseries", toks.json())

            costs = client.get("/api/plugins/studio-telemetry/costs?window=24h")
            self.assertEqual(costs.status_code, 200)
            self.assertGreater(costs.json()["costs"]["cache_savings_usd"], 0.0)

            attr = client.get("/api/plugins/studio-telemetry/attribution?group_by=model&window=24h")
            self.assertEqual(attr.status_code, 200)
            self.assertGreaterEqual(len(attr.json()["items"]), 1)

            perf = client.get("/api/plugins/studio-telemetry/performance?window=24h")
            self.assertEqual(perf.status_code, 200)
            self.assertAlmostEqual(perf.json()["performance"]["ttft_ms"]["p50"], 300.0, places=1)

            vault = client.get("/api/plugins/studio-telemetry/vault")
            self.assertEqual(vault.status_code, 200)
            self.assertEqual(vault.json()["total_slots"], 2)

            bridges = client.get("/api/plugins/studio-telemetry/bridges?probe=false&probe_systemd=false")
            self.assertEqual(bridges.status_code, 200)

            st = client.get("/api/plugins/studio-telemetry/studio-state?probe_bridges=false&probe_systemd=false")
            self.assertEqual(st.status_code, 200)
            self.assertTrue(st.json()["kanban"]["available"])

            appr = client.get("/api/plugins/studio-telemetry/approvals")
            self.assertEqual(appr.status_code, 200)
            self.assertTrue(appr.json()["available"])
            self.assertIn("approvals", appr.json())
            self.assertEqual(client.get("/api/plugins/studio-telemetry/approvals?status=invalid").status_code, 400)

            # Budget update + alert ack
            put = client.put(
                "/api/plugins/studio-telemetry/budgets",
                json={"soft_daily_usd": 0.1, "hard_daily_usd": 0.2, "soft_monthly_usd": 5.0, "hard_monthly_usd": 10.0},
            )
            self.assertEqual(put.status_code, 200)
            self.assertEqual(put.json()["status"], "hard_exceeded")
            alert_id = put.json()["recent_alerts"][0]["id"]
            self.assertEqual(client.post(f"/api/plugins/studio-telemetry/alerts/{alert_id}/ack").status_code, 200)
            self.assertEqual(client.post("/api/plugins/studio-telemetry/alerts/999999/ack").status_code, 404)

            # Validation errors
            self.assertEqual(client.get("/api/plugins/studio-telemetry/overview?window=99y").status_code, 400)
            self.assertEqual(client.get("/api/plugins/studio-telemetry/attribution?group_by=bad").status_code, 400)
            self.assertEqual(
                client.put("/api/plugins/studio-telemetry/budgets", json={"soft_daily_usd": 10.0, "hard_daily_usd": 5.0}).status_code,
                400,
            )

            # Events & SSE stream
            evs = client.get("/api/plugins/studio-telemetry/events?window=1h")
            self.assertEqual(evs.status_code, 200)
            self.assertGreaterEqual(evs.json()["count"], 1)

            sse = client.get("/api/plugins/studio-telemetry/stream?window=24h&once=true")
            self.assertEqual(sse.status_code, 200)
            self.assertTrue(sse.headers["content-type"].startswith("text/event-stream"))
            self.assertIn("event: telemetry.snapshot\n", sse.text)
            self.assertIn("data: {", sse.text)

    def test_explicit_root_and_profile_isolate_from_plugin_data_dir(self):
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            global_ms = base / "global_plugin_data" / "model-studio"
            global_ms.mkdir(parents=True, exist_ok=True)
            (global_ms / "keys.json").write_text(json.dumps({
                "hermes:provider-keys:v1": {
                    "custom:leak": {
                        "activeKeyId": "k_leak",
                        "keys": [{"id": "k_leak", "label": "Leak", "source": "stored", "apiKey": "secret-leak"}],
                    }
                }
            }), encoding="utf-8")
            (global_ms / "discovery.json").write_text(json.dumps({
                "hermes:discovery:v1": {
                    "anthropic": {
                        "rawById": {
                            "claude-opus-4-6": {"pricing": {"prompt": "0", "completion": "0"}}
                        }
                    }
                }
            }), encoding="utf-8")

            isolated_root = base / "isolated_root"
            isolated_prof = isolated_root / "profiles" / "alpha"
            isolated_prof.mkdir(parents=True, exist_ok=True)

            fake_storage: Any = types.ModuleType("plugins.plugin_storage")
            setattr(fake_storage, "plugin_data_dir", lambda name: global_ms if name == "model-studio" else (base / "global_plugin_data" / name))
            fake_plugins: Any = types.ModuleType("plugins")
            setattr(fake_plugins, "plugin_storage", fake_storage)

            with patch.dict(sys.modules, {"plugins": fake_plugins, "plugins.plugin_storage": fake_storage}):
                # Explicit hermes_root + profile_home must NEVER fall back to plugin_data_dir
                svc = TelemetryService(
                    db_path=base / "telemetry.db",
                    hermes_root=isolated_root,
                    profile_home=isolated_prof,
                )
                self.addCleanup(svc.close)
                vault = svc.vault_status()
                self.assertFalse(vault["available"])
                self.assertEqual(vault["total_slots"], 0)
                price = svc.pricing.lookup("claude-opus-4-6", provider="anthropic")
                self.assertIsNotNone(price)
                self.assertGreater(price.input_per_million, 0.0)
                self.assertEqual(price.source, "official_docs_snapshot")

                # Explicit profile_home alone must also remain isolated
                svc_prof_only = TelemetryService(db_path=base / "t2.db", profile_home=isolated_prof)
                self.addCleanup(svc_prof_only.close)
                self.assertFalse(svc_prof_only.vault_status()["available"])
                self.assertEqual(svc_prof_only.pricing.lookup("claude-opus-4-6", provider="anthropic").source, "official_docs_snapshot")
                # Windows may canonicalize TemporaryDirectory paths to their 8.3 form;
                # close SQLite handles before the TemporaryDirectory cleanup runs.
                svc_prof_only.close()
                svc.close()

                # Default mode checks profile_home before hermes_root and plugin_data_dir
                prof_ms = isolated_prof / "plugin-data" / "model-studio"
                prof_ms.mkdir(parents=True, exist_ok=True)
                (prof_ms / "keys.json").write_text(json.dumps({
                    "hermes:provider-keys:v1": {
                        "custom:prof": {
                            "activeKeyId": "kp1",
                            "keys": [{"id": "kp1", "label": "Prof", "source": "env", "envVar": "PROF_KEY"}],
                        }
                    }
                }), encoding="utf-8")
                root_ms = isolated_root / "plugin-data" / "model-studio"
                root_ms.mkdir(parents=True, exist_ok=True)
                (root_ms / "keys.json").write_text(json.dumps({
                    "hermes:provider-keys:v1": {
                        "custom:root": {
                            "activeKeyId": "kr1",
                            "keys": [{"id": "kr1", "label": "Root", "source": "env", "envVar": "ROOT_KEY"}],
                        }
                    }
                }), encoding="utf-8")
                with patch.dict("os.environ", {"HERMES_HOME": str(isolated_prof)}, clear=False):
                    default_reader = HermesStateReader()
                    default_paths = default_reader._model_studio_keys_paths()
                    profile_keys = prof_ms.resolve() / "keys.json"
                    self.assertEqual(default_paths[0], profile_keys)
                    self.assertLess(default_paths.index(profile_keys), default_paths.index(global_ms / "keys.json"))

    def test_approvals_endpoint_reads_kanban_review_and_blocked_items_readonly(self):
        from fastapi import FastAPI
        from fastapi.testclient import TestClient

        kb_path = self.hermes_root / "kanban" / "boards" / "hermes-model-studio" / "kanban.db"
        conn = sqlite3.connect(str(kb_path))
        conn.execute(
            """CREATE TABLE IF NOT EXISTS task_comments (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                task_id TEXT,
                author TEXT,
                body TEXT,
                created_at REAL
            )"""
        )
        conn.execute(
            "INSERT INTO tasks(id, title, assignee, status, priority, branch_name, model_override, provider_override, block_kind, created_at, started_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
            ("t_rev1", "Review plugin release gate PR #2", "studio-qa", "review", 85, "feat/release", "gemini-4-hydrogen-high", "antigravity-oauth", None, self.now - 300, self.now - 200),
        )
        conn.execute(
            "INSERT INTO tasks(id, title, assignee, status, priority, branch_name, model_override, provider_override, block_kind, created_at, started_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
            ("t_blk_human", "Approve new Colab provider endpoint", "studio-ops", "blocked", 60, None, None, "custom:colab-qwen4", "needs_input", self.now - 250, self.now - 150),
        )
        conn.execute(
            "INSERT INTO tasks(id, title, assignee, status, priority, branch_name, model_override, provider_override, block_kind, created_at, started_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
            ("t_blk_dep", "Waiting on parent task", "studio-frontend", "blocked", 50, None, None, None, "dependency", self.now - 200, None),
        )
        conn.execute(
            "INSERT INTO tasks(id, title, assignee, status, priority, branch_name, model_override, provider_override, block_kind, created_at, completed_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
            ("t_done1", "Completed telemetry schema", "studio-systems", "done", 40, None, None, None, None, self.now - 500, self.now - 100),
        )
        conn.execute(
            "INSERT INTO task_runs(task_id, profile, status, started_at, outcome, summary) VALUES (?,?,?,?,?,?)",
            ("t_rev1", "studio-qa", "completed", self.now - 180, "review", "All 117 tests passed; ready for operator sign-off."),
        )
        conn.execute(
            "INSERT INTO task_comments(task_id, author, body, created_at) VALUES (?,?,?,?)",
            ("t_blk_human", "studio-ops", "Need operator approval to switch Colab endpoint URL.", self.now - 120),
        )
        conn.commit()
        conn.close()

        before_mtime_ns = kb_path.stat().st_mtime_ns
        before_size = kb_path.stat().st_size

        spec = importlib.util.spec_from_file_location(
            "test_studio_telemetry_approvals_api", PLUGIN_ROOT / "dashboard" / "plugin_api.py"
        )
        assert spec is not None and spec.loader is not None
        api = importlib.util.module_from_spec(spec)
        sys.modules[spec.name] = api
        self.addCleanup(sys.modules.pop, spec.name, None)
        spec.loader.exec_module(api)

        app = FastAPI()
        app.include_router(api.router, prefix="/api/plugins/studio-telemetry")
        with patch.object(api, "get_service", return_value=self.service), TestClient(app) as client:
            resp = client.get("/api/plugins/studio-telemetry/approvals")
            self.assertEqual(resp.status_code, 200)
            # Approval rows are read-only Kanban projections; there is no plugin-side
            # decision endpoint that can safely transition review/blocked tasks.
            self.assertEqual(
                client.post(
                    "/api/plugins/studio-telemetry/approvals/kanban:t_rev1/approve",
                    json={"note": "looks good"},
                ).status_code,
                404,
            )
            payload = resp.json()
            self.assertTrue(payload["available"])
            self.assertFalse(payload["decision_writes_supported"])
            self.assertEqual(payload["decision_guidance"], "Use the Kanban CLI; this endpoint is read-only.")
            self.assertEqual(payload["board"], "hermes-model-studio")
            self.assertEqual(payload["pending_count"], 2)
            self.assertEqual(payload["total_count"], 2)
            by_task = {item["task_id"]: item for item in payload["approvals"]}
            # Dependency-blocked tasks must NOT appear as human approval gates
            self.assertEqual(set(by_task.keys()), {"t_rev1", "t_blk_human"})

            rev = by_task["t_rev1"]
            self.assertEqual(rev["id"], "kanban:t_rev1")
            self.assertEqual(rev["scope"], "plugin")
            self.assertEqual(rev["risk_level"], "high")
            self.assertEqual(rev["status"], "pending")
            self.assertEqual(rev["requested_by"], "studio-qa")
            self.assertEqual(rev["provider"], "antigravity-oauth")
            self.assertEqual(rev["model"], "gemini-4-hydrogen-high")
            self.assertIn("operator sign-off", rev["reason"])
            self.assertIsInstance(rev["created_at"], float)

            blk = by_task["t_blk_human"]
            self.assertEqual(blk["scope"], "provider")
            self.assertEqual(blk["risk_level"], "high")
            self.assertEqual(blk["status"], "pending")
            self.assertEqual(blk["requested_by"], "studio-ops")
            self.assertIn("Colab endpoint", blk["reason"])

            # status=all includes completed tasks as approved
            resp_all = client.get("/api/plugins/studio-telemetry/approvals?status=all")
            self.assertEqual(resp_all.status_code, 200)
            all_by_task = {item["task_id"]: item for item in resp_all.json()["approvals"]}
            self.assertIn("t_done1", all_by_task)
            self.assertEqual(all_by_task["t_done1"]["status"], "approved")

            # Invalid status returns 400
            self.assertEqual(client.get("/api/plugins/studio-telemetry/approvals?status=bogus").status_code, 400)

        # Kanban DB must remain strictly unmodified (read-only)
        self.assertEqual(kb_path.stat().st_mtime_ns, before_mtime_ns)
        self.assertEqual(kb_path.stat().st_size, before_size)


if __name__ == "__main__":
    unittest.main()
