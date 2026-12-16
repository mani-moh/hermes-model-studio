"""Studio Telemetry plugin entry point (zero core overrides, host-isolation safe)."""
from __future__ import annotations

from pathlib import Path
import sys
from typing import Any

_ROOT = str(Path(__file__).resolve().parent)
if _ROOT not in sys.path:
    sys.path.insert(0, _ROOT)

from telemetry.service import TelemetryService, bind_service


def register(ctx: Any) -> None:
    """Register zero-core-override telemetry hooks, RPC methods, and clean unload handlers."""
    service = TelemetryService(ctx)
    bind_service(service)

    collector = service.collector
    ctx.register_hook("pre_api_request", collector.on_pre_api_request)
    ctx.register_hook("post_api_request", collector.on_post_api_request)
    ctx.register_hook("api_request_error", collector.on_api_request_error)
    ctx.register_hook("pre_auxiliary_call", collector.on_pre_auxiliary_call)
    ctx.register_hook("post_auxiliary_call", collector.on_post_auxiliary_call)
    ctx.register_hook("on_session_start", collector.on_session_start)
    ctx.register_hook("on_session_end", collector.on_session_end)

    def rpc_overview(params: dict[str, Any] | None = None, **kwargs: Any) -> dict[str, Any]:
        p = params or {}
        return service.overview(
            window=str(p.get("window") or "24h"),
            include_historical=bool(p.get("include_historical", True)),
        )

    def rpc_attribution(params: dict[str, Any] | None = None, **kwargs: Any) -> dict[str, Any]:
        p = params or {}
        return service.attribution(
            group_by=str(p.get("group_by") or "model"),
            window=str(p.get("window") or "24h"),
            limit=int(p.get("limit", 50)),
            include_historical=bool(p.get("include_historical", True)),
        )

    def rpc_studio_state(params: dict[str, Any] | None = None, **kwargs: Any) -> dict[str, Any]:
        p = params or {}
        return service.studio_state(
            board=p.get("board"),
            probe_bridges=bool(p.get("probe_bridges", False)),
        )

    if callable(getattr(ctx, "register_rpc", None)):
        ctx.register_rpc("overview", rpc_overview)
        ctx.register_rpc("attribution", rpc_attribution)
        ctx.register_rpc("studio_state", rpc_studio_state)

    def _unload() -> None:
        bind_service(None)
        service.close()

    if callable(getattr(ctx, "on_unload", None)):
        ctx.on_unload(_unload)
