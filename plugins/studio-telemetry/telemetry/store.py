"""SQLite WAL telemetry store, aggregator, burn-rate projector, and budget alert engine."""
from __future__ import annotations

from dataclasses import asdict, dataclass
import math
from pathlib import Path
import sqlite3
import threading
import time
from typing import Any, Iterable, Optional
import uuid

VALID_WINDOWS: dict[str, Optional[float]] = {
    "1h": 3600.0,
    "24h": 86400.0,
    "7d": 7 * 86400.0,
    "30d": 30 * 86400.0,
    "all": None,
}

VALID_GROUPS: dict[str, str] = {
    "model": "model",
    "provider": "provider",
    "session": "session_id",
    "role": "subagent_role",
    "task": "kanban_task_id",
    "profile": "profile_name",
}

_SCHEMA_SQL = """
CREATE TABLE IF NOT EXISTS api_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    event_uid TEXT UNIQUE NOT NULL,
    ts REAL NOT NULL,
    started_at REAL,
    ended_at REAL,
    first_chunk_at REAL,
    event_kind TEXT NOT NULL DEFAULT 'api_request',
    aux_task TEXT NOT NULL DEFAULT '',
    session_id TEXT NOT NULL DEFAULT '',
    parent_session_id TEXT NOT NULL DEFAULT '',
    profile_name TEXT NOT NULL DEFAULT '',
    subagent_role TEXT NOT NULL DEFAULT '',
    kanban_task_id TEXT NOT NULL DEFAULT '',
    turn_id TEXT NOT NULL DEFAULT '',
    task_id TEXT NOT NULL DEFAULT '',
    api_request_id TEXT NOT NULL DEFAULT '',
    platform TEXT NOT NULL DEFAULT '',
    provider TEXT NOT NULL DEFAULT '',
    upstream_provider TEXT NOT NULL DEFAULT '',
    model TEXT NOT NULL DEFAULT '',
    response_model TEXT NOT NULL DEFAULT '',
    base_url TEXT NOT NULL DEFAULT '',
    api_mode TEXT NOT NULL DEFAULT '',
    input_tokens INTEGER NOT NULL DEFAULT 0,
    output_tokens INTEGER NOT NULL DEFAULT 0,
    reasoning_tokens INTEGER NOT NULL DEFAULT 0,
    cache_read_tokens INTEGER NOT NULL DEFAULT 0,
    cache_write_tokens INTEGER NOT NULL DEFAULT 0,
    prompt_tokens INTEGER NOT NULL DEFAULT 0,
    total_tokens INTEGER NOT NULL DEFAULT 0,
    estimated_cost_usd REAL NOT NULL DEFAULT 0.0,
    actual_cost_usd REAL,
    effective_cost_usd REAL NOT NULL DEFAULT 0.0,
    cache_savings_usd REAL NOT NULL DEFAULT 0.0,
    cache_write_surcharge_usd REAL NOT NULL DEFAULT 0.0,
    net_cache_savings_usd REAL NOT NULL DEFAULT 0.0,
    cost_status TEXT NOT NULL DEFAULT 'unknown',
    cost_source TEXT NOT NULL DEFAULT 'none',
    latency_ms REAL,
    ttft_ms REAL,
    tokens_per_sec REAL,
    status_code INTEGER,
    is_error INTEGER NOT NULL DEFAULT 0,
    is_rate_limit INTEGER NOT NULL DEFAULT 0,
    error_type TEXT NOT NULL DEFAULT '',
    error_reason TEXT NOT NULL DEFAULT '',
    retry_count INTEGER NOT NULL DEFAULT 0,
    finish_reason TEXT NOT NULL DEFAULT '',
    context_length INTEGER,
    source TEXT NOT NULL DEFAULT 'hook'
);

CREATE INDEX IF NOT EXISTS idx_api_events_ts ON api_events(ts);
CREATE INDEX IF NOT EXISTS idx_api_events_model ON api_events(model);
CREATE INDEX IF NOT EXISTS idx_api_events_provider ON api_events(provider);
CREATE INDEX IF NOT EXISTS idx_api_events_session ON api_events(session_id);
CREATE INDEX IF NOT EXISTS idx_api_events_task ON api_events(kanban_task_id);
CREATE INDEX IF NOT EXISTS idx_api_events_role ON api_events(subagent_role);
CREATE INDEX IF NOT EXISTS idx_api_events_profile ON api_events(profile_name);

CREATE TABLE IF NOT EXISTS budget_config (
    scope TEXT PRIMARY KEY,
    soft_daily_usd REAL NOT NULL DEFAULT 0.0,
    hard_daily_usd REAL NOT NULL DEFAULT 0.0,
    soft_monthly_usd REAL NOT NULL DEFAULT 0.0,
    hard_monthly_usd REAL NOT NULL DEFAULT 0.0,
    updated_at REAL NOT NULL
);

CREATE TABLE IF NOT EXISTS budget_alert_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ts REAL NOT NULL,
    scope TEXT NOT NULL DEFAULT 'global',
    period TEXT NOT NULL,
    severity TEXT NOT NULL,
    threshold_usd REAL NOT NULL,
    current_usd REAL NOT NULL,
    projected_usd REAL,
    acknowledged INTEGER NOT NULL DEFAULT 0,
    message TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_budget_alerts_ts ON budget_alert_events(ts DESC);

CREATE TABLE IF NOT EXISTS session_meta (
    session_id TEXT PRIMARY KEY,
    profile_name TEXT NOT NULL DEFAULT '',
    subagent_role TEXT NOT NULL DEFAULT '',
    parent_session_id TEXT NOT NULL DEFAULT '',
    kanban_task_id TEXT NOT NULL DEFAULT '',
    model TEXT NOT NULL DEFAULT '',
    platform TEXT NOT NULL DEFAULT '',
    started_at REAL,
    ended_at REAL
);
"""


@dataclass(frozen=True)
class BudgetThresholds:
    soft_daily_usd: float = 0.0
    hard_daily_usd: float = 0.0
    soft_monthly_usd: float = 0.0
    hard_monthly_usd: float = 0.0

    def to_dict(self) -> dict[str, float]:
        return asdict(self)

    def validate(self) -> None:
        for name, val in asdict(self).items():
            if not isinstance(val, (int, float)) or isinstance(val, bool) or math.isnan(val) or math.isinf(val) or val < 0:
                raise ValueError(f"{name} must be a non-negative finite number")
        if self.soft_daily_usd > 0 and self.hard_daily_usd > 0 and self.hard_daily_usd < self.soft_daily_usd:
            raise ValueError("hard_daily_usd must be >= soft_daily_usd")
        if self.soft_monthly_usd > 0 and self.hard_monthly_usd > 0 and self.hard_monthly_usd < self.soft_monthly_usd:
            raise ValueError("hard_monthly_usd must be >= soft_monthly_usd")


def percentile(values: list[float], pct: float) -> Optional[float]:
    """Linear-interpolated percentile over a sequence of floats."""
    clean = sorted(v for v in values if v is not None and not math.isnan(v) and not math.isinf(v))
    if not clean:
        return None
    if len(clean) == 1:
        return round(clean[0], 3)
    rank = (len(clean) - 1) * (max(0.0, min(100.0, pct)) / 100.0)
    lo = int(math.floor(rank))
    hi = int(math.ceil(rank))
    if lo == hi:
        return round(clean[lo], 3)
    frac = rank - lo
    return round(clean[lo] + (clean[hi] - clean[lo]) * frac, 3)


def _latency_stats(values: list[float]) -> dict[str, Any]:
    clean = [v for v in values if v is not None and not math.isnan(v) and not math.isinf(v)]
    if not clean:
        return {"count": 0, "avg": None, "p50": None, "p95": None, "min": None, "max": None}
    return {
        "count": len(clean),
        "avg": round(sum(clean) / len(clean), 3),
        "p50": percentile(clean, 50.0),
        "p95": percentile(clean, 95.0),
        "min": round(min(clean), 3),
        "max": round(max(clean), 3),
    }


def window_cutoff(window: str, *, now: Optional[float] = None) -> Optional[float]:
    if window not in VALID_WINDOWS:
        raise ValueError(f"Invalid window {window!r}; expected one of {', '.join(VALID_WINDOWS)}")
    span = VALID_WINDOWS[window]
    if span is None:
        return None
    current = time.time() if now is None else float(now)
    return current - span


class TelemetryStore:
    """Thread-safe SQLite WAL collector database and analytics engine."""

    def __init__(
        self,
        db_path: Path | str,
        *,
        default_budgets: Optional[BudgetThresholds] = None,
        retention_days: int = 90,
    ) -> None:
        self.db_path = Path(db_path)
        self.db_path.parent.mkdir(parents=True, exist_ok=True)
        self._lock = threading.RLock()
        self._retention_days = max(1, int(retention_days))
        self._conn = sqlite3.connect(str(self.db_path), check_same_thread=False, timeout=10.0)
        self._conn.row_factory = sqlite3.Row
        self._closed = False
        self._init_db()
        if default_budgets is not None:
            self._seed_default_budgets(default_budgets)

    def _init_db(self) -> None:
        with self._lock:
            self._conn.execute("PRAGMA journal_mode=WAL")
            self._conn.execute("PRAGMA synchronous=NORMAL")
            self._conn.execute("PRAGMA busy_timeout=5000")
            self._conn.execute("PRAGMA foreign_keys=ON")
            self._conn.executescript(_SCHEMA_SQL)
            self._conn.commit()

    def _seed_default_budgets(self, defaults: BudgetThresholds) -> None:
        defaults.validate()
        with self._lock:
            row = self._conn.execute("SELECT 1 FROM budget_config WHERE scope = 'global'").fetchone()
            if row is None:
                self._conn.execute(
                    """INSERT INTO budget_config
                       (scope, soft_daily_usd, hard_daily_usd, soft_monthly_usd, hard_monthly_usd, updated_at)
                       VALUES ('global', ?, ?, ?, ?, ?)""",
                    (
                        defaults.soft_daily_usd,
                        defaults.hard_daily_usd,
                        defaults.soft_monthly_usd,
                        defaults.hard_monthly_usd,
                        time.time(),
                    ),
                )
                self._conn.commit()

    def close(self) -> None:
        with self._lock:
            if not self._closed:
                self._closed = True
                try:
                    self._conn.close()
                except Exception:
                    pass

    def db_health(self) -> dict[str, Any]:
        with self._lock:
            mode = self._conn.execute("PRAGMA journal_mode").fetchone()[0]
            count = self._conn.execute("SELECT COUNT(*) FROM api_events").fetchone()[0]
            alerts_count = self._conn.execute("SELECT COUNT(*) FROM budget_alert_events WHERE acknowledged = 0").fetchone()[0]
        size_bytes = self.db_path.stat().st_size if self.db_path.exists() else 0
        return {
            "db_path": str(self.db_path),
            "journal_mode": str(mode).lower(),
            "event_count": int(count),
            "unacknowledged_alerts": int(alerts_count),
            "size_bytes": int(size_bytes),
        }

    def upsert_session_meta(
        self,
        session_id: str,
        *,
        profile_name: str = "",
        subagent_role: str = "",
        parent_session_id: str = "",
        kanban_task_id: str = "",
        model: str = "",
        platform: str = "",
        started_at: Optional[float] = None,
        ended_at: Optional[float] = None,
    ) -> None:
        if not session_id:
            return
        with self._lock:
            existing = self._conn.execute(
                "SELECT * FROM session_meta WHERE session_id = ?", (session_id,)
            ).fetchone()
            if existing is None:
                self._conn.execute(
                    """INSERT INTO session_meta
                       (session_id, profile_name, subagent_role, parent_session_id, kanban_task_id, model, platform, started_at, ended_at)
                       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)""",
                    (
                        session_id,
                        profile_name,
                        subagent_role,
                        parent_session_id,
                        kanban_task_id,
                        model,
                        platform,
                        started_at,
                        ended_at,
                    ),
                )
            else:
                self._conn.execute(
                    """UPDATE session_meta SET
                       profile_name = COALESCE(NULLIF(?, ''), profile_name),
                       subagent_role = COALESCE(NULLIF(?, ''), subagent_role),
                       parent_session_id = COALESCE(NULLIF(?, ''), parent_session_id),
                       kanban_task_id = COALESCE(NULLIF(?, ''), kanban_task_id),
                       model = COALESCE(NULLIF(?, ''), model),
                       platform = COALESCE(NULLIF(?, ''), platform),
                       started_at = COALESCE(started_at, ?),
                       ended_at = COALESCE(?, ended_at)
                       WHERE session_id = ?""",
                    (
                        profile_name,
                        subagent_role,
                        parent_session_id,
                        kanban_task_id,
                        model,
                        platform,
                        started_at,
                        ended_at,
                        session_id,
                    ),
                )
            self._conn.commit()

    def get_session_meta(self, session_id: str) -> dict[str, Any]:
        if not session_id:
            return {}
        with self._lock:
            row = self._conn.execute(
                "SELECT * FROM session_meta WHERE session_id = ?", (session_id,)
            ).fetchone()
        return dict(row) if row is not None else {}

    def record_event(self, event: dict[str, Any]) -> dict[str, Any]:
        """Insert a single telemetry event row (idempotent on event_uid)."""
        uid = str(event.get("event_uid") or uuid.uuid4().hex)
        ts = float(event.get("ts") if event.get("ts") is not None else time.time())
        inp = max(0, int(event.get("input_tokens") or 0))
        out = max(0, int(event.get("output_tokens") or 0))
        reas = max(0, int(event.get("reasoning_tokens") or 0))
        cread = max(0, int(event.get("cache_read_tokens") or 0))
        cwrite = max(0, int(event.get("cache_write_tokens") or 0))
        prompt = int(event.get("prompt_tokens") if event.get("prompt_tokens") is not None else inp + cread + cwrite)
        total = int(event.get("total_tokens") if event.get("total_tokens") is not None else prompt + out)

        est = float(event.get("estimated_cost_usd") or 0.0)
        actual_raw = event.get("actual_cost_usd")
        actual = float(actual_raw) if actual_raw is not None else None
        eff = float(event.get("effective_cost_usd") if event.get("effective_cost_usd") is not None else (actual if actual is not None else est))

        row_vals = {
            "event_uid": uid,
            "ts": ts,
            "started_at": event.get("started_at"),
            "ended_at": event.get("ended_at"),
            "first_chunk_at": event.get("first_chunk_at"),
            "event_kind": str(event.get("event_kind") or "api_request"),
            "aux_task": str(event.get("aux_task") or ""),
            "session_id": str(event.get("session_id") or ""),
            "parent_session_id": str(event.get("parent_session_id") or ""),
            "profile_name": str(event.get("profile_name") or ""),
            "subagent_role": str(event.get("subagent_role") or ""),
            "kanban_task_id": str(event.get("kanban_task_id") or ""),
            "turn_id": str(event.get("turn_id") or ""),
            "task_id": str(event.get("task_id") or ""),
            "api_request_id": str(event.get("api_request_id") or ""),
            "platform": str(event.get("platform") or ""),
            "provider": str(event.get("provider") or ""),
            "upstream_provider": str(event.get("upstream_provider") or ""),
            "model": str(event.get("model") or ""),
            "response_model": str(event.get("response_model") or ""),
            "base_url": str(event.get("base_url") or ""),
            "api_mode": str(event.get("api_mode") or ""),
            "input_tokens": inp,
            "output_tokens": out,
            "reasoning_tokens": reas,
            "cache_read_tokens": cread,
            "cache_write_tokens": cwrite,
            "prompt_tokens": prompt,
            "total_tokens": total,
            "estimated_cost_usd": round(est, 8),
            "actual_cost_usd": round(actual, 8) if actual is not None else None,
            "effective_cost_usd": round(eff, 8),
            "cache_savings_usd": round(float(event.get("cache_savings_usd") or 0.0), 8),
            "cache_write_surcharge_usd": round(float(event.get("cache_write_surcharge_usd") or 0.0), 8),
            "net_cache_savings_usd": round(float(event.get("net_cache_savings_usd") or 0.0), 8),
            "cost_status": str(event.get("cost_status") or "unknown"),
            "cost_source": str(event.get("cost_source") or "none"),
            "latency_ms": event.get("latency_ms"),
            "ttft_ms": event.get("ttft_ms"),
            "tokens_per_sec": event.get("tokens_per_sec"),
            "status_code": event.get("status_code"),
            "is_error": 1 if event.get("is_error") else 0,
            "is_rate_limit": 1 if event.get("is_rate_limit") else 0,
            "error_type": str(event.get("error_type") or ""),
            "error_reason": str(event.get("error_reason") or ""),
            "retry_count": max(0, int(event.get("retry_count") or 0)),
            "finish_reason": str(event.get("finish_reason") or ""),
            "context_length": event.get("context_length"),
            "source": str(event.get("source") or "hook"),
        }
        cols = list(row_vals.keys())
        placeholders = ", ".join("?" for _ in cols)
        sql = f"INSERT OR IGNORE INTO api_events ({', '.join(cols)}) VALUES ({placeholders})"
        with self._lock:
            cur = self._conn.execute(sql, [row_vals[c] for c in cols])
            self._conn.commit()
            row_vals["id"] = cur.lastrowid
        return row_vals

    def prune_old_events(self, *, now: Optional[float] = None) -> int:
        current = time.time() if now is None else float(now)
        cutoff = current - (self._retention_days * 86400.0)
        with self._lock:
            cur = self._conn.execute("DELETE FROM api_events WHERE ts < ?", (cutoff,))
            self._conn.commit()
            return int(cur.rowcount)

    def _query_events(
        self,
        *,
        window: str = "24h",
        now: Optional[float] = None,
        model: Optional[str] = None,
        provider: Optional[str] = None,
        session_id: Optional[str] = None,
        role: Optional[str] = None,
        task_id: Optional[str] = None,
        profile: Optional[str] = None,
    ) -> list[dict[str, Any]]:
        cutoff = window_cutoff(window, now=now)
        clauses: list[str] = []
        params: list[Any] = []
        if cutoff is not None:
            clauses.append("ts >= ?")
            params.append(cutoff)
        if now is not None:
            clauses.append("ts <= ?")
            params.append(float(now))
        for col, val in (
            ("model", model),
            ("provider", provider),
            ("session_id", session_id),
            ("subagent_role", role),
            ("kanban_task_id", task_id),
            ("profile_name", profile),
        ):
            if val:
                clauses.append(f"{col} = ?")
                params.append(val)
        where = f"WHERE {' AND '.join(clauses)}" if clauses else ""
        with self._lock:
            rows = self._conn.execute(
                f"SELECT * FROM api_events {where} ORDER BY ts DESC, id DESC",
                params,
            ).fetchall()
        return [dict(r) for r in rows]

    def _hook_session_ids(self) -> set[str]:
        with self._lock:
            rows = self._conn.execute(
                "SELECT DISTINCT session_id FROM api_events WHERE session_id != '' AND source = 'hook'"
            ).fetchall()
        return {str(r[0]) for r in rows}

    def _merge_rows(
        self,
        *,
        window: str = "24h",
        now: Optional[float] = None,
        model: Optional[str] = None,
        provider: Optional[str] = None,
        session_id: Optional[str] = None,
        role: Optional[str] = None,
        task_id: Optional[str] = None,
        profile: Optional[str] = None,
        historical_rows: Optional[Iterable[dict[str, Any]]] = None,
    ) -> list[dict[str, Any]]:
        events = self._query_events(
            window=window,
            now=now,
            model=model,
            provider=provider,
            session_id=session_id,
            role=role,
            task_id=task_id,
            profile=profile,
        )
        if not historical_rows:
            return events
        cutoff = window_cutoff(window, now=now)
        hook_sessions = self._hook_session_ids()
        merged = list(events)
        for row in historical_rows:
            sid = str(row.get("session_id") or "")
            if sid and sid in hook_sessions:
                continue
            ts = float(row.get("ts") or 0.0)
            if cutoff is not None and ts < cutoff:
                continue
            if now is not None and ts > float(now):
                continue
            if model and row.get("model") != model:
                continue
            if provider and row.get("provider") != provider:
                continue
            if session_id and sid != session_id:
                continue
            if role and row.get("subagent_role") != role:
                continue
            if task_id and row.get("kanban_task_id") != task_id:
                continue
            if profile and row.get("profile_name") != profile:
                continue
            merged.append(row)
        return merged

    @staticmethod
    def _aggregate_rows(rows: list[dict[str, Any]]) -> dict[str, Any]:
        inp = out = reas = cread = cwrite = prompt = total = 0
        est_usd = actual_sum = eff_usd = variance_usd = 0.0
        actual_count = 0
        cache_sav = cw_surcharge = net_sav = 0.0
        req_total = err_count = rl_count = retry_sum = 0
        latencies: list[float] = []
        ttfts: list[float] = []
        tps_vals: list[float] = []
        total_out_for_tps = 0
        total_dur_s_for_tps = 0.0

        for r in rows:
            calls = max(1, int(r.get("api_call_count") or 1))
            req_total += calls
            is_err = bool(r.get("is_error"))
            if is_err:
                err_count += 1
            if r.get("is_rate_limit"):
                rl_count += 1
            retry_sum += max(0, int(r.get("retry_count") or 0))

            r_in = max(0, int(r.get("input_tokens") or 0))
            r_out = max(0, int(r.get("output_tokens") or 0))
            r_reas = max(0, int(r.get("reasoning_tokens") or 0))
            r_cr = max(0, int(r.get("cache_read_tokens") or 0))
            r_cw = max(0, int(r.get("cache_write_tokens") or 0))
            r_prompt = int(r.get("prompt_tokens") if r.get("prompt_tokens") is not None else r_in + r_cr + r_cw)
            r_total = int(r.get("total_tokens") if r.get("total_tokens") is not None else r_prompt + r_out)

            inp += r_in
            out += r_out
            reas += r_reas
            cread += r_cr
            cwrite += r_cw
            prompt += r_prompt
            total += r_total

            r_est = float(r.get("estimated_cost_usd") or 0.0)
            r_act = r.get("actual_cost_usd")
            r_eff = float(r.get("effective_cost_usd") if r.get("effective_cost_usd") is not None else (float(r_act) if r_act is not None else r_est))
            est_usd += r_est
            eff_usd += r_eff
            if r_act is not None:
                f_act = float(r_act)
                actual_sum += f_act
                variance_usd += f_act - r_est
                actual_count += 1

            cache_sav += float(r.get("cache_savings_usd") or 0.0)
            cw_surcharge += float(r.get("cache_write_surcharge_usd") or 0.0)
            net_sav += float(r.get("net_cache_savings_usd") or 0.0)

            lat = r.get("latency_ms")
            if lat is not None and not is_err:
                f_lat = float(lat)
                latencies.append(f_lat)
                if f_lat > 0 and r_out > 0:
                    total_out_for_tps += r_out
                    total_dur_s_for_tps += f_lat / 1000.0
            ttft = r.get("ttft_ms")
            if ttft is not None and not is_err:
                ttfts.append(float(ttft))
            tps = r.get("tokens_per_sec")
            if tps is not None and not is_err:
                tps_vals.append(float(tps))

        cache_hit_ratio = round(cread / prompt, 6) if prompt > 0 else 0.0
        weighted_tps = round(total_out_for_tps / total_dur_s_for_tps, 3) if total_dur_s_for_tps > 0 else None
        succeeded = max(0, req_total - err_count)
        return {
            "tokens": {
                "input_tokens": inp,
                "output_tokens": out,
                "reasoning_tokens": reas,
                "cache_read_tokens": cread,
                "cache_write_tokens": cwrite,
                "prompt_tokens": prompt,
                "total_tokens": total,
                "cache_hit_ratio": cache_hit_ratio,
            },
            "costs": {
                "estimated_usd": round(est_usd, 6),
                "actual_usd": round(actual_sum, 6) if actual_count > 0 else None,
                "effective_usd": round(eff_usd, 6),
                "variance_usd": round(variance_usd, 6) if actual_count > 0 else None,
                "actual_reported_calls": actual_count,
                "cache_savings_usd": round(cache_sav, 6),
                "cache_write_surcharge_usd": round(cw_surcharge, 6),
                "net_cache_savings_usd": round(net_sav, 6),
            },
            "performance": {
                "requests_total": req_total,
                "requests_succeeded": succeeded,
                "error_count": err_count,
                "rate_limit_429_count": rl_count,
                "retry_count": retry_sum,
                "error_rate": round(err_count / req_total, 6) if req_total > 0 else 0.0,
                "rate_limit_rate": round(rl_count / req_total, 6) if req_total > 0 else 0.0,
                "ttft_ms": _latency_stats(ttfts),
                "latency_ms": _latency_stats(latencies),
                "tokens_per_sec": {
                    "weighted_avg": weighted_tps,
                    **_latency_stats(tps_vals),
                },
            },
        }

    def summary(
        self,
        *,
        window: str = "24h",
        now: Optional[float] = None,
        model: Optional[str] = None,
        provider: Optional[str] = None,
        session_id: Optional[str] = None,
        role: Optional[str] = None,
        task_id: Optional[str] = None,
        profile: Optional[str] = None,
        historical_rows: Optional[Iterable[dict[str, Any]]] = None,
    ) -> dict[str, Any]:
        rows = self._merge_rows(
            window=window,
            now=now,
            model=model,
            provider=provider,
            session_id=session_id,
            role=role,
            task_id=task_id,
            profile=profile,
            historical_rows=historical_rows,
        )
        agg = self._aggregate_rows(rows)
        return {
            "window": window,
            "generated_at": time.time() if now is None else float(now),
            "row_count": len(rows),
            **agg,
        }

    def attribution(
        self,
        *,
        group_by: str = "model",
        window: str = "24h",
        now: Optional[float] = None,
        limit: int = 50,
        model: Optional[str] = None,
        provider: Optional[str] = None,
        session_id: Optional[str] = None,
        role: Optional[str] = None,
        task_id: Optional[str] = None,
        profile: Optional[str] = None,
        historical_rows: Optional[Iterable[dict[str, Any]]] = None,
    ) -> dict[str, Any]:
        if group_by not in VALID_GROUPS:
            raise ValueError(f"Invalid group_by {group_by!r}; expected one of {', '.join(VALID_GROUPS)}")
        col = VALID_GROUPS[group_by]
        rows = self._merge_rows(
            window=window,
            now=now,
            model=model,
            provider=provider,
            session_id=session_id,
            role=role,
            task_id=task_id,
            profile=profile,
            historical_rows=historical_rows,
        )
        buckets: dict[str, list[dict[str, Any]]] = {}
        for r in rows:
            key = str(r.get(col) or "").strip() or "unassigned"
            buckets.setdefault(key, []).append(r)
        items = []
        total_cost = 0.0
        total_tokens = 0
        for key, group_rows in buckets.items():
            agg = self._aggregate_rows(group_rows)
            cost = agg["costs"]["effective_usd"]
            toks = agg["tokens"]["total_tokens"]
            total_cost += cost
            total_tokens += toks
            items.append({"key": key, "group_by": group_by, **agg})
        items.sort(key=lambda item: (item["costs"]["effective_usd"], item["tokens"]["total_tokens"]), reverse=True)
        for item in items:
            item["cost_share"] = round(item["costs"]["effective_usd"] / total_cost, 6) if total_cost > 0 else 0.0
            item["token_share"] = round(item["tokens"]["total_tokens"] / total_tokens, 6) if total_tokens > 0 else 0.0
        capped = items[: max(1, min(int(limit), 500))]
        return {
            "window": window,
            "group_by": group_by,
            "generated_at": time.time() if now is None else float(now),
            "total_groups": len(items),
            "items": capped,
        }

    def token_timeseries(
        self,
        *,
        window: str = "24h",
        now: Optional[float] = None,
        bucket_seconds: Optional[int] = None,
        model: Optional[str] = None,
        provider: Optional[str] = None,
        session_id: Optional[str] = None,
        role: Optional[str] = None,
        task_id: Optional[str] = None,
        profile: Optional[str] = None,
        historical_rows: Optional[Iterable[dict[str, Any]]] = None,
    ) -> list[dict[str, Any]]:
        if bucket_seconds is None:
            bucket_seconds = {"1h": 300, "24h": 3600, "7d": 21600, "30d": 86400, "all": 86400}[window]
        bucket_seconds = max(60, int(bucket_seconds))
        rows = self._merge_rows(
            window=window,
            now=now,
            model=model,
            provider=provider,
            session_id=session_id,
            role=role,
            task_id=task_id,
            profile=profile,
            historical_rows=historical_rows,
        )
        buckets: dict[int, list[dict[str, Any]]] = {}
        for r in rows:
            ts = float(r.get("ts") or 0.0)
            b = int(ts // bucket_seconds) * bucket_seconds
            buckets.setdefault(b, []).append(r)
        series = []
        for b_ts in sorted(buckets.keys()):
            agg = self._aggregate_rows(buckets[b_ts])
            series.append({
                "bucket_start": b_ts,
                "bucket_seconds": bucket_seconds,
                "requests": agg["performance"]["requests_total"],
                "errors": agg["performance"]["error_count"],
                "rate_limits_429": agg["performance"]["rate_limit_429_count"],
                **agg["tokens"],
                "effective_usd": agg["costs"]["effective_usd"],
                "cache_savings_usd": agg["costs"]["cache_savings_usd"],
            })
        return series

    def burn_rate(
        self,
        *,
        now: Optional[float] = None,
        historical_rows: Optional[Iterable[dict[str, Any]]] = None,
    ) -> dict[str, Any]:
        """Compute rolling hourly/daily spend burn rates and 7d/30d USD projections."""
        current = time.time() if now is None else float(now)
        hist_list = list(historical_rows) if historical_rows is not None else None
        s_1h = self.summary(window="1h", now=current, historical_rows=hist_list)
        s_24h = self.summary(window="24h", now=current, historical_rows=hist_list)
        s_7d = self.summary(window="7d", now=current, historical_rows=hist_list)
        s_30d = self.summary(window="30d", now=current, historical_rows=hist_list)

        spend_1h = s_1h["costs"]["effective_usd"]
        spend_24h = s_24h["costs"]["effective_usd"]
        spend_7d = s_7d["costs"]["effective_usd"]
        spend_30d = s_30d["costs"]["effective_usd"]

        usd_per_hour_24h = spend_24h / 24.0
        usd_per_day = spend_24h
        avg_daily_7d = spend_7d / 7.0
        avg_daily_30d = spend_30d / 30.0

        # Use 24h pace as primary burn rate when 24h has activity; fall back to 7d/30d average otherwise.
        if spend_24h > 0:
            basis = "24h"
            primary_daily = usd_per_day
            primary_hourly = usd_per_hour_24h
        elif spend_7d > 0:
            basis = "7d"
            primary_daily = avg_daily_7d
            primary_hourly = avg_daily_7d / 24.0
        elif spend_30d > 0:
            basis = "30d"
            primary_daily = avg_daily_30d
            primary_hourly = avg_daily_30d / 24.0
        else:
            basis = "idle"
            primary_daily = 0.0
            primary_hourly = 0.0

        return {
            "basis": basis,
            "generated_at": current,
            "spend_1h_usd": round(spend_1h, 6),
            "spend_24h_usd": round(spend_24h, 6),
            "spend_7d_usd": round(spend_7d, 6),
            "spend_30d_usd": round(spend_30d, 6),
            "usd_per_hour": round(primary_hourly, 6),
            "usd_per_hour_1h": round(spend_1h, 6),
            "usd_per_day": round(primary_daily, 6),
            "avg_daily_7d_usd": round(avg_daily_7d, 6),
            "avg_daily_30d_usd": round(avg_daily_30d, 6),
            "projected_7d_usd": round(primary_daily * 7.0, 6),
            "projected_30d_usd": round(primary_daily * 30.0, 6),
            "projected_30d_from_7d_usd": round(avg_daily_7d * 30.0, 6),
            "cache_savings_24h_usd": s_24h["costs"]["cache_savings_usd"],
            "cache_savings_30d_usd": s_30d["costs"]["cache_savings_usd"],
        }

    # --- Budgets & alerts ----------------------------------------------------

    def get_budgets(self, scope: str = "global") -> BudgetThresholds:
        with self._lock:
            row = self._conn.execute(
                "SELECT soft_daily_usd, hard_daily_usd, soft_monthly_usd, hard_monthly_usd FROM budget_config WHERE scope = ?",
                (scope,),
            ).fetchone()
        if row is None:
            return BudgetThresholds()
        return BudgetThresholds(
            soft_daily_usd=float(row[0]),
            hard_daily_usd=float(row[1]),
            soft_monthly_usd=float(row[2]),
            hard_monthly_usd=float(row[3]),
        )

    def set_budgets(self, thresholds: BudgetThresholds, *, scope: str = "global") -> BudgetThresholds:
        thresholds.validate()
        with self._lock:
            self._conn.execute(
                """INSERT INTO budget_config
                   (scope, soft_daily_usd, hard_daily_usd, soft_monthly_usd, hard_monthly_usd, updated_at)
                   VALUES (?, ?, ?, ?, ?, ?)
                   ON CONFLICT(scope) DO UPDATE SET
                       soft_daily_usd = excluded.soft_daily_usd,
                       hard_daily_usd = excluded.hard_daily_usd,
                       soft_monthly_usd = excluded.soft_monthly_usd,
                       hard_monthly_usd = excluded.hard_monthly_usd,
                       updated_at = excluded.updated_at""",
                (
                    scope,
                    thresholds.soft_daily_usd,
                    thresholds.hard_daily_usd,
                    thresholds.soft_monthly_usd,
                    thresholds.hard_monthly_usd,
                    time.time(),
                ),
            )
            self._conn.commit()
        return thresholds

    def list_alerts(self, *, limit: int = 50, unacknowledged_only: bool = False) -> list[dict[str, Any]]:
        where = "WHERE acknowledged = 0" if unacknowledged_only else ""
        with self._lock:
            rows = self._conn.execute(
                f"SELECT * FROM budget_alert_events {where} ORDER BY ts DESC, id DESC LIMIT ?",
                (max(1, min(int(limit), 200)),),
            ).fetchall()
        return [dict(r) for r in rows]

    def acknowledge_alert(self, alert_id: int) -> bool:
        with self._lock:
            cur = self._conn.execute(
                "UPDATE budget_alert_events SET acknowledged = 1 WHERE id = ?", (int(alert_id),)
            )
            self._conn.commit()
            return cur.rowcount > 0

    def evaluate_budgets(
        self,
        *,
        now: Optional[float] = None,
        scope: str = "global",
        historical_rows: Optional[Iterable[dict[str, Any]]] = None,
        record_new: bool = False,
    ) -> dict[str, Any]:
        current = time.time() if now is None else float(now)
        thresholds = self.get_budgets(scope=scope)
        hist_list = list(historical_rows) if historical_rows is not None else None
        daily_usd = self.summary(window="24h", now=current, historical_rows=hist_list)["costs"]["effective_usd"]
        monthly_usd = self.summary(window="30d", now=current, historical_rows=hist_list)["costs"]["effective_usd"]
        projected_30d = round(daily_usd * 30.0, 6)

        active: list[dict[str, Any]] = []
        checks = (
            ("daily", "hard", thresholds.hard_daily_usd, daily_usd),
            ("daily", "soft", thresholds.soft_daily_usd, daily_usd),
            ("monthly", "hard", thresholds.hard_monthly_usd, monthly_usd),
            ("monthly", "soft", thresholds.soft_monthly_usd, monthly_usd),
        )
        for period, severity, limit_usd, spend in checks:
            if limit_usd > 0 and spend >= limit_usd:
                ratio = round(spend / limit_usd, 4)
                active.append({
                    "scope": scope,
                    "period": period,
                    "severity": severity,
                    "threshold_usd": round(limit_usd, 6),
                    "current_usd": round(spend, 6),
                    "projected_usd": projected_30d if period == "monthly" else round(daily_usd, 6),
                    "utilization_pct": round(ratio * 100.0, 2),
                    "message": f"{period.capitalize()} {severity} budget threshold reached: ${spend:.4f} / ${limit_usd:.2f} USD",
                })

        newly_recorded: list[dict[str, Any]] = []
        if record_new and active:
            with self._lock:
                for item in active:
                    # Deduplicate identical unacknowledged threshold alerts within the rolling period window.
                    lookback = 86400.0 if item["period"] == "daily" else 30 * 86400.0
                    dup = self._conn.execute(
                        """SELECT id FROM budget_alert_events
                           WHERE scope = ? AND period = ? AND severity = ?
                             AND ABS(threshold_usd - ?) < 1e-9
                             AND acknowledged = 0 AND ts >= ?
                           LIMIT 1""",
                        (scope, item["period"], item["severity"], item["threshold_usd"], current - lookback),
                    ).fetchone()
                    if dup is not None:
                        continue
                    cur = self._conn.execute(
                        """INSERT INTO budget_alert_events
                           (ts, scope, period, severity, threshold_usd, current_usd, projected_usd, acknowledged, message)
                           VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?)""",
                        (
                            current,
                            scope,
                            item["period"],
                            item["severity"],
                            item["threshold_usd"],
                            item["current_usd"],
                            item["projected_usd"],
                            item["message"],
                        ),
                    )
                    newly_recorded.append({"id": cur.lastrowid, "ts": current, **item})
                self._conn.commit()

        status = "ok"
        if any(a["severity"] == "hard" for a in active):
            status = "hard_exceeded"
        elif any(a["severity"] == "soft" for a in active):
            status = "soft_warning"

        def _pct(spend: float, limit_usd: float) -> Optional[float]:
            if limit_usd <= 0:
                return None
            return round((spend / limit_usd) * 100.0, 2)

        return {
            "scope": scope,
            "status": status,
            "evaluated_at": current,
            "thresholds": thresholds.to_dict(),
            "current": {
                "daily_usd": round(daily_usd, 6),
                "monthly_usd": round(monthly_usd, 6),
                "projected_30d_usd": projected_30d,
            },
            "utilization_pct": {
                "daily_soft": _pct(daily_usd, thresholds.soft_daily_usd),
                "daily_hard": _pct(daily_usd, thresholds.hard_daily_usd),
                "monthly_soft": _pct(monthly_usd, thresholds.soft_monthly_usd),
                "monthly_hard": _pct(monthly_usd, thresholds.hard_monthly_usd),
            },
            "active_alerts": active,
            "newly_recorded": newly_recorded,
            "recent_alerts": self.list_alerts(limit=25),
        }

    def recent_events(
        self,
        *,
        window: str = "1h",
        limit: int = 100,
        errors_only: bool = False,
        now: Optional[float] = None,
    ) -> list[dict[str, Any]]:
        cutoff = window_cutoff(window, now=now)
        clauses: list[str] = []
        params: list[Any] = []
        if cutoff is not None:
            clauses.append("ts >= ?")
            params.append(cutoff)
        if errors_only:
            clauses.append("is_error = 1")
        where = f"WHERE {' AND '.join(clauses)}" if clauses else ""
        params.append(max(1, min(int(limit), 500)))
        with self._lock:
            rows = self._conn.execute(
                f"SELECT * FROM api_events {where} ORDER BY ts DESC, id DESC LIMIT ?",
                params,
            ).fetchall()
        return [dict(r) for r in rows]
