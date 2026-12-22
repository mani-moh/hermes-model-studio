import copy
import os
import re
import sys
import tempfile
import unittest
import types
from unittest.mock import patch
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "plugins" / "hermes-model-studio"))


class MemoryBackend:
    def __init__(self, doc):
        self.doc = copy.deepcopy(doc)
        self.writes = 0
        self.revision = 0

    def read_user_doc(self, home):
        return copy.deepcopy(self.doc)

    def version(self, home):
        return (self.revision,)

    def write_changes(self, home, changes):
        for key, value in changes.set.items():
            parts = key.split(".")
            target = self.doc
            for part in parts[:-1]:
                target = target.setdefault(part, {})
            target[parts[-1]] = copy.deepcopy(value)
        for key in changes.unset:
            parts = key.split(".")
            target = self.doc
            for part in parts[:-1]:
                target = target[part]
            target.pop(parts[-1], None)
        self.writes += 1
        self.revision += 1

    def locked(self, home, key):
        return None


class HermesHostTests(unittest.TestCase):
    def setUp(self):
        from studio.host import HermesHost
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.home = Path(self.temp.name)
        self.workspace = self.home / "workspace"
        self.workspace.mkdir()
        self.backend = MemoryBackend({
            "unknown_root": ["keep"],
            "providers": {"mixed": {
                "api": "https://example.test/v1", "name": "Mixed",
                "transport": "chat_completions", "key_env": "MIXED_KEY",
                "extra_headers": {"X-Account": "private-header"},
                "extra_body": {"unrelated": True}, "unknown": {"nested": 3},
                "models": {"one": {"context_length": 9000, "unknown": 7}},
            }},
        })
        self.host = HermesHost(
            backend=self.backend, home=lambda: self.home,
            data_dir=lambda: self.home / "plugin-data" / "model-studio",
            workspace_lookup=lambda sid: str(self.workspace) if sid == "owned" else None,
            secret_lookup=lambda key: "private-key" if key == "MIXED_KEY" else "",
        )

    def test_edit_preserves_unknown_keys_headers_credentials_and_models(self):
        original = copy.deepcopy(self.backend.doc)
        self.host.save_provider({"providerID": "custom:mixed", "baseURL": "https://example.test/v2", "name": "Renamed", "overwrite": True})
        expected = original
        expected["providers"]["mixed"]["api"] = "https://example.test/v2"
        expected["providers"]["mixed"]["name"] = "Renamed"
        self.assertEqual(self.backend.doc, expected)

    def test_provider_endpoint_sets_and_clears_provider_api_mode(self):
        from studio.errors import StudioError
        listed = {row["id"]: row for row in self.host.list_providers()["providers"]}
        self.assertEqual(listed["custom:mixed"]["apiMode"], "chat-completions")
        result = self.host.set_provider_endpoint({"providerID": "mixed", "apiMode": "responses"})
        self.assertTrue(result["ok"])
        self.assertEqual(result["apiMode"], "responses")
        entry = self.backend.doc["providers"]["mixed"]
        self.assertEqual(entry["api_mode"], "codex_responses")
        self.assertNotIn("transport", entry)
        listed = {row["id"]: row for row in self.host.list_providers()["providers"]}
        self.assertEqual(listed["custom:mixed"]["apiMode"], "responses")
        self.host.set_provider_endpoint({"providerID": "mixed", "apiMode": "auto"})
        entry = self.backend.doc["providers"]["mixed"]
        self.assertNotIn("api_mode", entry)
        self.assertNotIn("transport", entry)
        listed = {row["id"]: row for row in self.host.list_providers()["providers"]}
        self.assertEqual(listed["custom:mixed"]["apiMode"], "auto")
        with self.assertRaises(StudioError) as caught:
            self.host.set_provider_endpoint({"providerID": "missing", "apiMode": "responses"})
        self.assertEqual(caught.exception.code, "not_found")
        with self.assertRaises(StudioError) as caught:
            self.host.set_provider_endpoint({"providerID": "mixed", "apiMode": "bogus"})
        self.assertEqual(caught.exception.code, "invalid")

    def test_save_provider_persists_api_mode_and_auto_clears_it(self):
        self.host.save_provider({"providerID": "mixed", "baseURL": "https://example.test/v1", "overwrite": True, "apiMode": "responses"})
        entry = self.backend.doc["providers"]["mixed"]
        self.assertEqual(entry["api_mode"], "codex_responses")
        self.assertNotIn("transport", entry)
        self.host.save_provider({"providerID": "mixed", "baseURL": "https://example.test/v1", "overwrite": True, "apiMode": "chat-completions"})
        self.assertEqual(self.backend.doc["providers"]["mixed"]["api_mode"], "chat_completions")
        self.host.save_provider({"providerID": "mixed", "baseURL": "https://example.test/v1", "overwrite": True, "apiMode": "auto"})
        self.assertNotIn("api_mode", self.backend.doc["providers"]["mixed"])

    def test_explicit_replacement_key_owns_route_instead_of_stale_environment_reference(self):
        self.host.save_provider({"providerID": "custom:mixed", "baseURL": "https://example.test/v1", "apiKey": "replacement-key", "overwrite": True})
        source = self.host.providers()["custom:mixed"]
        self.assertEqual(self.host.credential("custom:mixed", source), "replacement-key")
        self.assertNotIn("key_env", source["entry"])
        self.assertEqual(source["entry"]["extra_headers"], {"X-Account": "private-header"})

    def test_origin_change_requires_new_credential_and_rejects_private_headers(self):
        from studio.errors import StudioError
        original = copy.deepcopy(self.backend.doc)
        for extra in ({}, {"apiKey": "replacement-key"}):
            with self.subTest(extra=extra), self.assertRaises(StudioError) as caught:
                self.host.save_provider({"providerID": "custom:mixed", "baseURL": "https://other.test/v1", "overwrite": True, **extra})
            self.assertEqual(caught.exception.code, "approval_required")
        self.assertEqual(self.backend.doc, original)
        self.assertEqual(self.backend.writes, 0)

    def test_origin_change_refuses_model_and_variant_headers_even_with_new_key(self):
        from studio.errors import StudioError
        entry = self.backend.doc["providers"]["mixed"]
        entry.pop("extra_headers")
        for settings in ({"extra_headers": {"X-Private": "old-origin-secret"}}, {"studio_variants": {"high": {"extra_headers": {"X-Private": "old-variant-secret"}}}}):
            entry["models"]["one"] = settings
            before = copy.deepcopy(self.backend.doc)
            with self.assertRaises(StudioError) as caught:
                self.host.save_provider({"providerID": "mixed", "baseURL": "https://new.test/v1", "apiKey": "replacement-key", "overwrite": True})
            self.assertEqual(caught.exception.code, "approval_required")
            self.assertEqual(self.backend.doc, before)

    def test_project_overlay_needs_exact_owned_workspace_and_never_writes_global(self):
        from studio.errors import StudioError
        original = copy.deepcopy(self.backend.doc)
        payload = {"providerID": "local", "baseURL": "http://localhost:9191/v1", "scope": "project"}
        for session, workspace in ((None, self.workspace), ("other", self.workspace), ("owned", self.home), ("owned", "C:\\not-on-this-host")):
            with self.subTest(session=session, workspace=workspace), self.assertRaises(StudioError):
                self.host.save_provider(payload, session_id=session, workspace=str(workspace))
        self.host.save_provider(payload, session_id="owned", workspace=str(self.workspace))
        self.assertIn("custom:local", self.host.providers(session_id="owned", workspace=str(self.workspace)))
        self.assertNotIn("custom:local", self.host.providers())
        self.assertEqual(self.backend.doc, original)

    def test_corrupt_config_fails_closed(self):
        from studio.errors import StudioError
        self.backend.doc = ["broken root"]
        with self.assertRaises(StudioError):
            self.host.save_provider({"providerID": "new", "baseURL": "https://example.test/v1"})
        self.assertEqual(self.backend.writes, 0)

    def test_refresh_merges_model_metadata_without_erasing_existing_tuning(self):
        self.host.merge_discovery("custom:mixed", {"nativeModels": [{"id": "one", "name": "One", "limit": {"context": 12000}}, {"id": "two", "name": "Two"}], "rawById": {"one": {"id": "one", "supported_endpoints": ["/v1/responses"]}}})
        entry = self.backend.doc["providers"]["mixed"]
        self.assertEqual(entry["models"]["one"]["context_length"], 9000)
        self.assertEqual(entry["models"]["one"]["unknown"], 7)
        self.assertIn("two", entry["models"])
        self.assertEqual(entry["extra_headers"], {"X-Account": "private-header"})
        self.assertEqual(self.host.cached_metadata("custom:mixed", "one")["supported_endpoints"], ["/v1/responses"])

    def test_agent_add_never_accepts_key_or_new_origin(self):
        from studio.errors import StudioError
        for payload in (
            {"providerID": "new", "baseURL": "https://new.test/v1"},
            {"providerID": "new", "baseURL": "https://example.test/v1", "apiKey": "hidden"},
        ):
            with self.assertRaises(StudioError):
                self.host.authorize_agent_provider(payload)
        allowed = self.host.authorize_agent_provider({"providerID": "new", "baseURL": "https://example.test/v2"})
        self.assertNotIn("apiKey", allowed)

    def test_stale_discovery_cannot_overwrite_changed_provider(self):
        from studio.errors import StudioError
        source = self.host.providers()["custom:mixed"]
        self.backend.doc["providers"]["mixed"]["api"] = "https://changed.test/v1"
        with self.assertRaises(StudioError) as caught:
            self.host.merge_discovery("custom:mixed", {"nativeModels": [{"id": "two"}]}, expected=source)
        self.assertEqual(caught.exception.code, "conflict")
        self.assertNotIn("two", self.backend.doc["providers"]["mixed"]["models"])

    def test_native_save_and_refresh_preserve_raw_references_and_reject_real_conflicts(self):
        from studio.errors import StudioError
        from studio.host import WORKSPACES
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
        raw = {"api": "${env:STUDIO_TEST_URL}", "api_key": "${STUDIO_TEST_KEY}", "extra_headers": {"X-Test": "${env:STUDIO_TEST_HEADER}"}, "unknown": "${STUDIO_TEST_KEY}", "models": {"one": {}}}
        self.host._backend = None
        with patch.dict(sys.modules, {"hermes_cli": types.ModuleType("hermes_cli"), "hermes_cli.config": config}), patch.dict(os.environ, {"STUDIO_TEST_URL": "https://example.test/v1", "STUDIO_TEST_KEY": "synthetic-key", "STUDIO_TEST_HEADER": "synthetic-header"}), patch.object(self.host, "backend", return_value=self.backend), patch.object(self.host, "_write", side_effect=lambda updates: self.backend.write_changes(self.home, types.SimpleNamespace(set=updates, unset=()))):
            for scope in ("global", "project"):
                with self.subTest(scope=scope):
                    self.backend.doc["providers"]["mixed"] = copy.deepcopy(raw)
                    workspace = str(self.workspace) if scope == "project" else None
                    if workspace:
                        self.host.store().transaction(lambda state: state.update({WORKSPACES: {workspace: {"providers": {"mixed": copy.deepcopy(raw)}}}}))
                    kwargs = {"session_id": "owned", "workspace": workspace}
                    source = self.host.providers(**kwargs)["custom:mixed"]
                    self.host.merge_discovery("custom:mixed", {"nativeModels": [{"id": "one"}]}, expected=source, **kwargs)
                    self.assertEqual(self.host.providers(**kwargs)["custom:mixed"]["entry"], raw)
                    self.host.save_provider({"providerID": "mixed", "baseURL": "https://example.test/v1", "overwrite": True, "scope": scope, "name": "Renamed"}, expected=source, **kwargs)
                    saved = self.host.providers(**kwargs)["custom:mixed"]
                    self.assertEqual(saved["entry"], {**raw, "name": "Renamed"})
                    self.host.merge_discovery("custom:mixed", {"nativeModels": [{"id": "two"}]}, expected=saved, **kwargs)
                    refreshed = self.host.providers(**kwargs)["custom:mixed"]["entry"]
                    self.assertEqual(refreshed, {**raw, "name": "Renamed", "models": {"one": {}, "two": {}}})
                    with self.assertRaises(StudioError) as caught:
                        self.host.merge_discovery("custom:mixed", {"nativeModels": [{"id": "three"}]}, expected=saved, **kwargs)
                    self.assertEqual(caught.exception.code, "conflict")
                    with self.assertRaises(StudioError) as caught:
                        self.host.save_provider({"providerID": "mixed", "baseURL": "https://other.test/v1", "overwrite": True, "scope": scope}, **kwargs)
                    self.assertEqual(caught.exception.code, "approval_required")
                    if workspace:
                        self.assertEqual(self.backend.doc["providers"]["mixed"], raw)

    def test_discovery_keeps_dynamic_provider_refreshable(self):
        self.backend.doc["providers"]["mixed"]["models"] = {}
        self.host.merge_discovery("custom:mixed", {"nativeModels": [{"id": "new"}]})
        self.assertTrue(self.backend.doc["providers"]["mixed"]["models_discovered"])

    def test_discovery_removes_only_retired_provider_managed_models(self):
        self.backend.doc["providers"]["mixed"]["models"] = {"manual": {}}
        self.host.merge_discovery("custom:mixed", {"nativeModels": [{"id": "manual"}, {"id": "retired"}, {"id": "edited"}]})
        self.backend.doc["providers"]["mixed"]["models"]["edited"] = {"name": "Pinned"}
        self.host.merge_discovery("custom:mixed", {"nativeModels": [{"id": "replacement"}]})
        self.assertEqual(self.backend.doc["providers"]["mixed"]["models"], {
            "manual": {}, "edited": {"name": "Pinned"}, "replacement": {},
        })

    def test_global_edit_does_not_copy_a_project_overlay_into_profile_config(self):
        project = {"providerID": "custom:mixed", "baseURL": "https://example.test/project", "scope": "project", "overwrite": True}
        self.host.save_provider(project, session_id="owned", workspace=str(self.workspace))
        self.host.save_provider({"providerID": "custom:mixed", "baseURL": "https://example.test/global", "scope": "global", "overwrite": True}, session_id="owned", workspace=str(self.workspace))
        self.assertEqual(self.backend.doc["providers"]["mixed"]["api"], "https://example.test/global")
        self.assertEqual(self.host.providers(session_id="owned", workspace=str(self.workspace))["custom:mixed"]["entry"]["api"], "https://example.test/project")

    def test_list_never_returns_credentials_or_headers(self):
        result = self.host.list_providers()
        self.assertEqual(result["providers"][0]["id"], "custom:mixed")
        self.assertEqual(result["providers"][0]["authSource"], "env")
        self.assertNotIn("private", str(result))
        self.assertNotIn("MIXED_KEY", str(result))

    def test_discovery_isolates_to_discovery_json_and_slims_raw_fields(self):
        entry = self.backend.doc["providers"]["mixed"]
        self.host.cache_discovery(
            "custom:mixed",
            entry,
            {
                "nativeModels": [{"id": "m1", "cost": [], "capabilities": {}}],
                "rawById": {
                    "m1": {
                        "id": "m1",
                        "context_length": 128000,
                        "pricing": {"prompt": "0.000001", "completion": "0.000002"},
                        "canonical_slug": "m1-canon",
                        "description": "HUGE " * 2000,
                        "extra_noise": {"a": [1, 2, 3]},
                    }
                },
            },
        )
        self.assertTrue((self.host.data_dir() / "discovery.json").exists())
        self.assertNotIn("hermes:discovery:v1", self.host.store().read())
        cached = self.host.cached_discovery("custom:mixed")
        self.assertIsNotNone(cached)
        raw = cached["rawById"]["m1"]
        self.assertEqual(raw["context_length"], 128000)
        self.assertEqual(raw["canonical_slug"], "m1-canon")
        self.assertNotIn("description", raw)
        self.assertNotIn("extra_noise", raw)

    def test_multi_api_keys_preserve_inline_switch_resolve_and_never_leak_raw_secrets(self):
        self.backend.doc["providers"]["mixed"].pop("key_env", None)
        self.backend.doc["providers"]["mixed"]["api_key"] = "sk-original-secret-1111"
        added = self.host.add_provider_key({
            "providerID": "custom:mixed",
            "label": "Backup Key",
            "apiKey": "sk-backup-secret-2222",
            "activate": False,
        })
        self.assertTrue(added["ok"])
        self.assertEqual(len(added["apiKeys"]), 2)
        labels = [k["label"] for k in added["apiKeys"]]
        self.assertEqual(labels, ["Default", "Backup Key"])
        # Raw secrets must never appear in RPC summaries or list_providers output.
        self.assertNotIn("sk-original-secret-1111", str(added))
        self.assertNotIn("sk-backup-secret-2222", str(added))
        listed = self.host.list_providers()
        self.assertNotIn("sk-original-secret-1111", str(listed))
        self.assertNotIn("sk-backup-secret-2222", str(listed))
        mixed_row = next(p for p in listed["providers"] if p["id"] == "custom:mixed")
        self.assertEqual(len(mixed_row["apiKeys"]), 2)
        backup_slot = next(k for k in mixed_row["apiKeys"] if k["label"] == "Backup Key")
        self.assertFalse(backup_slot["active"])
        self.assertEqual(self.host.resolve_provider_key("custom:mixed", backup_slot["id"]), "sk-backup-secret-2222")
        # Selecting the backup key updates active config.yaml api_key.
        switched = self.host.select_provider_key({"providerID": "custom:mixed", "keyId": backup_slot["id"]})
        self.assertTrue(switched["ok"])
        self.assertEqual(switched["activeApiKeyId"], backup_slot["id"])
        self.assertEqual(self.backend.doc["providers"]["mixed"]["api_key"], "sk-backup-secret-2222")
        # Removing active slot falls back to remaining Default slot.
        removed = self.host.remove_provider_key({"providerID": "custom:mixed", "keyId": backup_slot["id"]})
        self.assertTrue(removed["ok"])
        self.assertEqual(len(removed["apiKeys"]), 1)
        self.assertEqual(self.backend.doc["providers"]["mixed"]["api_key"], "sk-original-secret-1111")

    def test_env_ref_key_slot_bulk_import_rotation_cooldown_and_route_fingerprint(self):
        self.backend.doc["providers"]["mixed"].pop("key_env", None)
        self.backend.doc["providers"]["mixed"]["api_key"] = "sk-slot-alpha-1111"
        env_added = self.host.add_provider_key({
            "providerID": "custom:mixed",
            "label": "Env Key",
            "apiKey": "$MIXED_KEY",
            "activate": True,
        })
        self.assertTrue(env_added["ok"])
        self.assertEqual(self.backend.doc["providers"]["mixed"].get("key_env"), "MIXED_KEY")
        self.assertNotIn("api_key", self.backend.doc["providers"]["mixed"])
        env_slot = next(k for k in env_added["apiKeys"] if k["label"] == "Env Key")
        self.assertEqual(env_slot["source"], "env")
        self.assertEqual(env_slot["envVar"], "MIXED_KEY")
        self.assertEqual(self.host.resolve_provider_key("custom:mixed", env_slot["id"]), "private-key")

        imported = self.host.import_provider_keys({
            "providerID": "custom:mixed",
            "entries": [
                {"label": "Duplicate Alpha", "apiKey": "sk-slot-alpha-1111"},
                {"label": "Gamma", "apiKey": "sk-slot-gamma-3333"},
            ],
            "activateFirst": False,
        })
        self.assertTrue(imported["ok"])
        self.assertEqual(imported["imported"], 1)
        self.assertEqual(len(imported["apiKeys"]), 3)
        self.assertNotIn("sk-slot-gamma-3333", str(imported))

        policy = self.host.set_provider_key_policy({"providerID": "custom:mixed", "rotation": "failover"})
        self.assertEqual(policy["keyRotation"], "failover")

        before_fp = next(p for p in self.host.list_providers()["providers"] if p["id"] == "custom:mixed")["routeFingerprint"]
        rotated = self.host.rotate_provider_key({"providerID": "custom:mixed", "reason": "rate_limited", "cooldownSeconds": 120})
        self.assertTrue(rotated["ok"])
        self.assertNotEqual(rotated["activeApiKeyId"], env_slot["id"])
        cooled = next(k for k in rotated["apiKeys"] if k["id"] == env_slot["id"])
        self.assertEqual(cooled["health"]["status"], "rate_limited")
        self.assertGreater(cooled["health"]["cooldownUntil"], 0)
        after_fp = next(p for p in self.host.list_providers()["providers"] if p["id"] == "custom:mixed")["routeFingerprint"]
        self.assertNotEqual(before_fp, after_fp)

    def test_braced_env_ref_resolution_and_http_error_status_classification(self):
        from studio.host import (
            HermesHost,
            classify_discovery_auth_status,
            classify_http_status,
            parse_env_ref,
        )
        # Support $VAR, ${VAR}, and ${env:VAR} references
        self.assertEqual(parse_env_ref("$COLAB_KEY"), "COLAB_KEY")
        self.assertEqual(parse_env_ref("${COLAB_KEY}"), "COLAB_KEY")
        self.assertEqual(parse_env_ref("${env:COLAB_KEY}"), "COLAB_KEY")
        self.assertIsNone(parse_env_ref("sk-literal-key"))

        # Dotenv fallback when secret is present in {home}/.env but not os.environ
        (self.home / ".env").write_text(
            'HERMES_PROVIDER_COLAB_QWEN4_API_KEY="colab-bridge-token-123"\n',
            encoding="utf-8",
        )
        self.backend.doc["providers"]["colab-qwen4"] = {
            "api": "http://127.0.0.1:18000/v1",
            "api_key": "${HERMES_PROVIDER_COLAB_QWEN4_API_KEY}",
            "discover_models": True,
            "models": {"qwen4-abliterated": {}},
            "models_discovered": True,
        }
        dotenv_host = HermesHost(
            backend=self.backend,
            home=lambda: self.home,
            data_dir=lambda: self.home / "plugin-data" / "model-studio",
        )
        self.assertEqual(dotenv_host.secret("HERMES_PROVIDER_COLAB_QWEN4_API_KEY"), "colab-bridge-token-123")
        # list_providers classifies ${VAR} as authSource='env' without leaking inline placeholder
        listed = {p["id"]: p for p in dotenv_host.list_providers()["providers"]}
        colab_row = listed["custom:colab-qwen4"]
        self.assertEqual(colab_row["authSource"], "env")
        self.assertEqual(colab_row["modelCount"], 1)
        self.assertNotIn("apiKeys", colab_row)

        # In test/_secret_lookup mode, credential() also resolves ${VAR} rather than returning literal placeholder
        self.backend.doc["providers"]["colab-qwen4"]["api_key"] = "${MIXED_KEY}"
        src = self.host.providers()["custom:colab-qwen4"]
        self.assertEqual(self.host.credential("custom:colab-qwen4", src), "private-key")

        # HTTP 5xx / http_error with configured key must NEVER map to auth_required
        self.assertEqual(classify_http_status(503, has_api_key=True), "offline")
        self.assertEqual(classify_http_status(500, has_api_key=True), "offline")
        self.assertEqual(classify_http_status(401, has_api_key=True), "auth_required")
        self.assertEqual(classify_http_status(403, has_api_key=True), "auth_required")
        self.assertEqual(classify_http_status(402, has_api_key=True), "quota_exhausted")
        self.assertEqual(classify_discovery_auth_status("http_error", has_api_key=True), "unreachable")
        self.assertEqual(classify_discovery_auth_status("http_error", has_api_key=False), "auth_required")
        self.assertEqual(classify_discovery_auth_status("auth_error", has_api_key=True), "auth_required")
        self.assertEqual(classify_discovery_auth_status("ok", has_api_key=True), "ok")

    def test_standalone_python_without_hermes_core_expands_env_vars_and_resolves_credentials(self):
        from studio.host import HermesHost, expand_env_vars
        (self.home / ".env").write_text(
            "DOTENV_TOKEN=dotenv-secret-42\nDOTENV_PORT=18080\n",
            encoding="utf-8",
        )
        blocked = {
            "hermes_cli": None,
            "hermes_cli.config": None,
            "hermes_cli.runtime_provider": None,
            "hermes_cli.runtime_provider_custom": None,
            "agent": None,
            "agent.secret_scope": None,
            "agent.credential_pool": None,
        }
        self.backend.doc["providers"]["standalone_braced"] = {
            "api": "http://127.0.0.1:${DOTENV_PORT}/v1",
            "api_key": "${DOTENV_TOKEN}",
        }
        self.backend.doc["providers"]["standalone_env_prefix"] = {
            "api": "http://127.0.0.1:${env:DOTENV_PORT}/v1",
            "api_key": "${env:DOTENV_TOKEN}",
        }
        self.backend.doc["providers"]["standalone_fallback"] = {
            "api": "http://127.0.0.1:18080/v1",
            "api_key": "${UNSET_STANDALONE_VAR}",
            "key_env": "DOTENV_TOKEN",
        }
        self.backend.doc["providers"]["standalone_missing"] = {
            "api": "http://127.0.0.1:18080/v1",
            "api_key": "${UNSET_STANDALONE_VAR}",
        }
        host = HermesHost(
            backend=self.backend,
            home=lambda: self.home,
            data_dir=lambda: self.home / "plugin-data" / "model-studio",
        )
        with patch.dict(sys.modules, blocked), patch.dict(os.environ, {"ENV_ONLY_KEY": "env-secret-99"}):
            expanded = expand_env_vars(
                {
                    "url": "http://127.0.0.1:${DOTENV_PORT}/v1",
                    "key": "${env:ENV_ONLY_KEY}",
                    "vault": "${vault:provider/key}",
                    "missing": "${UNSET_STANDALONE_VAR}",
                },
                home=self.home,
            )
            self.assertEqual(expanded["url"], "http://127.0.0.1:18080/v1")
            self.assertEqual(expanded["key"], "env-secret-99")
            self.assertEqual(expanded["vault"], "${vault:provider/key}")
            self.assertEqual(expanded["missing"], "${UNSET_STANDALONE_VAR}")
            providers = host.providers()
            self.assertEqual(host.credential("custom:standalone_braced", providers["custom:standalone_braced"]), "dotenv-secret-42")
            self.assertEqual(host.credential("custom:standalone_env_prefix", providers["custom:standalone_env_prefix"]), "dotenv-secret-42")
            self.assertEqual(host.credential("custom:standalone_fallback", providers["custom:standalone_fallback"]), "dotenv-secret-42")
            self.assertEqual(host.credential("custom:standalone_missing", providers["custom:standalone_missing"]), "")


if __name__ == "__main__":
    unittest.main()
