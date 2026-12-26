"""Single RPC service shared by native plugin calls and authenticated dashboard routes."""
from __future__ import annotations

import copy
import hashlib
import json
import os
import re
import sys
import threading
import time
import uuid
from collections import OrderedDict
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from urllib.parse import urlsplit
import urllib.error
import urllib.request

from .errors import StudioError, generation_failure
from .host import EFFORTS, HermesHost, canonical_id, display_url, entry_url, expand_env_vars, limit_metadata, models_dict, provider_api_mode, provider_key, route_fingerprint
from .process import NodeCore, process_env, run_json_process
from .routing import configured_protocol, endpoint_info, protocol
from .storage import MAX_STATE_BYTES, ProfileStore, StoreError, json_bytes
from .validation import VERIFICATION_BINDING, validate, validate_request
from .cancellation import RequestToken, cancel_request

_CORE_METHODS = {"settingsGet", "settingsUpdate", "preferencesGet", "preferencesUpdate", "quickTestList", "quickTestSave", "verificationList", "verificationSave", "verificationImport", "verificationClear", "styleBankList", "styleBankEnroll", "styleBankRemove", "analysis", "connectAnalysis", "modelEndpointSet", "endpointResolve"}
_READONLY_CORE = {"settingsGet", "preferencesGet", "quickTestList", "verificationList", "styleBankList", "catalog", "endpointResolve"}
_METHOD_STATE_KEYS = {
    "quickTestList": ("studio:quick-tests:v1",),
    "quickTestSave": ("studio:quick-tests:v1",),
    "settingsGet": ("studio:settings:v1",),
    "settingsUpdate": ("studio:settings:v1",),
    "preferencesGet": ("studio:favorites:v1",),
    "preferencesUpdate": ("studio:favorites:v1",),
    "verificationList": ("studio:verification:v1",),
    "verificationSave": ("studio:verification:v1",),
    "verificationImport": ("studio:verification:v1",),
    "verificationClear": ("studio:verification:v1",),
    "styleBankList": ("studio:style-bank:v1",),
    "styleBankEnroll": ("studio:style-bank:v1",),
    "styleBankRemove": ("studio:style-bank:v1",),
    "modelEndpointSet": ("studio:model-endpoints:v1",),
    "endpointResolve": ("studio:model-endpoints:v1",),
    "analysis": ("studio:analysis-cache:v1",),
    "connectAnalysis": ("studio:analysis-cache:v1",),
    "catalog": ("studio:settings:v1",),
}

# shortcut: catalog memo entries expire after 60s monotonic; inputs with no
# file signal (in-process pricing/Nous caches) lag at most this long. See _catalog_key.
_CATALOG_TTL_SECONDS = 60.0

_IDENTITY_FIELDS = ("canonical_slug", "artificial_analysis_id", "canonical_model_id")
_IDENTITY_MAX_LENGTH = 256


_LOOPBACK_HOSTS = frozenset({"127.0.0.1", "localhost", "::1"})
_GOOGLE_HIDDEN_MODELS = frozenset({
    "gemini-1.5-flash", "gemini-1.5-flash-8b", "gemini-1.5-pro",
    "gemini-2.0-flash", "gemini-2.0-flash-lite",
    "gemma-3-1b", "gemma-3-1b-it", "gemma-3-2b", "gemma-3-2b-it",
    "gemma-3-4b", "gemma-3-4b-it", "gemma-3-12b", "gemma-3-12b-it",
    "gemma-3-27b", "gemma-3-27b-it", "gemma-4-26b-a4b-it", "gemma-4-26b-it",
    "gemma-4-31b-it",
})


def _owner_secret_scope(home):
    """Resolve the owning profile's secret scope using public agent.secret_scope and hermes_constants."""
    from agent.secret_scope import build_profile_secret_scope, current_secret_scope
    from hermes_constants import get_hermes_home
    active = current_secret_scope()
    if active is not None:
        return dict(active)
    profile_scope = dict(build_profile_secret_scope(Path(home)))
    try:
        if Path(home).resolve() == Path(get_hermes_home()).resolve():
            merged = dict(os.environ)
            merged.update(profile_scope)
            return merged
    except OSError:
        pass
    return profile_scope


def _classify_key_error(message):
    text = str(message or "").lower()
    # Providers commonly return 403 for exhausted credit or usage quota. Prefer
    # an explicit billing/usage diagnosis over the generic HTTP authorization code.
    if "402" in text or any(re.search(pattern, text) for pattern in (
        r"insufficient.*(?:balance|credits?|funds?|quota|usage)",
        r"(?:balance|credits?|funds?)\s+(?:is\s+)?(?:exhausted|insufficient|depleted)",
        r"(?:quota|usage)[\s_-]*(?:limit|exhausted|exceeded|reached|depleted)",
        r"billing|payment required",
    )):
        return "billing_required"
    if any(tok in text for tok in ("401", "403", "unauthoriz", "invalid api key", "invalid_api_key", "forbidden", "authentication")):
        return "auth_failed"
    if any(tok in text for tok in ("429", "rate limit", "rate-limit", "too many requests")):
        return "rate_limited"
    return "error"


def _is_loopback_url(value):
    try:
        parsed = urlsplit(value)
        return parsed.scheme in ("http", "https") and (parsed.hostname or "").lower() in _LOOPBACK_HOSTS
    except (TypeError, ValueError):
        return False


def _identity_metadata(*sources):
    """First short non-empty plain string per identity field, in source order."""
    identity = {}
    for source in sources:
        if not isinstance(source, dict):
            continue
        for key in _IDENTITY_FIELDS:
            if key in identity:
                continue
            value = source.get(key)
            if isinstance(value, str) and value.strip() and len(value) <= _IDENTITY_MAX_LENGTH:
                identity[key] = value
    return identity


class StudioService:
    def __init__(self, ctx=None, *, host=None, core=None):
        self.ctx = ctx
        self.host = host or HermesHost(ctx)
        self.core = core or NodeCore(ctx)
        self._requests = {}
        self._lock = threading.Lock()
        self._closed = False
        # Bounded memo of the _catalog portion (file + live branches). The live
        # inventory branch is keyed on exact file stats plus a 60s TTL for its
        # in-memory-only inputs; LM-probe/stat failures bypass. See _catalog_key.
        self._catalog_cache = OrderedDict()
        self._catalog_cache_bytes = 0
        self._normalized_catalog_cache = OrderedDict()
        self._normalized_catalog_cache_bytes = 0

    def close(self):
        with self._lock:
            self._closed = True
            for event in self._requests.values():
                event.set()

    def cancel(self, request_id, session_id=None):
        if not isinstance(request_id, str) or not 1 <= len(request_id) <= 128:
            return {"ok": False, "cancelled": False}
        key = (str(self.host.home()), session_id, request_id)
        with self._lock:
            event = self._requests.get(key)
            if event is None and session_id is None:
                matches = [value for (profile, _, request), value in self._requests.items() if profile == str(self.host.home()) and request == request_id]
                event = matches[0] if len(matches) == 1 else None
            if event is not None:
                event.set()
        if event is not None:
            return {"ok": True, "cancelled": True}
        try:
            cancelled = cancel_request(self.host.data_dir(), request_id, session_id)
        except (StoreError, OSError):
            return {"ok": False, "cancelled": False}
        return {"ok": True, "cancelled": cancelled}

    def call(self, method, input, session_id=None, *, request_id=None, workspace=None, verification=None):
        key = None
        registered = False
        event = None
        try:
            validate_request(method, input, self.core.contract())
            if verification is not None:
                validate(verification, VERIFICATION_BINDING)
                if method != "generateText":
                    raise StudioError("invalid", "Verification binding requires a generation request.")
            if request_id is not None and (not isinstance(request_id, str) or not re.fullmatch(r"[A-Za-z0-9_.:-]{1,128}", request_id)):
                raise StudioError("invalid", "Invalid request ID.")
            key = (str(self.host.home()), session_id, request_id or uuid.uuid4().hex)
            with self._lock:
                if self._closed:
                    raise StudioError("cancelled", "Model Studio is unloading.")
                if key in self._requests:
                    raise StudioError("conflict", "This Model Studio request is already running.")
                event = RequestToken(self.host.data_dir(), key[2], session_id) if method in ("generateText", "providerSave", "providerTest", "providerRefresh", "providerKeysTestAll", "bridgeHealth", "analysis", "connectAnalysis") else threading.Event()
                self._requests[key] = event
                registered = True
            if method in ("providerSave", "providerRemove", "providerEndpointSet", "providerKeyAdd", "providerKeySelect", "providerKeyRemove", "providerKeysImport", "providerKeysTestAll", "providerKeyRotate", "providerKeyPolicySet") and input.get("scope", "global") == "global":
                workspace = None
            elif workspace is None and session_id:
                workspace = self.host.session_workspace(session_id)
            approved = self.host.workspace(session_id, workspace) if workspace is not None else None
            return self._dispatch(method, copy.deepcopy(input), session_id=session_id, workspace=approved, cancel=event, verification=copy.deepcopy(verification))
        except (StudioError, StoreError) as error:
            if method == "generateText":
                return generation_failure(error)
            return {"ok": False, "code": error.code, "message": str(error)}
        except (Exception, SystemExit):
            if method == "generateText":
                return generation_failure(RuntimeError())
            return {"ok": False, "code": "operation_failed", "message": "Model Studio could not complete the request. Check the selected profile configuration."}
        finally:
            if registered:
                with self._lock:
                    self._requests.pop(key, None)
                if isinstance(event, RequestToken):
                    try:
                        event.finish()
                    except OSError:
                        pass

    def _core(self, method, input, *, cancel, prepare=None, **kwargs):
        keys = _METHOD_STATE_KEYS.get(method)
        if method in _READONLY_CORE and prepare is None:
            snapshot = self.host.store().read_keys(keys) if keys is not None else self.host.store().read()
            output = self.core.run({"method": method, "input": input, "state": snapshot, **kwargs}, cancel=cancel)
            if output["state"] == snapshot:
                return output["result"]
            # Core unexpectedly mutated state; fall through to locked merge with the fresh transaction.
            def merge(current):
                for key in snapshot.keys() | output["state"].keys():
                    if snapshot.get(key) == output["state"].get(key):
                        continue
                    if key in snapshot and current.get(key) != snapshot[key]:
                        continue
                    if key not in snapshot and key in current:
                        continue
                    if key in output["state"]:
                        current[key] = output["state"][key]
                    else:
                        current.pop(key, None)
                return output["result"]
            return self.host.store().transaction(merge)
        if method in ("analysis", "connectAnalysis"):
            snapshot = self.host.store().read_keys(keys) if keys is not None else self.host.store().read()
            output = self.core.run({"method": method, "input": input, "state": snapshot, **kwargs}, cancel=cancel)
            if output["state"] == snapshot:
                return output["result"]
            def merge(current):
                for key in snapshot.keys() | output["state"].keys():
                    if snapshot.get(key) == output["state"].get(key):
                        continue
                    if key in snapshot and current.get(key) != snapshot[key]:
                        continue
                    if key not in snapshot and key in current:
                        continue
                    if key in output["state"]:
                        current[key] = output["state"][key]
                    else:
                        current.pop(key, None)
                return output["result"]
            return self.host.store().transaction(merge)
        def transaction(state):
            if prepare is not None:
                prepare(state)
            subset = {k: state[k] for k in keys if k in state} if keys is not None else state
            output = self.core.run({"method": method, "input": input, "state": subset, **kwargs}, cancel=cancel)
            if keys is not None:
                for key in set(keys) | set(output["state"].keys()):
                    if key in output["state"]:
                        state[key] = output["state"][key]
                    else:
                        state.pop(key, None)
            else:
                state.clear()
                state.update(output["state"])
            return output["result"]
        return self.host.store().transaction(transaction)

    def _dispatch(self, method, input, *, session_id, workspace, cancel, verification=None):
        if method == "providersList":
            return self.host.list_providers(session_id=session_id, workspace=workspace)
        if method == "bridgeHealth":
            return self._bridge_health(session_id=session_id, workspace=workspace, cancel=cancel)
        if method in ("providerSave", "providerTest", "providerRefresh", "providerRemove", "providerEndpointSet", "providerKeyAdd", "providerKeySelect", "providerKeyRemove", "providerKeysImport", "providerKeysTestAll", "providerKeyRotate", "providerKeyPolicySet"):
            return self._provider(method, input, session_id=session_id, workspace=workspace, cancel=cancel)
        if method == "catalog":
            if input.get("refresh"):
                self._provider("providerRefresh", {}, session_id=session_id, workspace=workspace, cancel=cancel)
            cache_key = self._catalog_key(workspace)
            norm_key = None
            if cache_key is not None:
                settings_slice = self.host.store().read_keys(("studio:settings:v1",))
                norm_key = (cache_key, json.dumps(settings_slice, sort_keys=True, separators=(",", ":")), bool(input.get("catalogOnly")))
                hit = self._normalized_catalog_cached(norm_key)
                if hit is not None:
                    return hit
            models, providers = self._catalog(session_id=session_id, workspace=workspace)
            result = self._core("catalog", input, models=models, providers=providers, cancel=cancel)
            post_key = self._catalog_key(workspace) if norm_key is not None else None
            if post_key is not None and (post_key == cache_key or (
                # If build_models_payload refreshed an ephemeral disk cache (indices 10..17)
                # while config, credentials, state, discovery, and keys stayed unchanged,
                # cache the freshly computed catalog under post_key so call #2 hits in <60ms.
                len(post_key) == len(cache_key)
                and post_key[:10] == cache_key[:10]
                and post_key[18:] == cache_key[18:]
            )):
                store_norm_key = (post_key, norm_key[1], norm_key[2])
                self._normalized_catalog_store(store_norm_key, result)
            return result
        if method == "generateText":
            if verification is not None:
                self._check_verification(verification, input["model"], session_id, workspace)
            result = self._generate(input, session_id=session_id, workspace=workspace, cancel=cancel)
            if verification is not None:
                self._check_verification(verification, input["model"], session_id, workspace)
            return result
        if method == "verificationBegin":
            model = input["model"]
            entries = self.host.providers(session_id=session_id, workspace=workspace)
            provenance = self._provenance(entries, model["providerID"], model["id"], model.get("variant"), workspace, self.host.store().read_keys(("studio:model-endpoints:v1",)))
            return {"ok": True, "provenance": provenance}
        if method == "modelEndpointSet":
            if input["mode"] in ("codex-cli", "claude-cli"):
                raise StudioError("invalid", "Codex CLI and Claude Code routes are available on OpenCode hosts only.")
            entries = self.host.providers(session_id=session_id, workspace=workspace)
            source = entries.get(input["providerID"])
            known = source is not None and input["modelID"] in models_dict(source["entry"])
            if source is not None and not known:
                catalog, _ = self._catalog(session_id=session_id, workspace=workspace)
                known = any(model["providerID"] == input["providerID"] and model["id"] == input["modelID"] for model in catalog)
            if not known or not endpoint_info(self.host, input["providerID"], source["entry"], input["modelID"], workspace=workspace)["editable"]:
                raise StudioError("invalid", "Endpoint switching requires a configured OpenAI-compatible model.")
        if method == "endpointResolve":
            entries = self.host.providers(session_id=session_id, workspace=workspace)
            source = entries.get(input["providerID"])
            entry = source["entry"] if source is not None else None
            known = entry is not None and input["modelID"] in models_dict(entry)
            if entry is not None and not known:
                catalog, _ = self._catalog(session_id=session_id, workspace=workspace)
                known = any(model["providerID"] == input["providerID"] and model["id"] == input["modelID"] for model in catalog)
            enriched = dict(input)
            if known and isinstance(entry, dict) and protocol(entry.get("api_mode") or entry.get("transport") or "chat_completions"):
                # Server-side enrichment for core's rich-input resolveEndpoint
                # (mirrors OpenCode resolveModelEndpoint): provider protocol from
                # the configured entry, per-model protocol, cached metadata.
                # Ungoverned/unknown rows stay bare so core returns editable:false.
                provider_mode = protocol(provider_api_mode(entry))
                enriched["providerProtocol"] = provider_mode or "chat-completions"
                enriched["providerExplicit"] = provider_mode is not None
                enriched["providerPackage"] = "@opencode/ai/providers/openai-compatible"
                enriched["supportsAnthropic"] = True
                configured = configured_protocol(entry, input["modelID"], input["providerID"], model_config=models_dict(entry).get(input["modelID"], {}))
                if configured:
                    enriched["configuredProtocol"] = configured
                    enriched["configuredPackage"] = "@opencode/ai/providers/openai-compatible/responses" if configured == "responses" else "@opencode/ai/providers/openai-compatible"
                metadata = self.host.cached_metadata(input["providerID"], input["modelID"], workspace=workspace, entry=entry)
                if isinstance(metadata, dict):
                    enriched["metadata"] = metadata
            return self._core(method, enriched, cancel=cancel)
        if method == "verificationImport":
            input["records"] = {ref: {**entry, "provenance": {"host": "opencode"}} for ref, entry in input["records"].items() if isinstance(entry, dict)}
        if method == "verificationList":
            read_state = self.host.store().read_keys(("studio:verification:v1", "studio:model-endpoints:v1", "hermes:workspaces:v1"))
            entries = self.host.providers(session_id=session_id, workspace=workspace, state=read_state)
            if not self._verifications_need_archive(read_state, entries, workspace):
                return self._core(method, input, cancel=cancel)
        if method in ("verificationSave", "verificationList"):
            def prepare(state):
                entries = self.host.providers(session_id=session_id, workspace=workspace, state=state)
                self._archive_verifications(state, entries, workspace)
                if method == "verificationSave":
                    entry = input["entry"]
                    current = self._provenance(entries, entry.get("providerID"), entry.get("modelID"), entry.get("variant"), workspace, state)
                    if entry.get("provenance") != current:
                        raise StudioError("stale_route", "The model route changed. Run a new manual check before saving evidence.")
            return self._core(method, input, cancel=cancel, prepare=prepare)
        if method == "settingsUpdate":
            result = self._core(method, input, cancel=cancel)
            self._normalized_catalog_purge()
            return result
        if method == "connectAnalysis":
            result = self._core(method, input, cancel=cancel)
            if result.get("connected"):
                from hermes_cli.config import require_env_writable, save_env_value
                require_env_writable("MODEL_STUDIO_ARTIFICIAL_ANALYSIS_API_KEY", "set")
                save_env_value("MODEL_STUDIO_ARTIFICIAL_ANALYSIS_API_KEY", input["key"])
            return result
        if method == "analysis":
            return self._core(method, input, credential=self.host.secret("MODEL_STUDIO_ARTIFICIAL_ANALYSIS_API_KEY"), cancel=cancel)
        if method in _CORE_METHODS:
            return self._core(method, input, cancel=cancel)
        if method in ("migrationImport", "migrationExport"):
            from .migration import import_bundle, export_bundle
            return import_bundle(self, input["bundle"], dry_run=input.get("dryRun", False), cancel=cancel) if method == "migrationImport" else export_bundle(self)
        if method == "sessionModel":
            raise StudioError("unsupported_host", "Read the active model through the authorized Hermes session config RPC.")
        raise StudioError("invalid", "Unknown Model Studio method.")

    def _check_verification(self, binding, model, session_id, workspace):
        selected = binding["model"]
        effort_matches = model.get("variant") == selected["variant"] if selected.get("variant") is not None else model.get("variant") in (None, "minimal")
        if any(selected[key] != model[key] for key in ("providerID", "id")) or not effort_matches:
            raise StudioError("stale_route", "The verification model or effort changed. Run a new manual check.")
        entries = self.host.providers(session_id=session_id, workspace=workspace)
        current = self._provenance(entries, selected["providerID"], selected["id"], selected.get("variant"), workspace, self.host.store().read_keys(("studio:model-endpoints:v1",)))
        if current["route"] != binding["route"]:
            raise StudioError("stale_route", "The model route changed. Run a new manual check.")

    def _provenance(self, entries, provider, model, variant, workspace, state):
        source = entries.get(provider)
        entry = source["entry"] if source else self.host.config()
        endpoint = endpoint_info(self.host, provider, entry, model, workspace=workspace, state=state)["effective"] if source else None
        key_env = entry.get("key_env") or entry.get("api_key_env")
        credential = self.host.secret(key_env) if isinstance(key_env, str) and key_env else None
        builtin_auth = None
        if source is None and self.host._backend is None:
            from providers import get_provider_profile
            from agent.credential_pool import read_credential_pool
            profile = get_provider_profile(provider)
            if profile is not None:
                endpoint = protocol(profile.api_mode_for_model(model, api_key=None) or profile.api_mode)
                builtin_auth = [{name: self.host.secret(name) for name in profile.env_vars if isinstance(name, str)}, read_credential_pool().get(provider)]
        route = hashlib.sha256(json.dumps([str(self.host.home()), workspace, provider, model, variant, entry, credential, builtin_auth, endpoint], ensure_ascii=False, sort_keys=True, separators=(",", ":"), default=str).encode()).hexdigest()
        fp = None
        if source is not None:
            _, active_key_id, _ = self.host._keys_summary_for(provider, entry, workspace=source.get("workspace"))
            fp = route_fingerprint(entry, active_key_id=active_key_id, protocol_name=endpoint)
        return {"host": "hermes", "route": route, "endpoint": endpoint, **({"routeFingerprint": fp} if fp else {})}

    def _verifications_need_archive(self, state, entries, workspace):
        records = state.get("studio:verification:v1", {})
        if not isinstance(records, dict):
            raise StudioError("corrupt_state", "Studio verification state is corrupt.")
        for ref, entry in records.items():
            if not isinstance(entry, dict):
                raise StudioError("corrupt_state", "Studio verification state is corrupt.")
            provenance = entry.get("provenance", {})
            try:
                parts = json.loads(ref)
            except (ValueError, TypeError):
                parts = []
            if parts and parts[0] in ("opencode", "hermes-history"):
                continue
            current = self._provenance(entries, entry.get("providerID"), entry.get("modelID"), entry.get("variant"), workspace, state)
            if provenance.get("host") == "hermes" and provenance.get("route") == current["route"]:
                continue
            return True
        return False

    def _archive_verifications(self, state, entries, workspace):
        records = state.get("studio:verification:v1", {})
        if not isinstance(records, dict):
            raise StudioError("corrupt_state", "Studio verification state is corrupt.")
        for ref, entry in list(records.items()):
            if not isinstance(entry, dict):
                raise StudioError("corrupt_state", "Studio verification state is corrupt.")
            provenance = entry.get("provenance", {})
            try:
                parts = json.loads(ref)
            except (ValueError, TypeError):
                parts = []
            if parts and parts[0] in ("opencode", "hermes-history"):
                continue
            current = self._provenance(entries, entry.get("providerID"), entry.get("modelID"), entry.get("variant"), workspace, state)
            if provenance.get("host") == "hermes" and provenance.get("route") == current["route"]:
                continue
            archive = json.dumps(["hermes-history", ref, provenance.get("route") or str(entry.get("checkedAt", "unknown"))], ensure_ascii=False, separators=(",", ":"))
            records[archive] = {**entry, "ref": archive}
            del records[ref]

    def _discover(self, input, source, *, cancel):
        from .host import base_url, origin, has_request_headers
        original = entry_url(source["entry"]) if source else None
        if source is not None and original:
            original = expand_env_vars(original, home=self.host.home())
        url = base_url(input.get("baseURL") or original)
        key = input.get("apiKey", "")
        key_id = input.get("keyId")
        if key and (not isinstance(key, str) or len(key) > 8192 or any(character in key for character in ("\r", "\n", "\0")) or key.startswith("«redacted") or key == "***"):
            raise StudioError("invalid", "Enter a complete provider credential.")
        if not key and key_id and input.get("providerID"):
            key = self.host.resolve_provider_key(input.get("providerID"), key_id, workspace=source.get("workspace") if source else None)
        headers = {}
        if source is not None:
            if origin(original) != origin(url):
                if has_request_headers(source["entry"]) or not key:
                    raise StudioError("approval_required", "Changing this provider origin requires credential and header review.")
            else:
                key = key or self.host.credential(input.get("providerID"), source)
                headers = source["entry"].get("extra_headers", {})
        job = {"method": "discover", "input": {"baseURL": url, **({"apiKey": key} if key else {}), **({"headers": headers} if headers else {})}, "secrets": [value for value in [key, *headers.values()] if isinstance(value, str)]}
        return self.core.run(job, cancel=cancel)["result"]

    def _bridge_health(self, *, session_id, workspace, cancel):
        entries = self.host.providers(session_id=session_id, workspace=workspace)
        targets = []
        for identity, source in entries.items():
            raw_url = entry_url(source["entry"])
            if not raw_url:
                continue
            raw_url = expand_env_vars(raw_url, home=self.host.home())
            if not _is_loopback_url(raw_url):
                continue
            targets.append((identity, source, raw_url.rstrip("/")))
        now_ms = int(time.time() * 1000)
        if not targets:
            return {"checkedAt": now_ms, "bridges": []}

        def probe_one(item):
            identity, source, raw_url = item
            entry = source["entry"]
            name = str(entry.get("name") or source["key"])
            if cancel.is_set():
                return {"providerID": identity, "name": name, "baseURL": display_url(raw_url), "ok": False, "status": "offline", "checkedAt": int(time.time() * 1000), "message": "Cancelled"}
            cred = ""
            try:
                cred = self.host.credential(identity, source)
            except Exception:
                cred = ""
            from .host import classify_http_status, parse_env_ref
            headers = {"Accept": "application/json"}
            if cred and not parse_env_ref(cred):
                headers["Authorization"] = f"Bearer {cred}"
            req = urllib.request.Request(raw_url + "/models", headers=headers, method="GET")
            started = time.perf_counter()
            try:
                with urllib.request.urlopen(req, timeout=2.0) as resp:
                    body = resp.read(256 * 1024)
                    latency = int((time.perf_counter() - started) * 1000)
                    model_count = None
                    try:
                        parsed = json.loads(body)
                        if isinstance(parsed, dict) and isinstance(parsed.get("data"), list):
                            model_count = len(parsed["data"])
                    except Exception:
                        pass
                    return {
                        "providerID": identity,
                        "name": name,
                        "baseURL": display_url(raw_url),
                        "ok": True,
                        "status": "online",
                        "latencyMs": latency,
                        **({"modelCount": model_count} if model_count is not None else {}),
                        "checkedAt": int(time.time() * 1000),
                        "message": "Online",
                    }
            except urllib.error.HTTPError as err:
                latency = int((time.perf_counter() - started) * 1000)
                code = int(getattr(err, "code", 0) or 0)
                try:
                    err.close()
                except Exception:
                    pass
                status = classify_http_status(code, has_api_key=bool(cred and not parse_env_ref(cred)))
                msg = "OAuth / login required" if status == "auth_required" else "Free quota exhausted (HTTP 402)" if status == "quota_exhausted" else f"HTTP {code}"
                return {"providerID": identity, "name": name, "baseURL": display_url(raw_url), "ok": False, "status": status, "latencyMs": latency, "checkedAt": int(time.time() * 1000), "message": msg}
            except Exception:
                latency = int((time.perf_counter() - started) * 1000)
                return {"providerID": identity, "name": name, "baseURL": display_url(raw_url), "ok": False, "status": "offline", "latencyMs": latency, "checkedAt": int(time.time() * 1000), "message": "Bridge unreachable"}

        with ThreadPoolExecutor(max_workers=min(4, len(targets))) as pool:
            bridges = list(pool.map(probe_one, targets))
        bridges.sort(key=lambda b: b["providerID"])
        return {"checkedAt": int(time.time() * 1000), "bridges": bridges}

    def _provider(self, method, input, *, session_id, workspace, cancel):
        if method in ("providerSave", "providerRemove", "providerEndpointSet", "providerKeyAdd", "providerKeySelect", "providerKeyRemove", "providerKeysImport", "providerKeysTestAll", "providerKeyRotate", "providerKeyPolicySet") and input.get("scope", "global") == "global":
            workspace = None
        if method in ("providerSave", "providerEndpointSet", "providerKeyAdd", "providerKeySelect", "providerKeyRemove", "providerKeysImport", "providerKeysTestAll", "providerKeyRotate", "providerKeyPolicySet") and input.get("scope") == "project":
            workspace = self.host.workspace(session_id, workspace, required=True)
        if method == "providerKeyAdd":
            result = self.host.add_provider_key(input, session_id=session_id, workspace=workspace)
            self._catalog_purge()
            return result
        if method == "providerKeySelect":
            result = self.host.select_provider_key(input, session_id=session_id, workspace=workspace)
            self._catalog_purge()
            return result
        if method == "providerKeyRemove":
            result = self.host.remove_provider_key(input, session_id=session_id, workspace=workspace)
            self._catalog_purge()
            return result
        if method == "providerKeysImport":
            result = self.host.import_provider_keys(input, session_id=session_id, workspace=workspace)
            self._catalog_purge()
            return result
        if method == "providerKeyPolicySet":
            result = self.host.set_provider_key_policy(input, session_id=session_id, workspace=workspace)
            self._catalog_purge()
            return result
        if method == "providerKeyRotate":
            result = self.host.rotate_provider_key(input, session_id=session_id, workspace=workspace)
            self._catalog_purge()
            return result
        entries = self.host.providers(session_id=session_id, workspace=workspace)
        identity = canonical_id(provider_key(input["providerID"])) if input.get("providerID") else None
        source = entries.get(identity)
        if method == "providerKeysTestAll":
            if source is None:
                raise StudioError("not_found", "Provider is not configured in this scope.")
            summaries, _, _ = self.host._keys_summary_for(identity, source["entry"], workspace=source.get("workspace"))
            slots = [s for s in summaries if s.get("id")]
            if not slots:
                raise StudioError("not_found", "No API keys configured for this provider.")

            def test_slot(slot):
                now_ms = int(time.time() * 1000)
                slot_label = str(slot.get("label") or "API Key")
                if cancel.is_set():
                    return {"keyId": slot["id"], "label": slot_label, "ok": False, "status": "unknown", "message": "Cancelled"}
                req = {"providerID": identity}
                if slot.get("source") != "inline":
                    req["keyId"] = slot["id"]
                try:
                    output = self._discover(req, source, cancel=cancel)
                    items = output.get("nativeModels", [])
                    ok = bool(items)
                    latency = output.get("latencyMs")
                    status = "ok" if ok else "error"
                    msg = f"{len(items)} models" if ok else "No models returned"
                    health = {"status": status, "checkedAt": now_ms, **({"latencyMs": int(latency)} if isinstance(latency, (int, float)) else {}), "message": msg}
                    self.host.record_provider_key_health(identity, slot["id"], health, workspace=source.get("workspace"))
                    return {"keyId": slot["id"], "label": slot_label, "ok": ok, "status": status, **({"latencyMs": int(latency)} if isinstance(latency, (int, float)) else {}), "message": msg}
                except (StudioError, StoreError) as err:
                    status = _classify_key_error(str(err))
                    health = {"status": status, "checkedAt": now_ms, "message": str(err)[:160]}
                    self.host.record_provider_key_health(identity, slot["id"], health, workspace=source.get("workspace"))
                    return {"keyId": slot["id"], "label": slot_label, "ok": False, "status": status, "message": str(err)[:160]}

            with ThreadPoolExecutor(max_workers=min(4, len(slots))) as pool:
                results = list(pool.map(test_slot, slots))
            refreshed, active_id, rotation = self.host._keys_summary_for(identity, source["entry"], workspace=source.get("workspace"))
            ok_count = sum(1 for item in results if item.get("ok"))
            return {
                "ok": True,
                "message": f"Tested {len(results)} key(s): {ok_count} healthy.",
                "apiKeys": refreshed,
                "activeApiKeyId": active_id,
                "keyRotation": rotation,
                "results": results,
            }
        if method == "providerEndpointSet":
            result = self.host.set_provider_endpoint(input, session_id=session_id, workspace=workspace)
            self._catalog_purge()
            return result
        if method == "providerRemove":
            result = self.host.remove_provider(input, session_id=session_id, workspace=workspace)
            self._catalog_purge()
            return result
        if method == "providerTest":
            key_id = input.get("keyId")
            try:
                output = self._discover({**input, "providerID": identity}, source, cancel=cancel)
            except (StudioError, StoreError) as err:
                if identity and key_id and source is not None:
                    self.host.record_provider_key_health(
                        identity,
                        key_id,
                        {"status": _classify_key_error(str(err)), "checkedAt": int(time.time() * 1000), "message": str(err)[:160]},
                        workspace=source.get("workspace"),
                    )
                raise
            items = output.get("nativeModels", [])
            if identity and key_id and source is not None:
                self.host.record_provider_key_health(
                    identity,
                    key_id,
                    {"status": "ok" if items else "error", "checkedAt": int(time.time() * 1000), **({"latencyMs": int(output["latencyMs"])} if isinstance(output.get("latencyMs"), (int, float)) else {}), "message": f"{len(items)} models" if items else "No models"},
                    workspace=source.get("workspace"),
                )
            return {"ok": bool(items), "modelCount": len(items), "sampleModels": [item["id"] for item in items[:5]], "latencyMs": output.get("latencyMs"), "pricingDetected": any(item.get("cost") for item in items), "message": "Provider model discovery completed." if items else "Provider returned no models."}
        if method == "providerSave":
            if source and input.get("overwrite") is not True:
                raise StudioError("duplicate", "Provider already exists. Confirm overwrite to edit it.")
            output = self._discover({**input, "providerID": identity}, source, cancel=cancel)
            if not output.get("nativeModels"):
                raise StudioError("discovery_failed", "Provider returned no models. Previous configuration was retained.")
            if source is None:
                current = self.host.providers(session_id=session_id, workspace=workspace)
                if identity in current:
                    raise StudioError("conflict", "Provider was added during discovery. Refresh before retrying.")
            result = self.host.save_provider(input, session_id=session_id, workspace=workspace, expected=source, discovery=output)
            self._catalog_purge()
            return {**result, "modelCount": len(output["nativeModels"])}
        if method == "providerRefresh":
            if identity and source is None:
                raise StudioError("not_found", "Provider is not configured in this profile.")
            settings = self.host.store().read_keys(("studio:settings:v1",)).get("studio:settings:v1", {})
            selected = [(key, entry) for key, entry in entries.items() if (identity is None or key == identity) and settings.get("providerDiscoverOverrides", {}).get(key, entry["entry"].get("discover_models", not bool(models_dict(entry["entry"])) or entry["entry"].get("models_discovered", False)))]
            result = {"providerCount": len(selected), "totalModels": 0, "failures": 0, "updatedProviderIds": [], "warnings": [], "errors": [], "providers": []}
            for key, entry in selected:
                if cancel.is_set():
                    result["cancelled"] = True
                    break
                try:
                    output = self._discover({"providerID": key}, entry, cancel=cancel)
                    self.host.merge_discovery(key, output, session_id=session_id, workspace=entry.get("workspace"), expected=entry)
                    ids = [model["id"] for model in output["nativeModels"]]
                    result["totalModels"] += len(ids)
                    result["updatedProviderIds"].append(key)
                    result["providers"].append({"id": key, "baseURL": entry_url(entry["entry"]), "models": len(ids), "modelIDs": ids, "refreshedAt": output.get("fetchedAt")})
                except (StudioError, StoreError):
                    result["failures"] += 1
                    result["errors"].append("Provider discovery failed. Previous models were retained.")
            self._catalog_purge()
            return result

    def _normalized_catalog_purge(self):
        with self._lock:
            self._normalized_catalog_cache.clear()
            self._normalized_catalog_cache_bytes = 0

    def _catalog_purge(self):
        with self._lock:
            self._catalog_cache.clear()
            self._catalog_cache_bytes = 0
            self._normalized_catalog_cache.clear()
            self._normalized_catalog_cache_bytes = 0

    def _file_sig(self, path):
        # shortcut: Hermes file_signature shape plus ctime; missing-file sentinel
        # keeps missing->present transitions cache-missing. Non-ENOENT OSError propagates (bypass).
        try:
            info = os.stat(path)
        except FileNotFoundError:
            return (str(path), None, None, None, None)
        return (os.path.normcase(str(path)), info.st_ino, info.st_mtime_ns, info.st_size, info.st_ctime_ns)

    def _credential_sig(self, path):
        # shortcut: stat+digest (first 64KiB only). A credential file differing
        # only past 64KiB aliases on digest but still differs in size/ctime, so
        # the tuple can only alias on an in-place same-size edit past 64KiB —
        # bounded by the 60s TTL + ctime. Upgrade: full-file digest if a real
        # credential file >64KiB ever appears in the wild.
        try:
            info = os.stat(path)
        except FileNotFoundError:
            return (str(path), None, None, None, None, None)
        with open(path, "rb") as handle:
            data = handle.read(64 * 1024)
        digest = hashlib.sha256(data).hexdigest()
        return (os.path.normcase(str(path)), info.st_ino, info.st_mtime_ns, info.st_size, info.st_ctime_ns, digest)

    def _catalog_key(self, workspace):
        # Bounded-staleness key (design 2026-12-13 §6): exact stats for every
        # file-backed input + 60s TTL + post-build recheck. 60s is the tightest
        # upstream in-mem TTL window (Nous account 60s; pricing 120-300s,
        # free-tier 180s), so in-process-only inputs can lag at most 60s.
        # Any exception returns None -> serve live, store nothing (fail-open).
        try:
            # shortcut: resolve only Hermes APIs this plugin already calls
            # (host.backend() / host.home() / ProfileStore). Anything else
            # Hermes-internal (cache_version, default_root, provider-profile
            # credential enumeration, external-root helpers) is NOT guessed:
            # unresolvable -> bypass. Upgrade: extend via host.* if Hermes
            # exposes those tokens through the host layer.
            home = self.host.home()
            if self.host._backend is None:
                # Live branch: exact config token is the file backend's
                # cache_version, reachable only via host.backend(). Any
                # failure bypasses (today's no-cache behavior).
                try:
                    backend = self.host.backend()
                    version = backend.cache_version(home, backend.version(home))
                except Exception:
                    return None
                config_component = ("backend", version)
                # shortcut: global auth = home auth on single-profile installs;
                # a distinct global root is unresolvable from host.py, so the
                # duplicate tuple below is skipped (same path, same sig).
                global_auth_sig = self._credential_sig(home / "auth.json")
                default_root = home
            else:
                backend = self.host._backend
                version_fn = getattr(backend, "version", None)
                if callable(version_fn):
                    try:
                        config_component = ("backend", version_fn(home))
                    except Exception:
                        config_component = None
                else:
                    config_component = None
                if config_component is None:
                    # Wave-2 parity: stat-only config.yaml fallback.
                    config_component = self._file_sig(home / "config.yaml")
                global_auth_sig = self._credential_sig(home / "auth.json")
                default_root = home
            # LM Studio branch probes a live server per call: never memoize it.
            if os.environ.get("LM_API_KEY") or os.environ.get("LM_BASE_URL"):
                return None
            store = self.host.store()
            try:
                state_info = os.stat(store.path)
                state_key = ProfileStore._key_for(store.path) + (state_info.st_ctime_ns,)
            except FileNotFoundError:
                state_key = ProfileStore._key_for(store.path) + (None,)
            # shortcut: external credential paths are design §4-documented
            # (not host.py-resolved). Stat+digest is exact when present;
            # missing -> sentinel. Upgrade: resolve via host if Hermes adds it.
            user_home = Path.home()
            ext_files = (
                user_home / ".codex" / "auth.json",
                user_home / ".claude" / ".credentials.json",
                user_home / ".minimax" / "credentials.json",
                user_home / ".config" / "gcloud" / "application_default_credentials.json",
            )
            # shortcut: per-profile catalog_credential_files enumeration is
            # Hermes-internal with no host.py surface; skipped (bounded by TTL).
            registry_files = ()
            local_runtime_sig = (
                self._file_sig(default_root / "models"),
                self._file_sig(default_root / "runtimes" / "llamacpp" / "server.json"),
            )
            return (
                str(home),
                workspace,
                config_component,
                self._credential_sig(home / ".env"),
                self._credential_sig(home / "auth.json"),
                global_auth_sig,
                self._credential_sig(home / "credentials.json"),
                tuple(self._credential_sig(p) for p in ext_files),
                tuple(self._credential_sig(Path(p)) for p in registry_files),
                self._credential_sig(home / ".anthropic_oauth.json"),
                self._file_sig(home / "provider_models_cache.json"),
                self._file_sig(home / "models_dev_cache.json"),
                self._file_sig(home / "models_dev_cache.etag"),
                self._file_sig(home / "cache" / "model_catalog.json"),
                self._file_sig(home / "cache" / "openrouter_curated_catalog.json"),
                self._file_sig(home / "cache" / "reasoning_caps.json"),
                self._file_sig(home / "cache" / "nous_recommended_cache.json"),
                self._file_sig(home / "ollama_cloud_models_cache.json"),
                local_runtime_sig,
                state_key,
                self._file_sig(self.host.discovery_store().path),
                self._file_sig(self.host.keys_store().path),
            )
        except Exception:
            return None

    def _catalog_cached(self, key):
        with self._lock:
            entry = self._catalog_cache.get(key)
            if entry is None:
                return None
            raw_bytes, size, deadline = entry
            if time.monotonic() >= deadline:
                del self._catalog_cache[key]
                self._catalog_cache_bytes -= size
                return None
            self._catalog_cache.move_to_end(key)
        # C json.loads isolates mutations ~80x faster than Python copy.deepcopy on 7,000+ model trees.
        return tuple(json.loads(raw_bytes))

    def _catalog_store(self, key, value):
        try:
            raw_bytes = json_bytes(value)
            size = len(raw_bytes)
        except StoreError:
            return
        if size > MAX_STATE_BYTES:
            return
        deadline = time.monotonic() + _CATALOG_TTL_SECONDS
        with self._lock:
            old = self._catalog_cache.pop(key, None)
            if old is not None:
                self._catalog_cache_bytes -= old[1]
            self._catalog_cache[key] = (raw_bytes, size, deadline)
            self._catalog_cache_bytes += size
            while len(self._catalog_cache) > 4 or self._catalog_cache_bytes > MAX_STATE_BYTES:
                _, (_, evicted_size, _) = self._catalog_cache.popitem(last=False)
                self._catalog_cache_bytes -= evicted_size

    def _normalized_catalog_cached(self, key):
        with self._lock:
            entry = self._normalized_catalog_cache.get(key)
            if entry is None:
                return None
            raw_bytes, size, deadline = entry
            if time.monotonic() >= deadline:
                del self._normalized_catalog_cache[key]
                self._normalized_catalog_cache_bytes -= size
                return None
            self._normalized_catalog_cache.move_to_end(key)
        return json.loads(raw_bytes)

    def _normalized_catalog_store(self, key, value):
        try:
            raw_bytes = json_bytes(value)
            size = len(raw_bytes)
        except StoreError:
            return
        if size > MAX_STATE_BYTES:
            return
        deadline = time.monotonic() + _CATALOG_TTL_SECONDS
        with self._lock:
            old = self._normalized_catalog_cache.pop(key, None)
            if old is not None:
                self._normalized_catalog_cache_bytes -= old[1]
            self._normalized_catalog_cache[key] = (raw_bytes, size, deadline)
            self._normalized_catalog_cache_bytes += size
            while len(self._normalized_catalog_cache) > 4 or self._normalized_catalog_cache_bytes > MAX_STATE_BYTES:
                _, (_, evicted_size, _) = self._normalized_catalog_cache.popitem(last=False)
                self._normalized_catalog_cache_bytes -= evicted_size

    def _load_models_dev_cache(self):
        """Read Hermes's on-disk models_dev_cache.json without opening sockets or private imports."""
        cache_path = self.host.home() / "models_dev_cache.json"
        try:
            if not cache_path.is_file():
                return {}
            data = json.loads(cache_path.read_text(encoding="utf-8-sig"))
            return data if isinstance(data, dict) else {}
        except Exception:
            return {}

    def _should_hide_catalog_model(self, provider, model_id):
        return (provider or "").strip().lower() in {"gemini", "google"} and (model_id or "").strip().lower() in _GOOGLE_HIDDEN_MODELS

    def _catalog(self, *, session_id, workspace):
        cache_key = self._catalog_key(workspace)
        if cache_key is not None:
            hit = self._catalog_cached(cache_key)
            if hit is not None:
                return hit
        config = self.host.config()
        state = self.host.store().read_keys(("hermes:workspaces:v1", "hermes:discovery:v1"))
        discovery_state = self.host.discovery_store().read_keys(("hermes:discovery:v1",))
        entries = self.host.providers(session_id=session_id, workspace=workspace, state=state)
        providers, models = {}, {}
        if self.host._backend is None:
            try:
                from hermes_cli.inventory import build_models_payload, load_picker_context
                payload = build_models_payload(load_picker_context(), probe_custom_providers=False, probe_current_custom_provider=False, non_blocking_catalogs=True, pricing=True, pricing_cache_only=True, capabilities=True)
            except ImportError:
                payload = {}
            for row in payload.get("providers", []):
                identity = row["slug"]
                configured = canonical_id(identity.removeprefix("custom:"))
                if row.get("is_user_defined") and configured in entries:
                    identity = configured
                providers[identity] = {"id": identity, "name": row.get("name", identity), "limits": row.get("limit"), "metadata": {"usage": row.get("usage")}}
                for model in row.get("models", []):
                    caps = row.get("capabilities", {}).get(model, {})
                    price = row.get("pricing", {}).get(model, {})
                    models[(identity, model)] = {"id": model, "providerID": identity, "capabilities": caps, "limit": {"context": caps.get("context_window"), **limit_metadata(caps)}, "cost": [{"input": price.get("input"), "output": price.get("output")}], "variants": [{"id": effort} for effort in caps.get("reasoning_efforts", [])]}
            # shortcut: upstream picker rows for these built-ins are curated/overlap-stripped
            # (openrouter 45->1, kilocode 129 cached subset); Studio is a multi-provider
            # tester and must not inherit _strip_aggregator_overlaps. Supplement each built-in
            # row from the on-disk models.dev cache JSON (zero sockets on open; Hermes'
            # background refresh heals the cache). Dedupe is per (provider,id) only: an id
            # also served by a custom:* proxy stays under BOTH providers. A configured
            # custom:<slug> twin owns its catalog, so the supplement is skipped then.
            # Filter = OpenCode chat-registry semantics: not deprecated, not image/video type,
            # text output when modalities are known; tool_call is NOT required (OpenCode lists
            # tool-less chat models too, e.g. perplexity/sonar).
            _builtin_sources = (("openrouter", "openrouter"), ("kilocode", "kilo"), ("requesty", "requesty"), ("gemini", "google"), ("nvidia", "nvidia"), ("zai", "zai"))
            _needs_supplement = any(pid in providers and ("custom:" + pid) not in entries for pid, _src in _builtin_sources)
            if _needs_supplement:
                _registry = self._load_models_dev_cache()
                for _pid, _src_key in _builtin_sources:
                    if _pid not in providers or ("custom:" + _pid) in entries:
                        continue
                    _cat = _registry.get(_src_key, {}) if isinstance(_registry, dict) else {}
                    _cat_models = _cat.get("models", {}) if isinstance(_cat, dict) else {}
                    if not isinstance(_cat_models, dict):
                        continue
                    for _mid, _raw in _cat_models.items():
                        if not isinstance(_raw, dict):
                            continue
                        _identity = _identity_metadata(_raw)
                        if (_pid, _mid) in models:
                            # Native inventory row wins for catalog fields, but
                            # registry identity evidence still transports.
                            if _identity:
                                models[(_pid, _mid)]["metadata"] = _identity_metadata(models[(_pid, _mid)].get("metadata"), _raw)
                            continue
                        if _raw.get("status") == "deprecated" or _raw.get("type") in ("image", "video"):
                            continue
                        _out = (_raw.get("modalities") or {}).get("output")
                        if isinstance(_out, list) and _out and "text" not in _out:
                            continue
                        if self._should_hide_catalog_model(_pid, _mid):
                            continue
                        _lim = _raw.get("limit") or {}
                        _cost = _raw.get("cost") or {}
                        _efforts = []
                        for _opt in _raw.get("reasoning_options") or []:
                            if isinstance(_opt, dict) and _opt.get("type") == "effort":
                                _efforts = [str(v) for v in (_opt.get("values") or []) if isinstance(v, str)]
                                break
                        _variants = [{"id": e} for e in _efforts]
                        if _raw.get("reasoning") and not _variants:
                            _variants = [{"id": e} for e in EFFORTS if e != "none"]
                        models[(_pid, _mid)] = {"id": _mid, "providerID": _pid, "name": _raw.get("name") or _mid, "capabilities": {}, "limit": {"context": _lim.get("context"), "output": _lim.get("output")}, "cost": [{"input": _cost.get("input"), "output": _cost.get("output")}], "variants": _variants, "metadata": {**_identity, "tool_call": _raw.get("tool_call")}}
        for identity, source in entries.items():
            entry = source["entry"]
            provider_protocol = protocol(entry.get("api_mode") or entry.get("transport") or "chat_completions")
            providers[identity] = {"id": identity, "name": entry.get("name") or source["key"], **({"protocol": provider_protocol, "package": "@opencode/ai/providers/openai-compatible"} if provider_protocol else {})}
            cached = self.host.cached_discovery(identity, workspace=source.get("workspace"), state=state, discovery_state=discovery_state)
            native_identity_ok = bool(cached) and cached.get("baseURL") == entry_url(entry) and cached.get("identity") == self.host.discovery_identity(entry)
            native = {model["id"]: model for model in cached.get("nativeModels", [])} if native_identity_ok else {}
            missing = set(cached.get("missingIDs", [])) if native_identity_ok else set()
            configured_models = models_dict(entry)
            inventory_models = {model: {} for provider, model in models if provider == identity}
            for model, model_config in (inventory_models | configured_models).items():
                existing = models.get((identity, model), {})
                # cached_metadata already rejects stale discovery; identity then
                # merges per-field: configured entry, valid discovery, registry row.
                raw_metadata = self.host.cached_metadata(identity, model, workspace=source.get("workspace"), state=state, discovery_state=discovery_state, entry=entry)
                metadata_base = {k: v for k, v in raw_metadata.items() if k not in _IDENTITY_FIELDS} if isinstance(raw_metadata, dict) else {}
                metadata = {**metadata_base, **_identity_metadata(model_config, raw_metadata, existing.get("metadata"))} or None
                native_model = native.get(model, {})
                cost = model_config.get("studio_cost", model_config.get("cost", native_model.get("cost") or existing.get("cost", [])))
                if isinstance(cost, dict):
                    cost = [cost]
                models[(identity, model)] = {
                    **existing, "id": model, "providerID": identity,
                    **({"missingFromProvider": True} if model in missing else {}),
                    "name": model_config.get("name") or native_model.get("name") or model,
                    "configuredProtocol": configured_protocol(entry, model, identity, model_config=model_config),
                    "metadata": metadata,
                    "capabilities": model_config.get("capabilities") or native_model.get("capabilities") or existing.get("capabilities", {}),
                    "limit": {**existing.get("limit", {}), **native_model.get("limit", {})},
                    "cost": cost, "enabled": entry.get("enabled", True),
                }
                if configured_limits := limit_metadata(model_config):
                    models[(identity, model)]["configuredLimits"] = configured_limits
        result = (list(models.values()), list(providers.values()))
        # Stability recheck: files rewritten during the build (SWR threads)
        # must never be memoized under the pre-build key. Key taken after
        # rebuild is the stored key; refresh=True already rebuilt before
        # _catalog, so this also mirrors wave-2 post-write keying.
        if cache_key is not None and self._catalog_key(workspace) == cache_key:
            self._catalog_store(cache_key, result)
        return result

    def _generate(self, input, *, session_id, workspace, cancel, _allow_failover=True):
        model = input["model"]
        if model.get("variant") is not None and model["variant"] not in EFFORTS:
            raise StudioError("invalid", "Unsupported reasoning effort.")
        entries = self.host.providers(session_id=session_id, workspace=workspace)
        if model["providerID"] in ("auto", "custom", ""):
            raise StudioError("invalid", "Select an exact provider and model.")
        if model["providerID"] in entries and model["id"] not in models_dict(entries[model["providerID"]]["entry"]):
            catalog, _ = self._catalog(session_id=session_id, workspace=workspace)
            if not any(row["providerID"] == model["providerID"] and row["id"] == model["id"] for row in catalog):
                raise StudioError("not_found", "Model not found on the selected provider.")
        import hermes_cli.config as _hermes_config
        secret_scope = _owner_secret_scope(self.host.home())
        config = self.host.effective_config(workspace=workspace)
        env = process_env()
        env.update({"HERMES_HOME": str(self.host.home()), "PYTHONDONTWRITEBYTECODE": "1"})
        backend = _hermes_config.get_config_backend()
        for name in backend.deployment_env_names() | backend.protected_env_names():
            if name in os.environ:
                env[name] = os.environ[name]
        job = {**input, "home": str(self.host.home()), "workspace": workspace, "config": config, "secretScope": secret_scope, "hermesRoot": str(Path(_hermes_config.__file__).resolve().parent.parent), "pythonPath": [p for p in sys.path if isinstance(p, str) and p]}
        # Allow startup/teardown beyond the SDK's 240s request deadline.
        result = run_json_process([sys.executable, str(Path(__file__).resolve().parents[1] / "generate_worker.py")], job, timeout=255, cancel=cancel, env=env, cwd=workspace or str(self.host.home()))
        source = entries.get(model["providerID"])
        if source is not None and isinstance(result, dict):
            api_keys, _, rotation = self.host._keys_summary_for(model["providerID"], source["entry"], workspace=source.get("workspace"))
            if len(api_keys) >= 2:
                if _allow_failover and result.get("ok") is False and rotation in ("failover", "round-robin"):
                    err = result.get("error") if isinstance(result.get("error"), dict) else {}
                    status = err.get("status") or err.get("causeStatus")
                    hint = err.get("hint")
                    reason = "rate_limited" if (status == 429 or hint == "rate_limited") else "billing_required" if (status == 402 or hint == "billing_required") else "auth_failed" if (status in (401, 403) or hint == "auth_failed") else None
                    if reason is not None:
                        try:
                            self.host.rotate_provider_key(
                                {"providerID": model["providerID"], "reason": reason, "scope": source.get("scope", "global")},
                                session_id=session_id,
                                workspace=source.get("workspace"),
                            )
                            self._catalog_purge()
                            return self._generate(input, session_id=session_id, workspace=workspace, cancel=cancel, _allow_failover=False)
                        except (StudioError, StoreError):
                            pass
                elif result.get("ok") is True and rotation == "round-robin":
                    try:
                        self.host.rotate_provider_key(
                            {"providerID": model["providerID"], "reason": "manual", "scope": source.get("scope", "global")},
                            session_id=session_id,
                            workspace=source.get("workspace"),
                        )
                    except (StudioError, StoreError):
                        pass
        return result
