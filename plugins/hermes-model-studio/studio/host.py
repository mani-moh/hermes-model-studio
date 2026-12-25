"""The narrow Hermes config/credential boundary. No install-time profile is cached."""
from __future__ import annotations

import copy
import hashlib
import json
import os
import re
import threading
import time
import uuid
from contextlib import contextmanager
from pathlib import Path, PureWindowsPath
from types import SimpleNamespace
from urllib.parse import urlsplit

from .errors import StudioError
from .storage import ProfileStore, file_lock

WORKSPACES = "hermes:workspaces:v1"
DISCOVERY = "hermes:discovery:v1"
PROVIDER_KEYS = "hermes:provider-keys:v1"
EFFORTS = ("none", "minimal", "low", "medium", "high", "xhigh", "max")
KEY_ROTATION_MODES = ("manual", "failover", "round-robin")
PROVIDER_API_MODES = ("auto", "responses", "chat-completions", "anthropic-messages")
_API_MODE_PROTOCOLS = {
    "responses": "responses", "codex_responses": "responses", "openai_responses": "responses",
    "chat-completions": "chat-completions", "chat_completions": "chat-completions", "openai": "chat-completions",
    "anthropic-messages": "anthropic-messages", "anthropic_messages": "anthropic-messages", "anthropic": "anthropic-messages",
}
_PROTOCOL_API_MODES = {"responses": "codex_responses", "chat-completions": "chat_completions", "anthropic-messages": "anthropic_messages"}
_ENV_REF_RE = re.compile(r"^\$(?:([A-Za-z_][A-Za-z0-9_]{0,63})|\{(?:env:)?([A-Za-z_][A-Za-z0-9_]{0,63})\})$")
_ENV_EXPAND_RE = re.compile(r"\$\{([^}]+)\}")
_CONFIG_MUTATION_LOCK = threading.RLock()


def parse_env_ref(value):
    if not isinstance(value, str):
        return None
    m = _ENV_REF_RE.fullmatch(value.strip())
    return (m.group(1) or m.group(2)) if m else None


def _lookup_env_var(name, *, home=None):
    """Resolve an env var for ${VAR}/${env:VAR} expansion identically with or without Hermes core."""
    if not isinstance(name, str) or not name:
        return None
    scoped_active = False
    try:
        from agent.secret_scope import (
            current_secret_scope,
            get_secret,
            is_multiplex_active,
            override_home_secret,
            override_names_routed_home,
        )
        if current_secret_scope() is not None:
            scoped_active = True
            return get_secret(name)
        if is_multiplex_active() and override_names_routed_home():
            scoped_active = True
            return override_home_secret(name)
    except Exception:
        pass
    val = os.environ.get(name)
    if val is not None:
        return val
    if home is not None and not scoped_active:
        dotenv_val = _read_dotenv_var(Path(home) / ".env", name)
        if dotenv_val:
            return dotenv_val
    return None


def expand_env_vars(obj, *, home=None):
    """Recursively expand ${VAR} and ${env:VAR} in string values (non-env SecretRefs stay verbatim)."""
    if isinstance(obj, str):
        if "${" not in obj:
            return obj
        def _replace(match):
            raw = match.group(0)
            inner = match.group(1).strip()
            if inner.startswith("env:"):
                var_name = inner[4:].strip()
                if not var_name:
                    return raw
            elif ":" in inner:
                return raw
            else:
                var_name = inner
            resolved = _lookup_env_var(var_name, home=home)
            return resolved if resolved is not None else raw
        return _ENV_EXPAND_RE.sub(_replace, obj)
    if isinstance(obj, dict):
        return {k: expand_env_vars(v, home=home) for k, v in obj.items()}
    if isinstance(obj, list):
        return [expand_env_vars(item, home=home) for item in obj]
    return obj


def _read_dotenv_var(dotenv_path, name):
    if not isinstance(name, str) or not name:
        return ""
    try:
        text = Path(dotenv_path).read_text(encoding="utf-8", errors="replace")
    except OSError:
        return ""
    for raw_line in text.splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#"):
            continue
        if line.startswith("export "):
            line = line[7:].strip()
        if "=" not in line:
            continue
        k, v = line.split("=", 1)
        if k.strip() != name:
            continue
        val = v.strip()
        if len(val) >= 2 and val[0] == val[-1] and val[0] in ("'", '"'):
            val = val[1:-1]
        return val
    return ""


def classify_http_status(code, *, has_api_key=True):
    """Classify an HTTP probe status without conflating 5xx/unreachable errors with auth_required."""
    status_code = int(code or 0)
    if status_code in (401, 403):
        return "auth_required"
    if status_code == 402:
        return "quota_exhausted"
    if not has_api_key and status_code == 0:
        return "auth_required"
    return "offline"


def classify_discovery_auth_status(discovery_status, *, has_api_key=False):
    """Reserve 'auth_required' strictly for missing API keys or explicit HTTP 401/403 ('auth_error')."""
    if discovery_status == "ok":
        return "ok"
    if discovery_status == "auth_error" or not has_api_key:
        return "auth_required"
    if discovery_status in ("http_error", "timeout", "unreachable"):
        return "unreachable"
    return "unreachable"


def route_fingerprint(entry, *, active_key_id=None, protocol_name=None):
    url = entry_url(entry) if isinstance(entry, dict) else ""
    proto = protocol_name or (entry.get("api_mode") or entry.get("transport") or "chat_completions" if isinstance(entry, dict) else "chat_completions")
    key_ref = active_key_id or ("env" if isinstance(entry, dict) and (entry.get("key_env") or entry.get("api_key_env")) else "inline" if isinstance(entry, dict) and entry.get("api_key") else "none")
    raw = json.dumps([url, key_ref, proto], ensure_ascii=False, separators=(",", ":"))
    return hashlib.sha256(raw.encode()).hexdigest()[:16]

# Keep the numeric inputs to shared readLimits, not arbitrary model_info or
# capabilities payloads (which can also contain provider configuration).
_LIMIT_FIELDS = frozenset("""
    context_window context_window_tokens max_model_len context_length max_context_length
    max_context_tokens max_context_window contextWindow contextLength maxContextLength
    maxContextTokens max_context_window_tokens contextWindowTokens maxModelLen maxContextWindow
    context_size context max_position_embeddings max_input_tokens input_token_limit inputTokenLimit
    maxInputTokens max_prompt_tokens input max_completion_tokens max_output_tokens output_token_limit
    outputTokenLimit maxOutputTokens maxCompletionTokens output max_tokens
""".split())


def limit_metadata(source):
    def numeric_fields(item):
        if not isinstance(item, dict):
            return {}
        return {k: v for k, v in item.items() if k in _LIMIT_FIELDS and (
            type(v) in (int, float) and 0 < v <= 2**53 - 1 and int(v) == v or
            isinstance(v, str) and re.fullmatch(r"[0-9]{1,16}", v.strip()))}

    def limits(item):
        result = numeric_fields(item)
        for key in ("limit", "limits"):
            if values := numeric_fields(item.get(key)):
                result[key] = values
        return result

    result = limits(source)
    for key in ("top_provider", "capabilities", "model_info"):
        if isinstance(source.get(key), dict) and (values := limits(source[key])):
            result[key] = values
    return result


_DISCOVERY_RAW_FIELDS = frozenset({
    "id",
    "pricing",
    "billing_currency",
    "architecture",
    "tool_call",
    "reasoning",
    "supported_parameters",
    "api_type",
    "apiType",
    "endpoint",
    "endpoint_type",
    "endpointType",
    "recommended_api",
    "recommendedApi",
    "supportedEndpoints",
    "supportedEndpointTypes",
    "supported_endpoints",
    "supported_endpoint_types",
    "endpoints",
    "canonical_slug",
    "artificial_analysis_id",
    "canonical_model_id",
})


def _slim_raw_record(record):
    if not isinstance(record, dict):
        return record
    slim = limit_metadata(record)
    for key in _DISCOVERY_RAW_FIELDS:
        if key not in record:
            continue
        value = record[key]
        if key == "architecture" and isinstance(value, dict):
            if "input_modalities" in value:
                slim["architecture"] = {"input_modalities": value["input_modalities"]}
        else:
            slim[key] = value
    return slim


def _slim_raw_by_id(raw_by_id):
    if not isinstance(raw_by_id, dict):
        return {}
    return {mid: _slim_raw_record(rec) for mid, rec in raw_by_id.items() if isinstance(mid, str)}


def mask_api_key(value):
    if not isinstance(value, str) or not value:
        return "••••"
    if len(value) <= 4:
        return "••••"
    if len(value) <= 8:
        return "••••" + value[-2:]
    return value[:4] + "…" + value[-4:]


def validate_api_key(value):
    if not isinstance(value, str) or not value or len(value) > 8192 or re.search(r"[\r\n\x00]", value) or value.startswith("«redacted") or value == "***":
        raise StudioError("invalid", "Enter a complete provider credential.")
    return value


def validate_key_label(value):
    if not isinstance(value, str):
        raise StudioError("invalid", "Enter a label for this API key.")
    label = value.strip()
    if not label or len(label) > 80 or re.search(r"[\x00-\x1f\x7f]", label):
        raise StudioError("invalid", "API key label must be 1–80 printable characters.")
    return label


def provider_key(value):
    if not isinstance(value, str) or len(value) > 128:
        raise StudioError("invalid", "Invalid provider ID.")
    key = value.removeprefix("custom:")
    if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_-]{0,120}", key):
        raise StudioError("invalid", "Invalid provider ID.")
    return key


def provider_api_mode(entry):
    """Canonical per-provider endpoint protocol, or 'auto' when Hermes auto-detects it."""
    if not isinstance(entry, dict):
        return "auto"
    raw = entry.get("api_mode") or entry.get("transport")
    if not isinstance(raw, str):
        return "auto"
    return _API_MODE_PROTOCOLS.get(raw.strip().lower(), "auto")


def normalize_provider_api_mode(value):
    if value is None:
        return "auto"
    if not isinstance(value, str):
        raise StudioError("invalid", "Invalid provider endpoint protocol.")
    mode = value.strip().lower()
    if mode == "auto":
        return "auto"
    if mode not in _PROTOCOL_API_MODES:
        raise StudioError("invalid", "Provider endpoint must be auto, responses, chat-completions, or anthropic-messages.")
    return mode


def has_request_headers(entry):
    return bool(entry.get("extra_headers")) or any(has_request_headers(model) for model in models_dict(entry).values()) or any(has_request_headers(variant) for variant in entry.get("studio_variants", {}).values() if isinstance(variant, dict))


def discovered_entry(entry, discovery):
    native = discovery.get("nativeModels")
    if not isinstance(native, list) or not native:
        raise StudioError("discovery_failed", "Provider returned no models. Previous models were retained.")
    models = models_dict(entry)
    was_dynamic = not models or entry.get("models_discovered") is True
    for item in native:
        if not isinstance(item, dict) or not isinstance(item.get("id"), str) or not item["id"] or len(item["id"]) > 1024 or re.search(r"[\x00-\x1f]", item["id"]):
            raise StudioError("discovery_failed", "Provider returned invalid model metadata.")
        models.setdefault(item["id"], {})
    entry["models"] = models
    if was_dynamic:
        entry["models_discovered"] = True
    return entry


def base_url(value):
    try:
        if not isinstance(value, str) or len(value) > 2048 or re.search(r"[\s\x00-\x1f\x7f]", value):
            raise ValueError()
        parsed = urlsplit(value)
        if parsed.scheme not in ("http", "https") or not parsed.hostname or parsed.username or parsed.password or parsed.query or parsed.fragment:
            raise ValueError()
        parsed.port
    except (TypeError, ValueError):
        raise StudioError("invalid", "Use an HTTP or HTTPS endpoint without credentials, query, or fragment.") from None
    return value.rstrip("/")


def origin(value):
    parsed = urlsplit(base_url(value))
    return parsed.scheme.lower(), parsed.hostname.lower(), parsed.port or (443 if parsed.scheme == "https" else 80)


def route_url(value):
    parsed = urlsplit(base_url(value))
    return (*origin(value), parsed.path.rstrip("/"))


def entry_url(entry):
    return next((entry[key] for key in ("base_url", "url", "api", "baseUrl") if isinstance(entry.get(key), str) and entry[key]), "")


def display_url(value):
    try:
        url = urlsplit(value)
        if url.scheme not in ("http", "https") or not url.hostname:
            return "[invalid endpoint]"
        host = "[" + url.hostname + "]" if ":" in url.hostname else url.hostname
        return url.scheme + "://" + host + (":" + str(url.port) if url.port else "") + url.path.rstrip("/")
    except (ValueError, TypeError):
        return "[invalid endpoint]"


def canonical_id(key):
    return "custom:" + str(key).strip().lower().replace(" ", "-")


def models_dict(entry):
    raw = entry.get("models", {})
    if isinstance(raw, dict):
        return {str(key): copy.deepcopy(value) if isinstance(value, dict) else {} for key, value in raw.items() if not str(key).startswith("__")}
    if isinstance(raw, list):
        return {item: {} for item in raw if isinstance(item, str)} | {
            str(item["id"]): {k: copy.deepcopy(v) for k, v in item.items() if k != "id"}
            for item in raw if isinstance(item, dict) and isinstance(item.get("id"), str)
        }
    raise StudioError("config_error", "Provider model configuration is not a mapping or list.")


class HermesHost:
    def __init__(self, ctx=None, *, backend=None, home=None, data_dir=None, workspace_lookup=None, secret_lookup=None):
        self.ctx = ctx
        self._backend = backend
        self._home = home
        self._data_dir = data_dir
        self._workspace_lookup = workspace_lookup
        self._secret_lookup = secret_lookup

    def home(self):
        if self._home:
            return Path(self._home()).resolve()
        from hermes_constants import get_hermes_home
        return Path(get_hermes_home()).resolve()

    def data_dir(self):
        if self._data_dir:
            return Path(self._data_dir())
        from plugins.plugin_storage import plugin_data_dir
        return plugin_data_dir("model-studio")

    def store(self):
        return ProfileStore(self.data_dir())

    def discovery_store(self):
        return ProfileStore(self.data_dir(), filename="discovery.json")

    def keys_store(self):
        return ProfileStore(self.data_dir(), filename="keys.json")

    def backend(self):
        if self._backend is not None:
            return self._backend
        from hermes_cli.config import get_config_backend
        return get_config_backend()

    def config(self):
        try:
            doc = self.backend().read_user_doc(self.home())
        except FileNotFoundError:
            doc = {}
        except (Exception, SystemExit):
            raise StudioError("config_error", "Hermes configuration cannot be read safely.") from None
        if doc is None:
            doc = {}
        if not isinstance(doc, dict) or ("providers" in doc and not isinstance(doc["providers"], dict)) or ("custom_providers" in doc and not isinstance(doc["custom_providers"], list)):
            raise StudioError("config_error", "Hermes provider configuration is corrupt.")
        return copy.deepcopy(doc)

    def session_workspace(self, session_id):
        if self._workspace_lookup:
            return self._workspace_lookup(session_id)
        try:
            # Read the owning profile's immutable creation receipt, never a cwd supplied by a browser.
            from persistence_assembly import open_persistence_reader
            try:
                from persistence import PersistenceError
            except ImportError:
                PersistenceError = ()
            try:
                with open_persistence_reader(self.home()) as persistence:
                    if persistence.scope.profile_dir.resolve() != self.home():
                        return None
                    record = persistence.sessions.get(session_id)
                    return getattr(record, "cwd", None) if record else None
            except PersistenceError:
                return None
        except (ImportError, AttributeError, KeyError, OSError):
            return None

    def workspace(self, session_id=None, workspace=None, *, required=False):
        if workspace is None and not required:
            return None
        approved = self.session_workspace(session_id) if session_id else None
        if not isinstance(approved, str) or not approved:
            raise StudioError("approval_required", "Project scope requires an authorized session workspace on this host.")
        requested = workspace if workspace is not None else approved
        if not isinstance(requested, str) or (os.name != "nt" and PureWindowsPath(requested).is_absolute()):
            raise StudioError("invalid", "The project workspace does not belong to this host.")
        target, owner = Path(requested), Path(approved)
        if not target.is_absolute() or not owner.is_absolute() or not target.is_dir() or target.resolve() != owner.resolve():
            raise StudioError("approval_required", "The project workspace must match the authorized session exactly.")
        return str(target.resolve())

    def overlay(self, workspace, state=None):
        if workspace is None:
            return {}
        state = self.store().read_keys((WORKSPACES,)) if state is None else state
        overlays = state.get(WORKSPACES, {})
        if not isinstance(overlays, dict) or not isinstance(overlays.get(workspace, {}), dict):
            raise StudioError("config_error", "Studio workspace configuration is corrupt.")
        return copy.deepcopy(overlays.get(workspace, {}))

    def effective_config(self, config=None, *, workspace=None, expand=True):
        if config is None:
            self.config()
            if self._backend is None:
                try:
                    from hermes_cli.config import load_config
                    doc = load_config()
                except ImportError:
                    doc = self.config()
            else:
                doc = self.config()
        else:
            doc = copy.deepcopy(config)
        if workspace:
            overlay = self.overlay(workspace)
            providers = doc.setdefault("providers", {})
            for key, entry in overlay.get("providers", {}).items():
                if entry is None:
                    providers.pop(key, None)
                else:
                    providers[key] = copy.deepcopy(entry)
        if expand and self._backend is None:
            doc = expand_env_vars(doc, home=self.home())
        return doc

    def providers(self, *, session_id=None, workspace=None, config=None, state=None):
        approved = self.workspace(session_id, workspace) if workspace is not None else None
        doc = self.config() if config is None else copy.deepcopy(config)
        overlay = self.overlay(approved, state=state) if approved else {}
        result = {}
        for key, entry in doc.get("providers", {}).items():
            if isinstance(entry, dict) and entry_url(entry):
                result[canonical_id(key)] = {"key": key, "entry": copy.deepcopy(entry), "scope": "global", "path": ("providers", key)}
        for index, entry in enumerate(doc.get("custom_providers", [])):
            if isinstance(entry, dict) and entry_url(entry) and entry.get("name"):
                key = entry.get("provider_key") or entry["name"]
                result.setdefault(canonical_id(key), {"key": key, "entry": copy.deepcopy(entry), "scope": "global", "path": ("custom_providers", index)})
        for key, entry in overlay.get("providers", {}).items():
            identity = canonical_id(key)
            if entry is None:
                result.pop(identity, None)
            elif isinstance(entry, dict):
                result[identity] = {"key": key, "entry": copy.deepcopy(entry), "scope": "project", "path": ("providers", key), "workspace": approved}
        return result

    def config_path(self, workspace=None):
        if workspace:
            return str(self.store().path) + " (workspace " + workspace + ")"
        return str(self.home() / "config.yaml")

    @contextmanager
    def mutation(self):
        with _CONFIG_MUTATION_LOCK, file_lock(self.data_dir() / "providers.lock"):
            yield

    def _write(self, updates):
        backend = self.backend()
        for key in updates:
            if backend.locked(self.home(), key):
                raise StudioError("config_error", "This provider configuration is locked by Hermes policy.")
        set_updates = {k: v for k, v in updates.items() if v is not None}
        unset_keys = tuple(k for k, v in updates.items() if v is None)
        changes = SimpleNamespace(document=None, set=set_updates, unset=unset_keys, extra_content_on_create=None)
        if self._backend is not None:
            backend.write_changes(self.home(), changes)
        else:
            from hermes_cli import config as config_mod
            if config_mod.is_managed():
                raise StudioError("config_error", "Hermes configuration is managed and cannot be edited here.")
            for key in updates:
                if config_mod.managed_scope.is_key_managed(key):
                    raise StudioError("config_error", "This provider configuration is managed by Hermes policy.")
            config_mod.refuse_ignored_write()
            if set_updates:
                nested = {}
                for dotted_key, val in set_updates.items():
                    parts = dotted_key.split(".")
                    target = nested
                    for part in parts[:-1]:
                        target = target.setdefault(part, {})
                    target[parts[-1]] = val
                config_mod.refuse_redacted_config_credentials(nested, lambda: self.config())
            backend.write_changes(self.home(), changes)

    def _update_entry(self, identity, update, *, workspace=None, expected=None):
        key = provider_key(identity)
        with self.mutation():
            doc = self.config()
            effective = self.effective_config(doc, workspace=workspace, expand=False)
            found = self.providers(config=effective).get(canonical_id(key))
            previous = found["entry"] if found else None
            if expected is not None and previous != expected["entry"]:
                raise StudioError("conflict", "Provider changed during discovery. Refresh before retrying.")
            next_entry = update(copy.deepcopy(previous))
            if workspace:
                def save(state):
                    overlays = state.setdefault(WORKSPACES, {})
                    entry = overlays.setdefault(workspace, {}).setdefault("providers", {})
                    entry[key] = next_entry
                self.store().transaction(save)
            elif found and found["path"][0] == "custom_providers":
                legacy = copy.deepcopy(doc["custom_providers"])
                index = found["path"][1]
                if next_entry is None:
                    del legacy[index]
                else:
                    legacy[index] = next_entry
                self._write({"custom_providers": legacy})
            else:
                actual_key = found["key"] if found else key
                if "." in str(actual_key):
                    raise StudioError("config_error", "This provider key cannot be edited through keyed configuration.")
                self._write({"providers." + str(actual_key): next_entry})
        return next_entry

    def save_provider(self, input, *, session_id=None, workspace=None, expected=None, discovery=None):
        key = provider_key(input.get("providerID"))
        url = base_url(input.get("baseURL"))
        scope = input.get("scope", "global")
        approved = self.workspace(session_id, workspace, required=True) if scope == "project" else None
        if scope not in ("global", "project"):
            raise StudioError("invalid", "Invalid provider scope.")
        api_key = input.get("apiKey")
        if api_key is not None and (not isinstance(api_key, str) or len(api_key) > 8192 or re.search(r"[\r\n\x00]", api_key) or api_key.startswith("«redacted") or api_key == "***"):
            raise StudioError("invalid", "Enter a complete provider credential.")
        def change(previous):
            if previous is not None and input.get("overwrite") is not True:
                raise StudioError("duplicate", "Provider already exists. Confirm overwrite to edit it.")
            entry = previous or {}
            previous_url = entry_url(previous) if previous else ""
            if previous and self._backend is None:
                previous_url = expand_env_vars(previous_url, home=self.home())
            if previous and origin(previous_url) != origin(url):
                credentialed = any(previous.get(field) for field in ("api_key", "key_env", "api_key_env", "key_cmd"))
                if has_request_headers(previous) or (credentialed and not api_key):
                    raise StudioError("approval_required", "Changing this provider origin requires explicit credential and header review in Hermes settings.")
                if api_key:
                    for field in ("api_key", "key_env", "api_key_env", "key_cmd"):
                        entry.pop(field, None)
            address_fields = [field for field in ("base_url", "url", "api", "baseUrl") if field in entry]
            for field in address_fields or ["api"]:
                if not previous or previous_url.rstrip("/") != url:
                    entry[field] = url
            if "name" in input:
                entry["name"] = input["name"]
            if api_key:
                # The config backend owns encryption/reference policy and may refuse a literal.
                for field in ("key_env", "api_key_env", "key_cmd"):
                    entry.pop(field, None)
                entry["api_key"] = api_key
            if "discover" in input:
                entry["discover_models"] = input["discover"]
            if "apiMode" in input:
                mode = normalize_provider_api_mode(input.get("apiMode"))
                entry.pop("transport", None)
                if mode == "auto":
                    entry.pop("api_mode", None)
                else:
                    entry["api_mode"] = _PROTOCOL_API_MODES[mode]
            return discovered_entry(entry, discovery) if discovery is not None else entry
        saved = self._update_entry(canonical_id(key), change, workspace=approved, expected=expected)
        if discovery is not None:
            self.cache_discovery(canonical_id(key), saved, discovery, workspace=approved)
        return {"ok": True, "message": "Provider saved in the selected Hermes profile.", "configPath": self.config_path(approved), "credentialStored": bool(api_key)}

    def set_provider_endpoint(self, input, *, session_id=None, workspace=None):
        """Set the provider-level Hermes wire protocol (api_mode) without re-running discovery."""
        key = provider_key(input.get("providerID"))
        mode = normalize_provider_api_mode(input.get("apiMode"))
        approved = self.workspace(session_id, workspace, required=True) if input.get("scope") == "project" else None
        def change(previous):
            if previous is None:
                raise StudioError("not_found", "Provider is not configured in this scope.")
            entry = previous
            entry.pop("transport", None)
            if mode == "auto":
                entry.pop("api_mode", None)
            else:
                entry["api_mode"] = _PROTOCOL_API_MODES[mode]
            return entry
        self._update_entry(canonical_id(key), change, workspace=approved)
        return {"ok": True, "message": f"Provider endpoint set to {mode}.", "apiMode": mode, "configPath": self.config_path(approved)}

    def remove_provider(self, input, *, session_id=None, workspace=None):
        key = provider_key(input.get("providerID"))
        approved = self.workspace(session_id, workspace, required=True) if input.get("scope") == "project" else None
        model = self.config().get("model", {})
        if isinstance(model, dict) and str(model.get("provider", "")).removeprefix("custom:").lower() == key.lower():
            raise StudioError("default_model", "Select another default model before removing this provider.")
        def remove(previous):
            if previous is None:
                raise StudioError("not_found", "Provider is not configured in this scope.")
            return None
        self._update_entry(canonical_id(key), remove, workspace=approved)
        return {"ok": True, "message": "Provider removed.", "configPath": self.config_path(approved)}

    def merge_discovery(self, identity, discovery, *, session_id=None, workspace=None, expected=None):
        approved = self.workspace(session_id, workspace) if workspace else None
        def merge(previous):
            if previous is None:
                raise StudioError("conflict", "Provider was removed during discovery.")
            return discovered_entry(previous, discovery)
        entry = self._update_entry(identity, merge, workspace=approved, expected=expected)
        self.cache_discovery(identity, entry, discovery, workspace=approved)

    def cache_discovery(self, identity, entry, discovery, *, workspace=None):
        cache_key = json.dumps([workspace, identity], separators=(",", ":"))
        payload = {
            "baseURL": entry_url(entry),
            "identity": self.discovery_identity(entry),
            "nativeModels": discovery.get("nativeModels", []),
            "rawById": _slim_raw_by_id(discovery.get("rawById", {})),
            "extra": discovery.get("extra", {}),
            "fetchedAt": discovery.get("fetchedAt"),
        }
        def cache(state):
            caches = state.setdefault(DISCOVERY, {})
            previous = caches.get(cache_key, {})
            if previous.get("identity") != payload["identity"] or previous.get("baseURL") != payload["baseURL"]:
                previous = {}
            # Only IDs actually seen on this route are eligible. Configured-only
            # models must never disappear because discovery didn't list them.
            seen = {item["id"] for item in payload["nativeModels"]}
            known = {item["id"] for item in previous.get("nativeModels", [])}
            known.update(previous.get("historicalIDs", []))
            historical = (known - seen).intersection(models_dict(entry))
            complete = discovery.get("complete") is True and bool(seen) and len(seen) == len(payload["nativeModels"])
            missing = historical if complete else historical.intersection(previous.get("missingIDs", []))
            payload["historicalIDs"] = sorted(historical)
            payload["missingIDs"] = sorted(missing)
            caches[cache_key] = payload
        self.discovery_store().transaction(cache)

    def cached_discovery(self, identity, *, workspace=None, state=None, discovery_state=None):
        keys = [json.dumps([workspace, identity], separators=(",", ":"))]
        if workspace is not None:
            keys.append(json.dumps([None, identity], separators=(",", ":")))
        if discovery_state is not None:
            caches = discovery_state.get(DISCOVERY, {})
            for cache_key in keys:
                cache = caches.get(cache_key)
                if isinstance(cache, dict):
                    return cache
        else:
            disc = self.discovery_store().read_keys((DISCOVERY,))
            caches = disc.get(DISCOVERY, {})
            for cache_key in keys:
                cache = caches.get(cache_key)
                if isinstance(cache, dict):
                    return cache
        # Fallback for legacy state.json entries or unit tests passing an explicit state dict.
        if state is not None:
            caches = state.get(DISCOVERY, {})
            for cache_key in keys:
                cache = caches.get(cache_key)
                if isinstance(cache, dict):
                    return cache
            return {}
        legacy = self.store().read_keys((DISCOVERY,))
        caches = legacy.get(DISCOVERY, {})
        for cache_key in keys:
            cache = caches.get(cache_key)
            if isinstance(cache, dict):
                return cache
        return {}

    def cached_metadata(self, identity, model, *, workspace=None, state=None, discovery_state=None, entry=None):
        cached = self.cached_discovery(identity, workspace=workspace, state=state, discovery_state=discovery_state)
        if entry is not None and (cached.get("baseURL") != entry_url(entry) or cached.get("identity") != self.discovery_identity(entry)):
            return None
        return cached.get("rawById", {}).get(model)

    def _vault_key(self, identity, workspace=None):
        return json.dumps([workspace, identity], separators=(",", ":"))

    def _slot_matches_entry(self, slot, current_inline, current_env):
        if not isinstance(slot, dict):
            return False
        if slot.get("source") == "env" and isinstance(slot.get("envVar"), str):
            return bool(current_env) and slot["envVar"] == current_env
        return bool(current_inline) and isinstance(slot.get("apiKey"), str) and slot["apiKey"] == current_inline

    def _sanitize_health(self, raw):
        if not isinstance(raw, dict):
            return None
        status = raw.get("status")
        if status not in ("ok", "auth_failed", "billing_required", "rate_limited", "error", "unknown"):
            return None
        out = {"status": status}
        if isinstance(raw.get("latencyMs"), (int, float)):
            out["latencyMs"] = int(raw["latencyMs"])
        if isinstance(raw.get("checkedAt"), (int, float)):
            out["checkedAt"] = int(raw["checkedAt"])
        if isinstance(raw.get("rateLimitRemaining"), (int, float)):
            out["rateLimitRemaining"] = int(raw["rateLimitRemaining"])
        if isinstance(raw.get("cooldownUntil"), (int, float)):
            out["cooldownUntil"] = int(raw["cooldownUntil"])
        if isinstance(raw.get("message"), str) and raw["message"].strip():
            out["message"] = raw["message"].strip()[:160]
        return out

    def _apply_slot_to_entry(self, entry, slot):
        for field in ("api_key", "key_env", "api_key_env", "key_cmd"):
            entry.pop(field, None)
        if slot.get("source") == "env" and isinstance(slot.get("envVar"), str):
            entry["key_env"] = slot["envVar"]
        else:
            entry["api_key"] = slot["apiKey"]
        return entry

    def _sync_credential_pool_best_effort(self, identity, slot):
        """Best-effort sync of the selected key with Hermes's native auth.json credential_pool."""
        if self._backend is not None:
            return
        try:
            auth_path = self.home() / "auth.json"
            if not auth_path.exists():
                return
            slug = str(identity).removeprefix("custom:")
            secret_value = self.secret(slot["envVar"]) if slot.get("source") == "env" else slot.get("apiKey")
            if not isinstance(secret_value, str) or not secret_value:
                return
            with file_lock(self.data_dir() / "auth-sync.lock"):
                raw = json.loads(auth_path.read_text(encoding="utf-8"))
                pool = raw.get("credential_pool") if isinstance(raw, dict) else None
                if not isinstance(pool, dict) or slug not in pool or not isinstance(pool[slug], dict):
                    return
                creds = pool[slug].get("credentials")
                if not isinstance(creds, list):
                    return
                for item in creds:
                    if isinstance(item, dict) and item.get("api_key") == secret_value and item.get("id"):
                        pool[slug]["active_id"] = item["id"]
                        tmp = auth_path.with_suffix(".json.tmp")
                        tmp.write_text(json.dumps(raw, indent=2, ensure_ascii=False), encoding="utf-8")
                        os.replace(tmp, auth_path)
                        return
        except Exception:
            # Never fail a Studio key switch on optional native pool sync.
            pass

    def _keys_summary_for(self, identity, entry, *, workspace=None, vault_map=None):
        if vault_map is None:
            vault_map = self.keys_store().read_keys((PROVIDER_KEYS,)).get(PROVIDER_KEYS, {})
        bucket = vault_map.get(self._vault_key(identity, workspace)) if isinstance(vault_map, dict) else None
        slots = list(bucket.get("keys", [])) if isinstance(bucket, dict) and isinstance(bucket.get("keys"), list) else []
        stored_active_id = bucket.get("activeKeyId") if isinstance(bucket, dict) else None
        rotation = bucket.get("rotation") if isinstance(bucket, dict) and bucket.get("rotation") in KEY_ROTATION_MODES else "manual"
        raw_inline = entry.get("api_key") if isinstance(entry.get("api_key"), str) and entry.get("api_key") else None
        inline_env_ref = parse_env_ref(raw_inline)
        current_inline = None if inline_env_ref else raw_inline
        current_env = entry.get("key_env") or entry.get("api_key_env") or inline_env_ref
        current_env = current_env if isinstance(current_env, str) and current_env else None

        active_id = None
        if current_inline is not None or current_env is not None:
            for slot in slots:
                if isinstance(slot, dict) and slot.get("id") == stored_active_id and self._slot_matches_entry(slot, current_inline, current_env):
                    active_id = stored_active_id
                    break
            if active_id is None:
                for slot in slots:
                    if self._slot_matches_entry(slot, current_inline, current_env):
                        active_id = slot.get("id")
                        break

        summaries = []
        if current_inline is not None and active_id is None and slots:
            active_id = "inline"
            summaries.append({
                "id": "inline",
                "label": "Current config key",
                "maskedKey": mask_api_key(current_inline),
                "active": True,
                "source": "inline",
            })
        elif current_inline is not None and not slots:
            active_id = "inline"
            summaries.append({
                "id": "inline",
                "label": "Default",
                "maskedKey": mask_api_key(current_inline),
                "active": True,
                "source": "inline",
            })

        for slot in slots:
            if not isinstance(slot, dict) or not isinstance(slot.get("id"), str):
                continue
            is_env = slot.get("source") == "env" and isinstance(slot.get("envVar"), str)
            if not is_env and not isinstance(slot.get("apiKey"), str):
                continue
            health = self._sanitize_health(slot.get("health"))
            item = {
                "id": slot["id"],
                "label": str(slot.get("label") or "API Key"),
                "maskedKey": ("$" + slot["envVar"]) if is_env else mask_api_key(slot["apiKey"]),
                "active": slot["id"] == active_id,
                "source": "env" if is_env else "stored",
                **({"envVar": slot["envVar"]} if is_env else {}),
                **({"createdAt": slot["createdAt"]} if isinstance(slot.get("createdAt"), (int, float)) else {}),
                **({"health": health} if health else {}),
            }
            summaries.append(item)
        return summaries, active_id, rotation

    def resolve_provider_key(self, identity, key_id, *, workspace=None):
        if not isinstance(key_id, str) or not key_id:
            raise StudioError("invalid", "Invalid API key ID.")
        vault_map = self.keys_store().read_keys((PROVIDER_KEYS,)).get(PROVIDER_KEYS, {})
        bucket = vault_map.get(self._vault_key(identity, workspace)) if isinstance(vault_map, dict) else None
        slots = bucket.get("keys", []) if isinstance(bucket, dict) else []
        for slot in slots:
            if not isinstance(slot, dict) or slot.get("id") != key_id:
                continue
            if slot.get("source") == "env" and isinstance(slot.get("envVar"), str):
                resolved = self.secret(slot["envVar"])
                if not resolved:
                    raise StudioError("not_found", f"Environment variable ${slot['envVar']} is not set.")
                return resolved
            if isinstance(slot.get("apiKey"), str):
                return slot["apiKey"]
        raise StudioError("not_found", "API key not found for this provider.")

    def record_provider_key_health(self, identity, key_id, health, *, workspace=None):
        sanitized = self._sanitize_health(health)
        if not sanitized or not isinstance(key_id, str) or not key_id or key_id == "inline":
            return
        vkey = self._vault_key(identity, workspace)
        def update_health(state):
            bucket = state.get(PROVIDER_KEYS, {}).get(vkey)
            if not isinstance(bucket, dict) or not isinstance(bucket.get("keys"), list):
                return
            for slot in bucket["keys"]:
                if isinstance(slot, dict) and slot.get("id") == key_id:
                    slot["health"] = sanitized
                    break
        self.keys_store().transaction(update_health)

    def _build_slot(self, label, raw_api_key, now_ms):
        env_var = parse_env_ref(raw_api_key)
        new_id = "k_" + uuid.uuid4().hex[:10]
        if env_var:
            return {"id": new_id, "label": label, "source": "env", "envVar": env_var, "createdAt": now_ms}
        return {"id": new_id, "label": label, "source": "stored", "apiKey": validate_api_key(raw_api_key), "createdAt": now_ms}

    def add_provider_key(self, input, *, session_id=None, workspace=None):
        key = provider_key(input.get("providerID"))
        identity = canonical_id(key)
        label = validate_key_label(input.get("label"))
        raw_api_key = input.get("apiKey")
        if parse_env_ref(raw_api_key) is None:
            raw_api_key = validate_api_key(raw_api_key)
        scope = input.get("scope", "global")
        if scope not in ("global", "project"):
            raise StudioError("invalid", "Invalid provider scope.")
        approved = self.workspace(session_id, workspace, required=True) if scope == "project" else None
        activate = input.get("activate", True) is not False

        entries = self.providers(session_id=session_id, workspace=approved)
        source = entries.get(identity)
        if source is None or (scope == "project" and source.get("scope") != "project"):
            raise StudioError("not_found", "Provider is not configured in this scope.")
        entry = source["entry"]
        current_inline = entry.get("api_key") if isinstance(entry.get("api_key"), str) and entry.get("api_key") else None

        now_ms = int(time.time() * 1000)
        new_slot = self._build_slot(label, raw_api_key, now_ms)
        new_id = new_slot["id"]
        vkey = self._vault_key(identity, approved)

        def save_vault(state):
            vault = state.setdefault(PROVIDER_KEYS, {})
            bucket = vault.setdefault(vkey, {"activeKeyId": None, "rotation": "manual", "keys": []})
            slots = bucket.setdefault("keys", [])
            if len(slots) >= 50:
                raise StudioError("invalid", "Maximum number of API keys reached for this provider.")
            if current_inline and not any(isinstance(s, dict) and s.get("apiKey") == current_inline for s in slots):
                default_id = "k_" + uuid.uuid4().hex[:10]
                slots.append({"id": default_id, "label": "Default", "source": "stored", "apiKey": current_inline, "createdAt": now_ms})
                if not bucket.get("activeKeyId"):
                    bucket["activeKeyId"] = default_id
            slots.append(new_slot)
            if activate:
                bucket["activeKeyId"] = new_id

        self.keys_store().transaction(save_vault)
        updated_entry = entry
        if activate:
            def apply_key(previous):
                if previous is None:
                    raise StudioError("not_found", "Provider is not configured in this scope.")
                return self._apply_slot_to_entry(previous, new_slot)
            updated_entry = self._update_entry(identity, apply_key, workspace=approved)
            self._sync_credential_pool_best_effort(identity, new_slot)

        summaries, active_id, rotation = self._keys_summary_for(identity, updated_entry, workspace=approved)
        added_summary = next((item for item in summaries if item["id"] == new_id), None)
        return {
            "ok": True,
            "message": f"Added API key '{label}'" + (" and set as active." if activate else "."),
            "key": added_summary,
            "apiKeys": summaries,
            "activeApiKeyId": active_id,
            "keyRotation": rotation,
        }

    def import_provider_keys(self, input, *, session_id=None, workspace=None):
        key = provider_key(input.get("providerID"))
        identity = canonical_id(key)
        raw_entries = input.get("entries")
        if not isinstance(raw_entries, list) or not (1 <= len(raw_entries) <= 50):
            raise StudioError("invalid", "Provide between 1 and 50 API key entries to import.")
        scope = input.get("scope", "global")
        if scope not in ("global", "project"):
            raise StudioError("invalid", "Invalid provider scope.")
        approved = self.workspace(session_id, workspace, required=True) if scope == "project" else None
        activate_first = input.get("activateFirst") is True

        entries = self.providers(session_id=session_id, workspace=approved)
        source = entries.get(identity)
        if source is None or (scope == "project" and source.get("scope") != "project"):
            raise StudioError("not_found", "Provider is not configured in this scope.")
        entry = source["entry"]
        current_inline = entry.get("api_key") if isinstance(entry.get("api_key"), str) and entry.get("api_key") else None

        now_ms = int(time.time() * 1000)
        prepared = []
        for idx, item in enumerate(raw_entries):
            if not isinstance(item, dict):
                raise StudioError("invalid", "Each imported entry must include label and apiKey.")
            lbl = validate_key_label(item.get("label"))
            val = item.get("apiKey")
            if parse_env_ref(val) is None:
                val = validate_api_key(val)
            prepared.append(self._build_slot(lbl, val, now_ms + idx))

        vkey = self._vault_key(identity, approved)
        outcome = {"imported": 0, "first_slot": None}

        def save_vault(state):
            vault = state.setdefault(PROVIDER_KEYS, {})
            bucket = vault.setdefault(vkey, {"activeKeyId": None, "rotation": "manual", "keys": []})
            slots = bucket.setdefault("keys", [])
            if current_inline and not any(isinstance(s, dict) and s.get("apiKey") == current_inline for s in slots):
                default_id = "k_" + uuid.uuid4().hex[:10]
                slots.append({"id": default_id, "label": "Default", "source": "stored", "apiKey": current_inline, "createdAt": now_ms})
                if not bucket.get("activeKeyId"):
                    bucket["activeKeyId"] = default_id
            existing_keys = {s.get("apiKey") for s in slots if isinstance(s, dict) and s.get("apiKey")}
            existing_envs = {s.get("envVar") for s in slots if isinstance(s, dict) and s.get("envVar")}
            for slot in prepared:
                if slot.get("source") == "env":
                    if slot["envVar"] in existing_envs:
                        continue
                    existing_envs.add(slot["envVar"])
                else:
                    if slot["apiKey"] in existing_keys:
                        continue
                    existing_keys.add(slot["apiKey"])
                if len(slots) >= 50:
                    raise StudioError("invalid", "Maximum number of API keys (50) reached for this provider.")
                slots.append(slot)
                outcome["imported"] += 1
                if outcome["first_slot"] is None:
                    outcome["first_slot"] = slot
            if activate_first and outcome["first_slot"] is not None:
                bucket["activeKeyId"] = outcome["first_slot"]["id"]

        self.keys_store().transaction(save_vault)
        updated_entry = entry
        if activate_first and outcome["first_slot"] is not None:
            slot_to_apply = outcome["first_slot"]
            updated_entry = self._update_entry(
                identity,
                lambda prev: self._apply_slot_to_entry(prev, slot_to_apply) if prev is not None else (_ for _ in ()).throw(StudioError("not_found", "Provider is not configured in this scope.")),
                workspace=approved,
            )
            self._sync_credential_pool_best_effort(identity, slot_to_apply)

        summaries, active_id, rotation = self._keys_summary_for(identity, updated_entry, workspace=approved)
        return {
            "ok": True,
            "message": f"Imported {outcome['imported']} API key(s).",
            "imported": outcome["imported"],
            "apiKeys": summaries,
            "activeApiKeyId": active_id,
            "keyRotation": rotation,
        }

    def set_provider_key_policy(self, input, *, session_id=None, workspace=None):
        key = provider_key(input.get("providerID"))
        identity = canonical_id(key)
        rotation = input.get("rotation")
        if rotation not in KEY_ROTATION_MODES:
            raise StudioError("invalid", "Invalid key rotation policy.")
        scope = input.get("scope", "global")
        if scope not in ("global", "project"):
            raise StudioError("invalid", "Invalid provider scope.")
        approved = self.workspace(session_id, workspace, required=True) if scope == "project" else None
        entries = self.providers(session_id=session_id, workspace=approved)
        source = entries.get(identity)
        if source is None or (scope == "project" and source.get("scope") != "project"):
            raise StudioError("not_found", "Provider is not configured in this scope.")
        vkey = self._vault_key(identity, approved)
        def save_policy(state):
            vault = state.setdefault(PROVIDER_KEYS, {})
            bucket = vault.setdefault(vkey, {"activeKeyId": None, "rotation": rotation, "keys": []})
            bucket["rotation"] = rotation
        self.keys_store().transaction(save_policy)
        summaries, active_id, next_rotation = self._keys_summary_for(identity, source["entry"], workspace=approved)
        return {
            "ok": True,
            "message": f"Key rotation policy set to '{next_rotation}'.",
            "apiKeys": summaries,
            "activeApiKeyId": active_id,
            "keyRotation": next_rotation,
        }

    def rotate_provider_key(self, input, *, session_id=None, workspace=None):
        key = provider_key(input.get("providerID"))
        identity = canonical_id(key)
        scope = input.get("scope", "global")
        if scope not in ("global", "project"):
            raise StudioError("invalid", "Invalid provider scope.")
        approved = self.workspace(session_id, workspace, required=True) if scope == "project" else None
        reason = input.get("reason", "manual")
        if reason not in ("manual", "rate_limited", "billing_required", "auth_failed"):
            raise StudioError("invalid", "Invalid rotation reason.")
        cooldown_sec = input.get("cooldownSeconds")
        if cooldown_sec is None:
            cooldown_sec = 60 if reason == "rate_limited" else 300 if reason in ("billing_required", "auth_failed") else 0
        elif not isinstance(cooldown_sec, (int, float)) or cooldown_sec < 0 or cooldown_sec > 86400:
            raise StudioError("invalid", "Invalid cooldown duration.")

        entries = self.providers(session_id=session_id, workspace=approved)
        source = entries.get(identity)
        if source is None or (scope == "project" and source.get("scope") != "project"):
            raise StudioError("not_found", "Provider is not configured in this scope.")
        entry = source["entry"]
        current_inline = entry.get("api_key") if isinstance(entry.get("api_key"), str) and entry.get("api_key") else None
        current_env = entry.get("key_env") or entry.get("api_key_env")
        vkey = self._vault_key(identity, approved)
        now_ms = int(time.time() * 1000)
        picked = {"slot": None}

        def rotate_vault(state):
            vault = state.setdefault(PROVIDER_KEYS, {})
            bucket = vault.get(vkey)
            if not isinstance(bucket, dict) or not isinstance(bucket.get("keys"), list) or len(bucket["keys"]) < 2:
                raise StudioError("invalid", "Add at least two API keys to rotate credentials.")
            slots = bucket["keys"]
            cur_idx = next((i for i, s in enumerate(slots) if isinstance(s, dict) and s.get("id") == bucket.get("activeKeyId")), None)
            if cur_idx is None:
                cur_idx = next((i for i, s in enumerate(slots) if self._slot_matches_entry(s, current_inline, current_env)), 0)
            if reason != "manual" and 0 <= cur_idx < len(slots):
                prev_health = slots[cur_idx].get("health") if isinstance(slots[cur_idx].get("health"), dict) else {}
                slots[cur_idx]["health"] = {
                    **prev_health,
                    "status": reason,
                    "checkedAt": now_ms,
                    **({"cooldownUntil": now_ms + int(cooldown_sec * 1000)} if cooldown_sec > 0 else {}),
                }
            ordered = [(cur_idx + offset) % len(slots) for offset in range(1, len(slots))]
            chosen_idx = None
            for idx in ordered:
                h = slots[idx].get("health") if isinstance(slots[idx].get("health"), dict) else {}
                cd = h.get("cooldownUntil")
                if not isinstance(cd, (int, float)) or cd <= now_ms:
                    chosen_idx = idx
                    break
            if chosen_idx is None:
                chosen_idx = min(ordered, key=lambda idx: (slots[idx].get("health") or {}).get("cooldownUntil", 0))
            target = slots[chosen_idx]
            bucket["activeKeyId"] = target["id"]
            picked["slot"] = copy.deepcopy(target)

        self.keys_store().transaction(rotate_vault)
        target_slot = picked["slot"]
        updated_entry = self._update_entry(
            identity,
            lambda prev: self._apply_slot_to_entry(prev, target_slot) if prev is not None else (_ for _ in ()).throw(StudioError("not_found", "Provider is not configured in this scope.")),
            workspace=approved,
        )
        self._sync_credential_pool_best_effort(identity, target_slot)
        summaries, active_id, rotation = self._keys_summary_for(identity, updated_entry, workspace=approved)
        return {
            "ok": True,
            "message": f"Rotated {identity} to API key '{target_slot.get('label') or 'API Key'}'.",
            "apiKeys": summaries,
            "activeApiKeyId": active_id,
            "keyRotation": rotation,
        }

    def select_provider_key(self, input, *, session_id=None, workspace=None):
        key = provider_key(input.get("providerID"))
        identity = canonical_id(key)
        key_id = input.get("keyId")
        if not isinstance(key_id, str) or not key_id:
            raise StudioError("invalid", "Invalid API key ID.")
        scope = input.get("scope", "global")
        if scope not in ("global", "project"):
            raise StudioError("invalid", "Invalid provider scope.")
        approved = self.workspace(session_id, workspace, required=True) if scope == "project" else None

        entries = self.providers(session_id=session_id, workspace=approved)
        source = entries.get(identity)
        if source is None or (scope == "project" and source.get("scope") != "project"):
            raise StudioError("not_found", "Provider is not configured in this scope.")
        entry = source["entry"]
        current_inline = entry.get("api_key") if isinstance(entry.get("api_key"), str) and entry.get("api_key") else None
        vkey = self._vault_key(identity, approved)
        selected = {"slot": None, "label": None}

        def pick_vault(state):
            vault = state.setdefault(PROVIDER_KEYS, {})
            bucket = vault.get(vkey)
            if not isinstance(bucket, dict) or not isinstance(bucket.get("keys"), list):
                raise StudioError("not_found", "API key not found for this provider.")
            slots = bucket["keys"]
            if current_inline and not any(isinstance(s, dict) and s.get("apiKey") == current_inline for s in slots):
                slots.insert(0, {"id": "k_" + uuid.uuid4().hex[:10], "label": "Default", "source": "stored", "apiKey": current_inline, "createdAt": int(time.time() * 1000)})
            found = next((s for s in slots if isinstance(s, dict) and s.get("id") == key_id), None)
            if found is None:
                raise StudioError("not_found", "API key not found for this provider.")
            bucket["activeKeyId"] = key_id
            selected["slot"] = copy.deepcopy(found)
            selected["label"] = found.get("label") or "API Key"

        self.keys_store().transaction(pick_vault)

        def apply_key(previous):
            if previous is None:
                raise StudioError("not_found", "Provider is not configured in this scope.")
            return self._apply_slot_to_entry(previous, selected["slot"])

        updated_entry = self._update_entry(identity, apply_key, workspace=approved)
        self._sync_credential_pool_best_effort(identity, selected["slot"])
        summaries, active_id, rotation = self._keys_summary_for(identity, updated_entry, workspace=approved)
        return {
            "ok": True,
            "message": f"Switched {identity} to API key '{selected['label']}'.",
            "apiKeys": summaries,
            "activeApiKeyId": active_id,
            "keyRotation": rotation,
        }

    def remove_provider_key(self, input, *, session_id=None, workspace=None):
        key = provider_key(input.get("providerID"))
        identity = canonical_id(key)
        key_id = input.get("keyId")
        if not isinstance(key_id, str) or not key_id:
            raise StudioError("invalid", "Invalid API key ID.")
        scope = input.get("scope", "global")
        if scope not in ("global", "project"):
            raise StudioError("invalid", "Invalid provider scope.")
        approved = self.workspace(session_id, workspace, required=True) if scope == "project" else None

        entries = self.providers(session_id=session_id, workspace=approved)
        source = entries.get(identity)
        if source is None or (scope == "project" and source.get("scope") != "project"):
            raise StudioError("not_found", "Provider is not configured in this scope.")
        entry = source["entry"]
        current_inline = entry.get("api_key") if isinstance(entry.get("api_key"), str) and entry.get("api_key") else None
        current_env = entry.get("key_env") or entry.get("api_key_env")
        vkey = self._vault_key(identity, approved)
        outcome = {"removed_slot": None, "next_slot": None, "next_label": None, "was_active": False}

        def drop_vault(state):
            vault = state.setdefault(PROVIDER_KEYS, {})
            bucket = vault.get(vkey)
            if not isinstance(bucket, dict) or not isinstance(bucket.get("keys"), list):
                raise StudioError("not_found", "API key not found for this provider.")
            slots = bucket["keys"]
            idx = next((i for i, s in enumerate(slots) if isinstance(s, dict) and s.get("id") == key_id), None)
            if idx is None:
                raise StudioError("not_found", "API key not found for this provider.")
            removed = slots.pop(idx)
            outcome["removed_slot"] = copy.deepcopy(removed)
            outcome["was_active"] = (bucket.get("activeKeyId") == key_id) or self._slot_matches_entry(removed, current_inline, current_env)
            if outcome["was_active"]:
                if slots:
                    bucket["activeKeyId"] = slots[0]["id"]
                    outcome["next_slot"] = copy.deepcopy(slots[0])
                    outcome["next_label"] = slots[0].get("label") or "API Key"
                else:
                    bucket["activeKeyId"] = None

        self.keys_store().transaction(drop_vault)
        updated_entry = entry
        if outcome["was_active"]:
            def update_key(previous):
                if previous is None:
                    raise StudioError("not_found", "Provider is not configured in this scope.")
                if outcome["next_slot"]:
                    return self._apply_slot_to_entry(previous, outcome["next_slot"])
                rem = outcome["removed_slot"]
                if rem.get("source") == "env" and previous.get("key_env") == rem.get("envVar"):
                    previous.pop("key_env", None)
                elif previous.get("api_key") == rem.get("apiKey"):
                    previous.pop("api_key", None)
                return previous
            updated_entry = self._update_entry(identity, update_key, workspace=approved)
            if outcome["next_slot"]:
                self._sync_credential_pool_best_effort(identity, outcome["next_slot"])

        summaries, active_id, rotation = self._keys_summary_for(identity, updated_entry, workspace=approved)
        msg = f"Removed API key; switched to '{outcome['next_label']}'." if outcome["next_slot"] else "Removed API key."
        return {
            "ok": True,
            "message": msg,
            "apiKeys": summaries,
            "activeApiKeyId": active_id,
            "keyRotation": rotation,
        }

    def discovery_identity(self, entry):
        key_env = entry.get("key_env") or entry.get("api_key_env") or parse_env_ref(entry.get("api_key"))
        resolved = self.secret(key_env) if isinstance(key_env, str) and key_env else None
        values = [entry_url(entry), {key: entry.get(key) for key in ("api_key", "key_env", "api_key_env", "key_cmd", "extra_headers", "extra_body", "transport", "api_mode")}, resolved]
        return hashlib.sha256(json.dumps(values, ensure_ascii=False, sort_keys=True, separators=(",", ":"), default=str).encode()).hexdigest()

    def secret(self, name):
        if not isinstance(name, str) or not name:
            return ""
        if self._secret_lookup:
            return self._secret_lookup(name)
        val = ""
        try:
            from agent.secret_scope import get_secret_str
            val = get_secret_str(name, "") or ""
        except Exception:
            val = ""
        if val:
            return val
        env_val = os.environ.get(name, "")
        if env_val:
            return env_val
        return _read_dotenv_var(self.home() / ".env", name)

    def _pool_probe_key(self, identity, entry, url):
        """Resolve an active pooled API key via public agent.credential_pool if configured."""
        try:
            from agent.credential_pool import (
                credential_pool_entry_serves_endpoint,
                custom_provider_pool_key_candidates,
                load_pool,
            )
        except ImportError:
            return ""
        provider_name = entry.get("provider_key") or entry.get("name") or str(identity).removeprefix("custom:")
        try:
            config = self.effective_config(expand=True)
            raw_keys = list(custom_provider_pool_key_candidates(url, provider_name, config=config))
        except Exception:
            raw_keys = []
        candidates = list(dict.fromkeys(k for k in (str(key or "").strip().lower() for key in raw_keys) if k))
        for pool_key in candidates:
            try:
                pool = load_pool(pool_key)
                if pool is None or not pool.has_credentials():
                    continue
                chosen = pool.choose()
                if chosen is None:
                    continue
                if url and not credential_pool_entry_serves_endpoint(chosen, url):
                    continue
                api_key = getattr(chosen, "api_key", None) or (chosen.get("api_key") if isinstance(chosen, dict) else None)
                if isinstance(api_key, str) and api_key.strip():
                    return api_key.strip()
            except Exception:
                continue
        return ""

    def credential(self, identity, source):
        entry = source["entry"]
        if entry.get("key_cmd"):
            raise StudioError("discovery_failed", "Model discovery is unavailable for command-managed credentials.")
        raw_inline = entry.get("api_key")
        inline_env = parse_env_ref(raw_inline)
        key_env = entry.get("key_env") or entry.get("api_key_env") or ""
        if self._secret_lookup:
            if inline_env:
                return self.secret(inline_env)
            return raw_inline or self.secret(key_env)
        if self._backend is None:
            url = expand_env_vars(entry_url(entry), home=self.home())
            pooled = self._pool_probe_key(identity, entry, url)
            if pooled and not parse_env_ref(pooled):
                return pooled
        if inline_env:
            resolved = self.secret(inline_env)
            if resolved and not parse_env_ref(resolved):
                return resolved
        elif isinstance(raw_inline, str) and raw_inline.strip():
            expanded = expand_env_vars(raw_inline.strip(), home=self.home())
            if expanded and not parse_env_ref(expanded):
                return expanded
        if isinstance(key_env, str) and key_env.strip():
            resolved = self.secret(key_env.strip())
            if resolved and not parse_env_ref(resolved):
                return resolved
        return ""

    def list_providers(self, *, session_id=None, workspace=None):
        entries = self.providers(session_id=session_id, workspace=workspace)
        doc = self.config()
        main = doc.get("model", {})
        default_provider = main.get("provider", "") if isinstance(main, dict) else ""
        default_model = main.get("default", "") if isinstance(main, dict) else main
        state = self.store().read_keys(("studio:settings:v1", DISCOVERY))
        discovery_state = self.discovery_store().read_keys((DISCOVERY,))
        vault_map = self.keys_store().read_keys((PROVIDER_KEYS,)).get(PROVIDER_KEYS, {})
        settings = state.get("studio:settings:v1", {})
        overrides = settings.get("providerDiscoverOverrides", {})
        rows = []
        global_entries = self.providers(config=doc)
        for identity, source in entries.items():
            entry = source["entry"]
            dynamic = self.cached_discovery(identity, workspace=source.get("workspace"), state=state, discovery_state=discovery_state)
            explicit = bool(models_dict(entry)) and not entry.get("models_discovered")
            override = overrides.get(identity)
            discovery = override if isinstance(override, bool) else entry.get("discover_models", not explicit)
            auth = "env" if (entry.get("key_env") or entry.get("api_key_env") or parse_env_ref(entry.get("api_key"))) else "settings" if entry.get("api_key") else "credential" if entry.get("key_cmd") else "none"
            api_keys, active_key_id, rotation = self._keys_summary_for(identity, entry, workspace=source.get("workspace"), vault_map=vault_map)
            rows.append({
                "id": identity,
                "name": str(entry.get("name") or source["key"]),
                "baseURL": display_url(entry_url(entry)),
                "package": "@opencode/ai/providers/openai-compatible",
                "scope": source["scope"],
                "inGlobalConfig": identity in global_entries,
                "inProjectConfig": source["scope"] == "project",
                "authSource": auth,
                "apiMode": provider_api_mode(entry),
                "discoveryMode": "auto" if discovery else "disabled",
                "modelCount": len(models_dict(entry)),
                "dynamicModelCount": len(dynamic.get("nativeModels", [])),
                "status": "Hermes profile configuration",
                "isDefaultModelProvider": str(default_provider).removeprefix("custom:").lower() == str(source["key"]).lower(),
                "routeFingerprint": route_fingerprint(entry, active_key_id=active_key_id),
                **({"discoverOverride": override} if isinstance(override, bool) else {}),
                **({"apiKeys": api_keys, "activeApiKeyId": active_key_id, "keyRotation": rotation} if api_keys or rotation != "manual" else {}),
            })
        return {"providers": rows, "globalConfigPath": self.config_path(), "projectConfigPath": self.config_path(workspace) if workspace else None, "defaultModel": str(default_provider) + "/" + str(default_model) if default_model else None}

    def authorize_agent_provider(self, input, *, session_id=None, workspace=None):
        if "apiKey" in input:
            raise StudioError("approval_required", "Agent tools do not accept provider credentials.")
        target = origin(input.get("baseURL"))
        entries = self.providers(session_id=session_id, workspace=workspace)
        existing = entries.get(canonical_id(provider_key(input.get("providerID"))))
        approved = {origin(entry_url(source["entry"])) for source in entries.values()}
        if self.ctx is not None:
            for url in self.ctx.get_config("agentOrigins", []):
                approved.add(origin(url))
        if target not in approved or (existing and origin(entry_url(existing["entry"])) != target):
            raise StudioError("approval_required", "A user must approve this provider origin in Model Studio.")
        return dict(input)
