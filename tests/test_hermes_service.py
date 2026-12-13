import concurrent.futures
import copy
import json
import os
import re
import sys
import tempfile
import threading
import time
import unittest
import types
from unittest.mock import patch
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "plugins" / "hermes-model-studio"))
from test_hermes_host import MemoryBackend


class ServiceTests(unittest.TestCase):
    def setUp(self):
        from studio.host import HermesHost
        from studio.service import StudioService
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.directory = Path(self.temp.name)
        self.backend = MemoryBackend({"providers": {"mixed": {"api": "https://example.test/v1", "transport": "chat_completions", "models": {"one": {"transport": "responses"}}}}})
        self.host = HermesHost(backend=self.backend, home=lambda: self.directory, data_dir=lambda: self.directory / "data")
        self.service = StudioService(host=self.host)
        self.addCleanup(self.service.close)

    def test_real_core_settings_and_preferences_are_profile_scoped(self):
        self.assertNotIn("autoVerifyFree", self.service.call("settingsGet", {}))
        self.assertEqual(self.service.call("preferencesUpdate", {"favorites": ["one", "one", "two"]}), {"favorites": ["one", "two"]})
        self.assertEqual(self.service.call("settingsUpdate", {"displayStyle": "name"})["displayStyle"], "name")
        self.directory = self.directory / "other"
        self.assertEqual(self.service.call("preferencesGet", {}), {"favorites": []})
        self.assertEqual(self.service.call("settingsGet", {})["displayStyle"], "slug")

    def test_invalid_rpc_is_rejected_before_config_write_or_network(self):
        for method, input in (("providerSave", {"providerID": "new", "baseURL": "https://example.test/v1", "extra": True}), ("generateText", {"prompt": "a", "model": {"providerID": "mixed", "id": "one", "variant": "invented"}}), ("unknown", {})):
            with self.subTest(method=method):
                result = self.service.call(method, input)
                self.assertFalse(result["ok"])
        self.assertEqual(self.backend.writes, 0)

    def test_corrupt_state_is_not_overwritten_by_shared_core_defaults(self):
        store = self.host.store()
        store.directory.mkdir(parents=True)
        store.path.write_text('{broken')
        result = self.service.call("settingsUpdate", {"displayStyle": "name"})
        self.assertFalse(result["ok"])
        self.assertEqual(store.path.read_text(), '{broken')

    def test_concurrent_shared_core_updates_merge(self):
        with concurrent.futures.ThreadPoolExecutor(max_workers=2) as executor:
            futures = [executor.submit(self.service.call, "settingsUpdate", {"displayStyle": "name"}), executor.submit(self.service.call, "preferencesUpdate", {"favorites": ["kept"]})]
            for future in futures:
                result = future.result()
                self.assertNotEqual(result.get("ok"), False, result)
        state = self.host.store().read()
        self.assertEqual(state["studio:settings:v1"]["displayStyle"], "name")
        self.assertEqual(state["studio:favorites:v1"], ["kept"])

    def test_endpoint_change_uses_real_core_without_touching_hermes_config(self):
        result = self.service.call("modelEndpointSet", {"providerID": "custom:mixed", "modelID": "one", "mode": "chat-completions"})
        self.assertTrue(result["ok"], result)
        self.assertEqual(self.host.store().read()["studio:model-endpoints:v1"], {'["custom:mixed","one"]': "chat-completions"})
        self.assertEqual(self.backend.writes, 0)

    def test_inventory_only_configured_models_have_one_editable_route(self):
        self.backend.doc["providers"]["mixed"].pop("models")
        inventory = types.ModuleType("hermes_cli.inventory")
        inventory.load_picker_context = lambda: None
        inventory.build_models_payload = lambda *args, **kwargs: {"providers": [{"slug": "mixed", "name": "Mixed", "is_user_defined": True, "models": ["inventory-only"], "capabilities": {"inventory-only": {"context_window": 64000, "reasoning_efforts": ["high"]}}, "pricing": {"inventory-only": {"input": 2, "output": 4}}}]}
        self.host._backend = None
        self.host.config = lambda: copy.deepcopy(self.backend.doc)
        with patch.dict(sys.modules, {"hermes_cli": types.ModuleType("hermes_cli"), "hermes_cli.inventory": inventory}):
            catalog = self.service.call("catalog", {})
            self.assertEqual(len(catalog["models"]), 1, catalog)
            model = catalog["models"][0]
            self.assertEqual(model["providerID"], "custom:mixed")
            self.assertTrue(self.service.call("endpointResolve", {"providerID": model["providerID"], "modelID": model["id"]})["editable"])
            self.assertEqual(model["limit"]["context"], 64000)
            self.assertEqual(model["price"]["input"], 2)
            self.assertEqual(model["price"]["output"], 4)
            # Slim contract: raw caps stay server-side; efforts ship as variants (asserted below).
            self.assertNotIn("reasoning_efforts", model["capabilities"])
            self.assertIn("high", model["variants"])
            started = self.service.call("verificationBegin", {"model": {"providerID": "custom:mixed", "id": "inventory-only"}})
            self.assertTrue(started["ok"], started)
            self.assertEqual(started["provenance"]["host"], "hermes")
            self.host.cache_discovery("custom:mixed", self.backend.doc["providers"]["mixed"], {"nativeModels": [{"id": "inventory-only", "cost": [], "capabilities": {}}], "rawById": {"inventory-only": {"description": "Cached fixture", "tool_call": True}}})
            cached_model = self.service.call("catalog", {})["models"][0]
            self.assertEqual(cached_model["price"]["input"], 2)
            self.assertEqual(cached_model["price"]["output"], 4)
            self.assertNotIn("reasoning_efforts", cached_model["capabilities"])
            self.assertIn("high", cached_model["variants"])
            # Slim contract: only allowlisted discovery fields reach the catalog payload.
            self.assertEqual(cached_model["metadata"], {"tool_call": True})
            saved = self.service.call("modelEndpointSet", {"providerID": "custom:mixed", "modelID": "inventory-only", "mode": "responses"})
            self.assertTrue(saved["ok"], saved)
            self.assertEqual(self.service.call("endpointResolve", {"providerID": "custom:mixed", "modelID": "inventory-only"})["effective"], "responses")
            with patch.object(self.service, "_catalog", return_value=([{"providerID": "custom:mixed", "id": "inventory-only"}], [])), patch.dict(sys.modules, {"hermes_cli": None}):
                with self.assertRaises(ModuleNotFoundError):
                    self.service._generate({"model": {"providerID": "custom:mixed", "id": "inventory-only"}}, session_id=None, workspace=None, cancel=threading.Event())
            rejected = self.service.call("modelEndpointSet", {"providerID": "custom:mixed", "modelID": "not-in-inventory", "mode": "responses"})
            self.assertFalse(rejected["ok"])
            from studio.errors import StudioError
            with self.assertRaises(StudioError) as error:
                self.service._generate({"model": {"providerID": "custom:mixed", "id": "not-in-inventory"}}, session_id=None, workspace=None, cancel=threading.Event())
            self.assertEqual(error.exception.code, "not_found")
        self.assertEqual(self.backend.writes, 0)

    def test_inventory_identity_requires_user_defined_and_configured_provider(self):
        inventory = types.ModuleType("hermes_cli.inventory")
        inventory.load_picker_context = lambda: None
        self.host._backend = None
        self.host.config = lambda: copy.deepcopy(self.backend.doc)
        for slug, user_defined, expected in (("mixed", False, "mixed"), ("unknown", True, "unknown"), ("custom:mixed", True, "custom:mixed")):
            with self.subTest(slug=slug, user_defined=user_defined):
                inventory.build_models_payload = lambda *args, **kwargs: {"providers": [{"slug": slug, "is_user_defined": user_defined, "models": ["inventory-only"]}]}
                with patch.dict(sys.modules, {"hermes_cli": types.ModuleType("hermes_cli"), "hermes_cli.inventory": inventory}):
                    catalog = self.service.call("catalog", {})
                    model = next(row for row in catalog["models"] if row["id"] == "inventory-only")
                    self.assertEqual(model["providerID"], expected)
                    self.assertEqual(self.service.call("endpointResolve", {"providerID": model["providerID"], "modelID": model["id"]})["editable"], expected == "custom:mixed")
                    rejected = self.service.call("modelEndpointSet", {"providerID": "custom:mixed", "modelID": "inventory-only", "mode": "responses"})
                    self.assertEqual(rejected["ok"], expected == "custom:mixed")
        self.assertEqual(self.backend.writes, 0)

    def test_session_workspace_is_derived_when_secondary_chat_omits_it(self):
        workspace = self.directory / "project"
        workspace.mkdir()
        self.host._workspace_lookup = lambda sid: str(workspace) if sid == "secondary" else None
        self.host.save_provider({"providerID": "mixed", "baseURL": "https://project.test/v1", "scope": "project", "overwrite": True}, session_id="secondary")
        self.host.merge_discovery("custom:mixed", {"nativeModels": [{"id": "project-only"}]}, session_id="secondary", workspace=str(workspace))
        listing = self.service.call("providersList", {}, "secondary")
        self.assertEqual(listing["providers"][0]["baseURL"], "https://project.test/v1")
        catalog = self.service.call("catalog", {}, "secondary")
        self.assertIn("project-only", [model["id"] for model in catalog["models"]])
        self.assertTrue(self.service.call("modelEndpointSet", {"providerID": "custom:mixed", "modelID": "project-only", "mode": "responses"}, "secondary")["ok"])
        def generate(input, *, workspace, **kwargs):
            return {"ok": True, "text": self.host.effective_config(workspace=workspace)["providers"]["mixed"]["api"]}
        self.service._generate = generate
        result = self.service.call("generateText", {"prompt": "synthetic", "model": {"providerID": "custom:mixed", "id": "project-only"}}, "secondary")
        self.assertEqual(result, {"ok": True, "text": "https://project.test/v1"})
        self.assertEqual(self.service.call("providersList", {})["providers"][0]["baseURL"], "https://example.test/v1")

    def test_global_provider_edit_discovers_with_global_credentials_under_project_shadow(self):
        workspace = self.directory / "project"
        workspace.mkdir()
        self.host._workspace_lookup = lambda sid: str(workspace) if sid == "owned" else None
        self.host._secret_lookup = lambda name: ""
        self.backend.doc["providers"]["mixed"]["api_key"] = "global-fixture-key"
        self.host.save_provider({"providerID": "mixed", "baseURL": "https://example.test/project", "apiKey": "project-fixture-key", "scope": "project", "overwrite": True}, session_id="owned")
        discovered = []
        def discover(input, source, **kwargs):
            discovered.append((source["entry"]["api"], self.host.credential("custom:mixed", source)))
            return {"nativeModels": [{"id": "global-new"}]}
        self.service._discover = discover
        result = self.service.call("providerSave", {"providerID": "mixed", "baseURL": "https://example.test/global-new", "scope": "global", "overwrite": True}, "owned", workspace=str(workspace))
        self.assertTrue(result["ok"], result)
        self.assertEqual(discovered, [("https://example.test/v1", "global-fixture-key")])
        self.assertEqual(self.backend.doc["providers"]["mixed"]["api"], "https://example.test/global-new")
        project = self.host.providers(session_id="owned", workspace=str(workspace))["custom:mixed"]["entry"]
        self.assertEqual(project["api"], "https://example.test/project")
        self.assertEqual(project["api_key"], "project-fixture-key")

    def test_provider_save_never_attaches_old_discovery_to_interleaved_new_endpoint(self):
        self.service._discover = lambda *args, **kwargs: {"nativeModels": [{"id": "old-model"}], "rawById": {"old-model": {"endpoint": "responses"}}}
        original_save = self.host.save_provider
        def interleave(*args, **kwargs):
            result = original_save(*args, **kwargs)
            self.backend.doc["providers"]["mixed"]["api"] = "https://new.test/v1"
            self.backend.doc["providers"]["mixed"]["models"] = {"new-model": {}}
            return result
        self.host.save_provider = interleave
        self.service.call("providerSave", {"providerID": "mixed", "baseURL": "https://example.test/v1", "overwrite": True})
        self.assertNotIn("old-model", self.backend.doc["providers"]["mixed"]["models"])
        entry = self.backend.doc["providers"]["mixed"]
        self.assertIsNone(self.host.cached_metadata("custom:mixed", "old-model", entry=entry))

    def test_native_discovery_expands_url_without_rewriting_raw_provider(self):
        def expand(value):
            if isinstance(value, dict):
                return {key: expand(item) for key, item in value.items()}
            if isinstance(value, list):
                return [expand(item) for item in value]
            if isinstance(value, str):
                return re.sub(r"\$\{(?:env:)?([^}]+)\}", lambda match: os.environ.get(match[1], match[0]), value)
            return value
        config = types.ModuleType("hermes_cli.config")
        config._expand_env_vars = expand
        raw = {"api": "${env:STUDIO_TEST_URL}", "api_key": "${STUDIO_TEST_KEY}", "extra_headers": {"X-Test": "${env:STUDIO_TEST_HEADER}"}, "unknown": "${STUDIO_TEST_KEY}", "discover_models": True, "models": {"one": {}}}
        self.host._backend = None
        self.host._secret_lookup = lambda name: ""
        jobs = []
        def discover(job, **kwargs):
            self.assertEqual(job["method"], "discover")
            jobs.append(copy.deepcopy(job))
            return {"result": {"nativeModels": [{"id": "two"}], "rawById": {}}}
        with patch.dict(sys.modules, {"hermes_cli": types.ModuleType("hermes_cli"), "hermes_cli.config": config}), patch.dict(os.environ, {"STUDIO_TEST_URL": "https://example.test/v1", "STUDIO_TEST_KEY": "synthetic-key", "STUDIO_TEST_HEADER": "synthetic-header"}), patch.object(self.host, "backend", return_value=self.backend), patch.object(self.host, "_write", side_effect=lambda updates: self.backend.write_changes(self.directory, types.SimpleNamespace(set=updates, unset=()))), patch.object(self.service.core, "run", side_effect=discover):
            for method, payload in (
                ("providerRefresh", {"providerID": "mixed"}),
                ("providerSave", {"providerID": "mixed", "baseURL": "https://example.test/v1", "overwrite": True}),
            ):
                with self.subTest(method=method):
                    self.backend.doc["providers"]["mixed"] = copy.deepcopy(raw)
                    result = self.service.call(method, payload)
                    if method == "providerRefresh":
                        self.assertEqual(result.get("failures"), 0, result)
                        self.assertEqual(result["totalModels"], 1)
                    else:
                        self.assertTrue(result.get("ok"), result)
                    self.assertEqual(jobs[-1]["input"]["baseURL"], "https://example.test/v1")
                    self.assertEqual(self.backend.doc["providers"]["mixed"], {**raw, "models": {"one": {}, "two": {}}})
            count = len(jobs)
            rejected = self.service.call("providerSave", {"providerID": "mixed", "baseURL": "https://other.test/v1", "apiKey": "replacement-synthetic", "overwrite": True})
            self.assertEqual(rejected.get("code"), "approval_required", rejected)
            self.assertEqual(len(jobs), count)
            def interleave(job, **kwargs):
                result = discover(job, **kwargs)
                self.backend.doc["providers"]["mixed"]["unknown"] = "concurrent-change"
                return result
            with patch.object(self.service.core, "run", side_effect=interleave):
                stale = self.service.call("providerSave", {"providerID": "mixed", "baseURL": "https://example.test/v1", "overwrite": True})
            self.assertEqual(stale.get("code"), "conflict", stale)
            self.assertEqual(self.backend.doc["providers"]["mixed"]["unknown"], "concurrent-change")

    def test_imported_verification_cannot_appear_as_native_route_verification(self):
        ref = '["custom:mixed","one"]'
        entry = {"providerID": "custom:mixed", "modelID": "one", "checkedAt": 123, "mismatch": "match", "label": "one", "probability": 1}
        imported = self.service.call("verificationImport", {"records": {ref: entry}})
        self.assertGreater(imported["imported"], 0)
        records = self.service.call("verificationList", {})["records"]
        self.assertNotIn(ref, records)
        record = records[json.dumps(["opencode", ref], separators=(",", ":"))]
        self.assertEqual(record["provenance"]["host"], "opencode")

    def test_imported_provenance_cannot_claim_a_native_route(self):
        ref = '["custom:mixed","one"]'
        entry = {"providerID": "custom:mixed", "modelID": "one", "checkedAt": 123, "mismatch": "match", "provenance": {"host": "hermes", "route": "claimed-by-import"}}
        self.service.call("verificationImport", {"records": {ref: entry}})
        stored = self.host.store().read()["studio:verification:v1"]
        self.assertNotIn(ref, stored)
        self.assertEqual(next(iter(stored.values()))["provenance"]["host"], "opencode")

    def test_verification_cannot_certify_a_route_changed_after_check_started(self):
        model = {"providerID": "custom:mixed", "id": "one", "variant": "high"}
        for change in ("endpoint", "credential", "wire"):
            with self.subTest(change=change):
                started = self.service.call("verificationBegin", {"model": model})
                self.assertTrue(started["ok"], started)
                if change == "endpoint":
                    self.backend.doc["providers"]["mixed"]["api"] = "https://replacement.test/v1"
                elif change == "credential":
                    self.backend.doc["providers"]["mixed"]["api_key"] = "replacement-fixture-key"
                else:
                    self.service.call("modelEndpointSet", {"providerID": "custom:mixed", "modelID": "one", "mode": "chat-completions"})
                entry = {"providerID": "custom:mixed", "modelID": "one", "variant": "high", "checkedAt": 123, "label": "one", "mismatch": "match", "provenance": started["provenance"]}
                result = self.service.call("verificationSave", {"ref": '["custom:mixed","one"]', "entry": entry})
                self.assertEqual(result.get("code"), "stale_route", result)
                self.assertEqual(self.service.call("verificationList", {})["records"], {})

    def test_verification_refuses_route_changes_between_and_during_probes(self):
        from studio.entry import call_params
        model = {"providerID": "custom:mixed", "id": "one"}
        started = self.service.call("verificationBegin", {"model": model})
        self.assertTrue(started["ok"], started)
        binding = {"model": model, "route": started["provenance"]["route"]}
        generated = []
        def generate(input, **kwargs):
            generated.append(input)
            return {"ok": True, "text": "synthetic"}
        self.service._generate = generate
        payload = {"prompt": "synthetic", "model": {**model, "variant": "minimal"}}
        def probe():
            return call_params(self.service, {"method": "generateText", "input": payload, "verification": binding})
        self.assertTrue(probe()["ok"])
        self.backend.doc["providers"]["mixed"]["api"] = "https://changed.test/v1"
        self.assertFalse(probe()["ok"])
        self.assertEqual(len(generated), 1, "A changed route must be refused before another probe")
        started = self.service.call("verificationBegin", {"model": model})
        binding["route"] = started["provenance"]["route"]
        def change_during_probe(input, **kwargs):
            self.backend.doc["providers"]["mixed"]["api_key"] = "new-fixture-key"
            return {"ok": True, "text": "must not be scored"}
        self.service._generate = change_during_probe
        result = probe()
        self.assertFalse(result["ok"])
        self.assertNotIn("text", result)

    def test_verification_binding_rejects_another_model_or_explicit_effort(self):
        model = {"providerID": "custom:mixed", "id": "one", "variant": "high"}
        started = self.service.call("verificationBegin", {"model": model})
        binding = {"model": model, "route": started["provenance"]["route"]}
        generated = []
        def generate(input, **kwargs):
            generated.append(input)
            return {"ok": True, "text": "synthetic"}
        self.service._generate = generate
        for changed in ({**model, "id": "another"}, {**model, "providerID": "custom:other"}, {**model, "variant": "low"}):
            with self.subTest(changed=changed):
                result = self.service.call("generateText", {"prompt": "synthetic", "model": changed}, verification=binding)
                self.assertFalse(result["ok"], result)
        implicit = {"providerID": "custom:mixed", "id": "one"}
        started = self.service.call("verificationBegin", {"model": implicit})
        result = self.service.call("generateText", {"prompt": "synthetic", "model": model}, verification={"model": implicit, "route": started["provenance"]["route"]})
        self.assertFalse(result["ok"], result)
        self.assertEqual(generated, [])

    def test_cancel_is_limited_to_request_profile_and_authorized_session(self):
        entered = threading.Event()
        def generate(input, *, cancel, **kwargs):
            entered.set()
            if not cancel.wait(3):
                raise AssertionError("cancellation was not delivered")
            return {"ok": False, "error": {"hint": "timeout"}}
        self.service._generate = generate
        payload = {"prompt": "probe", "model": {"providerID": "custom:mixed", "id": "one", "variant": "high"}}
        with concurrent.futures.ThreadPoolExecutor(max_workers=1) as executor:
            future = executor.submit(self.service.call, "generateText", payload, "owned", request_id="r1")
            self.assertTrue(entered.wait(2))
            self.assertFalse(self.service.cancel("r1", session_id="other")["cancelled"])
            self.assertTrue(self.service.cancel("r1", session_id="owned")["cancelled"])
            self.assertFalse(future.result(timeout=2)["ok"])

    def test_native_verification_is_archived_after_external_endpoint_or_header_change(self):
        ref = '["custom:mixed","one"]'
        entry = {"providerID": "custom:mixed", "modelID": "one", "variant": "high", "checkedAt": 123, "label": "one", "probability": 1, "mismatch": "match"}
        def save(checked_at):
            started = self.service.call("verificationBegin", {"model": {"providerID": "custom:mixed", "id": "one", "variant": "high"}})
            return self.service.call("verificationSave", {"ref": ref, "entry": {**entry, "checkedAt": checked_at, "provenance": started["provenance"]}})
        saved = save(123)
        self.assertTrue(saved["ok"], saved)
        self.assertIn(ref, self.service.call("verificationList", {})["records"])
        self.host.store().transaction(lambda state: state.update({"studio:model-endpoints:v1": {ref: "chat-completions"}}))
        records = self.service.call("verificationList", {})["records"]
        self.assertNotIn(ref, records)
        self.assertEqual(len(records), 1)
        old = next(iter(records.values()))
        self.assertEqual(old["variant"], "high")
        self.assertEqual(old["provenance"]["endpoint"], "responses")
        self.assertEqual(old["history"][0]["provenance"]["endpoint"], "responses")
        self.assertTrue(save(124)["ok"])
        self.backend.doc["providers"]["mixed"]["api"] = "https://new-origin.test/v1"
        records = self.service.call("verificationList", {})["records"]
        self.assertNotIn(ref, records)
        self.assertEqual(len(records), 2)
        self.assertTrue(save(125)["ok"])
        self.backend.doc["providers"]["mixed"]["extra_headers"] = {"X-Private": "new-secret"}
        records = self.service.call("verificationList", {})["records"]
        self.assertNotIn(ref, records)
        self.assertEqual(len(records), 3)
        self.assertNotIn("new-secret", str(records))

    def test_separate_authenticated_transport_can_cancel_owned_work(self):
        from studio.service import StudioService
        other = StudioService(host=self.host)
        self.addCleanup(other.close)
        entered = threading.Event()
        def generate(input, *, cancel, **kwargs):
            entered.set()
            deadline = time.monotonic() + 3
            while time.monotonic() < deadline and not cancel.is_set():
                time.sleep(0.01)
            return {"ok": not cancel.is_set()}
        self.service._generate = generate
        input = {"prompt": "probe", "model": {"providerID": "custom:mixed", "id": "one"}}
        with concurrent.futures.ThreadPoolExecutor(max_workers=1) as executor:
            future = executor.submit(self.service.call, "generateText", input, "owned", request_id="cross-transport")
            self.assertTrue(entered.wait(2))
            self.assertFalse(other.cancel("cross-transport", session_id="other")["cancelled"])
            self.assertTrue(other.cancel("cross-transport")["cancelled"])
            self.assertFalse(future.result(timeout=2)["ok"])

    def _live_inventory(self, calls):
        inventory = types.ModuleType("hermes_cli.inventory")
        inventory.load_picker_context = lambda: None
        def build(*args, **kwargs):
            calls.append(1)
            return {"providers": [{"slug": "mixed", "name": "Mixed", "is_user_defined": True, "models": ["one"], "capabilities": {"one": {"context_window": 1000}}, "pricing": {}}]}
        inventory.build_models_payload = build
        backend_mod = types.ModuleType("hermes_cli.config_backend")
        # Real FileBackend: cache_version(home, version) / version(home) both 1-arg home.
        backend_mod.get_config_backend = lambda: types.SimpleNamespace(
            version=lambda home: (self.backend.revision,),
            cache_version=lambda home, version: (*version, "digest"))
        return inventory, backend_mod

    def test_live_branch_second_call_hits_memo(self):
        self.host._backend = None
        self.host.config = lambda: copy.deepcopy(self.backend.doc)
        calls = []
        inventory, backend_mod = self._live_inventory(calls)
        with patch.dict(sys.modules, {"hermes_cli": types.ModuleType("hermes_cli"), "hermes_cli.inventory": inventory, "hermes_cli.config_backend": backend_mod}):
            first = self.service._catalog(session_id=None, workspace=None)
            second = self.service._catalog(session_id=None, workspace=None)
            self.assertEqual(first, second)
            self.assertEqual(len(calls), 1, "second live-branch call must hit the memo")

    def test_live_branch_version_change_invalidates(self):
        self.host._backend = None
        self.host.config = lambda: copy.deepcopy(self.backend.doc)
        calls = []
        inventory, backend_mod = self._live_inventory(calls)
        with patch.dict(sys.modules, {"hermes_cli": types.ModuleType("hermes_cli"), "hermes_cli.inventory": inventory, "hermes_cli.config_backend": backend_mod}):
            self.service._catalog(session_id=None, workspace=None)
            self.assertEqual(len(calls), 1)
            self.backend.revision += 1
            self.service._catalog(session_id=None, workspace=None)
            self.assertEqual(len(calls), 2, "backend version change must miss the memo")

    def test_live_branch_stat_change_invalidates(self):
        self.host._backend = None
        self.host.config = lambda: copy.deepcopy(self.backend.doc)
        calls = []
        inventory, backend_mod = self._live_inventory(calls)
        with patch.dict(sys.modules, {"hermes_cli": types.ModuleType("hermes_cli"), "hermes_cli.inventory": inventory, "hermes_cli.config_backend": backend_mod}):
            self.service._catalog(session_id=None, workspace=None)
            self.assertEqual(len(calls), 1)
            cache_file = self.directory / "provider_models_cache.json"
            cache_file.write_text("{}")
            self.service._catalog(session_id=None, workspace=None)
            self.assertEqual(len(calls), 2, "new cache file must miss")

    def test_catalog_ttl_expiry_rebuilds(self):
        self.host._backend = None
        self.host.config = lambda: copy.deepcopy(self.backend.doc)
        calls = []
        inventory, backend_mod = self._live_inventory(calls)
        with patch.dict(sys.modules, {"hermes_cli": types.ModuleType("hermes_cli"), "hermes_cli.inventory": inventory, "hermes_cli.config_backend": backend_mod}):
            self.service._catalog(session_id=None, workspace=None)
            self.assertEqual(len(calls), 1)
            key = next(iter(self.service._catalog_cache))
            value, size, _ = self.service._catalog_cache[key]
            self.service._catalog_cache[key] = (value, size, time.monotonic() - 1)
            self.service._catalog(session_id=None, workspace=None)
            self.assertEqual(len(calls), 2, "expired entry must rebuild")

    def test_catalog_stat_failure_bypasses(self):
        self.host._backend = None
        self.host.config = lambda: copy.deepcopy(self.backend.doc)
        calls = []
        inventory, backend_mod = self._live_inventory(calls)
        with patch.dict(sys.modules, {"hermes_cli": types.ModuleType("hermes_cli"), "hermes_cli.inventory": inventory, "hermes_cli.config_backend": backend_mod}), patch.object(self.service, "_file_sig", side_effect=OSError("stat boom")):
            self.service._catalog(session_id=None, workspace=None)
            self.service._catalog(session_id=None, workspace=None)
            self.assertEqual(len(calls), 2, "stat failure must bypass and never store")
            self.assertEqual(len(self.service._catalog_cache), 0)

    def test_catalog_mutation_isolation(self):
        self.host._backend = None
        self.host.config = lambda: copy.deepcopy(self.backend.doc)
        calls = []
        inventory, backend_mod = self._live_inventory(calls)
        with patch.dict(sys.modules, {"hermes_cli": types.ModuleType("hermes_cli"), "hermes_cli.inventory": inventory, "hermes_cli.config_backend": backend_mod}):
            first, _ = self.service._catalog(session_id=None, workspace=None)
            first.clear()
            second, _ = self.service._catalog(session_id=None, workspace=None)
            self.assertTrue(second, "memo must be isolated from caller mutation")
            self.assertEqual(len(calls), 1)

    def test_remote_analysis_does_not_hold_state_lock_or_replace_unrelated_updates(self):
        original = self.service.core
        entered, release = threading.Event(), threading.Event()
        class SlowAnalysis:
            def contract(self):
                return original.contract()
            def run(self, job, **kwargs):
                if job["method"] != "analysis":
                    return original.run(job, **kwargs)
                entered.set()
                if not release.wait(3):
                    raise RuntimeError("analysis held the transaction lock")
                return {"result": {"status": "Loaded"}, "state": {**job["state"], "studio:analysis-cache:v1": {"result": {"status": "Loaded"}}}}
        self.service.core = SlowAnalysis()
        self.host._secret_lookup = lambda name: ""
        with concurrent.futures.ThreadPoolExecutor(max_workers=2) as executor:
            pending = executor.submit(self.service.call, "analysis", {})
            self.assertTrue(entered.wait(2))
            settings = executor.submit(self.service.call, "settingsUpdate", {"displayStyle": "name"})
            try:
                self.assertEqual(settings.result(timeout=2)["displayStyle"], "name")
            finally:
                release.set()
            self.assertEqual(pending.result(timeout=2)["status"], "Loaded")
        state = self.host.store().read()
        self.assertEqual(state["studio:settings:v1"]["displayStyle"], "name")
        self.assertIn("studio:analysis-cache:v1", state)


if __name__ == "__main__":
    unittest.main()
