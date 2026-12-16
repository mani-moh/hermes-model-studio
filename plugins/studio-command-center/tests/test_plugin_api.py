"""Unit tests for studio-command-center __init__.py and dashboard/plugin_api.py ASGI proxy.

Runs cleanly with standalone ``python3 -m unittest`` (no httpx dependency;
FastAPI/Starlette router integration tests execute whenever fastapi is installed
and skip gracefully on bare stdlib-only Python while pure static/entry-point
tests still run).
"""
import ast
import asyncio
import importlib.util
import json
from pathlib import Path
from typing import Any
import unittest

PLUGIN_ROOT = Path(__file__).resolve().parents[1]
INIT_PATH = PLUGIN_ROOT / "__init__.py"
PLUGIN_API_PATH = PLUGIN_ROOT / "dashboard" / "plugin_api.py"

HAS_FASTAPI = (
    importlib.util.find_spec("fastapi") is not None
    and importlib.util.find_spec("starlette") is not None
)


def _load_module(name: str, path: Path) -> Any:
    spec = importlib.util.spec_from_file_location(name, path)
    assert spec is not None and spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


async def _asgi_call(
    app: Any,
    method: str,
    path: str,
    *,
    query_string: bytes = b"",
    headers: list[tuple[bytes, bytes]] | None = None,
    body: bytes = b"",
    raw_path: bytes | None = None,
) -> tuple[int, dict[str, str], bytes]:
    """Invoke an ASGI 3.0 app directly with stdlib asyncio (no httpx required)."""
    hdrs: list[tuple[bytes, bytes]] = list(headers or [])
    if not any(k.lower() == b"host" for k, _ in hdrs):
        hdrs.append((b"host", b"hermes.mqj.cc.cd"))
    if body and not any(k.lower() == b"content-length" for k, _ in hdrs):
        hdrs.append((b"content-length", str(len(body)).encode("ascii")))

    scope: dict[str, Any] = {
        "type": "http",
        "asgi": {"version": "3.0", "spec_version": "2.3"},
        "http_version": "1.1",
        "method": method.upper(),
        "scheme": "https",
        "path": path,
        "raw_path": raw_path if raw_path is not None else path.encode("utf-8"),
        "query_string": query_string,
        "root_path": "",
        "headers": hdrs,
        "client": ("127.0.0.1", 54321),
        "server": ("hermes.mqj.cc.cd", 443),
    }

    sent_body = False
    done = asyncio.Event()
    status_code = 500
    resp_headers: dict[str, str] = {}
    chunks: list[bytes] = []

    async def receive() -> dict[str, Any]:
        nonlocal sent_body
        if not sent_body:
            sent_body = True
            return {"type": "http.request", "body": body, "more_body": False}
        await done.wait()
        return {"type": "http.disconnect"}

    async def send(message: dict[str, Any]) -> None:
        nonlocal status_code
        msg_type = message.get("type")
        if msg_type == "http.response.start":
            status_code = int(message["status"])
            for k, v in message.get("headers", ()):
                resp_headers[k.decode("latin-1").lower()] = v.decode("latin-1")
        elif msg_type == "http.response.body":
            chunk = bytes(message.get("body") or b"")
            if chunk:
                chunks.append(chunk)
            if not message.get("more_body", False):
                done.set()

    try:
        await app(scope, receive, send)
    finally:
        done.set()

    return status_code, resp_headers, b"".join(chunks)


class TestPluginEntryAndIsolation(unittest.TestCase):
    """Pure-stdlib checks that always run even without fastapi installed."""

    def test_register_is_noop_and_zero_core_override(self) -> None:
        mod = _load_module("test_scc_init", INIT_PATH)

        class StrictCtx:
            def __getattr__(self, name: str) -> Any:
                raise AssertionError(f"Unexpected ctx.{name} access in register(ctx)")

        result = mod.register(StrictCtx())
        self.assertIsNone(result)

    def test_static_hygiene_no_external_http_clients_private_imports_or_streaming(self) -> None:
        forbidden_roots = {
            "httpx",
            "requests",
            "aiohttp",
            "urllib3",
            "hermes_cli",
            "agent",
            "gateway",
            "tools",
            "run_agent",
            "hermes_state",
            "hermes_constants",
        }
        streaming_markers = ("StreamingResponse", "EventSourceResponse", ".websocket(", "WebSocket")

        for file_path in (INIT_PATH, PLUGIN_API_PATH):
            source = file_path.read_text(encoding="utf-8")
            for marker in streaming_markers:
                self.assertNotIn(marker, source, f"Found disallowed streaming marker {marker!r} in {file_path}")
            tree = ast.parse(source, filename=str(file_path))
            for node in ast.walk(tree):
                if isinstance(node, ast.Import):
                    for alias in node.names:
                        root = alias.name.split(".")[0]
                        self.assertNotIn(root, forbidden_roots, f"Forbidden import {alias.name!r} in {file_path}")
                elif isinstance(node, ast.ImportFrom) and node.level == 0 and node.module:
                    root = node.module.split(".")[0]
                    self.assertNotIn(root, forbidden_roots, f"Forbidden import {node.module!r} in {file_path}")


@unittest.skipUnless(HAS_FASTAPI, "fastapi/starlette not installed in this Python interpreter")
class TestStudioCommandCenterProxyApi(unittest.TestCase):
    def setUp(self) -> None:
        self.mod = _load_module("test_scc_plugin_api", PLUGIN_API_PATH)
        self.downstream_hits: list[dict[str, Any]] = []
        self.app = self._build_stub_app()

    def _build_stub_app(self) -> Any:
        from fastapi import FastAPI, Request
        from fastapi.responses import JSONResponse, PlainTextResponse, Response

        app = FastAPI()
        hits = self.downstream_hits

        @app.middleware("http")
        async def simulate_gateway_middleware(request: Request, call_next: Any) -> Any:
            # Mirrors Hermes host_header_middleware + response header propagation
            if request.headers.get("host", "") != "hermes.mqj.cc.cd":
                return JSONResponse({"detail": "Invalid Host header"}, status_code=400)
            response = await call_next(request)
            response.headers["x-middleware-seen"] = "1"
            return response

        async def echo_handler(request: Request, route_label: str) -> Response:
            raw_body = await request.body()
            parsed_body: Any = None
            if raw_body:
                try:
                    parsed_body = json.loads(raw_body.decode("utf-8"))
                except ValueError:
                    parsed_body = raw_body.decode("utf-8", errors="replace")
            record = {
                "route": route_label,
                "method": request.method,
                "path": request.url.path,
                "query": request.url.query,
                "headers": {k.lower(): v for k, v in request.headers.items()},
                "body": parsed_body,
                "raw_body": raw_body.decode("utf-8", errors="replace"),
            }
            hits.append(record)

            requested_status = int(request.query_params.get("force_status", "200"))
            if requested_status == 204:
                return Response(status_code=204)
            if request.query_params.get("format") == "text":
                return PlainTextResponse(
                    f"line1:{record['path']}:{record['query']}\nline2",
                    status_code=requested_status,
                    headers={"x-downstream-tag": route_label},
                )
            return JSONResponse(
                record,
                status_code=requested_status,
                headers={"x-downstream-tag": route_label},
            )

        @app.api_route(
            "/api/plugins/studio-telemetry/{subpath:path}",
            methods=["GET", "POST", "PUT", "PATCH", "DELETE"],
        )
        async def stub_telemetry(subpath: str, request: Request) -> Response:
            _ = subpath
            return await echo_handler(request, "telemetry")

        @app.api_route(
            "/api/plugins/kanban/{subpath:path}",
            methods=["GET", "POST", "PUT", "PATCH", "DELETE"],
        )
        async def stub_kanban(subpath: str, request: Request) -> Response:
            _ = subpath
            return await echo_handler(request, "kanban")

        @app.post("/api/plugins/model-studio/rpc")
        async def stub_model_studio_rpc(request: Request) -> Response:
            return await echo_handler(request, "model-studio-rpc")

        @app.get("/api/analytics/usage")
        async def stub_analytics_usage(request: Request) -> Response:
            return await echo_handler(request, "analytics-usage")

        @app.get("/api/logs")
        async def stub_logs(request: Request) -> Response:
            return await echo_handler(request, "logs")

        @app.api_route("/api/dashboard/plugins/rescan", methods=["GET", "POST"])
        async def stub_rescan(request: Request) -> Response:
            return await echo_handler(request, "plugins-rescan")

        app.include_router(self.mod.router, prefix="/api/plugins/studio-command-center")
        return app

    def _call(
        self,
        method: str,
        path: str,
        *,
        query_string: bytes = b"",
        headers: list[tuple[bytes, bytes]] | None = None,
        body: bytes = b"",
        raw_path: bytes | None = None,
    ) -> tuple[int, dict[str, str], bytes]:
        return asyncio.run(
            _asgi_call(
                self.app,
                method,
                path,
                query_string=query_string,
                headers=headers,
                body=body,
                raw_path=raw_path,
            )
        )

    def test_health_endpoint(self) -> None:
        status, headers, raw = self._call("GET", "/api/plugins/studio-command-center/health")
        self.assertEqual(status, 200)
        self.assertIn("application/json", headers.get("content-type", ""))
        self.assertEqual(json.loads(raw), {"ok": True, "plugin": "studio-command-center"})

    def test_proxy_telemetry_forwards_methods_query_body_headers_and_status(self) -> None:
        req_headers = [
            (b"authorization", b"Bearer remote-token-123"),
            (b"cookie", b"hermes_session=abc123"),
            (b"accept", b"application/json"),
            (b"content-type", b"application/json"),
            (b"x-untrusted-header", b"must-not-forward"),
        ]

        # GET with query string & auth headers
        status, headers, raw = self._call(
            "GET",
            "/api/plugins/studio-command-center/proxy/telemetry/overview",
            query_string=b"window=24h&include_historical=true",
            headers=req_headers,
        )
        self.assertEqual(status, 200)
        self.assertEqual(headers.get("x-downstream-tag"), "telemetry")
        self.assertEqual(headers.get("x-middleware-seen"), "1")
        data = json.loads(raw)
        self.assertEqual(data["path"], "/api/plugins/studio-telemetry/overview")
        self.assertEqual(data["query"], "window=24h&include_historical=true")
        self.assertEqual(data["method"], "GET")
        self.assertEqual(data["headers"]["authorization"], "Bearer remote-token-123")
        self.assertEqual(data["headers"]["cookie"], "hermes_session=abc123")
        self.assertEqual(data["headers"]["accept"], "application/json")
        self.assertEqual(data["headers"]["content-type"], "application/json")
        self.assertNotIn("x-untrusted-header", data["headers"])

        # POST / PUT / PATCH / DELETE with JSON payload
        for method in ("POST", "PUT", "PATCH", "DELETE"):
            payload = json.dumps({"method": method, "soft_daily_usd": 12.5}).encode("utf-8")
            st, _hdrs, resp_raw = self._call(
                method,
                "/api/plugins/studio-command-center/proxy/telemetry/budgets",
                headers=req_headers,
                body=payload,
            )
            self.assertEqual(st, 200)
            parsed = json.loads(resp_raw)
            self.assertEqual(parsed["method"], method)
            self.assertEqual(parsed["path"], "/api/plugins/studio-telemetry/budgets")
            self.assertEqual(parsed["body"], {"method": method, "soft_daily_usd": 12.5})

        # Exact downstream non-200 status, custom media type, and 204 No Content
        st_err, hdrs_err, raw_err = self._call(
            "GET",
            "/api/plugins/studio-command-center/proxy/telemetry/missing",
            query_string=b"force_status=503&format=text",
        )
        self.assertEqual(st_err, 503)
        self.assertIn("text/plain", hdrs_err.get("content-type", ""))
        self.assertIn(b"/api/plugins/studio-telemetry/missing", raw_err)

        st_204, _hdrs_204, raw_204 = self._call(
            "DELETE",
            "/api/plugins/studio-command-center/proxy/telemetry/budgets/override",
            query_string=b"force_status=204",
        )
        self.assertEqual(st_204, 204)
        self.assertEqual(raw_204, b"")

    def test_proxy_telemetry_rejects_stream_sse(self) -> None:
        for path, qs in (
            ("/api/plugins/studio-command-center/proxy/telemetry/stream", b"window=24h"),
            ("/api/plugins/studio-command-center/proxy/telemetry/stream/", b""),
            ("/api/plugins/studio-command-center/proxy/telemetry/STREAM", b""),
            ("/api/plugins/studio-command-center/proxy/telemetry/stream/events", b""),
        ):
            status, _headers, raw = self._call("GET", path, query_string=qs)
            self.assertEqual(status, 400, f"Expected 400 for {path}, got {status}: {raw!r}")
        self.assertEqual(self.downstream_hits, [])

    def test_proxy_kanban_forwards_all_methods_and_subpaths(self) -> None:
        auth_hdrs = [
            (b"authorization", b"Bearer kb-token"),
            (b"content-type", b"application/json"),
        ]
        for method, subpath, body in (
            ("GET", "board", b""),
            ("POST", "tasks", json.dumps({"title": "Ship proxy", "assignee": "studio-systems"}).encode()),
            ("PATCH", "tasks/t_123", json.dumps({"status": "done"}).encode()),
            ("PUT", "tasks/t_123/meta", json.dumps({"priority": 99}).encode()),
            ("DELETE", "tasks/t_123", b""),
        ):
            status, headers, raw = self._call(
                method,
                f"/api/plugins/studio-command-center/proxy/kanban/{subpath}",
                query_string=b"board=hermes-model-studio",
                headers=auth_hdrs,
                body=body,
            )
            self.assertEqual(status, 200)
            self.assertEqual(headers.get("x-downstream-tag"), "kanban")
            data = json.loads(raw)
            self.assertEqual(data["method"], method)
            self.assertEqual(data["path"], f"/api/plugins/kanban/{subpath}")
            self.assertEqual(data["query"], "board=hermes-model-studio")
            self.assertEqual(data["headers"]["authorization"], "Bearer kb-token")
            if body:
                self.assertEqual(data["body"], json.loads(body))

    def test_proxy_model_studio_rpc(self) -> None:
        payload = json.dumps({"method": "bridgeHealth", "input": {}}).encode("utf-8")
        status, headers, raw = self._call(
            "POST",
            "/api/plugins/studio-command-center/proxy/model-studio/rpc",
            headers=[
                (b"authorization", b"Bearer ms-token"),
                (b"cookie", b"sid=ms"),
                (b"content-type", b"application/json"),
            ],
            body=payload,
        )
        self.assertEqual(status, 200)
        self.assertEqual(headers.get("x-downstream-tag"), "model-studio-rpc")
        data = json.loads(raw)
        self.assertEqual(data["path"], "/api/plugins/model-studio/rpc")
        self.assertEqual(data["method"], "POST")
        self.assertEqual(data["body"], {"method": "bridgeHealth", "input": {}})
        self.assertEqual(data["headers"]["authorization"], "Bearer ms-token")
        self.assertEqual(data["headers"]["cookie"], "sid=ms")

        # GET is not allowed on RPC endpoint
        status_get, _hdrs, _raw = self._call("GET", "/api/plugins/studio-command-center/proxy/model-studio/rpc")
        self.assertEqual(status_get, 405)

    def test_proxy_analytics_usage(self) -> None:
        status, headers, raw = self._call(
            "GET",
            "/api/plugins/studio-command-center/proxy/analytics/usage",
            query_string=b"days=30&profile=default",
            headers=[(b"cookie", b"session=analytics"), (b"accept", b"application/json")],
        )
        self.assertEqual(status, 200)
        self.assertEqual(headers.get("x-downstream-tag"), "analytics-usage")
        data = json.loads(raw)
        self.assertEqual(data["path"], "/api/analytics/usage")
        self.assertEqual(data["query"], "days=30&profile=default")
        self.assertEqual(data["headers"]["cookie"], "session=analytics")

    def test_proxy_logs_preserves_query_and_text_media_type(self) -> None:
        status, headers, raw = self._call(
            "GET",
            "/api/plugins/studio-command-center/proxy/logs",
            query_string=b"lines=120&format=text",
            headers=[(b"authorization", b"Bearer log-token")],
        )
        self.assertEqual(status, 200)
        self.assertEqual(headers.get("x-downstream-tag"), "logs")
        self.assertIn("text/plain", headers.get("content-type", ""))
        self.assertEqual(raw.decode("utf-8"), "line1:/api/logs:lines=120&format=text\nline2")

    def test_proxy_plugins_rescan_get_and_post(self) -> None:
        st_get, hdrs_get, raw_get = self._call(
            "GET",
            "/api/plugins/studio-command-center/proxy/plugins/rescan",
            query_string=b"profile=studio-systems",
            headers=[(b"authorization", b"Bearer rescan-tok")],
        )
        self.assertEqual(st_get, 200)
        self.assertEqual(hdrs_get.get("x-downstream-tag"), "plugins-rescan")
        data_get = json.loads(raw_get)
        self.assertEqual(data_get["path"], "/api/dashboard/plugins/rescan")
        self.assertEqual(data_get["method"], "GET")
        self.assertEqual(data_get["query"], "profile=studio-systems")

        st_post, hdrs_post, raw_post = self._call(
            "POST",
            "/api/plugins/studio-command-center/proxy/plugins/rescan",
            headers=[(b"content-type", b"application/json")],
            body=b'{"force":true}',
        )
        self.assertEqual(st_post, 200)
        self.assertEqual(hdrs_post.get("x-downstream-tag"), "plugins-rescan")
        data_post = json.loads(raw_post)
        self.assertEqual(data_post["path"], "/api/dashboard/plugins/rescan")
        self.assertEqual(data_post["method"], "POST")
        self.assertEqual(data_post["body"], {"force": True})

    def test_path_traversal_and_empty_subpath_rejected_with_400(self) -> None:
        bad_cases = [
            ("/api/plugins/studio-command-center/proxy/telemetry/..\x00", None),
            ("/api/plugins/studio-command-center/proxy/telemetry/.." , None),
            ("/api/plugins/studio-command-center/proxy/telemetry/../kanban/board", None),
            ("/api/plugins/studio-command-center/proxy/telemetry/overview/../../logs", None),
            ("/api/plugins/studio-command-center/proxy/telemetry/%2e%2e/logs", b"/api/plugins/studio-command-center/proxy/telemetry/%2e%2e/logs"),
            ("/api/plugins/studio-command-center/proxy/telemetry/%252e%252e/logs", b"/api/plugins/studio-command-center/proxy/telemetry/%252e%252e/logs"),
            ("/api/plugins/studio-command-center/proxy/telemetry/foo\\bar", None),
            ("/api/plugins/studio-command-center/proxy/telemetry/", None),
            ("/api/plugins/studio-command-center/proxy/kanban/.." , None),
            ("/api/plugins/studio-command-center/proxy/kanban/../studio-telemetry/health", None),
            ("/api/plugins/studio-command-center/proxy/kanban/tasks/../../secrets", None),
            ("/api/plugins/studio-command-center/proxy/kanban/%2E%2E/secrets", b"/api/plugins/studio-command-center/proxy/kanban/%2E%2E/secrets"),
            ("/api/plugins/studio-command-center/proxy/kanban/", None),
        ]
        for path, raw_path in bad_cases:
            status, _headers, raw = self._call("GET", path, raw_path=raw_path)
            self.assertEqual(status, 400, f"Expected 400 for {path!r}, got {status}: {raw!r}")
        self.assertEqual(self.downstream_hits, [])

    def test_unlisted_proxy_prefix_returns_404(self) -> None:
        status, _headers, _raw = self._call("GET", "/api/plugins/studio-command-center/proxy/secrets/keys")
        self.assertEqual(status, 404)
        self.assertEqual(self.downstream_hits, [])

    def test_dispatch_asgi_returns_502_when_downstream_emits_nothing(self) -> None:
        async def empty_app(scope: Any, receive: Any, send: Any) -> None:
            _ = (scope, receive, send)

        scope = self.mod.build_asgi_scope({"method": "GET", "headers": []}, "/api/logs")
        status, headers, payload = asyncio.run(self.mod.dispatch_asgi(empty_app, scope, b""))
        self.assertEqual(status, 502)
        self.assertIn((b"content-type", b"application/json"), headers)
        self.assertIn("detail", json.loads(payload))


if __name__ == "__main__":
    unittest.main()
