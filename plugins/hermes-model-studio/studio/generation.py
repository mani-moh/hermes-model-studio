"""One exact Hermes call. The owning process enforces cancellation and the wall clock."""
from __future__ import annotations
import copy
import math
import time

from .errors import StudioError, generation_failure
from .host import EFFORTS, route_url


def _merge_kwargs(base, patch):
    result = {**base, **patch}
    for key in ("extra_body", "extra_headers"):
        if key in base or key in patch:
            result[key] = {**base.get(key, {}), **patch.get(key, {})}
    return result


def _bounded_responses(client, kwargs, token_key):
    # The Hermes chat shim drops chat budgets during Responses conversion.
    # Use the same resolved client and route, translating the builder's cap once.
    if not hasattr(client, "responses"):
        raise ValueError("selected route cannot enforce an output limit")
    kwargs["max_output_tokens"] = kwargs.pop(token_key)
    kwargs["input"] = [msg for msg in kwargs.pop("messages") if msg["role"] != "system"]
    kwargs.update(instructions="Follow the user's request directly.", store=False, stream=True)
    if "reasoning_effort" in kwargs:
        kwargs["reasoning"] = {"effort": kwargs.pop("reasoning_effort")}
    stream = client.responses.create(**kwargs)
    parts = []
    try:
        for event in stream:
            if event.type == "response.output_text.delta":
                parts.append(event.delta)
            elif event.type == "response.completed" or (
                event.type == "response.incomplete"
                and getattr(getattr(event.response, "incomplete_details", None), "reason", None) == "max_output_tokens"
            ):
                final = event.response
                text = getattr(final, "output_text", None) or "".join(parts)
                return text, getattr(getattr(final, "usage", None), "output_tokens", None)
            elif event.type in ("error", "response.failed", "response.incomplete"):
                raise ValueError(getattr(getattr(event, "response", event), "error", None) or event.type)
        raise ValueError("Provider response did not complete")
    finally:
        if callable(getattr(stream, "close", None)):
            stream.close()


def generate_once(job, *, resolver=None, builder=None):
    client = None
    try:
        model = job["model"]
        max_output_tokens = job.get("maxOutputTokens")
        if max_output_tokens is not None and (
            isinstance(max_output_tokens, bool)
            or not isinstance(max_output_tokens, int)
            or not 1 <= max_output_tokens <= 32
        ):
            raise ValueError("invalid max_output_tokens")
        provider, model_id = model["providerID"], model["id"]
        model_config = job.get("modelConfig", {})
        runtime = job.get("runtime", {})
        if model_config.get("studio_unsupported") or runtime.get("studio_unsupported"):
            raise ValueError("unsupported parameter in migrated provider settings")
        variant = model.get("variant")
        if variant is not None and variant not in EFFORTS:
            raise ValueError("unsupported reasoning_effort")
        from .routing import variant_settings
        model_config = variant_settings(model_config, variant)
        if model_config.get("studio_unsupported"):
            raise ValueError("unsupported parameter in migrated variant settings")
        if resolver is None or builder is None:
            from agent.auxiliary_client import resolve_provider_client, _build_call_kwargs
            resolver = resolver or resolve_provider_client
            builder = builder or _build_call_kwargs
        mode = runtime.get("api_mode")
        bounded_responses = max_output_tokens is not None and mode == "codex_responses"
        # Named custom routes otherwise wrap even raw_codex clients. Request
        # the unwrapped SDK client, never send a chat call on a Responses route.
        client_mode = "chat_completions" if bounded_responses and provider.startswith("custom:") else mode
        client, resolved_model = resolver(provider, model=model_id, api_mode=client_mode, raw_codex=bounded_responses,
                                          explicit_base_url=runtime.get("base_url"), explicit_api_key=runtime.get("api_key"), main_runtime=runtime)
        if client is None or resolved_model != model_id:
            raise LookupError("Model not found on the selected provider")
        if runtime.get("base_url") and getattr(client, "base_url", None) and route_url(str(client.base_url)) != route_url(runtime["base_url"]):
            raise LookupError("Model not found on the selected provider route")
        reasoning = None if variant is None else {"enabled": False} if variant == "none" else {"enabled": True, "effort": variant}

        def generate(with_system=False):
            messages = ([{"role": "system", "content": "Follow the user's request directly."}] if with_system else []) + [{"role": "user", "content": job["prompt"]}]
            # Use Hermes' bounded reference projection for quick probes only. This
            # is a kwargs builder option, never a routing or accounting task.
            bounded = max_output_tokens is not None and mode in ("chat_completions", "codex_responses")
            kwargs = builder(provider, model_id, messages, timeout=240, reasoning_config=reasoning,
                             base_url=runtime.get("base_url"), max_tokens=max_output_tokens,
                             task="moa_reference" if bounded else None)
            if max_output_tokens is not None and mode == "anthropic_messages":
                # Hermes' shared builder uses URL/provider heuristics to decide
                # whether to forward max_tokens. A generic custom proxy URL can
                # hide the Anthropic wire, but this selected route is explicit.
                budgets = [max_output_tokens]
                budgets.extend(value for key in ("max_tokens", "max_completion_tokens")
                               if type(value := kwargs.get(key)) is int and value > 0)
                kwargs = {**kwargs, "max_tokens": min(budgets)}
            built = kwargs
            kwargs = _merge_kwargs(kwargs, runtime.get("request_overrides", {}))
            if runtime.get("extra_headers"):
                kwargs = _merge_kwargs(kwargs, {"extra_headers": runtime["extra_headers"]})
            kwargs = _merge_kwargs(kwargs, model_config.get("studio_request", {}))
            if model_config.get("extra_body"):
                kwargs = _merge_kwargs(kwargs, {"extra_body": model_config["extra_body"]})
            if model_config.get("extra_headers"):
                kwargs = _merge_kwargs(kwargs, {"extra_headers": model_config["extra_headers"]})
            if variant is not None:
                for key in ("reasoning_effort", "reasoning", "_reasoning_config", "thinking"):
                    if key in built:
                        kwargs[key] = built[key]
                    else:
                        kwargs.pop(key, None)
                for key in ("reasoning", "reasoning_effort", "thinking"):
                    if key in built.get("extra_body", {}):
                        kwargs.setdefault("extra_body", {})[key] = built["extra_body"][key]
                    elif "extra_body" in kwargs:
                        kwargs["extra_body"].pop(key, None)
            output_limit_applied = False
            if max_output_tokens is not None:
                token_keys = ("max_tokens", "max_completion_tokens", "max_output_tokens")
                builder_token_key = next((key for key in token_keys if key in built), None)
                if builder_token_key is None:
                    raise ValueError("unsupported parameter: selected route cannot enforce an output limit")
                # The SDK overlays extra_body last. Keep the strictest positive
                # budget, a single completion, and exactly the builder-selected key.
                limit = max_output_tokens
                for options in (kwargs, kwargs.get("extra_body", {})):
                    for key in token_keys:
                        configured = options.pop(key, None)
                        if type(configured) is int and configured > 0:
                            limit = min(limit, configured)
                    options.pop("n", None)
                    options.pop("best_of", None)
                kwargs[builder_token_key] = limit
                output_limit_applied = True
            # The selected route and effort outrank imported static settings.
            kwargs["model"] = model_id
            started = time.perf_counter()
            if bounded_responses:
                text, completion_tokens = _bounded_responses(client, kwargs, builder_token_key)
            else:
                response = client.chat.completions.create(**kwargs)
                choices = getattr(response, "choices", None)
                if not choices:
                    raise ValueError("Provider response has no choices")
                text = getattr(getattr(choices[0], "message", None), "content", None)
                usage = getattr(response, "usage", None)
                completion_tokens = usage.get("completion_tokens") if isinstance(usage, dict) else getattr(usage, "completion_tokens", None)
            elapsed = max(time.perf_counter() - started, 0.001)
            if max_output_tokens is not None and (not isinstance(text, str) or not text.strip()):
                raise ValueError("quick probe returned no visible text")
            provider_usage = isinstance(completion_tokens, int) and not isinstance(completion_tokens, bool) and completion_tokens >= 0
            if not provider_usage:
                completion_tokens = max(1, math.ceil(len(text) / 4)) if isinstance(text, str) and text else 0
            return {
                "ok": True,
                "text": text if isinstance(text, str) else None,
                "metrics": {
                    "elapsedMs": max(1, round(elapsed * 1000)),
                    "completionTokens": completion_tokens,
                    "tokensPerSecond": round(completion_tokens / elapsed, 1),
                    "tokenCountSource": "provider" if provider_usage else "estimated",
                    "outputLimitApplied": output_limit_applied,
                },
            }
        try:
            return generate()
        except Exception as first:
            if generation_failure(first)["error"].get("hint") == "instructions_required":
                return generate(True)
            raise
    except Exception as error:
        return generation_failure(error)
    finally:
        if client is not None:
            close = getattr(client, "close", None)
            if callable(close):
                try:
                    close()
                except Exception:
                    pass


def generate_job(job):
    """Run only in the owned worker; use Hermes' original auth and profile policy."""
    from agent.runtime_scope import bind_state, scope_for_profile
    from hermes_cli import runtime_provider as rp
    from .host import HermesHost, models_dict
    from .routing import apply_runtime_overrides, _WORKSPACE
    host = HermesHost()
    with bind_state(scope_for_profile(job["home"]), secrets=job["secretScope"], hydrate_secrets=False, terminal=False):
        workspace_token = _WORKSPACE.set(job.get("workspace"))
        try:
            model = job["model"]
            config = copy.deepcopy(job["config"])
            if job.get("workspace"):
                config = host.effective_config(config, workspace=job.get("workspace"), expand=False)
            if model.get("variant") is not None:
                config.setdefault("agent", {})["reasoning_effort"] = model["variant"]
            with rp.frozen_runtime_config(config):
                runtime = rp.resolve_runtime_provider(requested=model["providerID"], target_model=model["id"])
                declared = runtime.get("requested_provider")
                if declared and declared != model["providerID"]:
                    raise LookupError("Model not found on the selected provider")
                runtime = apply_runtime_overrides(
                    host,
                    runtime,
                    provider=model["providerID"],
                    model=model["id"],
                    config=config,
                    workspace=job.get("workspace"),
                )
                entries = host.providers(config=config)
                source = entries.get(model["providerID"])
                model_config = models_dict(source["entry"]).get(model["id"], {}) if source else {}
                return generate_once({**job, "runtime": runtime, "modelConfig": model_config})
        except Exception as error:
            return generation_failure(error)
        finally:
            _WORKSPACE.reset(workspace_token)
