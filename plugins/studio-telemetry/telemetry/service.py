"""Unified TelemetryService facade for plugin hooks, RPC, and FastAPI REST/SSE routes."""
from __future__ import annotations

import json
from pathlib import Path
import threading
import time
from typing import Any, Optional

from .collector import TelemetryCollector
from .pricing import PricingCatalog
from .state_reader import (
    HermesStateReader,
    resolve_hermes_root,
    resolve_model_studio_data_paths,
    resolve_profile_home,
)
from .store import BudgetThresholds, TelemetryStore

_SERVICE_LOCK = threading.RLock()
_ACTIVE_SERVICE: Optional["TelemetryService"] = None


def _default_data_dir(profile_home: Optional[Path] = None) -> Path:
    if profile_home is not None:
        return profile_home / "plugins" / "data" / "studio-telemetry"
    try:
        from plugins.plugin_storage import plugin_data_dir
        return Path(plugin_data_dir("studio-telemetry"))
    except Exception:
        return resolve_profile_home() / "plugins" / "data" / "studio-telemetry"


def _discover_model_studio_catalog_paths(
    hermes_root: Optional[Path] = None,
    profile_home: Optional[Path] = None,
    *,
    explicit_hermes_root: Optional[bool] = None,
    explicit_profile_home: Optional[bool] = None,
) -> list[Path]:
    exp_root = (hermes_root is not None) if explicit_hermes_root is None else explicit_hermes_root
    exp_prof = (profile_home is not None) if explicit_profile_home is None else explicit_profile_home
    return resolve_model_studio_data_paths(
        "discovery.json",
        explicit_hermes_root=hermes_root if exp_root else None,
        explicit_profile_home=profile_home if exp_prof else None,
        hermes_root=hermes_root,
        profile_home=profile_home,
    )


def _active_profile_name(ctx: Any = None, profile_home: Optional[Path] = None) -> str:
    if ctx is not None:
        pname = getattr(ctx, "profile_name", None)
        if isinstance(pname, str) and pname:
            return pname
    if profile_home is not None:
        if profile_home.parent.name == "profiles":
            return profile_home.name
        return "default"
    try:
        from hermes_constants import get_hermes_home, profile_name_for_home
        return str(profile_name_for_home(get_hermes_home()) or "default")
    except Exception:
        return "default"


class TelemetryService:
    """Coordinates collector DB, pricing catalog, Hermes state.db/Kanban readers, and SSE streams."""

    def __init__(
        self,
        ctx: Any = None,
        *,
        db_path: Optional[Path | str] = None,
        hermes_root: Optional[Path | str] = None,
        profile_home: Optional[Path | str] = None,
        pricing: Optional[PricingCatalog] = None,
        default_budgets: Optional[BudgetThresholds] = None,
        retention_days: int = 90,
        broadcast_fn: Any = None,
    ) -> None:
        self.ctx = ctx
        self.started_at = time.time()
        explicit_root = Path(hermes_root).expanduser().resolve() if hermes_root is not None else None
        explicit_profile = Path(profile_home).expanduser().resolve() if profile_home is not None else None
        self._hermes_root = explicit_root if explicit_root is not None else resolve_hermes_root(None)
        self._profile_home = explicit_profile if explicit_profile is not None else resolve_profile_home(None)
        self.profile_name = _active_profile_name(ctx, explicit_profile)

        if default_budgets is None and ctx is not None and callable(getattr(ctx, "get_config", None)):
            default_budgets = BudgetThresholds(
                soft_daily_usd=float(ctx.get_config("soft_budget_daily_usd", 0.0) or 0.0),
                hard_daily_usd=float(ctx.get_config("hard_budget_daily_usd", 0.0) or 0.0),
                soft_monthly_usd=float(ctx.get_config("soft_budget_monthly_usd", 0.0) or 0.0),
                hard_monthly_usd=float(ctx.get_config("hard_budget_monthly_usd", 0.0) or 0.0),
            )
            retention_days = int(ctx.get_config("retention_days", retention_days) or retention_days)

        resolved_db = Path(db_path) if db_path is not None else (_default_data_dir(explicit_profile or explicit_root) / "telemetry.db")
        self.pricing = pricing or PricingCatalog(
            discovery_paths=_discover_model_studio_catalog_paths(
                self._hermes_root,
                self._profile_home,
                explicit_hermes_root=explicit_root is not None,
                explicit_profile_home=explicit_profile is not None,
            )
        )
        self.store = TelemetryStore(
            resolved_db,
            default_budgets=default_budgets,
            retention_days=retention_days,
        )
        self.reader = HermesStateReader(
            hermes_root=explicit_root,
            profile_home=explicit_profile,
            pricing=self.pricing,
        )
        self.collector = TelemetryCollector(
            self.store,
            self.pricing,
            profile_name=self.profile_name,
            broadcast_fn=broadcast_fn,
        )
        self._historical_cache_lock = threading.Lock()
        self._historical_cache: tuple[float, list[dict[str, Any]]] = (0.0, [])

    def close(self) -> None:
        self.store.close()

    def _historical_rows(self, *, include_historical: bool = True, ttl_s: float = 3.0) -> Optional[list[dict[str, Any]]]:
        if not include_historical:
            return None
        now = time.monotonic()
        with self._historical_cache_lock:
            ts, rows = self._historical_cache
            if ts > 0 and (now - ts) < ttl_s:
                return rows
        fresh = self.reader.read_historical_usage(include_all_profiles=True)
        with self._historical_cache_lock:
            self._historical_cache = (time.monotonic(), fresh)
        return fresh

    def invalidate_historical_cache(self) -> None:
        with self._historical_cache_lock:
            self._historical_cache = (0.0, [])

    # --- Query endpoints -----------------------------------------------------

    def health(self) -> dict[str, Any]:
        return {
            "ok": True,
            "plugin": "studio-telemetry",
            "version": "1.0.0",
            "profile": self.profile_name,
            "uptime_seconds": round(max(0.0, time.time() - self.started_at), 2),
            "database": self.store.db_health(),
        }

    def overview(
        self,
        *,
        window: str = "24h",
        include_historical: bool = True,
        now: Optional[float] = None,
    ) -> dict[str, Any]:
        hist = self._historical_rows(include_historical=include_historical)
        summary = self.store.summary(window=window, now=now, historical_rows=hist)
        burn = self.store.burn_rate(now=now, historical_rows=hist)
        budgets = self.store.evaluate_budgets(now=now, historical_rows=hist, record_new=False)
        return {
            **summary,
            "burn_rate": burn,
            "budgets": budgets,
        }

    def tokens(
        self,
        *,
        window: str = "24h",
        include_historical: bool = True,
        bucket_seconds: Optional[int] = None,
        model: Optional[str] = None,
        provider: Optional[str] = None,
        session_id: Optional[str] = None,
        role: Optional[str] = None,
        task_id: Optional[str] = None,
        profile: Optional[str] = None,
        now: Optional[float] = None,
    ) -> dict[str, Any]:
        hist = self._historical_rows(include_historical=include_historical)
        summary = self.store.summary(
            window=window,
            now=now,
            model=model,
            provider=provider,
            session_id=session_id,
            role=role,
            task_id=task_id,
            profile=profile,
            historical_rows=hist,
        )
        series = self.store.token_timeseries(
            window=window,
            now=now,
            bucket_seconds=bucket_seconds,
            model=model,
            provider=provider,
            session_id=session_id,
            role=role,
            task_id=task_id,
            profile=profile,
            historical_rows=hist,
        )
        return {
            "window": window,
            "generated_at": summary["generated_at"],
            "tokens": summary["tokens"],
            "timeseries": series,
        }

    def costs(
        self,
        *,
        window: str = "24h",
        include_historical: bool = True,
        now: Optional[float] = None,
    ) -> dict[str, Any]:
        hist = self._historical_rows(include_historical=include_historical)
        summary = self.store.summary(window=window, now=now, historical_rows=hist)
        burn = self.store.burn_rate(now=now, historical_rows=hist)
        budgets = self.store.evaluate_budgets(now=now, historical_rows=hist, record_new=False)
        by_model = self.store.attribution(group_by="model", window=window, now=now, limit=25, historical_rows=hist)
        by_provider = self.store.attribution(group_by="provider", window=window, now=now, limit=25, historical_rows=hist)
        return {
            "window": window,
            "generated_at": summary["generated_at"],
            "costs": summary["costs"],
            "burn_rate": burn,
            "budgets": budgets,
            "by_model": by_model["items"],
            "by_provider": by_provider["items"],
        }

    def attribution(
        self,
        *,
        group_by: str = "model",
        window: str = "24h",
        limit: int = 50,
        include_historical: bool = True,
        model: Optional[str] = None,
        provider: Optional[str] = None,
        session_id: Optional[str] = None,
        role: Optional[str] = None,
        task_id: Optional[str] = None,
        profile: Optional[str] = None,
        now: Optional[float] = None,
    ) -> dict[str, Any]:
        hist = self._historical_rows(include_historical=include_historical)
        return self.store.attribution(
            group_by=group_by,
            window=window,
            now=now,
            limit=limit,
            model=model,
            provider=provider,
            session_id=session_id,
            role=role,
            task_id=task_id,
            profile=profile,
            historical_rows=hist,
        )

    def performance(
        self,
        *,
        window: str = "24h",
        group_by: str = "model",
        include_historical: bool = False,
        now: Optional[float] = None,
    ) -> dict[str, Any]:
        hist = self._historical_rows(include_historical=include_historical)
        summary = self.store.summary(window=window, now=now, historical_rows=hist)
        grouped = self.store.attribution(group_by=group_by, window=window, now=now, limit=25, historical_rows=hist)
        recent_errors = self.store.recent_events(window=window, limit=25, errors_only=True, now=now)
        return {
            "window": window,
            "generated_at": summary["generated_at"],
            "performance": summary["performance"],
            "by_group": [
                {"key": item["key"], "group_by": group_by, "performance": item["performance"]}
                for item in grouped["items"]
            ],
            "recent_errors": recent_errors,
        }

    def vault_status(self) -> dict[str, Any]:
        return self.reader.read_vault_status()

    def bridges_health(self, *, probe: bool = True, probe_systemd: bool = True) -> dict[str, Any]:
        return {
            "bridges": self.reader.probe_loopback_bridges(probe=probe),
            "oracle_services": self.reader.read_oracle_services(probe_systemd=probe_systemd),
            "generated_at": time.time(),
        }

    def studio_state(
        self,
        *,
        board: Optional[str] = None,
        probe_bridges: bool = False,
        probe_systemd: bool = True,
    ) -> dict[str, Any]:
        state = self.reader.read_studio_state(
            board=board,
            probe_bridges=probe_bridges,
            probe_systemd=probe_systemd,
        )
        state["telemetry_health"] = self.health()
        return state

    def approvals(
        self,
        *,
        board: Optional[str] = None,
        status: str = "pending",
    ) -> dict[str, Any]:
        if status not in ("pending", "all"):
            raise ValueError(f"Invalid approval status {status!r}; expected 'pending' or 'all'")
        return self.reader.read_pending_approvals(board=board, status=status)

    def get_budgets(self, *, include_historical: bool = True, now: Optional[float] = None) -> dict[str, Any]:
        hist = self._historical_rows(include_historical=include_historical)
        return self.store.evaluate_budgets(now=now, historical_rows=hist, record_new=False)

    def update_budgets(
        self,
        *,
        soft_daily_usd: float = 0.0,
        hard_daily_usd: float = 0.0,
        soft_monthly_usd: float = 0.0,
        hard_monthly_usd: float = 0.0,
        include_historical: bool = True,
        now: Optional[float] = None,
    ) -> dict[str, Any]:
        thresholds = BudgetThresholds(
            soft_daily_usd=float(soft_daily_usd),
            hard_daily_usd=float(hard_daily_usd),
            soft_monthly_usd=float(soft_monthly_usd),
            hard_monthly_usd=float(hard_monthly_usd),
        )
        self.store.set_budgets(thresholds)
        hist = self._historical_rows(include_historical=include_historical)
        return self.store.evaluate_budgets(now=now, historical_rows=hist, record_new=True)

    def acknowledge_alert(self, alert_id: int) -> dict[str, Any]:
        ok = self.store.acknowledge_alert(alert_id)
        return {"ok": ok, "alert_id": int(alert_id)}

    def recent_events(self, *, window: str = "1h", limit: int = 100, errors_only: bool = False) -> dict[str, Any]:
        events = self.store.recent_events(window=window, limit=limit, errors_only=errors_only)
        return {"window": window, "count": len(events), "events": events}

    @staticmethod
    def format_sse(event: str, payload: dict[str, Any]) -> str:
        return f"event: {event}\ndata: {json.dumps(payload, ensure_ascii=False, separators=(',', ':'))}\n\n"


def bind_service(service: Optional[TelemetryService]) -> None:
    global _ACTIVE_SERVICE
    with _SERVICE_LOCK:
        _ACTIVE_SERVICE = service


def get_service() -> TelemetryService:
    global _ACTIVE_SERVICE
    with _SERVICE_LOCK:
        if _ACTIVE_SERVICE is None:
            _ACTIVE_SERVICE = TelemetryService()
        return _ACTIVE_SERVICE
