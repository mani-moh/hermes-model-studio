import copy
import sys
import tempfile
import types
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "plugins" / "hermes-model-studio"))
from test_hermes_host import MemoryBackend


class RoutingTests(unittest.TestCase):
    def setUp(self):
        from studio.host import HermesHost
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.directory = Path(self.temp.name)
        self.backend = MemoryBackend({
            "providers": {
                "mixed": {
                    "api": "https://mixed.test/v1",
                    "transport": "chat_completions",
                    "models": {"configured": {"transport": "responses"}},
                }
            }
        })
        self.host = HermesHost(
            backend=self.backend,
            home=lambda: self.directory,
            data_dir=lambda: self.directory / "data",
        )
        self.middlewares = {}
        self.disposed = []

    def _make_runtime(self, *, provider="custom:mixed", model="configured", base_url=None):
        return {
            "provider": "custom",
            "requested_provider": provider,
            "api_mode": "chat_completions",
            "base_url": base_url or "https://mixed.test/v1",
            "api_key": "original-private",
            "model": model,
            "extra_headers": {"X-Private": "preserved"},
            "request_overrides": {"extra_body": {"kept": 1}},
        }

    def register(self, *, owner_home=None, session_cwd=None):
        from studio.routing import register_routing

        def reg_mw(kind, callback):
            self.middlewares[kind] = callback
            return types.SimpleNamespace(dispose=lambda: self.disposed.append(kind))

        ctx = types.SimpleNamespace(
            register_middleware=reg_mw,
            session_cwd=session_cwd,
            _manager=types.SimpleNamespace(owner_home=owner_home) if owner_home is not None else None,
        )
        dispose = register_routing(ctx, host=self.host)
        self.addCleanup(dispose)
        return dispose, self.middlewares["llm_request"]

    def preference(self, mode):
        self.host.store().transaction(
            lambda state: state.update({"studio:model-endpoints:v1": {'["custom:mixed","configured"]': mode}})
        )

    def test_anthropic_provider_is_not_silently_changed_to_chat(self):
        from studio.routing import apply_runtime_overrides
        entry = self.backend.doc["providers"]["mixed"]
        entry["api_mode"] = "anthropic_messages"
        runtime = self._make_runtime(model="messages-model")
        runtime["api_mode"] = "anthropic_messages"
        result = apply_runtime_overrides(self.host, runtime, provider="custom:mixed", model="messages-model")
        self.assertEqual(result["api_mode"], "anthropic_messages")
        self.assertEqual(result["base_url"], runtime["base_url"])
        self.assertEqual(result["extra_headers"], runtime["extra_headers"])

    def test_runtime_overrides_and_endpoint_info_honor_manual_choice_and_preserve_route(self):
        from studio.routing import apply_runtime_overrides, endpoint_info
        self.preference("chat-completions")
        runtime = apply_runtime_overrides(
            self.host,
            self._make_runtime(),
            provider="custom:mixed",
            model="configured",
        )
        self.assertEqual(runtime["api_mode"], "chat_completions")
        self.assertEqual(runtime["api_key"], "original-private")
        self.assertEqual(runtime["extra_headers"], {"X-Private": "preserved"})
        self.assertEqual(runtime["request_overrides"], {"extra_body": {"kept": 1}})

        self.preference("responses")
        runtime2 = apply_runtime_overrides(
            self.host,
            self._make_runtime(),
            provider="custom:mixed",
            model="configured",
        )
        self.assertEqual(runtime2["api_mode"], "codex_responses")
        info = endpoint_info(self.host, "custom:mixed", self.backend.doc["providers"]["mixed"], "configured")
        self.assertEqual(info["effective"], "responses")
        self.assertEqual(info["source"], "manual")

    def test_auto_precedence_configured_then_cached_metadata_then_default(self):
        from studio.routing import apply_runtime_overrides
        self.backend.doc["providers"]["mixed"].pop("transport", None)
        self.host.cache_discovery(
            "custom:mixed",
            self.backend.doc["providers"]["mixed"],
            {
                "rawById": {
                    "detected": {"supported_endpoints": ["/v1/responses"]},
                    "messages": {"supported_endpoints": ["/v1/messages"]},
                    "ambiguous": {"supported_endpoints": ["/v1/responses", "/v1/chat/completions"]},
                    "configured": {"endpoint": "chat_completions"},
                }
            },
        )
        for model, expected in (
            ("configured", "codex_responses"),
            ("detected", "codex_responses"),
            ("messages", "anthropic_messages"),
            ("ambiguous", "chat_completions"),
            ("looks-like-responses", "chat_completions"),
        ):
            with self.subTest(model=model):
                result = apply_runtime_overrides(
                    self.host,
                    self._make_runtime(model=model),
                    provider="custom:mixed",
                    model=model,
                )
                self.assertEqual(result["api_mode"], expected)
        self.preference("provider-default")
        default_res = apply_runtime_overrides(
            self.host,
            self._make_runtime(model="configured"),
            provider="custom:mixed",
            model="configured",
        )
        self.assertEqual(default_res["api_mode"], "chat_completions")

    def test_provider_api_mode_overrides_metadata_detection(self):
        from studio.routing import apply_runtime_overrides, endpoint_info
        self.host.cache_discovery(
            "custom:mixed",
            self.backend.doc["providers"]["mixed"],
            {"rawById": {"detected": {"supported_endpoints": ["/v1/responses"]}}},
        )
        self.backend.doc["providers"]["mixed"]["api_mode"] = "chat_completions"
        info = endpoint_info(self.host, "custom:mixed", self.backend.doc["providers"]["mixed"], "detected")
        self.assertEqual(info["effective"], "chat-completions")
        self.assertEqual(info["source"], "provider")
        runtime = apply_runtime_overrides(
            self.host,
            self._make_runtime(model="detected"),
            provider="custom:mixed",
            model="detected",
        )
        self.assertEqual(runtime["api_mode"], "chat_completions")
        self.backend.doc["providers"]["mixed"]["api_mode"] = "codex_responses"
        runtime2 = apply_runtime_overrides(
            self.host,
            self._make_runtime(model="detected"),
            provider="custom:mixed",
            model="detected",
        )
        self.assertEqual(runtime2["api_mode"], "codex_responses")

    def test_legacy_provider_transports_override_conflicting_metadata(self):
        from studio.routing import apply_runtime_overrides, endpoint_info
        entry = self.backend.doc["providers"]["mixed"]
        entry.pop("api_mode", None)
        entry["models"] = {}
        cases = (
            ("codex_responses", "responses", "/v1/chat/completions", "codex_responses"),
            ("chat_completions", "chat-completions", "/v1/responses", "chat_completions"),
            ("anthropic_messages", "anthropic-messages", "/v1/responses", "anthropic_messages"),
        )
        for transport, expected, conflicting_endpoint, expected_wire in cases:
            with self.subTest(transport=transport):
                entry["transport"] = transport
                model = f"model-{transport}"
                self.host.cache_discovery(
                    "custom:mixed", entry,
                    {"rawById": {model: {"supported_endpoints": [conflicting_endpoint]}}},
                )
                info = endpoint_info(self.host, "custom:mixed", entry, model)
                self.assertEqual(info["effective"], expected)
                self.assertEqual(info["source"], "provider")
                runtime = apply_runtime_overrides(
                    self.host, self._make_runtime(model=model),
                    provider="custom:mixed", model=model,
                )
                self.assertEqual(runtime["api_mode"], expected_wire)

    def test_auto_detection_and_per_model_preference_support_anthropic_messages(self):
        from studio.routing import apply_runtime_overrides, endpoint_info
        entry = self.backend.doc["providers"]["mixed"]
        entry.pop("transport", None)
        entry["models"] = {}
        self.host.cache_discovery(
            "custom:mixed",
            entry,
            {"rawById": {"messages": {"supported_endpoints": ["/v1/messages"]}}},
        )
        info = endpoint_info(self.host, "custom:mixed", entry, "messages")
        self.assertEqual(info["effective"], "anthropic-messages")
        self.assertEqual(info["source"], "metadata")
        self.assertTrue(info["editable"])
        runtime = apply_runtime_overrides(
            self.host, self._make_runtime(model="messages"), provider="custom:mixed", model="messages",
        )
        self.assertEqual(runtime["api_mode"], "anthropic_messages")

        self.preference("anthropic-messages")
        selected = endpoint_info(self.host, "custom:mixed", entry, "configured")
        self.assertEqual(selected["effective"], "anthropic-messages")

    def test_unrelated_provider_or_explicit_route_is_untouched(self):
        from studio.routing import apply_runtime_overrides
        self.backend.doc["providers"]["mixed"]["studio_request"] = {"temperature": 0.2}
        self.preference("responses")
        _, mw = self.register()
        for provider, url in (
            ("other", None),
            ("custom:mixed", "https://mixed.test/other"),
            ("custom:mixed", "https://other.test/v1"),
        ):
            with self.subTest(provider=provider, url=url):
                runtime = apply_runtime_overrides(
                    self.host,
                    self._make_runtime(provider=provider, base_url=url),
                    provider=provider,
                    model="configured",
                    explicit_base_url=url,
                )
                self.assertEqual(runtime["api_mode"], "chat_completions")
                res = mw(
                    {"model": "configured", "messages": []},
                    provider=provider,
                    model="configured",
                    base_url=url or "https://other.test/v1",
                )
                self.assertIsNone(res)

    def test_metadata_is_bound_to_endpoint_and_profile_and_unload_disables_middleware(self):
        from studio.routing import apply_runtime_overrides
        self.host.cache_discovery(
            "custom:mixed",
            self.backend.doc["providers"]["mixed"],
            {"rawById": {"cached": {"api_type": "responses"}}},
        )
        self.backend.doc["providers"]["mixed"]["studio_request"] = {"temperature": 0.25}
        dispose, mw = self.register()

        rewritten = mw(
            {"model": "cached", "messages": []},
            provider="custom:mixed",
            model="cached",
            base_url="https://mixed.test/v1",
            api_mode="chat_completions",
        )
        self.assertIsNotNone(rewritten)
        self.assertEqual(rewritten["request"]["temperature"], 0.25)
        self.assertEqual(rewritten["source"], "model-studio")

        self.backend.doc["providers"]["mixed"]["api"] = "https://mixed.test/changed"
        runtime = apply_runtime_overrides(
            self.host,
            self._make_runtime(model="cached", base_url="https://mixed.test/changed"),
            provider="custom:mixed",
            model="cached",
        )
        self.assertEqual(runtime["api_mode"], "chat_completions")

        self.directory = self.directory / "another-profile"
        self.directory.mkdir()
        self.preference("responses")
        self.assertEqual(
            self.host.store().read()["studio:model-endpoints:v1"],
            {'["custom:mixed","configured"]': "responses"},
        )

        dispose()
        self.assertEqual(self.disposed, ["llm_request"])
        self.assertIsNone(
            mw(
                {"model": "cached", "messages": []},
                provider="custom:mixed",
                model="cached",
                base_url="https://mixed.test/changed",
            )
        )

    def test_llm_request_middleware_merges_body_headers_scalars_and_preserves_caller_reasoning(self):
        self.backend.doc["providers"]["mixed"].update({
            "studio_request": {"temperature": 0.2},
            "extra_body": {"routing": "original", "reasoning": {"effort": "low"}},
            "extra_headers": {"X-Provider": "prov-header"},
        })
        self.backend.doc["providers"]["mixed"]["models"]["configured"].update({
            "extra_body": {"model_knob": 3},
            "extra_headers": {"X-Model": "private-model-header"},
            "studio_request": {"top_p": 0.9},
        })
        _, mw = self.register()
        base_req = {
            "model": "configured",
            "messages": [{"role": "user", "content": "hi"}],
            "extra_body": {"kept": 1, "reasoning": {"effort": "high"}},
            "extra_headers": {"X-Private": "preserved"},
        }
        original_copy = copy.deepcopy(base_req)
        out = mw(
            base_req,
            provider="custom:mixed",
            model="configured",
            base_url="https://mixed.test/v1",
            api_mode="chat_completions",
        )
        self.assertIsNotNone(out)
        req = out["request"]
        self.assertEqual(req["temperature"], 0.2)
        self.assertEqual(req["top_p"], 0.9)
        self.assertEqual(req["extra_body"], {"kept": 1, "routing": "original", "model_knob": 3, "reasoning": {"effort": "high"}})
        self.assertEqual(req["extra_headers"], {"X-Private": "preserved", "X-Provider": "prov-header", "X-Model": "private-model-header"})
        # Input payload must never be mutated in place.
        self.assertEqual(base_req, original_copy)

    def test_llm_request_middleware_disambiguates_generic_custom_provider_by_exact_base_url(self):
        self.backend.doc["providers"]["mixed"]["studio_request"] = {"temperature": 0.3}
        self.backend.doc["providers"]["mixed"]["models"]["configured"]["studio_variants"] = {
            "high": {"extra_body": {"variant_flag": "high"}, "extra_headers": {"X-Variant": "high"}}
        }
        self.backend.doc["agent"] = {"reasoning_effort": "high"}
        _, mw = self.register()
        out = mw(
            {"model": "configured", "messages": []},
            provider="custom",
            model="configured",
            base_url="https://mixed.test/v1",
            api_mode="chat_completions",
        )
        self.assertIsNotNone(out)
        self.assertEqual(out["request"]["temperature"], 0.3)
        self.assertEqual(out["request"]["extra_body"], {"variant_flag": "high"})
        self.assertEqual(out["request"]["extra_headers"], {"X-Variant": "high"})

    def test_discovery_metadata_cannot_cross_header_or_credential_changes(self):
        from studio.routing import apply_runtime_overrides
        self.backend.doc["providers"]["mixed"].pop("transport", None)
        self.host.cache_discovery(
            "custom:mixed",
            self.backend.doc["providers"]["mixed"],
            {"rawById": {"cached": {"api_type": "responses"}}},
        )
        res1 = apply_runtime_overrides(
            self.host,
            self._make_runtime(model="cached"),
            provider="custom:mixed",
            model="cached",
        )
        self.assertEqual(res1["api_mode"], "codex_responses")
        self.backend.doc["providers"]["mixed"]["extra_headers"] = {"X-Account": "another-account"}
        res2 = apply_runtime_overrides(
            self.host,
            self._make_runtime(model="cached"),
            provider="custom:mixed",
            model="cached",
        )
        self.assertEqual(res2["api_mode"], "chat_completions")

    def test_responses_rejects_unrepresentable_scalar_before_inference(self):
        from studio.errors import StudioError
        from studio.routing import apply_runtime_overrides
        self.backend.doc["providers"]["mixed"]["studio_request"] = {"top_k": 4}
        _, mw = self.register()
        with self.assertRaisesRegex(StudioError, "Responses"):
            apply_runtime_overrides(
                self.host,
                self._make_runtime(model="configured"),
                provider="custom:mixed",
                model="configured",
            )
        with self.assertRaisesRegex(StudioError, "Responses"):
            mw(
                {"model": "configured", "input": []},
                provider="custom:mixed",
                model="configured",
                base_url="https://mixed.test/v1",
                api_mode="codex_responses",
            )

    def test_responses_middleware_and_runtime_use_responses_scalar_names(self):
        from studio.routing import apply_runtime_overrides
        self.backend.doc["providers"]["mixed"]["studio_request"] = {"max_tokens": 123, "reasoning_effort": "high"}
        runtime = apply_runtime_overrides(
            self.host,
            self._make_runtime(model="configured"),
            provider="custom:mixed",
            model="configured",
        )
        overrides = runtime["request_overrides"]
        self.assertNotIn("max_tokens", overrides)
        self.assertNotIn("reasoning_effort", overrides)
        self.assertEqual(overrides["max_output_tokens"], 123)
        self.assertEqual(overrides["reasoning"], {"effort": "high"})

        _, mw = self.register()
        out = mw(
            {"model": "configured", "input": []},
            provider="custom:mixed",
            model="configured",
            base_url="https://mixed.test/v1",
            api_mode="codex_responses",
        )
        self.assertIsNotNone(out)
        req = out["request"]
        self.assertNotIn("max_tokens", req)
        self.assertNotIn("reasoning_effort", req)
        self.assertEqual(req["max_output_tokens"], 123)
        self.assertEqual(req["reasoning"], {"effort": "high"})

        # Existing explicit caller reasoning must never be clobbered.
        out_explicit = mw(
            {"model": "configured", "input": [], "reasoning": {"effort": "low"}},
            provider="custom:mixed",
            model="configured",
            base_url="https://mixed.test/v1",
            api_mode="codex_responses",
        )
        self.assertEqual(out_explicit["request"]["reasoning"], {"effort": "low"})

    def test_owner_home_isolation_skips_foreign_profile(self):
        self.backend.doc["providers"]["mixed"]["studio_request"] = {"temperature": 0.2}
        other = self.directory / "other-home"
        other.mkdir()
        _, mw = self.register(owner_home=other)
        self.assertIsNone(
            mw(
                {"model": "configured", "messages": []},
                provider="custom:mixed",
                model="configured",
                base_url="https://mixed.test/v1",
            )
        )


if __name__ == "__main__":
    unittest.main()
