"""Studio Command Center FastAPI REST proxy, mounted at /api/plugins/studio-command-center/.

Enables Hermes Desktop (Electron renderer running on file:// against a remote
gateway) to call allowlisted gateway and sibling-plugin REST endpoints through
@hermes/plugin-sdk's ``ctx.rest(...)`` without external HTTP clients or core
overrides.
"""
import asyncio
import json
from collections.abc import Mapping
from typing import Any
from urllib.parse import quote, unquote

from fastapi import APIRouter, HTTPException, Request
from starlette.responses import Response

router = APIRouter()

_PLUGIN_NAME = "studio-command-center"
_MAX_RESPONSE_BYTES = 32 * 1024 * 1024

_FORWARDED_REQUEST_HEADERS: frozenset[bytes] = frozenset({
    b"authorization",
    b"cookie",
    b"content-type",
    b"accept",
    b"host",
    b"x-hermes-session-token",
    b"origin",
    b"sec-fetch-site",
    b"x-forwarded-proto",
    b"x-forwarded-host",
    b"x-forwarded-prefix",
    b"x-forwarded-for",
})

_HOP_BY_HOP_RESPONSE_HEADERS: frozenset[bytes] = frozenset({
    b"connection",
    b"keep-alive",
    b"proxy-authenticate",
    b"proxy-authorization",
    b"te",
    b"trailer",
    b"transfer-encoding",
    b"upgrade",
    b"content-length",
    b"content-type",
})

_BODY_METHODS: frozenset[str] = frozenset({"POST", "PUT", "PATCH"})


def _has_traversal_markers(value: str) -> bool:
    if "\x00" in value or "\r" in value or "\n" in value or "\\" in value:
        return True
    segments = value.split("/")
    return any(segment == ".." for segment in segments)


def sanitize_subpath(
    subpath: str,
    *,
    reject_stream: bool = False,
    raw_path: bytes | None = None,
) -> str:
    """Validate a proxied subpath against traversal and disallowed endpoints."""
    if raw_path:
        raw_text = raw_path.decode("latin-1", errors="replace")
        raw_lower = raw_text.lower()
        if (
            "%2e%2e" in raw_lower
            or "%5c" in raw_lower
            or "%00" in raw_lower
            or "%0d" in raw_lower
            or "%0a" in raw_lower
            or _has_traversal_markers(raw_text)
        ):
            raise HTTPException(status_code=400, detail="Invalid proxy path")

    once_decoded = unquote(subpath)
    twice_decoded = unquote(once_decoded)
    for candidate in (subpath, once_decoded, twice_decoded):
        if _has_traversal_markers(candidate):
            raise HTTPException(status_code=400, detail="Invalid proxy path")

    cleaned = subpath.lstrip("/")
    segments = [seg for seg in cleaned.split("/") if seg]
    if not segments:
        raise HTTPException(status_code=400, detail="Proxy subpath is required")

    if reject_stream and segments[0].lower() == "stream":
        raise HTTPException(
            status_code=400,
            detail="SSE stream endpoints are not supported via REST proxy; use polling endpoints instead.",
        )

    return cleaned


def build_asgi_scope(
    request_scope: Mapping[str, Any],
    target_path: str,
    *,
    method: str | None = None,
    body_length: int = 0,
) -> dict[str, Any]:
    """Build a clean in-process ASGI 3.0 HTTP scope targeting ``target_path``."""
    resolved_method = (method or str(request_scope.get("method", "GET"))).upper()
    raw_headers = request_scope.get("headers") or ()
    forwarded_headers: list[tuple[bytes, bytes]] = []
    for raw_name, raw_value in raw_headers:
        name_bytes = raw_name.lower() if isinstance(raw_name, bytes) else str(raw_name).lower().encode("latin-1")
        if name_bytes in _FORWARDED_REQUEST_HEADERS:
            val_bytes = raw_value if isinstance(raw_value, bytes) else str(raw_value).encode("latin-1")
            forwarded_headers.append((name_bytes, val_bytes))

    if body_length > 0 or resolved_method in _BODY_METHODS:
        forwarded_headers.append((b"content-length", str(body_length).encode("ascii")))

    query_string = request_scope.get("query_string", b"")
    if isinstance(query_string, str):
        query_string = query_string.encode("latin-1")

    asgi_info = request_scope.get("asgi")
    asgi_dict = dict(asgi_info) if isinstance(asgi_info, Mapping) else {"version": "3.0", "spec_version": "2.3"}

    return {
        "type": "http",
        "asgi": asgi_dict,
        "http_version": str(request_scope.get("http_version", "1.1")),
        "method": resolved_method,
        "scheme": str(request_scope.get("scheme", "http")),
        "path": target_path,
        "raw_path": quote(target_path, safe="/:@!$&'()*+,;=-._~").encode("ascii"),
        "query_string": bytes(query_string),
        "root_path": "",
        "headers": forwarded_headers,
        "client": request_scope.get("client"),
        "server": request_scope.get("server"),
        "state": {},
    }


async def dispatch_asgi(
    app: Any,
    scope: dict[str, Any],
    body: bytes = b"",
) -> tuple[int, list[tuple[bytes, bytes]], bytes]:
    """Invoke an ASGI 3.0 HTTP application in-process and capture the buffered response."""
    body_sent = False
    response_complete = asyncio.Event()
    response_started = False
    status_code = 502
    response_headers: list[tuple[bytes, bytes]] = []
    body_chunks: list[bytes] = []
    total_bytes = 0

    async def receive() -> dict[str, Any]:
        nonlocal body_sent
        if not body_sent:
            body_sent = True
            return {"type": "http.request", "body": body, "more_body": False}
        await response_complete.wait()
        return {"type": "http.disconnect"}

    async def send(message: dict[str, Any]) -> None:
        nonlocal response_started, status_code, response_headers, total_bytes
        msg_type = message.get("type")
        if msg_type == "http.response.start":
            response_started = True
            status_code = int(message.get("status", 200))
            raw_hdrs = message.get("headers") or ()
            response_headers = [
                (
                    k.lower() if isinstance(k, bytes) else str(k).lower().encode("latin-1"),
                    v if isinstance(v, bytes) else str(v).encode("latin-1"),
                )
                for k, v in raw_hdrs
            ]
        elif msg_type == "http.response.body":
            chunk = bytes(message.get("body") or b"")
            if chunk:
                total_bytes += len(chunk)
                if total_bytes > _MAX_RESPONSE_BYTES:
                    response_complete.set()
                    raise HTTPException(status_code=502, detail="Proxied response exceeds size limit")
                body_chunks.append(chunk)
            if not message.get("more_body", False):
                response_complete.set()

    try:
        await app(scope, receive, send)
    finally:
        response_complete.set()

    if not response_started:
        payload = json.dumps({"detail": "Downstream ASGI handler returned no response"}).encode("utf-8")
        return 502, [(b"content-type", b"application/json")], payload

    return status_code, response_headers, b"".join(body_chunks)


async def forward_asgi(request: Request, target_path: str) -> Response:
    """Forward ``request`` in-process via ``request.app`` to ``target_path``."""
    body = await request.body()
    sub_scope = build_asgi_scope(
        request.scope,
        target_path,
        method=request.method,
        body_length=len(body),
    )
    status_code, downstream_headers, payload = await dispatch_asgi(request.app, sub_scope, body)

    media_type: str | None = None
    extra_headers: list[tuple[bytes, bytes]] = []
    for name, value in downstream_headers:
        if name == b"content-type":
            media_type = value.decode("latin-1")
        elif name not in _HOP_BY_HOP_RESPONSE_HEADERS:
            extra_headers.append((name, value))

    response = Response(content=payload, status_code=status_code, media_type=media_type)
    if extra_headers:
        response.raw_headers.extend(extra_headers)
    return response


@router.get("/health")
async def health() -> dict[str, Any]:
    return {"ok": True, "plugin": _PLUGIN_NAME}


@router.api_route(
    "/proxy/telemetry/{subpath:path}",
    methods=["GET", "POST", "PUT", "PATCH", "DELETE"],
)
async def proxy_telemetry(subpath: str, request: Request) -> Response:
    cleaned = sanitize_subpath(
        subpath,
        reject_stream=True,
        raw_path=request.scope.get("raw_path"),
    )
    return await forward_asgi(request, f"/api/plugins/studio-telemetry/{cleaned}")


@router.api_route(
    "/proxy/kanban/{subpath:path}",
    methods=["GET", "POST", "PUT", "PATCH", "DELETE"],
)
async def proxy_kanban(subpath: str, request: Request) -> Response:
    cleaned = sanitize_subpath(
        subpath,
        reject_stream=False,
        raw_path=request.scope.get("raw_path"),
    )
    return await forward_asgi(request, f"/api/plugins/kanban/{cleaned}")


@router.post("/proxy/model-studio/rpc")
async def proxy_model_studio_rpc(request: Request) -> Response:
    return await forward_asgi(request, "/api/plugins/model-studio/rpc")


@router.get("/proxy/analytics/usage")
async def proxy_analytics_usage(request: Request) -> Response:
    return await forward_asgi(request, "/api/analytics/usage")


@router.get("/proxy/logs")
async def proxy_logs(request: Request) -> Response:
    return await forward_asgi(request, "/api/logs")


@router.api_route("/proxy/plugins/rescan", methods=["GET", "POST"])
async def proxy_plugins_rescan(request: Request) -> Response:
    return await forward_asgi(request, "/api/dashboard/plugins/rescan")
