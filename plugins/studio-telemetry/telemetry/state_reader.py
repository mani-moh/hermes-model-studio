"""Read-only inspectors for Hermes state.db, Kanban SQLite, Vault slots, Profiles, and Oracle/Bridge health.

Uses strictly stdlib + public Hermes APIs (zero private core imports, zero secrets returned).
"""
from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import re
import sqlite3
import subprocess
import time
from typing import Any, Optional
import urllib.error
import urllib.request
from urllib.parse import urlsplit

from .pricing import PricingCatalog, _is_loopback_url

DEFAULT_ORACLE_SYSTEM_SERVICES: tuple[str, ...] = (
    "hermes-gateway.service",
    "hermes-admin.service",
    "hermes-argonaut.service",
    "hermes-clixad.service",
    "hermes-perch.service",
    "hermes-scoutcode.service",
    "hermes-health-watchdog.timer",
)

DEFAULT_ORACLE_USER_SERVICES: tuple[str, ...] = (
    "cliproxyapi.service",
    "hermes-cpa-shim.service",
)

_ENV_REF_RE = re.compile(r"^\$(?:([A-Za-z_][A-Za-z0-9_]{0,63})|\{(?:env:)?([A-Za-z_][A-Za-z0-9_]{0,63})\})$")


def _parse_env_ref(value: Any) -> Optional[str]:
    if not isinstance(value, str):
        return None
    m = _ENV_REF_RE.fullmatch(value.strip())
    return (m.group(1) or m.group(2)) if m else None


def _read_dotenv_var(dotenv_path: Path, name: str) -> str:
    if not name:
        return ""
    try:
        text = dotenv_path.read_text(encoding="utf-8", errors="replace")
    except OSError:
        return ""
    for raw_line in text.splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#"):
            continue
        if line.startswith("export "):
            line = line[7:].strip()
        if "=" not in line:
            continue
        k, v = line.split("=", 1)
        if k.strip() != name:
            continue
        val = v.strip()
        if len(val) >= 2 and val[0] == val[-1] and val[0] in ("'", '"'):
            val = val[1:-1]
        return val
    return ""


def _parse_timestamp_seconds(value: Any) -> Optional[float]:
    if value is None:
        return None
    if isinstance(value, (int, float)) and not isinstance(value, bool):
        num = float(value)
        if num <= 0:
            return None
        return num / 1000.0 if num > 1e12 else num
    if isinstance(value, str):
        text = value.strip()
        if not text:
            return None
        try:
            num = float(text)
            if num > 0:
                return num / 1000.0 if num > 1e12 else num
        except ValueError:
            pass
        try:
            dt = datetime.fromisoformat(text.replace("Z", "+00:00"))
            if dt.tzinfo is None:
                dt = dt.replace(tzinfo=timezone.utc)
            return dt.timestamp()
        except ValueError:
            return None
    return None


def _infer_approval_scope(title: str, reason: str, provider: Optional[str], model: Optional[str]) -> str:
    text = f"{title} {reason}".lower()
    if any(tok in text for tok in ("budget", "cost", "spend", "billing", "quota", "usd")):
        return "budget"
    if any(tok in text for tok in ("provider", "bridge", "colab", "oauth", "vault", "api key", "credential", "endpoint")):
        return "provider"
    if any(tok in text for tok in ("plugin", "validate", "release", "merge", "qa gate", "dashboard", "deploy", "ci", "pr #")):
        return "plugin"
    if provider and not model:
        return "provider"
    return "model"


def _infer_approval_risk(task_status: str, block_kind: Optional[str], priority: int, title: str, reason: str) -> str:
    text = f"{title} {reason}".lower()
    if task_status == "blocked" and block_kind in ("capability", "needs_input"):
        return "high"
    if priority >= 80 or any(tok in text for tok in ("r3", "release", "production", "security", "secret", "force-push", "merge")):
        return "high"
    if task_status in ("review", "blocked") or priority >= 40:
        return "medium"
    return "low"


def resolve_hermes_root(explicit_root: Optional[Path | str] = None) -> Path:
    if explicit_root is not None:
        return Path(explicit_root).expanduser().resolve()
    try:
        from hermes_constants import get_default_hermes_root
        return Path(get_default_hermes_root()).resolve()
    except Exception:
        pass
    env_home = os.environ.get("HERMES_HOME")
    if env_home:
        p = Path(env_home).expanduser().resolve()
        # Unwrap <root>/profiles/<name> -> <root>
        if p.parent.name == "profiles":
            return p.parent.parent
        return p
    return (Path.home() / ".hermes").resolve()


def resolve_profile_home(explicit_home: Optional[Path | str] = None) -> Path:
    if explicit_home is not None:
        return Path(explicit_home).expanduser().resolve()
    try:
        from hermes_constants import get_hermes_home
        return Path(get_hermes_home()).resolve()
    except Exception:
        pass
    return Path(os.environ.get("HERMES_HOME") or (Path.home() / ".hermes")).expanduser().resolve()


def resolve_model_studio_data_paths(
    filename: str,
    *,
    explicit_hermes_root: Optional[Path] = None,
    explicit_profile_home: Optional[Path] = None,
    hermes_root: Optional[Path] = None,
    profile_home: Optional[Path] = None,
) -> list[Path]:
    """Resolve candidate Model Studio data paths, isolating explicit roots/profiles from global storage."""
    explicit_mode = explicit_hermes_root is not None or explicit_profile_home is not None
    bases: list[Path] = []
    source_bases = (explicit_profile_home, explicit_hermes_root) if explicit_mode else (profile_home, hermes_root)
    for base in source_bases:
        if base is not None and base not in bases:
            bases.append(base)

    paths: list[Path] = []
    for base in bases:
        for parts in (("plugin-data",), ("plugins", "data"), ("plugin_data",)):
            cand = base.joinpath(*parts, "model-studio", filename)
            if cand not in paths:
                paths.append(cand)

    if not explicit_mode:
        try:
            from plugins.plugin_storage import plugin_data_dir
            cand = Path(plugin_data_dir("model-studio")) / filename
            if cand not in paths:
                paths.append(cand)
        except Exception:
            pass
    return paths


def _open_readonly_sqlite(path: Path) -> Optional[sqlite3.Connection]:
    if not path.is_file():
        return None
    try:
        uri = f"file:{path.as_posix()}?mode=ro"
        conn = sqlite3.connect(uri, uri=True, timeout=3.0)
        conn.row_factory = sqlite3.Row
        return conn
    except sqlite3.Error:
        return None


def _safe_yaml_load(path: Path) -> dict[str, Any]:
    if not path.is_file():
        return {}
    try:
        raw = path.read_text(encoding="utf-8")
    except OSError:
        return {}
    try:
        from hermes_yaml import safe_load
        parsed = safe_load(raw)
    except Exception:
        try:
            import yaml
            parsed = yaml.safe_load(raw)
        except Exception:
            return {}
    return parsed if isinstance(parsed, dict) else {}


def _safe_display_url(url: str) -> str:
    try:
        parsed = urlsplit(url)
        if parsed.scheme not in ("http", "https") or not parsed.hostname:
            return "[invalid endpoint]"
        host = f"[{parsed.hostname}]" if ":" in parsed.hostname else parsed.hostname
        port = f":{parsed.port}" if parsed.port else ""
        return f"{parsed.scheme}://{host}{port}{parsed.path.rstrip('/')}"
    except Exception:
        return "[invalid endpoint]"


def _table_exists(conn: sqlite3.Connection, table_name: str) -> bool:
    row = conn.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", (table_name,)).fetchone()
    return row is not None


class HermesStateReader:
    """Read-only reader for Hermes state.db, Kanban boards, Model Studio vault, profiles, and bridges."""

    def __init__(
        self,
        *,
        hermes_root: Optional[Path | str] = None,
        profile_home: Optional[Path | str] = None,
        pricing: Optional[PricingCatalog] = None,
    ) -> None:
        self._hermes_root = Path(hermes_root).expanduser().resolve() if hermes_root else None
        self._profile_home = Path(profile_home).expanduser().resolve() if profile_home else None
        self._pricing = pricing or PricingCatalog()

    @property
    def hermes_root(self) -> Path:
        return resolve_hermes_root(self._hermes_root)

    @property
    def profile_home(self) -> Path:
        return resolve_profile_home(self._profile_home)

    def _all_profile_homes(self) -> list[tuple[str, Path]]:
        root = self.hermes_root
        profiles: list[tuple[str, Path]] = [("default", root)]
        pdir = root / "profiles"
        if pdir.is_dir():
            for child in sorted(pdir.iterdir()):
                if child.is_dir() and not child.name.startswith("."):
                    profiles.append((child.name, child))
        return profiles

    # --- Historical usage backfill from state.db -----------------------------

    def read_historical_usage(
        self,
        *,
        include_all_profiles: bool = True,
    ) -> list[dict[str, Any]]:
        """Read historical usage rows from Hermes state.db (session_model_usage + sessions + delegations)."""
        homes = self._all_profile_homes() if include_all_profiles else [("default", self.profile_home)]
        task_by_session = self._kanban_session_task_map()
        records: list[dict[str, Any]] = []
        seen_keys: set[tuple[str, str, str, str, str, str]] = set()

        for prof_name, home in homes:
            conn = _open_readonly_sqlite(home / "state.db")
            if conn is None:
                continue
            try:
                if not _table_exists(conn, "session_model_usage"):
                    continue
                has_sessions = _table_exists(conn, "sessions")
                if has_sessions:
                    sql = """
                        SELECT
                            u.session_id, u.model, u.billing_provider, u.billing_base_url,
                            u.billing_mode, u.task, u.api_call_count,
                            u.input_tokens, u.output_tokens, u.cache_read_tokens,
                            u.cache_write_tokens, u.reasoning_tokens,
                            u.estimated_cost_usd, u.actual_cost_usd, u.cost_status, u.cost_source,
                            u.first_seen, u.last_seen,
                            s.parent_session_id, s.source AS session_source,
                            s.profile_name AS session_profile, s.started_at AS session_started_at
                        FROM session_model_usage u
                        LEFT JOIN sessions s ON s.id = u.session_id
                    """
                else:
                    sql = """
                        SELECT
                            u.session_id, u.model, u.billing_provider, u.billing_base_url,
                            u.billing_mode, u.task, u.api_call_count,
                            u.input_tokens, u.output_tokens, u.cache_read_tokens,
                            u.cache_write_tokens, u.reasoning_tokens,
                            u.estimated_cost_usd, u.actual_cost_usd, u.cost_status, u.cost_source,
                            u.first_seen, u.last_seen,
                            '' AS parent_session_id, '' AS session_source,
                            '' AS session_profile, NULL AS session_started_at
                        FROM session_model_usage u
                    """
                for row in conn.execute(sql).fetchall():
                    sid = str(row["session_id"] or "")
                    model = str(row["model"] or "")
                    prov = str(row["billing_provider"] or "")
                    base_url = str(row["billing_base_url"] or "")
                    bmode = str(row["billing_mode"] or "")
                    task = str(row["task"] or "")
                    dedup_key = (prof_name, sid, model, prov, bmode, task)
                    if dedup_key in seen_keys:
                        continue
                    seen_keys.add(dedup_key)

                    inp = max(0, int(row["input_tokens"] or 0))
                    out = max(0, int(row["output_tokens"] or 0))
                    cread = max(0, int(row["cache_read_tokens"] or 0))
                    cwrite = max(0, int(row["cache_write_tokens"] or 0))
                    reas = max(0, int(row["reasoning_tokens"] or 0))
                    calls = max(1, int(row["api_call_count"] or 1))

                    db_est = float(row["estimated_cost_usd"] or 0.0)
                    db_act = float(row["actual_cost_usd"] or 0.0)
                    db_status = str(row["cost_status"] or "")
                    actual_val = db_act if (db_status == "actual" or db_act > 0) else None

                    calc = self._pricing.calculate_cost(
                        model=model,
                        provider=prov,
                        billing_mode=bmode,
                        input_tokens=inp,
                        output_tokens=out,
                        cache_read_tokens=cread,
                        cache_write_tokens=cwrite,
                        actual_cost_usd=actual_val,
                        request_count=calls,
                    )
                    est_usd = db_est if db_est > 0 else calc.estimated_cost_usd
                    eff_usd = actual_val if actual_val is not None else est_usd
                    effective_profile = str(row["session_profile"] or prof_name)
                    role = task if task else ("subagent" if row["parent_session_id"] else effective_profile)
                    ts = float(row["last_seen"] or row["first_seen"] or row["session_started_at"] or 0.0)
                    records.append({
                        "ts": ts,
                        "session_id": sid,
                        "parent_session_id": str(row["parent_session_id"] or ""),
                        "profile_name": effective_profile,
                        "subagent_role": role,
                        "kanban_task_id": task_by_session.get(sid, ""),
                        "provider": prov,
                        "model": model,
                        "base_url": base_url,
                        "api_call_count": calls,
                        "input_tokens": inp,
                        "output_tokens": out,
                        "reasoning_tokens": reas,
                        "cache_read_tokens": cread,
                        "cache_write_tokens": cwrite,
                        "prompt_tokens": inp + cread + cwrite,
                        "total_tokens": inp + cread + cwrite + out,
                        "estimated_cost_usd": round(est_usd, 8),
                        "actual_cost_usd": round(actual_val, 8) if actual_val is not None else None,
                        "effective_cost_usd": round(eff_usd, 8),
                        "cache_savings_usd": calc.cache_savings_usd,
                        "cache_write_surcharge_usd": calc.cache_write_surcharge_usd,
                        "net_cache_savings_usd": calc.net_cache_savings_usd,
                        "cost_status": db_status or calc.cost_status,
                        "cost_source": str(row["cost_source"] or calc.cost_source),
                        "is_error": 0,
                        "is_rate_limit": 0,
                        "retry_count": 0,
                        "source": "state_db_backfill",
                    })
            except sqlite3.Error:
                continue
            finally:
                conn.close()
        return records

    def read_delegations_and_heartbeats(self) -> dict[str, Any]:
        """Read async_delegations, resumable_subagents, and gateway_heartbeats across profiles."""
        now = time.time()
        heartbeats: list[dict[str, Any]] = []
        delegations: list[dict[str, Any]] = []
        subagents: list[dict[str, Any]] = []
        seen_hb: set[str] = set()
        seen_del: set[str] = set()
        seen_sub: set[str] = set()

        for prof_name, home in self._all_profile_homes():
            conn = _open_readonly_sqlite(home / "state.db")
            if conn is None:
                continue
            try:
                if _table_exists(conn, "gateway_heartbeats"):
                    for r in conn.execute("SELECT * FROM gateway_heartbeats ORDER BY last_heartbeat DESC LIMIT 50").fetchall():
                        bid = str(r["backend_id"])
                        if bid in seen_hb:
                            continue
                        seen_hb.add(bid)
                        age_s = max(0.0, now - float(r["last_heartbeat"] or 0.0))
                        heartbeats.append({
                            "backend_id": bid,
                            "pid": int(r["pid"]),
                            "profile": str(r["profile"] or prof_name),
                            "host": str(r["host"] or ""),
                            "started_at": float(r["started_at"] or 0.0),
                            "last_heartbeat": float(r["last_heartbeat"] or 0.0),
                            "age_seconds": round(age_s, 1),
                            "alive": age_s < 120.0,
                        })
                if _table_exists(conn, "async_delegations"):
                    for r in conn.execute("SELECT delegation_id, origin_session, parent_session_id, state, dispatched_at, completed_at, updated_at, delivery_state FROM async_delegations ORDER BY updated_at DESC LIMIT 50").fetchall():
                        did = str(r["delegation_id"])
                        if did in seen_del:
                            continue
                        seen_del.add(did)
                        delegations.append({
                            "delegation_id": did,
                            "profile": prof_name,
                            "origin_session": str(r["origin_session"] or ""),
                            "parent_session_id": str(r["parent_session_id"] or ""),
                            "state": str(r["state"] or ""),
                            "delivery_state": str(r["delivery_state"] or ""),
                            "dispatched_at": r["dispatched_at"],
                            "completed_at": r["completed_at"],
                            "updated_at": r["updated_at"],
                        })
                if _table_exists(conn, "resumable_subagents"):
                    for r in conn.execute("SELECT subagent_id, state, pinned, stop_cause, created_at, updated_at, expires_at FROM resumable_subagents ORDER BY updated_at DESC LIMIT 50").fetchall():
                        sid = str(r["subagent_id"])
                        if sid in seen_sub:
                            continue
                        seen_sub.add(sid)
                        subagents.append({
                            "subagent_id": sid,
                            "profile": prof_name,
                            "state": str(r["state"] or ""),
                            "pinned": bool(r["pinned"]),
                            "stop_cause": r["stop_cause"],
                            "created_at": r["created_at"],
                            "updated_at": r["updated_at"],
                            "expires_at": r["expires_at"],
                        })
            except sqlite3.Error:
                continue
            finally:
                conn.close()

        return {
            "gateway_heartbeats": heartbeats,
            "async_delegations": delegations,
            "resumable_subagents": subagents,
            "active_delegation_count": sum(1 for d in delegations if d["state"] in ("running", "pending", "dispatched")),
            "active_subagent_count": sum(1 for s in subagents if s["state"] in ("running", "active", "paused")),
        }

    # --- Kanban board reader -------------------------------------------------

    def _resolve_kanban_board(self, board: Optional[str] = None) -> tuple[str, Optional[Path], list[str]]:
        kanban_dir = self.hermes_root / "kanban"
        boards_dir = kanban_dir / "boards"
        available: list[str] = []
        if boards_dir.is_dir():
            for child in sorted(boards_dir.iterdir()):
                if child.is_dir() and (child / "kanban.db").is_file():
                    available.append(child.name)
        slug = (board or "").strip()
        if not slug:
            current_file = kanban_dir / "current"
            if current_file.is_symlink():
                slug = current_file.resolve().name
            elif current_file.is_file():
                try:
                    slug = current_file.read_text(encoding="utf-8").strip()
                except OSError:
                    slug = ""
        if not slug and available:
            slug = available[0]
        db_path = boards_dir / slug / "kanban.db" if slug else None
        if db_path is not None and not db_path.is_file():
            # Legacy single-file fallback ~/.hermes/kanban.db
            legacy = self.hermes_root / "kanban.db"
            db_path = legacy if legacy.is_file() else None
        return slug or "default", db_path, available

    def _kanban_session_task_map(self) -> dict[str, str]:
        """Map session_id -> kanban_task_id from task_events (owner_admitted) and tasks.session_id."""
        mapping: dict[str, str] = {}
        kanban_dir = self.hermes_root / "kanban" / "boards"
        db_paths = [p / "kanban.db" for p in kanban_dir.iterdir() if p.is_dir() and (p / "kanban.db").is_file()] if kanban_dir.is_dir() else []
        for db_path in db_paths:
            conn = _open_readonly_sqlite(db_path)
            if conn is None:
                continue
            try:
                if _table_exists(conn, "tasks"):
                    cols = {r[1] for r in conn.execute("PRAGMA table_info(tasks)").fetchall()}
                    if "session_id" in cols:
                        for r in conn.execute("SELECT id, session_id FROM tasks WHERE session_id IS NOT NULL AND session_id != ''").fetchall():
                            mapping[str(r["session_id"])] = str(r["id"])
                if _table_exists(conn, "task_events"):
                    for r in conn.execute("SELECT task_id, payload FROM task_events WHERE kind = 'owner_admitted'").fetchall():
                        try:
                            payload = json.loads(r["payload"] or "{}")
                        except ValueError:
                            continue
                        sid = payload.get("session_id")
                        if isinstance(sid, str) and sid:
                            mapping[sid] = str(r["task_id"])
            except sqlite3.Error:
                continue
            finally:
                conn.close()
        return mapping

    def read_kanban_summary(self, *, board: Optional[str] = None) -> dict[str, Any]:
        slug, db_path, available = self._resolve_kanban_board(board)
        empty = {
            "board": slug,
            "available_boards": available,
            "available": False,
            "status_counts": {},
            "tasks": [],
            "active_runs": [],
            "recent_events": [],
        }
        if db_path is None:
            return empty
        conn = _open_readonly_sqlite(db_path)
        if conn is None:
            return empty
        try:
            if not _table_exists(conn, "tasks"):
                return empty
            parents_by_child: dict[str, list[str]] = {}
            children_by_parent: dict[str, list[str]] = {}
            if _table_exists(conn, "task_links"):
                for link in conn.execute("SELECT parent_id, child_id FROM task_links").fetchall():
                    pid, cid = str(link["parent_id"]), str(link["child_id"])
                    parents_by_child.setdefault(cid, []).append(pid)
                    children_by_parent.setdefault(pid, []).append(cid)

            status_counts: dict[str, int] = {}
            tasks: list[dict[str, Any]] = []
            cols = {r[1] for r in conn.execute("PRAGMA table_info(tasks)").fetchall()}
            for r in conn.execute("SELECT * FROM tasks ORDER BY priority DESC, created_at ASC").fetchall():
                d = dict(r)
                st = str(d.get("status") or "todo")
                status_counts[st] = status_counts.get(st, 0) + 1
                tid = str(d["id"])
                tasks.append({
                    "id": tid,
                    "title": str(d.get("title") or ""),
                    "assignee": d.get("assignee"),
                    "status": st,
                    "priority": int(d.get("priority") or 0),
                    "branch_name": d.get("branch_name") if "branch_name" in cols else None,
                    "workspace_kind": d.get("workspace_kind"),
                    "workspace_path": d.get("workspace_path"),
                    "model_override": d.get("model_override") if "model_override" in cols else None,
                    "provider_override": d.get("provider_override") if "provider_override" in cols else None,
                    "block_kind": d.get("block_kind") if "block_kind" in cols else None,
                    "current_run_id": d.get("current_run_id") if "current_run_id" in cols else None,
                    "created_at": d.get("created_at"),
                    "started_at": d.get("started_at"),
                    "completed_at": d.get("completed_at"),
                    "last_heartbeat_at": d.get("last_heartbeat_at") if "last_heartbeat_at" in cols else None,
                    "last_failure_error": d.get("last_failure_error") if "last_failure_error" in cols else None,
                    "parents": sorted(parents_by_child.get(tid, [])),
                    "children": sorted(children_by_parent.get(tid, [])),
                })

            active_runs: list[dict[str, Any]] = []
            if _table_exists(conn, "task_runs"):
                for r in conn.execute(
                    "SELECT id, task_id, profile, status, started_at, ended_at, last_heartbeat_at, outcome, summary FROM task_runs WHERE status = 'running' ORDER BY started_at DESC LIMIT 30"
                ).fetchall():
                    active_runs.append(dict(r))

            recent_events: list[dict[str, Any]] = []
            if _table_exists(conn, "task_events"):
                for r in conn.execute(
                    "SELECT id, task_id, run_id, kind, payload, created_at FROM task_events ORDER BY id DESC LIMIT 40"
                ).fetchall():
                    ev = dict(r)
                    try:
                        ev["payload"] = json.loads(ev["payload"]) if isinstance(ev.get("payload"), str) else ev.get("payload")
                    except ValueError:
                        pass
                    recent_events.append(ev)

            return {
                "board": slug,
                "available_boards": available,
                "available": True,
                "total_tasks": len(tasks),
                "status_counts": status_counts,
                "tasks": tasks,
                "active_runs": active_runs,
                "recent_events": recent_events,
            }
        except sqlite3.Error:
            return empty
        finally:
            conn.close()

    def read_pending_approvals(
        self,
        *,
        board: Optional[str] = None,
        status: str = "pending",
    ) -> dict[str, Any]:
        """Inspect Kanban review and human-blocked gate items read-only for the approvals API."""
        slug, db_path, available = self._resolve_kanban_board(board)
        now = time.time()
        empty = {
            "board": slug,
            "available_boards": available,
            "available": False,
            "generated_at": now,
            "pending_count": 0,
            "total_count": 0,
            "approvals": [],
        }
        if db_path is None:
            return empty
        conn = _open_readonly_sqlite(db_path)
        if conn is None:
            return empty
        try:
            if not _table_exists(conn, "tasks"):
                return empty
            cols = {r[1] for r in conn.execute("PRAGMA table_info(tasks)").fetchall()}
            rows = conn.execute("SELECT * FROM tasks ORDER BY priority DESC, created_at ASC").fetchall()

            latest_run_summary: dict[str, str] = {}
            if _table_exists(conn, "task_runs"):
                run_cols = {r[1] for r in conn.execute("PRAGMA table_info(task_runs)").fetchall()}
                if {"task_id", "summary"}.issubset(run_cols):
                    order_col = "started_at" if "started_at" in run_cols else "id"
                    for r in conn.execute(
                        f"SELECT task_id, summary FROM task_runs WHERE summary IS NOT NULL AND summary != '' ORDER BY {order_col} DESC"
                    ).fetchall():
                        tid = str(r["task_id"])
                        if tid not in latest_run_summary:
                            latest_run_summary[tid] = str(r["summary"]).strip()

            latest_comment: dict[str, str] = {}
            if _table_exists(conn, "task_comments"):
                comment_cols = {r[1] for r in conn.execute("PRAGMA table_info(task_comments)").fetchall()}
                if {"task_id", "body"}.issubset(comment_cols):
                    for r in conn.execute(
                        "SELECT task_id, body FROM task_comments WHERE body IS NOT NULL AND body != '' ORDER BY id DESC"
                    ).fetchall():
                        tid = str(r["task_id"])
                        if tid not in latest_comment:
                            latest_comment[tid] = str(r["body"]).strip()

            approvals: list[dict[str, Any]] = []
            done_added = 0
            for r in rows:
                d = dict(r)
                task_status = str(d.get("status") or "todo").strip().lower()
                block_kind = str(d.get("block_kind") or "").strip().lower() if "block_kind" in cols else ""
                if task_status == "review":
                    gate_status = "pending"
                elif task_status == "blocked":
                    if block_kind == "dependency":
                        continue
                    gate_status = "pending"
                elif status == "all" and task_status == "done" and done_added < 20:
                    gate_status = "approved"
                    done_added += 1
                else:
                    continue

                tid = str(d["id"])
                title = str(d.get("title") or "").strip()
                assignee = str(d.get("assignee") or "agent").strip() or "agent"
                priority = int(d.get("priority") or 0)
                provider = str(d.get("provider_override") or "").strip() or None if "provider_override" in cols else None
                model = str(d.get("model_override") or "").strip() or None if "model_override" in cols else None
                branch = str(d.get("branch_name") or "").strip() or None if "branch_name" in cols else None
                block_reason = str(d.get("block_reason") or "").strip() if "block_reason" in cols else ""
                failure_error = str(d.get("last_failure_error") or "").strip() if "last_failure_error" in cols else ""

                raw_reason = (
                    block_reason
                    or (latest_run_summary.get(tid) if task_status in ("review", "done") else "")
                    or latest_comment.get(tid)
                    or failure_error
                    or ("Awaiting operator review" if task_status == "review" else "Blocked pending operator input" if task_status == "blocked" else "Completed")
                )
                reason = " ".join(raw_reason.split())[:240]
                scope = _infer_approval_scope(title, reason, provider, model)
                risk_level = _infer_approval_risk(task_status, block_kind or None, priority, title, reason)

                impact_parts = [f"kanban:{task_status}"]
                if block_kind:
                    impact_parts.append(block_kind)
                if priority:
                    impact_parts.append(f"p={priority}")
                if branch:
                    impact_parts.append(branch)

                created_ts = (
                    _parse_timestamp_seconds(d.get("updated_at") if "updated_at" in cols else None)
                    or _parse_timestamp_seconds(d.get("started_at"))
                    or _parse_timestamp_seconds(d.get("created_at"))
                    or now
                )

                approvals.append({
                    "id": f"kanban:{tid}",
                    "scope": scope,
                    "target": title or "/".join(p for p in (provider, model) if p) or tid,
                    "provider": provider,
                    "model": model,
                    "requested_by": assignee,
                    "task_id": tid,
                    "reason": reason,
                    "risk_level": risk_level,
                    "estimated_impact": " · ".join(impact_parts),
                    "status": gate_status,
                    "created_at": created_ts,
                })

            return {
                "board": slug,
                "available_boards": available,
                "available": True,
                "generated_at": now,
                "pending_count": sum(1 for item in approvals if item["status"] == "pending"),
                "total_count": len(approvals),
                "approvals": approvals,
            }
        except sqlite3.Error:
            return empty
        finally:
            conn.close()

    # --- Multi-key vault slot status (metadata only, NEVER secrets) ----------

    def _model_studio_keys_paths(self) -> list[Path]:
        explicit_mode = self._hermes_root is not None or self._profile_home is not None
        return resolve_model_studio_data_paths(
            "keys.json",
            explicit_hermes_root=self._hermes_root,
            explicit_profile_home=self._profile_home,
            hermes_root=None if explicit_mode else self.hermes_root,
            profile_home=None if explicit_mode else self.profile_home,
        )

    def read_vault_status(self, *, keys_path: Optional[Path] = None) -> dict[str, Any]:
        """Inspect Model Studio multi-key vault slot metadata without ever exposing raw secrets."""
        target: Optional[Path] = keys_path
        if target is None:
            for cand in self._model_studio_keys_paths():
                if cand.is_file():
                    target = cand
                    break
        if target is None or not target.is_file():
            return {"available": False, "providers": [], "total_slots": 0, "checked_at": time.time()}
        try:
            raw = json.loads(target.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return {"available": False, "providers": [], "total_slots": 0, "checked_at": time.time()}
        vault_map = raw.get("hermes:provider-keys:v1") if isinstance(raw, dict) else None
        if not isinstance(vault_map, dict):
            return {"available": True, "providers": [], "total_slots": 0, "checked_at": time.time()}

        providers: list[dict[str, Any]] = []
        total_slots = 0
        for vkey, bucket in sorted(vault_map.items()):
            if not isinstance(bucket, dict):
                continue
            raw_slots = bucket.get("keys")
            if not isinstance(raw_slots, list):
                raw_slots = []
            active_id = bucket.get("activeKeyId")
            rotation = str(bucket.get("rotation") or "manual")
            slots = []
            for s in raw_slots:
                if not isinstance(s, dict):
                    continue
                sid = str(s.get("id") or "")
                source = str(s.get("source") or "stored")
                env_var = s.get("envVar") if source == "env" else None
                has_secret = bool(s.get("apiKey")) or (bool(env_var) and bool(os.environ.get(str(env_var))))
                slots.append({
                    "id": sid,
                    "label": str(s.get("label") or "API Key"),
                    "source": source,
                    "env_var": env_var,
                    "active": bool(active_id and sid == active_id),
                    "configured": has_secret,
                    "created_at": s.get("createdAt"),
                    "last_used_at": s.get("lastUsedAt"),
                    "status": str(s.get("status") or ("active" if (active_id and sid == active_id) else "standby")),
                })
            total_slots += len(slots)
            provider_id = vkey.split("|", 1)[0] if "|" in vkey else vkey
            scope = "project" if "|" in vkey else "global"
            providers.append({
                "vault_key": vkey,
                "provider_id": provider_id,
                "scope": scope,
                "rotation": rotation,
                "active_key_id": active_id,
                "slot_count": len(slots),
                "slots": slots,
            })
        return {
            "available": True,
            "providers": providers,
            "total_slots": total_slots,
            "checked_at": time.time(),
        }

    # --- Loopback bridges & Oracle systemd services --------------------------

    def _configured_loopback_providers(self) -> list[dict[str, Any]]:
        cfg = _safe_yaml_load(self.hermes_root / "config.yaml")
        if not cfg:
            cfg = _safe_yaml_load(self.profile_home / "config.yaml")
        targets: list[dict[str, Any]] = []
        seen_urls: set[str] = set()

        def _collect(provider_id: str, entry: Any) -> None:
            if not isinstance(entry, dict):
                return
            url = next((entry[k] for k in ("base_url", "url", "api", "baseUrl") if isinstance(entry.get(k), str) and entry[k]), "")
            if not url or not _is_loopback_url(url):
                return
            norm_url = url.rstrip("/")
            if norm_url in seen_urls:
                return
            seen_urls.add(norm_url)
            key_env = str(entry.get("key_env") or entry.get("api_key_env") or "").strip()
            inline_key = str(entry.get("api_key") or "").strip()
            targets.append({
                "provider_id": provider_id,
                "name": str(entry.get("name") or provider_id),
                "base_url": norm_url,
                "display_url": _safe_display_url(norm_url),
                "_key_env": key_env,
                "_inline_key": inline_key,
            })

        providers = cfg.get("providers")
        if isinstance(providers, dict):
            for k, entry in providers.items():
                _collect(f"custom:{str(k).strip().lower()}", entry)
        custom_list = cfg.get("custom_providers")
        if isinstance(custom_list, list):
            for entry in custom_list:
                if isinstance(entry, dict):
                    key = str(entry.get("provider_key") or entry.get("name") or "custom").strip().lower()
                    _collect(f"custom:{key}", entry)
        return targets

    def probe_loopback_bridges(
        self,
        *,
        targets: Optional[list[dict[str, Any]]] = None,
        timeout_s: float = 1.5,
        probe: bool = True,
    ) -> dict[str, Any]:
        """Probe strictly loopback provider endpoints (/models) and classify status."""
        items = targets if targets is not None else self._configured_loopback_providers()
        # Enforce loopback-only guard even on caller-supplied targets
        safe_items = [t for t in items if _is_loopback_url(str(t.get("base_url") or ""))]
        now = time.time()
        if not safe_items:
            return {"checked_at": now, "bridges": [], "online_count": 0, "total_count": 0}
        if not probe:
            bridges = [
                {
                    "provider_id": t["provider_id"],
                    "name": t.get("name", t["provider_id"]),
                    "base_url": _safe_display_url(t["base_url"]),
                    "ok": None,
                    "status": "unchecked",
                    "latency_ms": None,
                    "checked_at": now,
                }
                for t in safe_items
            ]
            return {"checked_at": now, "bridges": bridges, "online_count": 0, "total_count": len(bridges)}

        def _resolve_env_secret(env_name: str) -> str:
            if not env_name:
                return ""
            try:
                from agent.secret_scope import get_secret_str
                val = get_secret_str(env_name, "").strip()
                if val:
                    return val
            except Exception:
                pass
            val = str(os.environ.get(env_name) or "").strip()
            if val:
                return val
            for env_file in (self.profile_home / ".env", self.hermes_root / ".env"):
                val = _read_dotenv_var(env_file, env_name).strip()
                if val:
                    return val
            return ""

        def _loopback_bearer(target: dict[str, Any]) -> str:
            # Only ever used for verified loopback /models health checks; never logged or returned.
            inline = str(target.get("_inline_key") or "").strip()
            inline_env = _parse_env_ref(inline)
            if inline_env:
                resolved = _resolve_env_secret(inline_env)
                if resolved:
                    return resolved
            elif inline and not inline.startswith("${"):
                return inline
            env_name = str(target.get("_key_env") or "").strip()
            if env_name:
                return _resolve_env_secret(env_name)
            return ""

        def _probe_one(target: dict[str, Any]) -> dict[str, Any]:
            raw_url = str(target["base_url"]).rstrip("/")
            headers = {"Accept": "application/json"}
            token = _loopback_bearer(target)
            if token:
                headers["Authorization"] = f"Bearer {token}"
            req = urllib.request.Request(raw_url + "/models", headers=headers, method="GET")
            started = time.perf_counter()
            try:
                with urllib.request.urlopen(req, timeout=timeout_s) as resp:
                    body = resp.read(256 * 1024)
                    latency_ms = round((time.perf_counter() - started) * 1000.0, 2)
                    model_count = None
                    try:
                        parsed = json.loads(body)
                        if isinstance(parsed, dict) and isinstance(parsed.get("data"), list):
                            model_count = len(parsed["data"])
                    except ValueError:
                        pass
                    return {
                        "provider_id": target["provider_id"],
                        "name": target.get("name", target["provider_id"]),
                        "base_url": _safe_display_url(raw_url),
                        "ok": True,
                        "status": "online",
                        "latency_ms": latency_ms,
                        "model_count": model_count,
                        "checked_at": time.time(),
                        "message": "Online",
                    }
            except urllib.error.HTTPError as err:
                latency_ms = round((time.perf_counter() - started) * 1000.0, 2)
                code = int(getattr(err, "code", 0) or 0)
                try:
                    err.close()
                except Exception:
                    pass
                status = "auth_required" if code in (401, 403) else "quota_exhausted" if code == 402 else "degraded"
                msg = (
                    "OAuth / login required" if status == "auth_required"
                    else "Free quota exhausted (HTTP 402)" if status == "quota_exhausted"
                    else f"HTTP {code}"
                )
                return {
                    "provider_id": target["provider_id"],
                    "name": target.get("name", target["provider_id"]),
                    "base_url": _safe_display_url(raw_url),
                    "ok": False,
                    "status": status,
                    "status_code": code,
                    "latency_ms": latency_ms,
                    "checked_at": time.time(),
                    "message": msg,
                }
            except Exception:
                latency_ms = round((time.perf_counter() - started) * 1000.0, 2)
                return {
                    "provider_id": target["provider_id"],
                    "name": target.get("name", target["provider_id"]),
                    "base_url": _safe_display_url(raw_url),
                    "ok": False,
                    "status": "offline",
                    "latency_ms": latency_ms,
                    "checked_at": time.time(),
                    "message": "Bridge unreachable",
                }

        with ThreadPoolExecutor(max_workers=min(4, len(safe_items))) as pool:
            bridges = list(pool.map(_probe_one, safe_items))
        bridges.sort(key=lambda b: b["provider_id"])
        return {
            "checked_at": time.time(),
            "bridges": bridges,
            "online_count": sum(1 for b in bridges if b["ok"] is True),
            "total_count": len(bridges),
        }

    def read_oracle_services(self, *, probe_systemd: bool = True) -> list[dict[str, Any]]:
        """Inspect Oracle Hermes systemd services (system + user), degrading cleanly if unavailable."""
        if not probe_systemd:
            return []
        results: list[dict[str, Any]] = []
        for scope, units in (
            ("system", DEFAULT_ORACLE_SYSTEM_SERVICES),
            ("user", DEFAULT_ORACLE_USER_SERVICES),
        ):
            cmd = ["systemctl"] + (["--user"] if scope == "user" else []) + ["is-active", *units]
            try:
                proc = subprocess.run(cmd, capture_output=True, text=True, timeout=2.0, check=False)
                lines = [ln.strip() for ln in proc.stdout.splitlines()]
            except (OSError, subprocess.SubprocessError):
                lines = []
            if len(lines) != len(units):
                continue
            for unit, state in zip(units, lines):
                results.append({
                    "unit": unit,
                    "scope": scope,
                    "state": state or "unknown",
                    "active": state == "active",
                })
        return results

    # --- Profile roster & unified Studio State -------------------------------

    def read_profile_roster(
        self,
        *,
        kanban_summary: Optional[dict[str, Any]] = None,
        heartbeats: Optional[list[dict[str, Any]]] = None,
    ) -> list[dict[str, Any]]:
        kb = kanban_summary if kanban_summary is not None else self.read_kanban_summary()
        hbs = heartbeats if heartbeats is not None else self.read_delegations_and_heartbeats()["gateway_heartbeats"]
        tasks_by_assignee: dict[str, list[dict[str, Any]]] = {}
        for t in kb.get("tasks", []):
            assignee = str(t.get("assignee") or "").strip()
            if assignee:
                tasks_by_assignee.setdefault(assignee, []).append(t)

        hb_by_profile: dict[str, dict[str, Any]] = {}
        for hb in hbs:
            p = str(hb.get("profile") or "")
            if p and p not in hb_by_profile:
                hb_by_profile[p] = hb

        roster: list[dict[str, Any]] = []
        for prof_name, home in self._all_profile_homes():
            cfg = _safe_yaml_load(home / "config.yaml")
            raw_model_cfg = cfg.get("model")
            model_cfg: dict[str, Any] = raw_model_cfg if isinstance(raw_model_cfg, dict) else {}
            assigned_tasks = tasks_by_assignee.get(prof_name, [])
            running_tasks = [t for t in assigned_tasks if t["status"] == "running"]
            blocked_tasks = [t for t in assigned_tasks if t["status"] == "blocked"]
            review_tasks = [t for t in assigned_tasks if t["status"] == "review"]
            current_task = running_tasks[0] if running_tasks else (blocked_tasks[0] if blocked_tasks else None)
            hb = hb_by_profile.get(prof_name)
            if running_tasks:
                status = "active"
            elif blocked_tasks:
                status = "blocked"
            elif review_tasks:
                status = "in_review"
            elif hb and hb.get("alive"):
                status = "online"
            else:
                status = "idle"

            # Effective provider/model: task override if running, else profile default
            eff_provider = (current_task.get("provider_override") if current_task else None) or model_cfg.get("provider") or ""
            eff_model = (current_task.get("model_override") if current_task else None) or model_cfg.get("default") or model_cfg.get("model") or ""

            roster.append({
                "profile": prof_name,
                "status": status,
                "provider": str(eff_provider),
                "model": str(eff_model),
                "default_provider": str(model_cfg.get("provider") or ""),
                "default_model": str(model_cfg.get("default") or model_cfg.get("model") or ""),
                "current_task": {
                    "id": current_task["id"],
                    "title": current_task["title"],
                    "status": current_task["status"],
                    "branch_name": current_task.get("branch_name"),
                    "workspace_path": current_task.get("workspace_path"),
                    "last_heartbeat_at": current_task.get("last_heartbeat_at"),
                } if current_task else None,
                "task_counts": {
                    "running": len(running_tasks),
                    "blocked": len(blocked_tasks),
                    "review": len(review_tasks),
                    "total": len(assigned_tasks),
                },
                "gateway_heartbeat": hb,
            })
        return roster

    def read_studio_state(
        self,
        *,
        board: Optional[str] = None,
        probe_bridges: bool = False,
        probe_systemd: bool = True,
    ) -> dict[str, Any]:
        kanban = self.read_kanban_summary(board=board)
        runtime = self.read_delegations_and_heartbeats()
        roster = self.read_profile_roster(
            kanban_summary=kanban,
            heartbeats=runtime["gateway_heartbeats"],
        )
        bridges = self.probe_loopback_bridges(probe=probe_bridges)
        services = self.read_oracle_services(probe_systemd=probe_systemd)
        vault = self.read_vault_status()
        approvals = self.read_pending_approvals(board=board)
        return {
            "generated_at": time.time(),
            "kanban": kanban,
            "roster": roster,
            "oracle_services": services,
            "bridges": bridges,
            "vault": vault,
            "runtime": runtime,
            "pending_approvals": approvals["approvals"],
        }
