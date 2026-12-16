import importlib.util
import sys
import tempfile
import types
import unittest
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1] / "plugins" / "hermes-model-studio"
sys.path.insert(0, str(ROOT))


class PluginTests(unittest.TestCase):
    def test_plugin_host_process_registers_llm_request_middleware_safely(self):
        spec = importlib.util.spec_from_file_location("isolated_studio_plugin", ROOT / "__init__.py")
        plugin = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(plugin)
        middleware, unloads = {}, []
        ctx = types.SimpleNamespace(
            register_rpc=lambda name, fn: None,
            register_middleware=lambda kind, fn: middleware.update({kind: fn}) or types.SimpleNamespace(dispose=lambda: middleware.pop(kind, None)),
            on_unload=unloads.append,
            register_tool=lambda **kwargs: None,
            register_command=lambda *args, **kwargs: None,
            register_skill=lambda name, path: None,
            get_config=lambda key, default=None: default,
        )
        service = types.SimpleNamespace(
            host=types.SimpleNamespace(home=lambda: ROOT),
            call=lambda *args, **kwargs: {"ok": True},
            cancel=lambda *args, **kwargs: {"ok": True},
            close=lambda: None,
        )
        with patch.dict("os.environ", {"HERMES_PLUGIN_HOST_PROCESS": "1"}), patch.object(plugin, "StudioService", return_value=service):
            plugin.register(ctx)
        self.assertIn("llm_request", middleware)
        for callback in reversed(unloads):
            callback()
        self.assertNotIn("llm_request", middleware)

    def test_native_handler_uses_authorized_host_session_and_unload_disposes(self):
        spec = importlib.util.spec_from_file_location("test_model_studio_plugin", ROOT / "__init__.py")
        plugin = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(plugin)
        handlers, unloads, tools, skills, middleware = {}, [], {}, {}, {}
        ctx = types.SimpleNamespace(
            register_rpc=lambda name, fn: handlers.update({name: fn}),
            register_middleware=lambda kind, fn: middleware.update({kind: fn}),
            on_unload=unloads.append,
            register_tool=lambda **kwargs: tools.update({kwargs["name"]: kwargs}),
            register_command=lambda *args, **kwargs: None,
            register_skill=lambda name, path: skills.update({name: path}),
            get_config=lambda key, default=None: default,
        )
        calls = []
        service = types.SimpleNamespace(host=types.SimpleNamespace(home=lambda: ROOT), call=lambda method, input, session_id=None, **kwargs: calls.append((method, session_id)) or {"ok": True}, cancel=lambda request_id, session_id=None: {"ok": True, "cancelled": True}, close=lambda: calls.append("closed"))
        with patch.object(plugin, "StudioService", return_value=service), patch.object(plugin, "register_routing", return_value=lambda: calls.append("routing restored")):
            plugin.register(ctx)
        self.assertFalse(handlers["call"]({"method": "settingsGet", "input": {}, "session_id": "other"}, session_id="authorized")["ok"])
        self.assertTrue(handlers["call"]({"method": "settingsGet", "input": {}, "session_id": "authorized"}, session_id="authorized")["ok"])
        self.assertEqual(calls, [("settingsGet", "authorized")])
        self.assertIn("refresh-models", tools)
        self.assertIn("add-provider", tools)
        self.assertEqual(skills.get("opencode-local"), ROOT / "skills" / "opencode-local" / "SKILL.md")
        for callback in reversed(unloads):
            callback()
        self.assertIn("closed", calls)
        self.assertIn("routing restored", calls)

    def test_mounted_http_routes_return_plain_rpc_result(self):
        from fastapi import FastAPI
        from fastapi.testclient import TestClient
        spec = importlib.util.spec_from_file_location("test_model_studio_api", ROOT / "dashboard" / "plugin_api.py")
        api = importlib.util.module_from_spec(spec)
        sys.modules[spec.name] = api
        self.addCleanup(sys.modules.pop, spec.name, None)
        spec.loader.exec_module(api)
        service = types.SimpleNamespace(call=lambda method, input, session_id=None, **kwargs: {"favorites": ["kept"]}, cancel=lambda request_id, session_id=None: {"ok": True, "cancelled": True})
        app = FastAPI()
        app.include_router(api.router, prefix="/api/plugins/model-studio")
        with patch.object(api, "get_service", return_value=service), TestClient(app) as client:
            response = client.post("/api/plugins/model-studio/rpc", json={"method": "preferencesGet", "input": {}, "session_id": "owned"})
            self.assertEqual(response.json(), {"favorites": ["kept"]})
            self.assertEqual(client.post("/api/plugins/model-studio/cancel", json={"request_id": "r1"}).json(), {"ok": True, "cancelled": True})
            self.assertEqual(client.post("/api/plugins/model-studio/rpc", json={"method": "preferencesGet", "input": {}, "profile": "untrusted"}).status_code, 400)

    def test_http_probe_binding_reaches_service_validation_before_generation(self):
        from fastapi import FastAPI
        from fastapi.testclient import TestClient
        from studio.host import HermesHost
        from studio.service import StudioService
        from test_hermes_host import MemoryBackend
        spec = importlib.util.spec_from_file_location("probe_studio_api", ROOT / "dashboard" / "plugin_api.py")
        api = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(api)
        with tempfile.TemporaryDirectory() as directory:
            host = HermesHost(backend=MemoryBackend({"providers": {"mixed": {"api": "https://example.test/v1", "models": {"one": {}}}}}), home=lambda: directory, data_dir=lambda: Path(directory) / "data")
            service = StudioService(host=host)
            self.addCleanup(service.close)
            model = {"providerID": "custom:mixed", "id": "one"}
            binding = {"model": model, "route": service.call("verificationBegin", {"model": model})["provenance"]["route"]}
            app = FastAPI()
            app.include_router(api.router)
            with patch.object(api, "get_service", return_value=service), patch.object(service, "_generate", return_value={"ok": True, "text": "synthetic"}) as generate, TestClient(app) as client:
                payload = {"method": "generateText", "input": {"prompt": "synthetic", "model": model}, "verification": binding}
                response = client.post("/rpc", json=payload)
                self.assertEqual(response.status_code, 200)
                self.assertTrue(response.json()["ok"], response.json())
                self.assertEqual(generate.call_count, 1)
                for invalid in ({"model": model}, {**binding, "unknown": True}, {**binding, "route": "x"}):
                    result = client.post("/rpc", json={**payload, "verification": invalid})
                    self.assertFalse(result.json()["ok"], result.json())
                stale = client.post("/rpc", json={**payload, "verification": {**binding, "route": "0" * 64}})
                self.assertFalse(stale.json()["ok"])
                self.assertEqual(generate.call_count, 1)
                self.assertEqual(client.post("/rpc", json={**payload, "unknown": True}).status_code, 400)


if __name__ == "__main__":
    unittest.main()
