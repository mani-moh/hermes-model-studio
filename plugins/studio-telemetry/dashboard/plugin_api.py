"""Studio Telemetry FastAPI REST & SSE router, mounted at /api/plugins/studio-telemetry/."""
from __future__ import annotations

import asyncio
from pathlib import Path
import queue
import sys
from typing import Any, Optional

from fastapi import APIRouter, HTTPException, Query, Request
from fastapi.responses import StreamingResponse
from pydantic import BaseModel, Field

_ROOT = str(Path(__file__).resolve().parents[1])
if _ROOT not in sys.path:
    sys.path.insert(0, _ROOT)

from telemetry.service import TelemetryService, get_service
from telemetry.store import VALID_GROUPS, VALID_WINDOWS

router = APIRouter()


class BudgetUpdatePayload(BaseModel):
    soft_daily_usd: float = Field(default=0.0, ge=0.0)
    hard_daily_usd: float = Field(default=0.0, ge=0.0)
    soft_monthly_usd: float = Field(default=0.0, ge=0.0)
    hard_monthly_usd: float = Field(default=0.0, ge=0.0)


def _validate_window(window: str) -> str:
    if window not in VALID_WINDOWS:
        raise HTTPException(status_code=400, detail=f"Invalid window {window!r}; expected one of {', '.join(VALID_WINDOWS)}")
    return window


def _validate_group(group_by: str) -> str:
    if group_by not in VALID_GROUPS:
        raise HTTPException(status_code=400, detail=f"Invalid group_by {group_by!r}; expected one of {', '.join(VALID_GROUPS)}")
    return group_by


@router.get("/health")
async def health() -> dict[str, Any]:
    return await asyncio.to_thread(lambda: get_service().health())


@router.get("/overview")
async def overview(
    window: str = Query("24h"),
    include_historical: bool = Query(True),
) -> dict[str, Any]:
    _validate_window(window)
    return await asyncio.to_thread(lambda: get_service().overview(window=window, include_historical=include_historical))


@router.get("/tokens")
async def tokens(
    window: str = Query("24h"),
    include_historical: bool = Query(True),
    bucket_seconds: Optional[int] = Query(None, ge=60, le=86400),
    model: Optional[str] = Query(None),
    provider: Optional[str] = Query(None),
    session_id: Optional[str] = Query(None),
    role: Optional[str] = Query(None),
    task_id: Optional[str] = Query(None),
    profile: Optional[str] = Query(None),
) -> dict[str, Any]:
    _validate_window(window)
    return await asyncio.to_thread(
        lambda: get_service().tokens(
            window=window,
            include_historical=include_historical,
            bucket_seconds=bucket_seconds,
            model=model,
            provider=provider,
            session_id=session_id,
            role=role,
            task_id=task_id,
            profile=profile,
        )
    )


@router.get("/costs")
async def costs(
    window: str = Query("24h"),
    include_historical: bool = Query(True),
) -> dict[str, Any]:
    _validate_window(window)
    return await asyncio.to_thread(lambda: get_service().costs(window=window, include_historical=include_historical))


@router.get("/attribution")
async def attribution(
    group_by: str = Query("model"),
    window: str = Query("24h"),
    limit: int = Query(50, ge=1, le=500),
    include_historical: bool = Query(True),
    model: Optional[str] = Query(None),
    provider: Optional[str] = Query(None),
    session_id: Optional[str] = Query(None),
    role: Optional[str] = Query(None),
    task_id: Optional[str] = Query(None),
    profile: Optional[str] = Query(None),
) -> dict[str, Any]:
    _validate_window(window)
    _validate_group(group_by)
    return await asyncio.to_thread(
        lambda: get_service().attribution(
            group_by=group_by,
            window=window,
            limit=limit,
            include_historical=include_historical,
            model=model,
            provider=provider,
            session_id=session_id,
            role=role,
            task_id=task_id,
            profile=profile,
        )
    )


@router.get("/performance")
async def performance(
    window: str = Query("24h"),
    group_by: str = Query("model"),
    include_historical: bool = Query(False),
) -> dict[str, Any]:
    _validate_window(window)
    _validate_group(group_by)
    return await asyncio.to_thread(
        lambda: get_service().performance(window=window, group_by=group_by, include_historical=include_historical)
    )


@router.get("/vault")
async def vault() -> dict[str, Any]:
    return await asyncio.to_thread(lambda: get_service().vault_status())


@router.get("/bridges")
async def bridges(
    probe: bool = Query(True),
    probe_systemd: bool = Query(True),
) -> dict[str, Any]:
    return await asyncio.to_thread(lambda: get_service().bridges_health(probe=probe, probe_systemd=probe_systemd))


@router.get("/studio-state")
async def studio_state(
    board: Optional[str] = Query(None),
    probe_bridges: bool = Query(False),
    probe_systemd: bool = Query(True),
) -> dict[str, Any]:
    return await asyncio.to_thread(
        lambda: get_service().studio_state(
            board=board,
            probe_bridges=probe_bridges,
            probe_systemd=probe_systemd,
        )
    )


@router.get("/approvals")
async def approvals(
    board: Optional[str] = Query(None),
    status: str = Query("pending"),
) -> dict[str, Any]:
    if status not in ("pending", "all"):
        raise HTTPException(status_code=400, detail=f"Invalid status {status!r}; expected 'pending' or 'all'")
    result = await asyncio.to_thread(lambda: get_service().approvals(board=board, status=status))
    return {
        **result,
        "decision_writes_supported": False,
        "decision_guidance": "Use the Kanban CLI; this endpoint is read-only.",
    }


@router.get("/budgets")
async def get_budgets(include_historical: bool = Query(True)) -> dict[str, Any]:
    return await asyncio.to_thread(lambda: get_service().get_budgets(include_historical=include_historical))


@router.put("/budgets")
async def put_budgets(payload: BudgetUpdatePayload, include_historical: bool = Query(True)) -> dict[str, Any]:
    try:
        return await asyncio.to_thread(
            lambda: get_service().update_budgets(
                soft_daily_usd=payload.soft_daily_usd,
                hard_daily_usd=payload.hard_daily_usd,
                soft_monthly_usd=payload.soft_monthly_usd,
                hard_monthly_usd=payload.hard_monthly_usd,
                include_historical=include_historical,
            )
        )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from None


@router.post("/alerts/{alert_id}/ack")
async def acknowledge_alert(alert_id: int) -> dict[str, Any]:
    res = await asyncio.to_thread(lambda: get_service().acknowledge_alert(alert_id))
    if not res["ok"]:
        raise HTTPException(status_code=404, detail=f"Alert {alert_id} not found")
    return res


@router.get("/events")
async def events(
    window: str = Query("1h"),
    limit: int = Query(100, ge=1, le=500),
    errors_only: bool = Query(False),
) -> dict[str, Any]:
    _validate_window(window)
    return await asyncio.to_thread(lambda: get_service().recent_events(window=window, limit=limit, errors_only=errors_only))


@router.get("/stream")
async def stream(
    request: Request,
    window: str = Query("24h"),
    interval: float = Query(2.0, ge=0.25, le=60.0),
    once: bool = Query(False),
) -> StreamingResponse:
    """Server-Sent Events live stream of telemetry events, budget alerts, and periodic snapshots."""
    _validate_window(window)
    service = get_service()

    async def event_generator():
        sub_q = service.collector.subscribe()
        try:
            initial = await asyncio.to_thread(lambda: service.overview(window=window))
            yield TelemetryService.format_sse("telemetry.snapshot", initial)
            if once:
                return
            loop = asyncio.get_running_loop()
            next_tick = loop.time() + interval
            while True:
                if await request.is_disconnected():
                    break
                remaining = max(0.05, next_tick - loop.time())
                try:
                    frame = await asyncio.to_thread(sub_q.get, True, min(remaining, 0.5))
                    yield TelemetryService.format_sse(frame["event"], frame["data"])
                except queue.Empty:
                    pass
                if loop.time() >= next_tick:
                    snap = await asyncio.to_thread(lambda: service.overview(window=window))
                    yield TelemetryService.format_sse("telemetry.snapshot", snap)
                    next_tick = loop.time() + interval
        finally:
            service.collector.unsubscribe(sub_q)

    return StreamingResponse(
        event_generator(),
        media_type="text/event-stream",
        headers={
            "Cache-Control": "no-cache",
            "Connection": "keep-alive",
            "X-Accel-Buffering": "no",
        },
    )
