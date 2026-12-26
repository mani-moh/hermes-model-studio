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

    def test_complete_discovery_marks_only_missing_history_and_restores_returning_models(self):
        from studio.errors import StudioError
        from studio.host import HermesHost
        from studio.service import StudioService

        def refresh(*ids, **flags):
            self.host.merge_discovery('custom:mixed', {'nativeModels': [{'id': mid} for mid in ids], **flags})

        def missing(service):
            rows, _ = service._catalog(session_id=None, workspace=None)
            self.assertEqual({row['id'] for row in rows}, {'one', 'two', 'three'})
            return {row['id'] for row in rows if row.get('missingFromProvider')}

        refresh('two', 'three', complete=True)
        refresh('three', complete=False)
        refresh('three')
        with self.assertRaises(StudioError):
            refresh(complete=True)
        self.assertEqual(missing(self.service), set())
        refresh('three', complete=True)
        self.assertEqual(missing(self.service), {'two'})
        refresh('three', complete=False)
        reopened = StudioService(host=HermesHost(backend=self.backend, home=lambda: self.directory, data_dir=lambda: self.directory / 'data'))
        self.addCleanup(reopened.close)
        self.assertEqual(missing(reopened), {'two'})
        refresh('two', complete=False)
        self.assertEqual(missing(reopened), set())
        refresh('two', complete=True)
        self.assertEqual(missing(reopened), {'three'})
        self.assertEqual(self.backend.doc['providers']['mixed']['models']['one'], {'transport': 'responses'})
        self.backend.doc['providers']['mixed']['api'] = 'https://other.test/v1'
        refresh('two', complete=True)
        self.assertEqual(missing(reopened), set())

    def test_discovery_keeps_numeric_limit_evidence_and_configured_overrides(self):
        entry = self.backend.doc['providers']['mixed']
        entry['models']['one']['limits'] = {'contextWindow': 64000, 'private': 'drop'}
        self.host.cache_discovery('custom:mixed', entry, {'rawById': {'one': {
            'top_provider': {'limit': {'context': 32000, 'extra': 'drop'}, 'max_completion_tokens': 2048},
            'model_info': {'max_model_len': '131072', 'private': 'drop'},
            'capabilities': {'limits': {'maxContextTokens': 8000}},
        }}})
        rows, _ = self.service._catalog(session_id=None, workspace=None)
        self.assertEqual(rows[0]['configuredLimits'], {'limits': {'contextWindow': 64000}})
        self.assertEqual(rows[0]['metadata'], {
            'top_provider': {'limit': {'context': 32000}, 'max_completion_tokens': 2048},
            'model_info': {'max_model_len': '131072'},
            'capabilities': {'limits': {'maxContextTokens': 8000}},
        })

    def test_cached_endpoint_detection_matches_shared_tokens_and_rejects_ambiguity(self):
        from studio.routing import detect_endpoint
        entry = self.backend.doc['providers']['mixed']
        for metadata, expected in [
            ({'recommendedApi': ' OpenAI_Responses '}, 'responses'),
            ({'supportedEndpoints': ['/v1/messages/']}, 'anthropic-messages'),
            ({'endpointType': 'openai-chat-completions'}, 'chat-completions'),
            ({'endpoints': {'responses': {'status': 'supported', 'path': '/v1/responses'}, 'chat-completions': {'status': 'unsupported'}}}, 'responses'),
            ({'endpoints': {'responses': {'status': 'supported', 'path': '/v1/messages'}}}, None),
            ({'recommended_api': 'https://example.test/v1/responses'}, None),
            ({'supportedEndpointTypes': ['responses', 'chat-completions']}, None),
        ]:
            with self.subTest(metadata=metadata):
                self.host.cache_discovery('custom:mixed', entry, {'rawById': {'one': metadata}})
                self.assertEqual(detect_endpoint(self.host.cached_metadata('custom:mixed', 'one')), expected)

    def test_real_core_settings_and_preferences_are_profile_scoped(self):
        self.assertNotIn("autoVerifyFree", self.service.call("settingsGet", {}))
        self.assertEqual(self.service.call("preferencesUpdate", {"favorites": ["one", "one", "two"]}), {"favorites": ["one", "two"]})
        self.assertEqual(self.service.call("settingsUpdate", {"displayStyle": "name"})["displayStyle"], "name")
        self.directory = self.directory / "other"
        self.assertEqual(self.service.call("preferencesGet", {}), {"favorites": []})
        self.assertEqual(self.service.call("settingsGet", {})["displayStyle"], "slug")

    def test_aa_match_is_profile_scoped_through_real_core(self):
        ref = '["custom:mixed","one"]'
        result = self.service.call("settingsUpdate", {"aaMatch": {"providerID": "custom:mixed", "modelID": "one", "id": "aa-one"}})
        self.assertNotEqual(result.get("ok"), False, result)
        self.assertEqual(result["aaMatches"][ref], "aa-one")
        rejected = self.service.call("settingsUpdate", {"aaMatches": {ref: "aa-replaced"}})
        self.assertFalse(rejected["ok"], rejected)
        self.assertEqual(self.service.call("settingsGet", {})["aaMatches"][ref], "aa-one")
        self.directory = self.directory / "other"
        self.assertEqual(self.service.call("settingsGet", {}).get("aaMatches", {}), {})
        self.directory = self.directory.parent
        self.assertEqual(self.service.call("settingsGet", {})["aaMatches"][ref], "aa-one")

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

    def test_provider_endpoint_set_writes_hermes_api_mode_without_discovery(self):
        result = self.service.call("providerEndpointSet", {"providerID": "custom:mixed", "apiMode": "responses"})
        self.assertTrue(result["ok"], result)
        self.assertEqual(result["apiMode"], "responses")
        entry = self.backend.doc["providers"]["mixed"]
        self.assertEqual(entry["api_mode"], "codex_responses")
        self.assertNotIn("transport", entry)
        listed = {row["id"]: row for row in self.service.call("providersList", {})["providers"]}
        self.assertEqual(listed["custom:mixed"]["apiMode"], "responses")
        cleared = self.service.call("providerEndpointSet", {"providerID": "custom:mixed", "apiMode": "auto"})
        self.assertTrue(cleared["ok"], cleared)
        self.assertNotIn("api_mode", self.backend.doc["providers"]["mixed"])
        invalid = self.service.call("providerEndpointSet", {"providerID": "custom:mixed", "apiMode": "bogus"})
        self.assertFalse(invalid["ok"], invalid)

    def test_endpoint_resolve_honors_provider_level_anthropic_default(self):
        entry = self.backend.doc["providers"]["mixed"]
        entry["models"]["one"] = {}
        result = self.service.call("providerEndpointSet", {"providerID": "custom:mixed", "apiMode": "anthropic-messages"})
        self.assertTrue(result["ok"], result)
        entry = self.backend.doc["providers"]["mixed"]
        self.assertEqual(entry["api_mode"], "anthropic_messages")
        self.host.cache_discovery(
            "custom:mixed", entry,
            {"rawById": {"one": {"supported_endpoints": ["/v1/responses"]}}},
        )
        with patch("studio.service.configured_protocol", return_value=None):
            info = self.service.call("endpointResolve", {"providerID": "custom:mixed", "modelID": "one"})
            self.assertEqual(info["effective"], "anthropic-messages")
            self.assertEqual(info["source"], "provider")

            entry.pop("api_mode")
            entry["transport"] = "anthropic_messages"
            info = self.service.call("endpointResolve", {"providerID": "custom:mixed", "modelID": "one"})
            self.assertEqual(info["effective"], "anthropic-messages")
            self.assertEqual(info["source"], "provider")

    def test_endpoint_resolve_per_model_protocol_outranks_provider_default(self):
        entry = self.backend.doc["providers"]["mixed"]
        entry["api_mode"] = "anthropic_messages"
        entry["models"]["one"] = {"api_mode": "responses"}
        self.host.cache_discovery(
            "custom:mixed", entry,
            {"rawById": {"one": {"supported_endpoints": ["/v1/messages"]}}},
        )
        info = self.service.call("endpointResolve", {"providerID": "custom:mixed", "modelID": "one"})
        self.assertEqual(info["effective"], "responses")
        self.assertEqual(info["source"], "configured")

    def test_endpoint_resolve_honors_legacy_provider_protocols_over_metadata(self):
        entry = self.backend.doc["providers"]["mixed"]
        entry["models"]["one"] = {}
        cases = (
            ("codex_responses", "responses", "/v1/chat/completions"),
            ("chat_completions", "chat-completions", "/v1/responses"),
        )
        with patch("studio.service.configured_protocol", return_value=None):
            for transport, expected, conflicting_endpoint in cases:
                with self.subTest(transport=transport):
                    entry.pop("api_mode", None)
                    entry["transport"] = transport
                    self.host.cache_discovery(
                        "custom:mixed", entry,
                        {"rawById": {"one": {"supported_endpoints": [conflicting_endpoint]}}},
                    )
                    info = self.service.call("endpointResolve", {"providerID": "custom:mixed", "modelID": "one"})
                    self.assertEqual(info["effective"], expected)
                    self.assertEqual(info["source"], "provider")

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

    def test_generation_worker_allows_request_budget_plus_startup_and_keeps_cancellation(self):
        config = types.ModuleType("hermes_cli.config")
        config.__file__ = str(self.directory / "hermes_cli" / "config.py")
        config.get_config_backend = lambda: types.SimpleNamespace(
            deployment_env_names=lambda: set(), protected_env_names=lambda: set())
        cancel = threading.Event()
        with patch.dict(sys.modules, {"hermes_cli": types.ModuleType("hermes_cli"), "hermes_cli.config": config}), \
                patch("studio.service._owner_secret_scope", return_value={}), \
                patch("studio.service.run_json_process", return_value={"ok": True, "text": "OK"}) as run:
            result = self.service._generate({"prompt": "Say OK", "model": {"providerID": "custom:mixed", "id": "one"}},
                                            session_id=None, workspace=None, cancel=cancel)
        self.assertTrue(result["ok"])
        self.assertGreater(run.call_args.kwargs["timeout"], 240, "Allow startup overhead beyond the SDK request deadline")
        self.assertIs(run.call_args.kwargs["cancel"], cancel)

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
        config_mod = types.ModuleType("hermes_cli.config")
        # Real FileBackend: cache_version(home, version) / version(home) both 1-arg home.
        config_mod.get_config_backend = lambda: types.SimpleNamespace(
            version=lambda home: (self.backend.revision,),
            cache_version=lambda home, version: (*version, "digest"))
        return inventory, config_mod

    def test_live_branch_second_call_hits_memo(self):
        self.host._backend = None
        self.host.config = lambda: copy.deepcopy(self.backend.doc)
        calls = []
        inventory, config_mod = self._live_inventory(calls)
        with patch.dict(sys.modules, {"hermes_cli": types.ModuleType("hermes_cli"), "hermes_cli.inventory": inventory, "hermes_cli.config": config_mod}):
            first = self.service._catalog(session_id=None, workspace=None)
            second = self.service._catalog(session_id=None, workspace=None)
            self.assertEqual(first, second)
            self.assertEqual(len(calls), 1, "second live-branch call must hit the memo")

    def test_live_branch_version_change_invalidates(self):
        self.host._backend = None
        self.host.config = lambda: copy.deepcopy(self.backend.doc)
        calls = []
        inventory, config_mod = self._live_inventory(calls)
        with patch.dict(sys.modules, {"hermes_cli": types.ModuleType("hermes_cli"), "hermes_cli.inventory": inventory, "hermes_cli.config": config_mod}):
            self.service._catalog(session_id=None, workspace=None)
            self.assertEqual(len(calls), 1)
            self.backend.revision += 1
            self.service._catalog(session_id=None, workspace=None)
            self.assertEqual(len(calls), 2, "backend version change must miss the memo")

    def test_live_branch_stat_change_invalidates(self):
        self.host._backend = None
        self.host.config = lambda: copy.deepcopy(self.backend.doc)
        calls = []
        inventory, config_mod = self._live_inventory(calls)
        with patch.dict(sys.modules, {"hermes_cli": types.ModuleType("hermes_cli"), "hermes_cli.inventory": inventory, "hermes_cli.config": config_mod}):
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
        inventory, config_mod = self._live_inventory(calls)
        with patch.dict(sys.modules, {"hermes_cli": types.ModuleType("hermes_cli"), "hermes_cli.inventory": inventory, "hermes_cli.config": config_mod}):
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
        inventory, config_mod = self._live_inventory(calls)
        with patch.dict(sys.modules, {"hermes_cli": types.ModuleType("hermes_cli"), "hermes_cli.inventory": inventory, "hermes_cli.config": config_mod}), patch.object(self.service, "_file_sig", side_effect=OSError("stat boom")):
            self.service._catalog(session_id=None, workspace=None)
            self.service._catalog(session_id=None, workspace=None)
            self.assertEqual(len(calls), 2, "stat failure must bypass and never store")
            self.assertEqual(len(self.service._catalog_cache), 0)

    def test_catalog_mutation_isolation(self):
        self.host._backend = None
        self.host.config = lambda: copy.deepcopy(self.backend.doc)
        calls = []
        inventory, config_mod = self._live_inventory(calls)
        with patch.dict(sys.modules, {"hermes_cli": types.ModuleType("hermes_cli"), "hermes_cli.inventory": inventory, "hermes_cli.config": config_mod}):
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

    # --- OpenRouter parity (2026-12-13): native built-in row is curated-only ---
    def _openrouter_fixture(self, *, extra_models=None, overrides=None):
        # Fake agent.models_dev serving a small cached registry (network pinned off:
        # allow_network=False must be honored -- fetch asserts if True is passed).
        calls = []

        def entry(mid, **kw):
            base = {"id": mid, "name": mid, "tool_call": True, "limit": {"context": 200000, "output": 8192}, "cost": {"input": 1.0, "output": 2.0}, "reasoning_options": [{"type": "effort", "values": ["low", "high"]}], "status": "active"}
            base.update(kw)
            return base

        models = {
            "vendor/alpha:free": entry("vendor/alpha:free", cost={"input": 0, "output": 0}, canonical_slug="x" * 300, canonical_model_id="vendor/alpha", artificial_analysis_id="aa-alpha"),
            "vendor/beta": entry("vendor/beta", canonical_slug="beta", canonical_model_id="vendor/beta", artificial_analysis_id=123, settings={"api_key": "fixture-secret-value"}),
            "vendor/deprecated-one": entry("vendor/deprecated-one", status="deprecated"),
            "vendor/no-tools": entry("vendor/no-tools", tool_call=False),
            "vendor/image-gen": entry("vendor/image-gen", modalities={"input": ["text"], "output": ["image"]}),
            "vendor/noise-thing": entry("vendor/noise-thing"),
        }
        if extra_models:
            models.update(extra_models)
        # kilocode (models.dev id "kilo") + requesty registries: chat ids, one
        # deprecated, one image type, one cached-only id each.
        kilo_models = {
            "vendor/kilo-free": entry("vendor/kilo-free", cost={"input": 0, "output": 0}),
            "vendor/kilo-chat": entry("vendor/kilo-chat"),
            "vendor/kilo-old": entry("vendor/kilo-old", status="deprecated"),
            "vendor/kilo-pic": entry("vendor/kilo-pic", type="image"),
        }
        req_models = {
            "plain-model:free": entry("plain-model:free", cost={"input": 0, "output": 0}),
            "plain-model@eu": entry("plain-model@eu"),
            "plain-deprecated": entry("plain-deprecated", status="deprecated"),
        }
        # gemini (models.dev "google": Hermes slug gemini maps to google,
        # agent/models_dev.py PROVIDER_TO_MODELS_DEV). Gemma pair is in
        # _GOOGLE_HIDDEN_MODELS upstream -> _should_hide must drop them;
        # robotics id is absent from the cache entirely (nothing to add).
        google_models = {
            "deep-research-max-preview-04-2026": entry("deep-research-max-preview-04-2026"),
            "deep-research-preview-04-2026": entry("deep-research-preview-04-2026"),
            "gemini-3.1-pro-preview-customtools": entry("gemini-3.1-pro-preview-customtools"),
            "gemma-4-26b-a4b-it": entry("gemma-4-26b-a4b-it"),
            "gemma-4-31b-it": entry("gemma-4-31b-it"),
            "gemini-old": entry("gemini-old", status="deprecated"),
            "gemini-pic": entry("gemini-pic", type="image"),
        }
        nvidia_models = {
            "google/google-paligemma": entry("google/google-paligemma", tool_call=False),
            "nvidia/chat-one": entry("nvidia/chat-one"),
            "nvidia/native-one": entry("nvidia/native-one", canonical_slug="native-one", canonical_model_id="nvidia/native-one", artificial_analysis_id="aa-native-one"),
            "nvidia/pic": entry("nvidia/pic", type="image", modalities={"input": ["text"], "output": ["image"]}),
            "nvidia/old-deprecated": entry("nvidia/old-deprecated", status="deprecated"),
        }
        zai_models = {
            "glm-4-32b-0414-128k": entry("glm-4-32b-0414-128k"),
            "glm-4.5v": entry("glm-4.5v"),
            "glm-4.6v": entry("glm-4.6v"),
            "glm-4.6v-flash": entry("glm-4.6v-flash"),
            "glm-4.7-flash": entry("glm-4.7-flash"),
            "glm-4.7-flashx": entry("glm-4.7-flashx"),
            "glm-old": entry("glm-old", status="deprecated"),
            "glm-pic": entry("glm-pic", type="image"),
        }
        registry = {
            "openrouter": {"name": "OpenRouter", "api": "https://openrouter.ai/api/v1", "env": ["OPENROUTER_API_KEY"], "models": models},
            "kilo": {"name": "Kilo Code", "api": "https://api.kilo.ai/api/gateway", "models": kilo_models},
            "requesty": {"name": "Requesty", "api": "https://router.requesty.ai/v1", "models": req_models},
            "google": {"name": "Google", "api": "https://generativelanguage.googleapis.com/v1beta", "models": google_models},
            "nvidia": {"name": "NVIDIA", "api": "https://integrate.api.nvidia.com/v1", "models": nvidia_models},
            "zai": {"name": "ZAI", "api": "https://api.z.ai/api/paas/v4", "models": zai_models},
        }

        (self.directory / "models_dev_cache.json").write_text(json.dumps(registry), encoding="utf-8")

        def fetch_models_dev(force_refresh=False, *, allow_network=True):
            calls.append(allow_network)
            if allow_network:
                raise AssertionError("catalog open must not touch the network")
            return copy.deepcopy(registry)

        def should_hide(provider, mid):
            return mid == "vendor/noise-thing" or (provider == "gemini" and mid in ("gemma-4-26b-a4b-it", "gemma-4-31b-it"))

        return fetch_models_dev, should_hide, calls

    def _patch_openrouter(self, fetch_models_dev, should_hide):
        inventory = types.ModuleType("hermes_cli.inventory")
        inventory.load_picker_context = lambda: None
        # Native-like payload: built-in openrouter row is curated-only, one stale slug.
        inventory.build_models_payload = lambda *a, **k: {"providers": [
            {"slug": "openrouter", "name": "OpenRouter", "is_user_defined": False, "models": ["vendor/stale-contributor"], "capabilities": {"vendor/stale-contributor": {"context_window": 64000}}, "pricing": {}},
            {"slug": "kilocode", "name": "Kilo Code", "is_user_defined": False, "models": ["vendor/kilo-stale"], "capabilities": {}, "pricing": {}},
            {"slug": "requesty", "name": "Requesty", "is_user_defined": False, "models": ["plain-native"], "capabilities": {}, "pricing": {}},
            {"slug": "gemini", "name": "Gemini", "is_user_defined": False, "models": ["gemini-native-one"], "capabilities": {}, "pricing": {}},
            {"slug": "nvidia", "name": "NVIDIA", "is_user_defined": False, "models": ["nvidia/native-one"], "capabilities": {"nvidia/native-one": {"context_window": 32000}}, "pricing": {}},
            {"slug": "zai", "name": "ZAI", "is_user_defined": False, "models": ["glm-native-one"], "capabilities": {}, "pricing": {}},
            {"slug": "custom:proxy", "name": "Proxy", "is_user_defined": True, "models": ["vendor/beta"], "capabilities": {}, "pricing": {}},
        ]}
        return {"hermes_cli": types.ModuleType("hermes_cli"), "hermes_cli.inventory": inventory}

    def test_openrouter_full_cached_catalog_supplements_native_row(self):
        # Native curated row is near-empty (1 stale slug upstream). The cached
        # models.dev OpenRouter chat catalog must fill providerID=openrouter
        # with nested slugs, :free, variants and pricing -- zero network,
        # disabled/hidden/deprecated/tool-less/generation models excluded.
        # Native parity: ids also served under custom:* STILL appear under
        # openrouter (Studio is a multi-provider tester; upstream picker
        # aggregator dedup must not be inherited).
        fetch, hide, calls = self._openrouter_fixture()
        self.host._backend = None
        self.host.config = lambda: copy.deepcopy(self.backend.doc)
        modules = self._patch_openrouter(fetch, hide)
        with patch.dict(sys.modules, modules), patch.object(self.service, "_should_hide_catalog_model", side_effect=hide):
            catalog = self.service.call("catalog", {})
        self.assertNotEqual(catalog.get("ok"), False, catalog)
        or_models = [m for m in catalog["models"] if m["providerID"] == "openrouter"]
        ids = {m["id"] for m in or_models}
        self.assertEqual(ids, {"vendor/alpha:free", "vendor/beta", "vendor/no-tools", "vendor/stale-contributor"}, ids)
        self.assertNotIn("vendor/deprecated-one", ids)
        # tool-less CHAT model stays listed (OpenCode lists it; a tester must show it):
        self.assertIn("vendor/no-tools", ids)
        self.assertNotIn("vendor/image-gen", ids)
        self.assertNotIn("vendor/noise-thing", ids)
        # Same id legitimately selectable under both providers (no cross-provider dedup),
        # dedupe only within (provider, id).
        self.assertEqual(len([m for m in catalog["models"] if m["id"] == "vendor/beta"]), 2)
        free = next(m for m in or_models if m["id"] == "vendor/alpha:free")
        self.assertEqual(free["price"]["input"], 0)
        self.assertIn("high", free["variants"])  # cached reasoning efforts ship as variants
        added = next(m for m in or_models if m["id"] == "vendor/stale-contributor")
        self.assertEqual(added["limit"]["context"], 64000)  # native inventory metadata preserved
        self.assertTrue(all(allow is False for allow in calls), calls)
        self.assertEqual(self.backend.writes, 0)

    def test_openrouter_catalog_respects_disabled_provider_and_custom_twin(self):
        fetch, hide, _ = self._openrouter_fixture()
        self.host._backend = None
        self.host.config = lambda: copy.deepcopy(self.backend.doc)
        modules = self._patch_openrouter(fetch, hide)
        # Disabled: providers.openrouter.enabled=false hides the native row too.
        disabled_inventory = types.ModuleType("hermes_cli.inventory")
        disabled_inventory.load_picker_context = lambda: None
        disabled_inventory.build_models_payload = lambda *a, **k: {"providers": []}
        modules["hermes_cli.inventory"] = disabled_inventory
        self.backend.doc["providers"]["openrouter"] = {"api": "https://openrouter.ai/api/v1", "key_env": "OPENROUTER_API_KEY", "enabled": False}
        with patch.dict(sys.modules, modules):
            catalog = self.service.call("catalog", {})
        self.assertEqual([m for m in catalog["models"] if m["providerID"] == "openrouter"], [])
        # Twin: a configured custom:openrouter owns the catalog; built-in row must not duplicate.
        self.backend.doc["providers"]["openrouter"] = {"api": "https://openrouter.ai/api/v1", "key_env": "OPENROUTER_API_KEY", "name": "OpenRouter"}
        with patch.dict(sys.modules, modules):
            catalog = self.service.call("catalog", {})
        self.assertEqual([m for m in catalog["models"] if m["providerID"] == "openrouter"], [])

    def test_kilo_and_requesty_cached_catalogs_supplement_native_rows(self):
        # Kilo: native Hermes slug "kilocode" maps to models.dev "kilo" (460-row
        # cache); only chat/non-deprecated ids supplement, :free keeps price 0,
        # duplicates under custom providers are kept (native parity).
        # Requesty: full cached list supplements the 8-model curated announcement;
        # "@eu" suffix ids and ":free" preserved verbatim.
        fetch, hide, calls = self._openrouter_fixture()
        self.host._backend = None
        self.host.config = lambda: copy.deepcopy(self.backend.doc)
        modules = self._patch_openrouter(fetch, hide)
        with patch.dict(sys.modules, modules):
            catalog = self.service.call("catalog", {})
        self.assertNotEqual(catalog.get("ok"), False, catalog)
        by_provider = {}
        for m in catalog["models"]:
            by_provider.setdefault(m["providerID"], set()).add(m["id"])
        self.assertEqual(by_provider.get("kilocode"), {"vendor/kilo-free", "vendor/kilo-chat", "vendor/kilo-stale"}, by_provider.get("kilocode"))
        self.assertEqual(by_provider.get("requesty"), {"plain-model:free", "plain-model@eu", "plain-native"}, by_provider.get("requesty"))
        free = next(m for m in catalog["models"] if m["id"] == "vendor/kilo-free")
        self.assertEqual(free["price"]["input"], 0)
        self.assertIn("high", free["variants"])
        # Provenance: supplemented ids carry cached metadata, native rows keep theirs.
        native_req = next(m for m in catalog["models"] if m["id"] == "plain-native")
        self.assertEqual(native_req["providerID"], "requesty")
        self.assertTrue(all(allow is False for allow in calls), calls)
        self.assertEqual(self.backend.writes, 0)

    def test_gemini_nvidia_zai_cached_catalogs_supplement_native_rows(self):
        # gemini <- models.dev "google" (PROVIDER_TO_MODELS_DEV: gemini->google):
        # the 3 supplementable preview ids land; gemma-4-* stay hidden via
        # _should_hide; deprecated/image filtered. nvidia: google-paligemma
        # (tool-less chat) lands, native row keeps its own metadata. zai: the
        # 6 supplementable glm ids land. Native rows never overwritten; a
        # duplicate id under custom:proxy stays allowed (per-provider dedupe).
        fetch, hide, calls = self._openrouter_fixture()
        self.host._backend = None
        self.host.config = lambda: copy.deepcopy(self.backend.doc)
        modules = self._patch_openrouter(fetch, hide)
        with patch.dict(sys.modules, modules):
            catalog = self.service.call("catalog", {})
        self.assertNotEqual(catalog.get("ok"), False, catalog)
        by_provider = {}
        for m in catalog["models"]:
            by_provider.setdefault(m["providerID"], set()).add(m["id"])
        self.assertEqual(by_provider.get("gemini"), {"deep-research-max-preview-04-2026", "deep-research-preview-04-2026", "gemini-3.1-pro-preview-customtools", "gemini-native-one"}, by_provider.get("gemini"))
        self.assertEqual(by_provider.get("nvidia"), {"google/google-paligemma", "nvidia/chat-one", "nvidia/native-one"}, by_provider.get("nvidia"))
        self.assertEqual(by_provider.get("zai"), {"glm-4-32b-0414-128k", "glm-4.5v", "glm-4.6v", "glm-4.6v-flash", "glm-4.7-flash", "glm-4.7-flashx", "glm-native-one"}, by_provider.get("zai"))
        # Native wins: inventory context preserved, not the cached 200000.
        native_nv = next(m for m in catalog["models"] if m["providerID"] == "nvidia" and m["id"] == "nvidia/native-one")
        self.assertEqual(native_nv["limit"]["context"], 32000)
        paligemma = next(m for m in catalog["models"] if m["id"] == "google/google-paligemma")
        self.assertEqual(paligemma["providerID"], "nvidia")
        self.assertIn("high", paligemma["variants"])
        self.assertTrue(all(allow is False for allow in calls), calls)
        self.assertEqual(self.backend.writes, 0)

    def test_gemini_nvidia_zai_supplement_skipped_for_custom_twin(self):
        # A configured custom:<slug> twin owns its catalog: supplement skipped
        # for that slug only; other built-ins still widen.
        fetch, hide, _ = self._openrouter_fixture()
        self.host._backend = None
        self.host.config = lambda: copy.deepcopy(self.backend.doc)
        modules = self._patch_openrouter(fetch, hide)
        self.backend.doc["providers"]["gemini"] = {"api": "https://generativelanguage.googleapis.com/v1beta", "key_env": "GOOGLE_API_KEY", "name": "Gemini"}
        self.backend.doc["providers"]["zai"] = {"api": "https://api.z.ai/api/paas/v4", "key_env": "GLM_API_KEY", "name": "ZAI"}
        with patch.dict(sys.modules, modules):
            catalog = self.service.call("catalog", {})
        self.assertNotEqual(catalog.get("ok"), False, catalog)
        gemini_ids = {m["id"] for m in catalog["models"] if m["providerID"] == "gemini"}
        self.assertNotIn("deep-research-max-preview-04-2026", gemini_ids)
        self.assertNotIn("deep-research-preview-04-2026", gemini_ids)
        self.assertNotIn("gemini-3.1-pro-preview-customtools", gemini_ids)
        zai_ids = {m["id"] for m in catalog["models"] if m["providerID"] == "zai"}
        self.assertNotIn("glm-4.5v", zai_ids)
        # nvidia has no twin: still supplemented.
        self.assertIn("google/google-paligemma", {m["id"] for m in catalog["models"] if m["providerID"] == "nvidia"})
        self.assertEqual(self.backend.writes, 0)

    def test_catalog_identity_transport_from_registry_native_and_supplemented(self):
        # Identity evidence already read from the cached models.dev registry must
        # survive for a native row the registry also represents and for a
        # supplemented row, but only as short plain strings: an invalid field and
        # unrelated private nested data never ship, native pricing/limits win.
        fetch, hide, _ = self._openrouter_fixture()
        self.host._backend = None
        self.host.config = lambda: copy.deepcopy(self.backend.doc)
        modules = self._patch_openrouter(fetch, hide)
        with patch.dict(sys.modules, modules):
            catalog = self.service.call("catalog", {})
        self.assertNotEqual(catalog.get("ok"), False, catalog)
        native = next(m for m in catalog["models"] if m["providerID"] == "nvidia" and m["id"] == "nvidia/native-one")
        self.assertEqual(native["limit"]["context"], 32000)
        self.assertEqual(native["metadata"]["canonical_slug"], "native-one")
        self.assertEqual(native["metadata"]["canonical_model_id"], "nvidia/native-one")
        self.assertEqual(native["metadata"]["artificial_analysis_id"], "aa-native-one")

        beta = next(m for m in catalog["models"] if m["providerID"] == "openrouter" and m["id"] == "vendor/beta")
        self.assertEqual(beta["metadata"]["canonical_slug"], "beta")
        self.assertEqual(beta["metadata"]["canonical_model_id"], "vendor/beta")
        self.assertNotIn("artificial_analysis_id", beta["metadata"])  # invalid non-string field dropped
        self.assertNotIn("settings", beta["metadata"])
        self.assertNotIn("fixture-secret-value", json.dumps(beta))

        alpha = next(m for m in catalog["models"] if m["providerID"] == "openrouter" and m["id"] == "vendor/alpha:free")
        self.assertNotIn("canonical_slug", alpha["metadata"])  # overlong field dropped
        self.assertEqual(alpha["metadata"]["canonical_model_id"], "vendor/alpha")
        self.assertEqual(alpha["metadata"]["artificial_analysis_id"], "aa-alpha")
        self.assertEqual(alpha["price"]["input"], 0)
        self.assertEqual(self.backend.writes, 0)

    def test_catalog_identity_from_configured_model_and_stale_discovery(self):
        # Configured model identity wins per-field over discovery evidence;
        # invalid configured values fall through to valid discovery values.
        # Once the provider endpoint changes, stale discovery identity (and its
        # private nested data) must not ship, while configured identity remains.
        from studio.service import StudioService
        entry = self.backend.doc["providers"]["mixed"]
        entry["models"]["one"] = {"transport": "responses", "canonical_model_id": "vendor/one", "artificial_analysis_id": "aa-one", "canonical_slug": 123}
        self.host.cache_discovery("custom:mixed", entry, {"nativeModels": [{"id": "one", "cost": [], "capabilities": {}}], "rawById": {"one": {"canonical_slug": "one", "canonical_model_id": "stale/one", "tool_call": True, "private": {"api_key": "fixture-secret-value"}}}})
        catalog = self.service.call("catalog", {})
        row = next(m for m in catalog["models"] if m["providerID"] == "custom:mixed" and m["id"] == "one")
        self.assertEqual(row["metadata"]["canonical_model_id"], "vendor/one")
        self.assertEqual(row["metadata"]["artificial_analysis_id"], "aa-one")
        self.assertEqual(row["metadata"]["canonical_slug"], "one")
        self.assertEqual(row["metadata"]["tool_call"], True)
        self.assertNotIn("fixture-secret-value", json.dumps(row))

        entry["api"] = "https://changed.test/v1"
        fresh = StudioService(host=self.host)
        self.addCleanup(fresh.close)
        stale_row = next(m for m in fresh.call("catalog", {})["models"] if m["providerID"] == "custom:mixed" and m["id"] == "one")
        self.assertEqual(stale_row["metadata"]["canonical_model_id"], "vendor/one")
        self.assertEqual(stale_row["metadata"]["artificial_analysis_id"], "aa-one")
        self.assertNotIn("canonical_slug", stale_row["metadata"])
        self.assertNotIn("tool_call", stale_row["metadata"])
        self.assertNotIn("fixture-secret-value", json.dumps(stale_row))

    def test_builtin_supplement_absent_when_native_row_absent(self):
        # No native payload row for a built-in -> supplement must not invent a
        # provider row (absent guard).
        fetch, hide, _ = self._openrouter_fixture()
        self.host._backend = None
        self.host.config = lambda: copy.deepcopy(self.backend.doc)
        modules = self._patch_openrouter(fetch, hide)
        inventory = types.ModuleType("hermes_cli.inventory")
        inventory.load_picker_context = lambda: None
        inventory.build_models_payload = lambda *a, **k: {"providers": []}
        modules["hermes_cli.inventory"] = inventory
        with patch.dict(sys.modules, modules):
            catalog = self.service.call("catalog", {})
        self.assertEqual([m for m in catalog["models"] if m["providerID"] in ("openrouter", "kilocode", "requesty", "gemini", "nvidia", "zai")], [])

    def test_verification_list_clean_read_skips_state_write_transaction(self):
        with patch.object(self.host.store(), "transaction", side_effect=AssertionError("clean verificationList must not acquire write transaction")):
            res = self.service.call("verificationList", {})
        self.assertEqual(res, {"records": {}})

    def test_normalized_catalog_cache_reuses_result_and_invalidates_on_settings_and_keys(self):
        real_run = self.service.core.run
        calls = 0
        def counting_run(*args, **kwargs):
            nonlocal calls
            calls += 1
            return real_run(*args, **kwargs)
        with patch.object(self.service.core, "run", side_effect=counting_run):
            first = self.service.call("catalog", {})
            second = self.service.call("catalog", {})
            self.assertEqual(calls, 1, "Warm normalized catalog cache should skip core worker call")
            self.assertEqual(len(first["models"]), len(second["models"]))
            self.service.call("settingsUpdate", {"displayStyle": "name"})
            self.service.call("catalog", {})
            self.assertGreaterEqual(calls, 3, "settingsUpdate must invalidate normalized catalog cache")

    def test_provider_key_rpcs_round_trip_without_exposing_raw_keys(self):
        self.backend.doc["providers"]["mixed"].pop("key_env", None)
        self.backend.doc["providers"]["mixed"]["api_key"] = "sk-primary-1111"
        added = self.service.call("providerKeyAdd", {
            "providerID": "custom:mixed",
            "label": "Secondary",
            "apiKey": "sk-secondary-2222",
            "activate": True,
        })
        self.assertTrue(added["ok"])
        self.assertEqual(len(added["apiKeys"]), 2)
        self.assertNotIn("sk-primary-1111", json.dumps(added))
        self.assertNotIn("sk-secondary-2222", json.dumps(added))
        self.assertEqual(self.backend.doc["providers"]["mixed"]["api_key"], "sk-secondary-2222")
        default_id = next(k["id"] for k in added["apiKeys"] if k["label"] == "Default")
        selected = self.service.call("providerKeySelect", {"providerID": "custom:mixed", "keyId": default_id})
        self.assertTrue(selected["ok"])
        self.assertEqual(self.backend.doc["providers"]["mixed"]["api_key"], "sk-primary-1111")
        removed = self.service.call("providerKeyRemove", {"providerID": "custom:mixed", "keyId": added["activeApiKeyId"]})
        self.assertTrue(removed["ok"])
        self.assertEqual(len(removed["apiKeys"]), 1)

    def test_bridge_health_probes_loopback_only_and_classifies_statuses(self):
        from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
        import threading

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass
            def do_GET(self):
                if self.path == "/v1/models":
                    body = json.dumps({"data": [{"id": "m1"}, {"id": "m2"}]}).encode()
                    self.send_response(200)
                    self.send_header("Content-Type", "application/json")
                    self.send_header("Content-Length", str(len(body)))
                    self.end_headers()
                    self.wfile.write(body)
                elif self.path == "/quota/models":
                    self.send_response(402)
                    self.end_headers()
                elif self.path == "/unavailable/models":
                    if self.headers.get("Authorization") != "Bearer private-key":
                        self.send_response(401)
                    else:
                        self.send_response(503)
                    self.end_headers()
                else:
                    self.send_response(404)
                    self.end_headers()

        srv = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        port = srv.server_address[1]
        t = threading.Thread(target=srv.serve_forever, daemon=True)
        t.start()
        self.addCleanup(srv.shutdown)
        self.addCleanup(srv.server_close)

        (self.directory / ".env").write_text("MIXED_KEY=private-key\n", encoding="utf-8")
        self.backend.doc["providers"]["local_ok"] = {"api": f"http://127.0.0.1:{port}/v1", "name": "Local OK"}
        self.backend.doc["providers"]["local_402"] = {"api": f"http://127.0.0.1:{port}/quota", "name": "Local Quota"}
        self.backend.doc["providers"]["local_503"] = {"api": f"http://127.0.0.1:{port}/unavailable", "name": "Colab Bridge", "api_key": "${MIXED_KEY}"}
        res = self.service.call("bridgeHealth", {})
        by_id = {b["providerID"]: b for b in res["bridges"]}
        # Remote https://example.test/v1 ("custom:mixed") must NEVER be probed by bridgeHealth.
        self.assertNotIn("custom:mixed", by_id)
        self.assertEqual(by_id["custom:local_ok"]["status"], "online")
        self.assertEqual(by_id["custom:local_ok"]["ok"], True)
        self.assertEqual(by_id["custom:local_ok"]["modelCount"], 2)
        self.assertEqual(by_id["custom:local_402"]["status"], "quota_exhausted")
        self.assertEqual(by_id["custom:local_402"]["ok"], False)
        # Authenticated HTTP 503 with ${ENV_VAR} key must map to offline (HTTP 503), NEVER auth_required.
        self.assertEqual(by_id["custom:local_503"]["status"], "offline")
        self.assertEqual(by_id["custom:local_503"]["message"], "HTTP 503")
        self.assertNotEqual(by_id["custom:local_503"]["status"], "auth_required")

    def test_bridge_health_standalone_without_hermes_core_classifies_authenticated_503_as_offline(self):
        from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass
            def do_GET(self):
                if self.path == "/unavailable/models":
                    if self.headers.get("Authorization") != "Bearer private-key":
                        self.send_response(401)
                    else:
                        self.send_response(503)
                    self.end_headers()
                else:
                    self.send_response(404)
                    self.end_headers()

        srv = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        port = srv.server_address[1]
        t = threading.Thread(target=srv.serve_forever, daemon=True)
        t.start()
        self.addCleanup(srv.shutdown)
        self.addCleanup(srv.server_close)

        (self.directory / ".env").write_text(
            f"MIXED_KEY=private-key\nBRIDGE_PORT={port}\n",
            encoding="utf-8",
        )
        self.backend.doc["providers"]["standalone_503"] = {
            "api": "http://127.0.0.1:${BRIDGE_PORT}/unavailable",
            "name": "Standalone Colab Bridge",
            "api_key": "${MIXED_KEY}",
        }
        blocked = {
            "hermes_cli": None,
            "hermes_cli.config": None,
            "hermes_cli.runtime_provider": None,
            "hermes_cli.runtime_provider_custom": None,
            "agent": None,
            "agent.secret_scope": None,
            "agent.credential_pool": None,
        }
        with patch.dict(sys.modules, blocked):
            res = self.service.call("bridgeHealth", {})
        by_id = {b["providerID"]: b for b in res["bridges"]}
        self.assertEqual(by_id["custom:standalone_503"]["status"], "offline")
        self.assertEqual(by_id["custom:standalone_503"]["message"], "HTTP 503")
        self.assertNotEqual(by_id["custom:standalone_503"]["status"], "auth_required")

    def test_settings_update_aa_match_batch_merges_atomically(self):
        updated = self.service.call("settingsUpdate", {
            "aaMatchBatch": [
                {"providerID": "custom:a", "modelID": "shared-model", "id": "aa-shared-1"},
                {"providerID": "custom:b", "modelID": "shared-model", "id": "aa-shared-1"},
            ]
        })
        matches = updated.get("aaMatches", {})
        self.assertEqual(matches.get(json.dumps(["custom:a", "shared-model"], separators=(",", ":"))), "aa-shared-1")
        self.assertEqual(matches.get(json.dumps(["custom:b", "shared-model"], separators=(",", ":"))), "aa-shared-1")
        bad = self.service.call("settingsUpdate", {"aaMatchBatch": []})
        self.assertEqual(bad.get("ok"), False)

    def test_provider_keys_test_all_persists_per_key_health(self):
        self.backend.doc["providers"]["mixed"].pop("key_env", None)
        self.backend.doc["providers"]["mixed"]["api_key"] = "sk-good-1111"
        self.service.call("providerKeyAdd", {"providerID": "custom:mixed", "label": "BadKey", "apiKey": "sk-bad-2222", "activate": False})
        def fake_discover(inp, source, *, cancel):
            key_id = inp.get("keyId")
            if key_id:
                resolved = self.host.resolve_provider_key("custom:mixed", key_id)
                if resolved == "sk-bad-2222":
                    from studio.errors import StudioError
                    raise StudioError("discovery_failed", "HTTP 401 unauthorized")
            return {"nativeModels": [{"id": "m1"}], "latencyMs": 33}
        with patch.object(self.service, "_discover", side_effect=fake_discover):
            res = self.service.call("providerKeysTestAll", {"providerID": "custom:mixed"})
        self.assertTrue(res["ok"])
        by_label = {r["label"]: r for r in res["results"]}
        self.assertEqual(by_label["Default"]["status"], "ok")
        self.assertEqual(by_label["Default"]["latencyMs"], 33)
        self.assertEqual(by_label["BadKey"]["status"], "auth_failed")
        listed = self.host.list_providers()
        mixed_keys = {k["label"]: k for k in next(p for p in listed["providers"] if p["id"] == "custom:mixed")["apiKeys"]}
        self.assertEqual(mixed_keys["BadKey"]["health"]["status"], "auth_failed")
        self.assertEqual(mixed_keys["Default"]["health"]["status"], "ok")

    def test_provider_key_403_credit_or_usage_limits_are_not_misclassified_as_auth(self):
        from studio.service import _classify_key_error
        self.assertEqual(_classify_key_error("HTTP 403 Forbidden: insufficient account balance"), "billing_required")
        self.assertEqual(_classify_key_error("HTTP 403 Forbidden: usage limit reached"), "billing_required")
        self.assertEqual(_classify_key_error("HTTP 403 Forbidden: insufficient permissions"), "auth_failed")
        self.assertEqual(_classify_key_error("HTTP 403 Forbidden: insufficient scopes"), "auth_failed")
        self.assertEqual(_classify_key_error("HTTP 403 Forbidden: invalid API key"), "auth_failed")


if __name__ == "__main__":
    unittest.main()
