"""Mounted by Hermes at /api/plugins/model-studio under its existing auth/profile gate."""
import sys
from pathlib import Path

from fastapi import APIRouter, HTTPException, Request

_ROOT = str(Path(__file__).resolve().parents[1])
if _ROOT not in sys.path:
    sys.path.insert(0, _ROOT)
from studio.entry import call_params, cancel_params, get_service

router = APIRouter()
_DEFAULT_GET_SERVICE = get_service
_DEFAULT_CALL_PARAMS = call_params
_DEFAULT_CANCEL_PARAMS = cancel_params


def _live(name, default):
    """Resolve a ``studio.entry`` callable at call time so a plugin reload is honored.

    This router module stays mounted from startup while a reload re-imports the
    ``studio`` package, so the module-level binding can be stale. A module-level
    override (tests patch ``api.get_service``) still wins.
    """
    current = globals()[name]
    if current is not default:
        return current
    from studio import entry as studio_entry

    return getattr(studio_entry, name, current)


async def _body(request):
    from studio.storage import MAX_STATE_BYTES, parse_json

    chunks, size = [], 0
    async for chunk in request.stream():
        size += len(chunk)
        if size > MAX_STATE_BYTES:
            raise HTTPException(413, detail="Model Studio request exceeds the size limit.")
        chunks.append(chunk)
    try:
        value = parse_json(b"".join(chunks))
    except (ValueError, UnicodeError, RecursionError):
        raise HTTPException(400, detail="Invalid Model Studio request.") from None
    if not isinstance(value, dict):
        raise HTTPException(400, detail="Invalid Model Studio request.")
    return value


@router.post("/rpc")
async def rpc(request: Request):
    import asyncio

    body = await _body(request)
    if set(body) - {"method", "input", "session_id", "request_id", "workspace", "verification"}:
        raise HTTPException(400, detail="Invalid Model Studio request.")
    call = _live("call_params", _DEFAULT_CALL_PARAMS)
    service = _live("get_service", _DEFAULT_GET_SERVICE)()
    return await asyncio.to_thread(lambda: call(service, body))


@router.post("/cancel")
async def cancel(request: Request):
    import asyncio

    body = await _body(request)
    cancel_fn = _live("cancel_params", _DEFAULT_CANCEL_PARAMS)
    service = _live("get_service", _DEFAULT_GET_SERVICE)()
    return await asyncio.to_thread(lambda: cancel_fn(service, body))
