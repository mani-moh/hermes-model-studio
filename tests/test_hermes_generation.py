import importlib.util
import sys
import types
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "plugins" / "hermes-model-studio"))


class GenerationTests(unittest.TestCase):
    def test_quick_probe_caps_output_and_returns_measured_token_speed(self):
        from studio.generation import generate_once
        calls = []
        def create(**kwargs):
            calls.append(kwargs)
            return types.SimpleNamespace(
                choices=[types.SimpleNamespace(message=types.SimpleNamespace(content="OK"))],
                usage=types.SimpleNamespace(completion_tokens=2),
            )
        client = types.SimpleNamespace(chat=types.SimpleNamespace(completions=types.SimpleNamespace(create=create)))
        builder_calls = []
        def build(*args, **kwargs):
            builder_calls.append(kwargs)
            return {"model": "one", "messages": args[2], "max_tokens": kwargs["max_tokens"]}
        result = generate_once({
            "prompt": "Reply with exactly OK.",
            "maxOutputTokens": 12,
            "model": {"providerID": "custom:mixed", "id": "one"},
            "runtime": {"request_overrides": {"max_tokens": 64}},
        }, resolver=lambda *args, **kwargs: (client, "one"), builder=build)
        self.assertTrue(result["ok"])
        self.assertEqual(builder_calls[0]["max_tokens"], 12)
        self.assertEqual(builder_calls[0]["timeout"], 240)
        self.assertEqual(calls[0]["max_tokens"], 12)
        self.assertEqual(result["metrics"]["completionTokens"], 2)
        self.assertGreater(result["metrics"]["tokensPerSecond"], 0)

    def test_quick_probe_prevents_nested_overrides_from_defeating_the_budget(self):
        from studio.generation import generate_once
        calls = []
        def create(**kwargs):
            calls.append(kwargs)
            return types.SimpleNamespace(choices=[types.SimpleNamespace(message=types.SimpleNamespace(content="OK"))])
        client = types.SimpleNamespace(chat=types.SimpleNamespace(completions=types.SimpleNamespace(create=create)))
        body = {"max_tokens": 99, "max_output_tokens": 8, "n": 5, "other": "kept"}
        result = generate_once({
            "model": {"providerID": "custom:mixed", "id": "one"}, "prompt": "Say OK", "maxOutputTokens": 12,
            "runtime": {"api_mode": "chat_completions", "request_overrides": {"n": 3, "extra_body": body}},
        }, resolver=lambda *a, **kw: (client, "one"), builder=lambda *a, **kw: {"max_completion_tokens": 12})
        self.assertTrue(result["ok"])
        self.assertEqual(calls[0]["max_completion_tokens"], 8)
        self.assertEqual(calls[0]["extra_body"], {"other": "kept"})
        self.assertEqual(calls[0].get("n", 1), 1)
        self.assertEqual(body["max_tokens"], 99)

    def test_bounded_quick_probe_uses_anthropic_messages_adapter(self):
        from studio.generation import generate_once
        calls = []
        ns = types.SimpleNamespace
        def create(**kwargs):
            calls.append(kwargs)
            return ns(choices=[ns(message=ns(content="OK"))], usage=ns(completion_tokens=2))
        client = ns(chat=ns(completions=ns(create=create)))
        def resolve(provider, **kwargs):
            self.assertEqual(provider, "custom:mixed")
            self.assertEqual(kwargs["api_mode"], "anthropic_messages")
            self.assertFalse(kwargs["raw_codex"])
            return client, "claude-proxy-model"
        result = generate_once({
            "prompt": "Say OK.", "maxOutputTokens": 12,
            "model": {"providerID": "custom:mixed", "id": "claude-proxy-model"},
            "runtime": {"api_mode": "anthropic_messages", "base_url": "https://claude-proxy.test/v1"},
        }, resolver=resolve, builder=lambda *args, **kwargs: {
            "model": args[1], "messages": args[2], "max_tokens": kwargs["max_tokens"],
        })
        self.assertTrue(result["ok"], result)
        self.assertEqual(calls[0]["max_tokens"], 12)
        self.assertEqual(result["text"], "OK")

    @unittest.skipUnless(importlib.util.find_spec("agent") is not None, "Hermes runtime required for the real kwargs builder")
    def test_anthropic_quick_probe_caps_generic_proxy_when_hermes_builder_omits_limit(self):
        from agent.auxiliary_client import _build_call_kwargs
        from studio.generation import generate_once
        calls = []
        ns = types.SimpleNamespace
        client = ns(base_url="https://claude-proxy.test/v1", chat=ns(completions=ns(
            create=lambda **kwargs: calls.append(kwargs) or ns(
                choices=[ns(message=ns(content="OK"))], usage=ns(completion_tokens=2)),
        )))

        result = generate_once({
            "prompt": "Say OK.", "maxOutputTokens": 12,
            "model": {"providerID": "custom:mixed", "id": "claude-proxy-model"},
            "runtime": {"api_mode": "anthropic_messages", "base_url": "https://claude-proxy.test/v1"},
        }, resolver=lambda *args, **kwargs: (client, "claude-proxy-model"), builder=_build_call_kwargs)

        self.assertTrue(result["ok"], result)
        self.assertEqual(calls[0]["max_tokens"], 12)
        self.assertEqual(result["metrics"]["outputLimitApplied"], True)

    def test_bounded_responses_uses_exact_raw_endpoint_and_completed_text(self):
        from studio.generation import generate_once
        ns = types.SimpleNamespace
        requests = []
        def create(**kwargs):
            requests.append(kwargs)
            final = ns(output_text="OK", usage=ns(output_tokens=3))
            return iter([ns(type="response.completed", response=final)])
        def resolve(provider, **kwargs):
            self.assertTrue(kwargs["raw_codex"])
            self.assertEqual(provider, "custom:mixed")
            return ns(base_url="https://example.test/v1", responses=ns(create=create)), "one"
        def build(provider, model, messages, **kwargs):
            return {"messages": messages, "max_completion_tokens": kwargs["max_tokens"], "timeout": 30}
        result = generate_once({
            "model": {"providerID": "custom:mixed", "id": "one"}, "maxOutputTokens": 16, "prompt": "Say OK",
            "runtime": {"api_mode": "codex_responses", "base_url": "https://example.test/v1",
                        "extra_headers": {"X-Route": "chosen"}},
        }, resolver=resolve, builder=build)
        self.assertTrue(result["ok"], result)
        self.assertEqual(result["text"], "OK")
        self.assertEqual(result["metrics"]["completionTokens"], 3)
        self.assertEqual(len(requests), 1)
        self.assertEqual(requests[0]["model"], "one")
        self.assertEqual(requests[0]["input"], [{"role": "user", "content": "Say OK"}])
        self.assertEqual(requests[0]["extra_headers"], {"X-Route": "chosen"})
        self.assertEqual(requests[0]["max_output_tokens"], 16)
        self.assertTrue(requests[0]["stream"])
        self.assertFalse(requests[0]["store"])
        self.assertNotIn("max_completion_tokens", requests[0])

    def test_bounded_responses_keeps_text_when_output_budget_is_reached(self):
        from studio.generation import generate_once
        ns = types.SimpleNamespace

        def run_probe(text):
            events = []
            if text:
                events.append(ns(type="response.output_text.delta", delta=text))
            final = ns(output_text="", usage=ns(output_tokens=12),
                       incomplete_details=ns(reason="max_output_tokens"))
            events.append(ns(type="response.incomplete", response=final))
            client = ns(base_url="https://example.test/v1",
                        responses=ns(create=lambda **kwargs: iter(events)))
            return generate_once({
                "model": {"providerID": "custom:mixed", "id": "one"},
                "maxOutputTokens": 12,
                "prompt": "Say OK",
                "runtime": {"api_mode": "codex_responses", "base_url": "https://example.test/v1"},
            }, resolver=lambda *args, **kwargs: (client, "one"),
               builder=lambda provider, model, messages, **kwargs: {"messages": messages, "max_completion_tokens": 12})

        partial = run_probe("OK")
        self.assertTrue(partial["ok"], partial)
        self.assertEqual(partial["text"], "OK")
        self.assertEqual(partial["metrics"]["completionTokens"], 12)
        empty = run_probe("")
        self.assertFalse(empty["ok"])
        self.assertEqual(empty["error"]["hint"], "empty_output")

    def test_quick_probe_must_not_pass_empty_output(self):
        from studio.generation import generate_once
        ns = types.SimpleNamespace
        for text in (None, "", "   "):
            with self.subTest(text=text):
                client = ns(chat=ns(completions=ns(create=lambda **kw: ns(choices=[ns(message=ns(content=text))]))))
                result = generate_once({"model": {"providerID": "custom:mixed", "id": "one"},
                                        "prompt": "Say OK", "maxOutputTokens": 12},
                                       resolver=lambda *a, **kw: (client, "one"), builder=lambda *a, **kw: {"max_tokens": 12})
                self.assertFalse(result["ok"])
                self.assertEqual(result["error"]["hint"], "empty_output")

    def test_quick_probe_refuses_routes_that_cannot_enforce_its_output_cap(self):
        from studio.generation import generate_once
        calls = []
        client = types.SimpleNamespace(chat=types.SimpleNamespace(completions=types.SimpleNamespace(
            create=lambda **kwargs: calls.append(kwargs),
        )))
        result = generate_once({
            "prompt": "Reply with exactly OK.",
            "maxOutputTokens": 12,
            "model": {"providerID": "custom:mixed", "id": "one"},
            "runtime": {},
        }, resolver=lambda *args, **kwargs: (client, "one"), builder=lambda *args, **kwargs: {"model": "one"})
        self.assertFalse(result["ok"])
        self.assertEqual(result["error"]["hint"], "output_limit_unsupported")
        self.assertEqual(result["error"]["detail"], "This route cannot enforce the quick-test output cap, so no request was sent.")
        self.assertEqual(calls, [], "An unbounded probe must never be sent")

    def test_exact_model_effort_and_private_request_extras_reach_original_builder(self):
        from studio.generation import generate_once
        calls = []
        def create(**kwargs):
            calls.append(kwargs)
            return types.SimpleNamespace(choices=[types.SimpleNamespace(message=types.SimpleNamespace(content="probe answer"))])
        client = types.SimpleNamespace(base_url="https://example.test/v1", chat=types.SimpleNamespace(completions=types.SimpleNamespace(create=create)))
        def resolve(provider, **kwargs):
            self.assertEqual(provider, "custom:mixed")
            self.assertEqual(kwargs["model"], "one")
            self.assertEqual(kwargs["api_mode"], "codex_responses")
            return client, "one"
        def build(provider, model, messages, **kwargs):
            self.assertEqual(kwargs["reasoning_config"], {"enabled": True, "effort": "xhigh"})
            return {"model": model, "messages": messages, "extra_body": {"kept": 1, "reasoning": {"effort": "xhigh"}}}
        result = generate_once({"prompt": "probe", "model": {"providerID": "custom:mixed", "id": "one", "variant": "xhigh"}, "runtime": {"api_mode": "codex_responses", "base_url": "https://example.test/v1", "api_key": "private-key", "request_overrides": {"extra_body": {"custom": "body"}}}, "modelConfig": {"extra_headers": {"X-Private": "secret"}}}, resolver=resolve, builder=build)
        self.assertTrue(result["ok"])
        self.assertEqual(result["text"], "probe answer")
        self.assertEqual(result["metrics"]["tokenCountSource"], "estimated")
        self.assertEqual(calls[0]["model"], "one")
        self.assertEqual(calls[0]["extra_body"], {"kept": 1, "reasoning": {"effort": "xhigh"}, "custom": "body"})
        self.assertEqual(calls[0]["extra_headers"], {"X-Private": "secret"})

    def test_resolver_model_fallback_is_refused_before_inference(self):
        from studio.generation import generate_once
        def create(**kwargs):
            self.fail("inference must not run for a substituted model")
        client = types.SimpleNamespace(chat=types.SimpleNamespace(completions=types.SimpleNamespace(create=create)))
        result = generate_once({"prompt": "probe", "model": {"providerID": "custom:mixed", "id": "one"}, "runtime": {}}, resolver=lambda *args, **kwargs: (client, "unrelated"), builder=lambda *args, **kwargs: {})
        self.assertFalse(result["ok"])
        self.assertEqual(result["error"]["hint"], "not_found")

    def test_private_upstream_errors_are_classified_without_echoing(self):
        from studio.errors import generation_failure
        error = RuntimeError('private-api-key X-Credential=secret invalid reasoning_effort from https://private.internal')
        result = generation_failure(error)
        self.assertEqual(result["error"]["hint"], "reasoning_unsupported")
        self.assertNotIn("private", str(result))
        self.assertNotIn("secret", str(result))

    def test_unsupported_migrated_options_fail_before_generation(self):
        from studio.generation import generate_once
        def resolve(*args, **kwargs):
            self.fail("unsupported settings must be refused before credentials or inference")
        result = generate_once({"prompt": "probe", "model": {"providerID": "custom:mixed", "id": "one"}, "runtime": {}, "modelConfig": {"studio_unsupported": ["customSetting"]}}, resolver=resolve, builder=lambda *args, **kwargs: {})
        self.assertFalse(result["ok"])
        self.assertEqual(result["error"]["hint"], "unsupported_parameter")

    def test_explicit_effort_wins_over_imported_static_effort(self):
        from studio.generation import generate_once
        calls = []
        def create(**kwargs):
            calls.append(kwargs)
            return types.SimpleNamespace(choices=[types.SimpleNamespace(message=types.SimpleNamespace(content="ok"))])
        client = types.SimpleNamespace(chat=types.SimpleNamespace(completions=types.SimpleNamespace(create=create)))
        result = generate_once({"prompt": "probe", "model": {"providerID": "custom:mixed", "id": "one", "variant": "high"}, "runtime": {"request_overrides": {"extra_body": {"reasoning": {"effort": "low"}}}}, "modelConfig": {"studio_request": {"reasoning_effort": "minimal"}}}, resolver=lambda *args, **kwargs: (client, "one"), builder=lambda *args, **kwargs: {"model": "one", "extra_body": {"reasoning": {"effort": "high"}}})
        self.assertTrue(result["ok"])
        self.assertEqual(calls[0]["extra_body"]["reasoning"], {"effort": "high"})
        self.assertNotIn("reasoning_effort", calls[0])

    def test_imported_variant_body_and_headers_reach_selected_effort(self):
        from studio.generation import generate_once
        calls = []
        def create(**kwargs):
            calls.append(kwargs)
            return types.SimpleNamespace(choices=[types.SimpleNamespace(message=types.SimpleNamespace(content="ok"))])
        client = types.SimpleNamespace(chat=types.SimpleNamespace(completions=types.SimpleNamespace(create=create)))
        result = generate_once({"prompt": "probe", "model": {"providerID": "custom:mixed", "id": "one", "variant": "high"}, "runtime": {}, "modelConfig": {"extra_body": {"base": 1}, "studio_variants": {"high": {"extra_body": {"variant_knob": True}, "extra_headers": {"X-Variant": "private"}}}}}, resolver=lambda *args, **kwargs: (client, "one"), builder=lambda *args, **kwargs: {"model": "one"})
        self.assertTrue(result["ok"])
        self.assertEqual(calls[0]["extra_body"], {"base": 1, "variant_knob": True})
        self.assertEqual(calls[0]["extra_headers"], {"X-Variant": "private"})

    def test_http_402_classifies_as_billing_required(self):
        from studio.errors import generation_failure
        err = RuntimeError("opaque upstream failure")
        err.status_code = 402
        result = generation_failure(err)
        self.assertEqual(result["error"]["status"], 402)
        self.assertEqual(result["error"]["hint"], "billing_required")

    def test_http_403_usage_limit_classifies_as_billing_required(self):
        from studio.errors import generation_failure
        err = RuntimeError("HTTP 403 Forbidden: usage limit reached")
        err.status_code = 403
        result = generation_failure(err)
        self.assertEqual(result["error"]["status"], 403)
        self.assertEqual(result["error"]["hint"], "billing_required")

    def test_generate_worker_inherits_job_python_path(self):
        import json, subprocess, tempfile
        worker = Path(__file__).resolve().parents[1] / "plugins" / "hermes-model-studio" / "generate_worker.py"
        with tempfile.TemporaryDirectory() as tmp:
            extra = Path(tmp) / "fake_site"
            extra.mkdir()
            (extra / "agent").mkdir()
            (extra / "agent" / "__init__.py").write_text("", encoding="utf-8")
            (extra / "agent" / "runtime_scope.py").write_text(
                "import contextlib\n"
                "def scope_for_profile(h): return h\n"
                "@contextlib.contextmanager\n"
                "def bind_state(*a, **kw): yield\n",
                encoding="utf-8",
            )
            (extra / "agent" / "auxiliary_client.py").write_text(
                "def resolve_provider_client(provider, model=None, api_mode=None, **kw): return None, None\n",
                encoding="utf-8",
            )
            (extra / "hermes_cli").mkdir()
            (extra / "hermes_cli" / "__init__.py").write_text("", encoding="utf-8")
            (extra / "hermes_cli" / "runtime_provider_custom.py").write_text(
                "def _resolve_named_custom_runtime(requested_provider, target_model=None, config=None, **kw): return {}\n",
                encoding="utf-8",
            )
            (extra / "hermes_cli" / "runtime_provider.py").write_text(
                "import contextlib\n"
                "def _resolve_named_custom_runtime(requested_provider, target_model=None, config=None, **kw): return {}\n"
                "@contextlib.contextmanager\n"
                "def frozen_runtime_config(c): yield\n"
                "def resolve_runtime_provider(**kw): raise RuntimeError('rate limit reached')\n",
                encoding="utf-8",
            )
            job = {
                "prompt": "hi",
                "model": {"providerID": "p", "id": "m"},
                "home": tmp,
                "workspace": None,
                "config": {},
                "secretScope": {},
                "hermesRoot": tmp,
                "pythonPath": [str(extra)],
            }
            proc = subprocess.run(
                [sys.executable, str(worker)],
                input=json.dumps(job).encode("utf-8"),
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                timeout=15,
                check=True,
            )
            out = json.loads(proc.stdout.decode("utf-8"))
            self.assertEqual(out["ok"], False)
            self.assertEqual(out["error"]["hint"], "rate_limited")


if __name__ == "__main__":
    unittest.main()
