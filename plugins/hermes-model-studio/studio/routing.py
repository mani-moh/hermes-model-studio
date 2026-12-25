"""Pure endpoint routing helpers and public llm_request middleware (zero core overrides)."""
from __future__ import annotations

import copy
import json
from pathlib import Path
from contextvars import ContextVar

from .errors import StudioError
from .host import HermesHost, canonical_id, entry_url, models_dict, provider_api_mode, route_url

_WORKSPACE = ContextVar("model_studio_workspace", default=None)
_PROTECTED_REQUEST_KEYS = frozenset({"model", "messages", "input", "tools"})
_MODES = {
    "responses": "responses", "codex_responses": "responses", "openai_responses": "responses",
    "chat-completions": "chat-completions", "chat_completions": "chat-completions", "openai": "chat-completions",
    "anthropic-messages": "anthropic-messages", "anthropic_messages": "anthropic-messages", "anthropic": "anthropic-messages",
}
_WIRE = {"responses": "codex_responses", "chat-completions": "chat_completions", "anthropic-messages": "anthropic_messages"}


def protocol(value):
    return _MODES.get(value) if isinstance(value, str) else None


def detect_endpoint(metadata):
    if not isinstance(metadata, dict):
        return None
    # Mirror shared/endpoints.ts: accept only unambiguous fixed route tokens.
    values = [metadata[key] for key in ("api_type", "apiType", "endpoint", "endpoint_type", "endpointType", "recommended_api", "recommendedApi") if key in metadata]
    for field in ("supported_endpoints", "supported_endpoint_types", "supportedEndpoints", "supportedEndpointTypes", "endpoints"):
        if field not in metadata:
            continue
        items = metadata[field]
        if field == "endpoints" and isinstance(items, dict):
            if not items or len(items) > 100:
                return None
            for key, route in items.items():
                if not isinstance(route, dict):
                    return None
                if route.get("status") == "unsupported":
                    continue
                path = route.get("path")
                if route.get("status") != "supported" or not isinstance(path, str) or not path.startswith("/"):
                    return None
                values.extend((key, path))
            continue
        if not isinstance(items, list) or len(items) > 100:
            return None
        values.extend("chat-completions" if field == "supported_endpoint_types" and value == "openai" else value for value in items)
    found = set()
    for value in values:
        if not isinstance(value, str):
            return None
        value = value.strip().lower().removesuffix("/")
        if value in ("responses", "/responses", "/v1/responses", "openai-response", "openai-responses", "openai_responses", "openai_response"):
            found.add("responses")
        elif value in ("openai-chat-completions", "openai_chat_completions", "chat-completions", "chat_completions", "chat/completions", "/chat/completions", "/v1/chat/completions"):
            found.add("chat-completions")
        elif value in ("anthropic-messages", "anthropic_messages", "/messages", "/v1/messages"):
            found.add("anthropic-messages")
        else:
            return None
    return next(iter(found)) if len(found) == 1 else None


def configured_protocol(entry, model, provider=None, *, model_config=None):
    if model_config is None:
        model_config = models_dict(entry).get(model, {})
    selected = protocol(model_config.get("api_mode") or model_config.get("transport"))
    if selected:
        return selected
    # Hermes documents api_key=None as the pure, no-I/O profile path.
    if provider:
        try:
            from providers import get_provider_profile
            profile = get_provider_profile(provider)
        except ImportError:
            profile = None
        if profile is not None:
            return protocol(profile.api_mode_for_model(model, api_key=None))
    return None


def endpoint_info(host, identity, entry, model, *, workspace=None, state=None):
    state = host.store().read() if state is None else state
    ref = json.dumps([identity, model], ensure_ascii=False, separators=(",", ":"))
    mode = state.get("studio:model-endpoints:v1", {}).get(ref, "auto")
    if mode not in ("auto", "provider-default", "responses", "chat-completions", "anthropic-messages"):
        raise StudioError("corrupt_state", "Studio endpoint preferences are corrupt.")
    configured = configured_protocol(entry, model, identity, model_config=models_dict(entry).get(model, {}))
    detected = detect_endpoint(host.cached_metadata(identity, model, workspace=workspace, state=state, entry=entry))
    explicit_provider = protocol(provider_api_mode(entry))
    provider = explicit_provider or "chat-completions"
    effective = provider if mode == "provider-default" else protocol(mode) or configured or explicit_provider or detected or provider
    return {"mode": mode, "effective": effective, "detected": detected, "source": "manual" if mode != "auto" else "configured" if configured else "provider" if explicit_provider else "metadata" if detected else "provider", "editable": provider is not None, "supportsAnthropic": True}


def _workspace(host):
    if _WORKSPACE.get():
        return _WORKSPACE.get()
    ctx = getattr(host, "ctx", None)
    if ctx is not None:
        session_cwd = getattr(ctx, "session_cwd", None)
        if callable(session_cwd):
            try:
                value = session_cwd()
                return str(Path(value).resolve()) if value and Path(value).is_absolute() and Path(value).is_dir() else None
            except Exception:
                pass
    return None


def _normalize_provider_name(value):
    return str(value or "").strip().lower().replace(" ", "-")


def _custom_provider_aliases(name, key=""):
    aliases = set()
    for raw in (name, key):
        norm = _normalize_provider_name(raw)
        if not norm:
            continue
        bare = norm.removeprefix("custom:")
        aliases.add(bare)
        aliases.add("custom:" + bare)
    return aliases


def _shadowed_by_builtin(requested_norm):
    if requested_norm == "custom" or requested_norm.startswith("custom:"):
        return False
    try:
        from providers import get_provider_profile
        profile = get_provider_profile(requested_norm)
    except ImportError:
        return False
    if profile is None:
        return False
    canonical = getattr(profile, "name", None) or getattr(profile, "id", None) or ""
    return str(canonical).strip().lower() == requested_norm


def _named_custom_provider_config_path(requested_provider, config):
    """Pure-Python equivalent of named_custom_provider_config_path using public providers API."""
    if not isinstance(requested_provider, str) or not isinstance(config, dict):
        return None
    requested_norm = _normalize_provider_name(requested_provider)
    if not requested_norm or requested_norm == "auto":
        return None
    shadowed = _shadowed_by_builtin(requested_norm)
    providers_map = config.get("providers")
    if isinstance(providers_map, dict):
        scan = (
            {k: v for k, v in providers_map.items() if isinstance(k, str) and _normalize_provider_name(k) == requested_norm}
            if shadowed
            else providers_map
        )
        for ep_name, entry in scan.items():
            if not isinstance(entry, dict) or entry.get("enabled") is False:
                continue
            if requested_norm not in _custom_provider_aliases(str(entry.get("name", "") or ep_name), str(ep_name)):
                continue
            if not entry_url(entry):
                continue
            return ("providers", ep_name)
    if shadowed:
        return None
    custom_list = config.get("custom_providers")
    if isinstance(custom_list, list):
        for idx, entry in enumerate(custom_list):
            if not isinstance(entry, dict) or entry.get("enabled") is False:
                continue
            if not entry_url(entry) or not entry.get("name"):
                continue
            key = entry.get("provider_key") or entry["name"]
            if requested_norm in _custom_provider_aliases(str(entry.get("name", "")), str(key)):
                return ("custom_providers", idx)
    return None


def _exact_source(host, provider, config, workspace):
    path = _named_custom_provider_config_path(provider, config)
    if path is None:
        return None
    entry = config[path[0]][path[1]]
    key = path[1] if path[0] == "providers" else entry.get("provider_key") or entry.get("name")
    return canonical_id(key), entry


def _selected(host, provider, model, config, explicit_url, *, workspace=None, actual_url=None):
    if not model:
        return None
    source = _exact_source(host, provider, config, workspace)
    if source is None:
        return None
    identity, entry = source
    expected = route_url(entry_url(entry))
    if explicit_url and route_url(explicit_url) != expected:
        return None
    if actual_url and route_url(actual_url) != expected:
        return None
    info = endpoint_info(host, identity, entry, model, workspace=workspace)
    return _WIRE.get(info["effective"])


def _matching_source(host, provider, config, explicit_url=None, actual_url=None, workspace=None):
    source = _exact_source(host, provider, config, workspace)
    if source is None:
        return None
    expected = route_url(entry_url(source[1]))
    if (explicit_url and route_url(explicit_url) != expected) or (actual_url and route_url(actual_url) != expected):
        return None
    return source


def variant_settings(model_config, variant):
    selected = model_config.get("studio_variants", {}).get(variant, {})
    if not isinstance(selected, dict) or not selected:
        return model_config
    result = {**model_config, **selected}
    for field in ("extra_body", "extra_headers", "studio_request"):
        if field in selected:
            result[field] = {**model_config.get(field, {}), **selected[field]}
    return result


def _effort(config):
    agent = config.get("agent", {})
    raw = agent.get("reasoning_effort") if isinstance(agent, dict) else None
    if raw is False or isinstance(raw, dict) and raw.get("enabled") is False:
        return "none"
    return raw.get("effort") if isinstance(raw, dict) else raw


def _model_settings(source, model, variant=None, *, models=None):
    entry = source[1]
    if models is None:
        models = models_dict(entry)
    model_config = variant_settings(models.get(model, {}), variant)
    if entry.get("studio_unsupported") or model_config.get("studio_unsupported"):
        raise StudioError("unsupported_parameter", "Imported provider settings cannot be represented by this Hermes route. Review them before generation.")
    request = {**copy.deepcopy(entry.get("studio_request", {})), **copy.deepcopy(model_config.get("studio_request", {}))}
    body = {**copy.deepcopy(entry.get("extra_body", {})), **copy.deepcopy(model_config.get("extra_body", {}))}
    headers = {**copy.deepcopy(entry.get("extra_headers", {})), **copy.deepcopy(model_config.get("extra_headers", {}))}
    if "model" in body or "messages" in body or "input" in body:
        raise StudioError("unsupported_parameter", "Provider body overrides the selected model or prompt. Review it before generation.")
    return request, body, headers


def _merge_request(base, request, body, headers):
    result = {**base, **request}
    if body or base.get("extra_body"):
        result["extra_body"] = {**base.get("extra_body", {}), **body}
    if headers:
        result["extra_headers"] = {**base.get("extra_headers", {}), **headers}
    return result


def _validate_responses_request(mode, request):
    if mode == "codex_responses" and set(request) - {"temperature", "top_p", "max_tokens", "parallel_tool_calls", "store", "service_tier", "reasoning_effort"}:
        raise StudioError("unsupported_parameter", "Imported scalar settings cannot be represented by this Responses route. Review them before generation.")


def _responses_request(request, effort):
    result = dict(request)
    if "max_tokens" in result:
        result["max_output_tokens"] = result.pop("max_tokens")
    if "reasoning_effort" in result:
        configured = result.pop("reasoning_effort")
        if effort is None:
            result["reasoning"] = {"effort": configured}
    return result


def _resolve_source(host, provider, config, *, explicit_url=None, actual_url=None, workspace=None):
    source = _matching_source(host, provider, config, explicit_url=explicit_url, actual_url=actual_url, workspace=workspace)
    if source is not None:
        return source
    # Hermes main-turn middleware receives agent.provider == "custom" for named custom routes.
    # Disambiguate strictly by configured active provider or an unambiguous exact URL match.
    if isinstance(provider, str) and provider.strip().lower() == "custom" and actual_url:
        try:
            target_route = route_url(actual_url)
        except StudioError:
            return None
        configured_main = config.get("model", {}).get("provider") if isinstance(config.get("model"), dict) else None
        if isinstance(configured_main, str) and configured_main and configured_main.strip().lower() != "custom":
            matched = _matching_source(host, configured_main, config, explicit_url=explicit_url, actual_url=actual_url, workspace=workspace)
            if matched is not None:
                return matched
        matches = []
        for item in host.providers(config=config).values():
            url = entry_url(item["entry"])
            if not url:
                continue
            try:
                if route_url(url) == target_route:
                    matches.append((canonical_id(item["key"]), item["entry"]))
            except StudioError:
                continue
        if len(matches) == 1:
            return matches[0]
    return None


def apply_runtime_overrides(host, runtime, *, provider, model=None, config=None, explicit_base_url=None, workspace=None):
    """Purely apply Model Studio wire/parameter/header overrides to a resolved runtime dict."""
    if not isinstance(runtime, dict):
        return runtime
    workspace = _workspace(host) if workspace is None else workspace
    effective = host.effective_config(config, workspace=workspace)
    target_model = model or runtime.get("model")
    actual_url = runtime.get("base_url")
    source = _resolve_source(host, provider, effective, explicit_url=explicit_base_url, actual_url=actual_url, workspace=workspace)
    if source is None:
        return runtime
    mode = _selected(host, source[0], target_model, effective, explicit_base_url, workspace=workspace, actual_url=actual_url)
    effort = _effort(effective)
    request, body, headers = _model_settings(source, target_model, effort, models=models_dict(source[1]))
    _validate_responses_request(mode, request)
    result = {**runtime, **({"api_mode": mode} if mode else {})}
    if request or body:
        overrides = _merge_request(result.get("request_overrides", {}), request, body, {})
        result["request_overrides"] = _responses_request(overrides, effort) if mode == "codex_responses" else overrides
    if headers:
        result["extra_headers"] = {**result.get("extra_headers", {}), **headers}
    return result


def apply_llm_request(host, request, *, provider=None, model=None, base_url=None, api_mode=None, workspace=None, config=None, requested_provider=None):
    """Rewrite an outbound LLM request payload for an exact matching Model Studio route."""
    if not isinstance(request, dict):
        return None
    workspace = _workspace(host) if workspace is None else workspace
    effective = host.effective_config(config, workspace=workspace)
    target_model = model or request.get("model")
    if not isinstance(target_model, str) or not target_model:
        return None
    candidate_provider = requested_provider or provider
    source = _resolve_source(host, candidate_provider, effective, actual_url=base_url, workspace=workspace)
    if source is None:
        return None
    wire = _WIRE.get(protocol(api_mode)) if api_mode else _selected(host, source[0], target_model, effective, None, workspace=workspace, actual_url=base_url)
    effort = _effort(effective)
    studio_req, body, headers = _model_settings(source, target_model, effort, models=models_dict(source[1]))
    _validate_responses_request(wire, studio_req)
    if not studio_req and not body and not headers:
        return None
    try:
        updated = copy.deepcopy(request)
    except Exception:
        updated = dict(request)
    mapped_req = _responses_request(studio_req, effort) if wire == "codex_responses" else dict(studio_req)
    for key, value in mapped_req.items():
        if key in _PROTECTED_REQUEST_KEYS:
            continue
        if key == "reasoning" and "reasoning" in request:
            continue
        updated[key] = value
    if body:
        existing_body = request.get("extra_body") if isinstance(request.get("extra_body"), dict) else {}
        merged_body = {**existing_body, **body}
        # Explicit caller reasoning retains Hermes' effort/mandatory-reasoning policy.
        if "reasoning" in existing_body:
            merged_body["reasoning"] = existing_body["reasoning"]
        updated["extra_body"] = merged_body
    if headers:
        existing_headers = request.get("extra_headers") if isinstance(request.get("extra_headers"), dict) else {}
        updated["extra_headers"] = {**existing_headers, **headers}
    return {
        "request": updated,
        "source": "model-studio",
        "reason": f"Applied Model Studio request overrides for {source[0]}/{target_model}",
    }


def _resolve_middleware_workspace(ctx, host, session_id):
    if _WORKSPACE.get():
        return _WORKSPACE.get()
    if ctx is not None:
        session_cwd = getattr(ctx, "session_cwd", None)
        if callable(session_cwd):
            try:
                value = session_cwd()
                if value and Path(value).is_absolute() and Path(value).is_dir():
                    return str(Path(value).resolve())
            except Exception:
                pass
    if session_id:
        try:
            value = host.session_workspace(session_id)
            if value and Path(value).is_absolute() and Path(value).is_dir():
                return str(Path(value).resolve())
        except Exception:
            pass
    return _workspace(host)


def register_routing(ctx, *, host=None):
    """Register Model Studio's public llm_request middleware without modifying Hermes core."""
    host = host or HermesHost(ctx)
    owner = None
    if ctx is not None:
        manager = getattr(ctx, "_manager", None)
        owner = getattr(manager, "owner_home", None)
    active = True

    def enabled():
        return active and (owner is None or host.home() == Path(owner).resolve())

    def llm_request_middleware(request, *, provider=None, model=None, base_url=None, api_mode=None, session_id=None, requested_provider=None, **kwargs):
        if not enabled():
            return None
        workspace = _resolve_middleware_workspace(ctx, host, session_id)
        return apply_llm_request(
            host,
            request,
            provider=provider,
            model=model,
            base_url=base_url,
            api_mode=api_mode,
            workspace=workspace,
            requested_provider=requested_provider,
        )

    registration = ctx.register_middleware("llm_request", llm_request_middleware)

    def dispose():
        nonlocal active
        active = False
        dispose_fn = getattr(registration, "dispose", None)
        if callable(dispose_fn):
            dispose_fn()

    return dispose
