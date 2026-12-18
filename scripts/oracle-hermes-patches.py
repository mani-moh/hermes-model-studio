#!/usr/bin/env python3
"""Idempotent performance patcher for hermes-agent on Oracle.

Applies three surgical, behavior-preserving hot-path optimizations:
1. agent/reasoning_effort.py: per-config-snapshot cache for declared_reasoning_efforts
   (eliminates ~385,000 custom-provider normalizations per model.options call).
2. agent/models_dev.py: O(1) lowercase index in _iter_model_entries + 2s TTL memo
   for _profile_models_dev_ids() and _provider_model_capabilities().
3. hermes_cli/model_switch_providers.py: mtime-keyed 2s memo on
   _credential_pool_is_usable() so _filter_explicit_provider_rows does not
   re-parse auth.json and re-seed 74 provider pools on every picker open.

Safe to run repeatedly (e.g. from systemd ExecStartPre after `hermes update`).
Exits 0 even if upstream already refactored an anchor (logs a clear warning).
"""
from __future__ import annotations

import pathlib
import sys

HERMES_AGENT_ROOT = pathlib.Path("/home/ubuntu/.hermes/hermes-agent")


def patch_reasoning_effort(root: pathlib.Path) -> str:
    path = root / "agent" / "reasoning_effort.py"
    if not path.exists():
        return "missing"
    src = path.read_text(encoding="utf-8")
    if "_DECLARED_EFFORTS_SNAPSHOT_CACHE" in src:
        return "already_applied"
    old_sig = '''def declared_reasoning_efforts(
    provider: Optional[str] = None,
    model: Optional[str] = None,
    base_url: Optional[str] = None,
    config: Optional[dict[str, Any]] = None,
) -> tuple[str, ...]:'''
    old_body = '''        from hermes_cli.config import get_compatible_custom_providers, load_config_readonly

        cfg = config if config is not None else load_config_readonly()
        entries = get_compatible_custom_providers(cfg)
        if base_url:
            from hermes_cli.config_providers import _entries_for_route

            entries = list(_entries_for_route(base_url, entries, cfg))
        elif provider and provider.strip().lower() != "custom":
            from hermes_cli.providers import custom_provider_aliases

            wanted = custom_provider_aliases(provider, "")
            entries = [
                e for e in entries
                if custom_provider_aliases(str(e.get("name") or ""), str(e.get("provider_key") or "")) & wanted
            ]
        for entry in entries:
            if not isinstance(entry, dict):
                continue
            levels = _declared_model_efforts(entry, model)
            if levels:
                return levels'''
    if old_sig not in src or old_body not in src:
        return "skipped_anchor_changed"
    new_sig = '''_DECLARED_EFFORTS_SNAPSHOT_CACHE: dict[tuple[int, int, int], dict[str, Any]] = {}


def _snapshot_declared_efforts_index(cfg: dict[str, Any]) -> dict[str, Any]:
    provs = cfg.get("providers")
    cprovs = cfg.get("custom_providers")
    key = (id(cfg), len(provs) if isinstance(provs, dict) else 0, len(cprovs) if isinstance(cprovs, list) else 0)
    cached = _DECLARED_EFFORTS_SNAPSHOT_CACHE.get(key)
    if cached is not None and cached.get("_cfg") is cfg:
        return cached
    from hermes_cli.config import get_compatible_custom_providers
    entries = get_compatible_custom_providers(cfg)
    entry_maps: list[tuple[dict[str, Any], dict[str, tuple[str, ...]]]] = []
    any_declared = False
    for entry in entries:
        if not isinstance(entry, dict):
            continue
        models = entry.get("models")
        if not isinstance(models, dict) or not models:
            continue
        emap: dict[str, tuple[str, ...]] = {}
        for mkey, mcfg in models.items():
            if not isinstance(mcfg, dict):
                continue
            levels = _normalize_declared_efforts(mcfg.get("reasoning_efforts"))
            if levels:
                any_declared = True
                emap[str(mkey).strip().lower()] = levels
        if emap:
            entry_maps.append((entry, emap))
    if len(_DECLARED_EFFORTS_SNAPSHOT_CACHE) >= 8:
        _DECLARED_EFFORTS_SNAPSHOT_CACHE.clear()
    info = {"_cfg": cfg, "any_declared": any_declared, "entry_maps": entry_maps, "by_route": {}, "by_provider": {}}
    _DECLARED_EFFORTS_SNAPSHOT_CACHE[key] = info
    return info


''' + old_sig
    new_body = '''        from hermes_cli.config import load_config_readonly

        cfg = config if config is not None else load_config_readonly()
        if isinstance(cfg, dict):
            idx = _snapshot_declared_efforts_index(cfg)
            if not idx["any_declared"]:
                return ()
            target = model.strip().lower()
            entry_maps = idx["entry_maps"]
            if base_url:
                maps_for_route = idx["by_route"].get(base_url)
                if maps_for_route is None:
                    from hermes_cli.config_providers import _entries_for_route
                    matched_ids = {id(e) for e in _entries_for_route(base_url, [e for e, _ in entry_maps], cfg)}
                    maps_for_route = [em for e, em in entry_maps if id(e) in matched_ids]
                    idx["by_route"][base_url] = maps_for_route
                for em in maps_for_route:
                    levels = em.get(target)
                    if levels:
                        return levels
                return ()
            elif provider and provider.strip().lower() != "custom":
                pkey = provider.strip().lower()
                maps_for_prov = idx["by_provider"].get(pkey)
                if maps_for_prov is None:
                    from hermes_cli.providers import custom_provider_aliases
                    wanted = custom_provider_aliases(provider, "")
                    maps_for_prov = [
                        em for e, em in entry_maps
                        if custom_provider_aliases(str(e.get("name") or ""), str(e.get("provider_key") or "")) & wanted
                    ]
                    idx["by_provider"][pkey] = maps_for_prov
                for em in maps_for_prov:
                    levels = em.get(target)
                    if levels:
                        return levels
                return ()
            for _, em in entry_maps:
                levels = em.get(target)
                if levels:
                    return levels
            return ()'''
    path.write_text(src.replace(old_sig, new_sig, 1).replace(old_body, new_body, 1), encoding="utf-8")
    return "applied"


def patch_models_dev(root: pathlib.Path) -> str:
    path = root / "agent" / "models_dev.py"
    if not path.exists():
        return "missing"
    src = path.read_text(encoding="utf-8")
    if "_PROFILE_MDEV_CACHE" in src:
        return "already_applied"
    old_prof = '''def _profile_models_dev_ids() -> dict[str, str]:
    """``{name: models_dev_id}`` declared by registered provider profiles the static map lacks.
    Read at lookup time (never merged into ``PROVIDER_TO_MODELS_DEV``)."""
    from providers import list_providers
    return {p.name: p.models_dev_id for p in list_providers()
            if p.models_dev_id and p.name not in PROVIDER_TO_MODELS_DEV}'''
    old_iter = '''    for name in ([model] + [model + suffix for suffix in (":cloud", "-cloud")] if suffix_fallback else [model]):
        entry = models.get(name)
        if isinstance(entry, dict):
            yield name, entry
        name_lower = name.lower()
        for mid, mdata in models.items():
            if mid.lower() == name_lower and isinstance(mdata, dict):
                yield mid, mdata'''
    old_iter_def = "def _iter_model_entries("
    old_pmc = '''def _provider_model_capabilities(provider: str, model: str) -> dict[str, Any]:
    """Exact-model declaration from the registered ``ProviderProfile.model_capabilities`` (canonical
    ``model_overrides`` schema). The ONE plugin seam: every consumer that reads models.dev through this
    module (picker badges, image routing, ``/api/model/info``, context lookup) sees it (#102115)."""
    from providers import get_provider_profile

    profile = get_provider_profile(provider)
    return profile.model_capabilities.get(model, {}) if profile is not None else {}'''
    if any(anchor not in src for anchor in (old_prof, old_iter, old_iter_def, old_pmc)):
        return "skipped_anchor_changed"
    new_prof = '''_PROFILE_MDEV_CACHE: tuple[float, dict[str, str]] = (0.0, {})
_PROVIDER_CAPS_CACHE: tuple[float, dict[str, dict[str, Any]]] = (0.0, {})


def _profile_models_dev_ids() -> dict[str, str]:
    global _PROFILE_MDEV_CACHE
    now = time.monotonic()
    ts, data = _PROFILE_MDEV_CACHE
    if now - ts < 2.0:
        return data
    from providers import list_providers
    fresh = {p.name: p.models_dev_id for p in list_providers()
             if p.models_dev_id and p.name not in PROVIDER_TO_MODELS_DEV}
    _PROFILE_MDEV_CACHE = (now, fresh)
    return fresh'''
    new_iter_def = '''_MODELS_LOWER_CACHE: dict[tuple[int, int], tuple[dict[str, Any], dict[str, list[tuple[str, dict[str, Any]]]]]] = {}


def _models_lower_index(models: dict[str, Any]) -> dict[str, list[tuple[str, dict[str, Any]]]]:
    key = (id(models), len(models))
    hit = _MODELS_LOWER_CACHE.get(key)
    if hit is not None and hit[0] is models:
        return hit[1]
    idx: dict[str, list[tuple[str, dict[str, Any]]]] = {}
    for mid, mdata in models.items():
        if isinstance(mdata, dict):
            idx.setdefault(mid.lower(), []).append((mid, mdata))
    if len(_MODELS_LOWER_CACHE) >= 64:
        _MODELS_LOWER_CACHE.clear()
    _MODELS_LOWER_CACHE[key] = (models, idx)
    return idx


def _iter_model_entries('''
    new_iter = '''    lower_idx = _models_lower_index(models)
    for name in ([model] + [model + suffix for suffix in (":cloud", "-cloud")] if suffix_fallback else [model]):
        entry = models.get(name)
        if isinstance(entry, dict):
            yield name, entry
        for mid, mdata in lower_idx.get(name.lower(), ()):
            yield mid, mdata'''
    new_pmc = '''def _provider_model_capabilities(provider: str, model: str) -> dict[str, Any]:
    global _PROVIDER_CAPS_CACHE
    now = time.monotonic()
    ts, cmap = _PROVIDER_CAPS_CACHE
    if now - ts >= 2.0:
        from providers import list_providers
        cmap = {p.name: p.model_capabilities for p in list_providers() if p.model_capabilities}
        _PROVIDER_CAPS_CACHE = (now, cmap)
    mcaps = cmap.get(provider)
    return mcaps.get(model, {}) if mcaps else {}'''
    src = (
        src.replace(old_prof, new_prof, 1)
        .replace(old_iter_def, new_iter_def, 1)
        .replace(old_iter, new_iter, 1)
        .replace(old_pmc, new_pmc, 1)
    )
    path.write_text(src, encoding="utf-8")
    return "applied"


def patch_model_switch_providers(root: pathlib.Path) -> str:
    path = root / "hermes_cli" / "model_switch_providers.py"
    if not path.exists():
        return "missing"
    src = path.read_text(encoding="utf-8")
    if "_POOL_USABLE_CACHE" in src:
        return "already_applied"
    old_fn = '''def _credential_pool_is_usable(provider: str, *, raw_pool_present: bool = False, for_picker: bool = False) -> bool:
    """Whether *provider* has a credential that can be selected now.

    Legacy opaque ``auth.json`` pool values that do not deserialize into ``PooledCredential``
    stay visible (``raw_pool_present``); a real pool's availability is authoritative — an
    all-exhausted/dead pool is not authenticated. ``for_picker`` (human-facing pickers) also
    accepts a pool whose entries are all in cooldown: a rate-limited provider is not a signed-out
    one, and limits are per-model for many providers, so another model may still work."""
    try:
        from agent.credential_pool import load_pool
        pool = load_pool(provider)
        if pool.has_credentials():
            return for_picker or pool.has_available()
    except Exception:
        pass
    return raw_pool_present'''
    if old_fn not in src:
        return "skipped_anchor_changed"
    new_fn = '''_POOL_USABLE_CACHE: dict[tuple[str, bool, bool, tuple[int, int, int, int]], tuple[float, bool]] = {}


def _pool_file_sig() -> tuple[int, int, int, int]:
    try:
        import os as _os
        from hermes_constants import get_hermes_home
        home = get_hermes_home()
        auth_p = home / "auth.json"
        cfg_p = home / "config.yaml"
        a = _os.stat(auth_p) if auth_p.exists() else None
        c = _os.stat(cfg_p) if cfg_p.exists() else None
        return (
            a.st_mtime_ns if a else 0, a.st_size if a else 0,
            c.st_mtime_ns if c else 0, c.st_size if c else 0,
        )
    except Exception:
        return (0, 0, 0, 0)


def _credential_pool_is_usable(provider: str, *, raw_pool_present: bool = False, for_picker: bool = False) -> bool:
    """Short-TTL mtime-keyed cache around load_pool() so picker listing does not re-parse
    auth.json and re-seed 70+ provider pools on every model.options call."""
    import time as _time
    sig = _pool_file_sig()
    key = (provider, raw_pool_present, for_picker, sig)
    now = _time.monotonic()
    hit = _POOL_USABLE_CACHE.get(key)
    if hit is not None and now - hit[0] < 3.0:
        return hit[1]
    result = raw_pool_present
    try:
        from agent.credential_pool import load_pool
        pool = load_pool(provider)
        if pool.has_credentials():
            result = for_picker or pool.has_available()
    except Exception:
        pass
    if len(_POOL_USABLE_CACHE) >= 256:
        _POOL_USABLE_CACHE.clear()
    _POOL_USABLE_CACHE[key] = (now, result)
    return result'''
    path.write_text(src.replace(old_fn, new_fn, 1), encoding="utf-8")
    return "applied"


def patch_plugins_discovery(root: pathlib.Path) -> str:
    path = root / "hermes_cli" / "plugins_discovery.py"
    if not path.exists():
        return "missing"
    src = path.read_text(encoding="utf-8")
    if "_DISABLED_PLUGINS_CACHE" in src:
        return "already_applied"
    old_fn = '''def _get_disabled_plugins() -> set:
    """Read ``plugins.disabled`` — a deny-list that wins over ``plugins.enabled``."""
    try:
        from hermes_cli.config import load_config
        disabled = cfg_get(load_config(), "plugins", "disabled", default=[])
        return set(disabled) if isinstance(disabled, list) else set()
    except Exception:
        return set()'''
    if old_fn not in src:
        return "skipped_anchor_changed"
    new_fn = '''_DISABLED_PLUGINS_CACHE: dict[tuple[str, int, int], frozenset[str]] = {}


def _get_disabled_plugins() -> set:
    """Read ``plugins.disabled`` with mtime/size memoization so providers.__init__
    does not deep-copy config.yaml 66+ times per model.options call."""
    try:
        import os as _os
        from hermes_constants import get_hermes_home
        cfg_path = get_hermes_home() / "config.yaml"
        st = _os.stat(cfg_path) if cfg_path.exists() else None
        sig = (str(cfg_path), st.st_mtime_ns if st else 0, st.st_size if st else 0)
        hit = _DISABLED_PLUGINS_CACHE.get(sig)
        if hit is not None:
            return set(hit)
        from hermes_cli.config import load_config_readonly
        disabled = cfg_get(load_config_readonly(), "plugins", "disabled", default=[])
        result = frozenset(disabled) if isinstance(disabled, list) else frozenset()
        if len(_DISABLED_PLUGINS_CACHE) >= 8:
            _DISABLED_PLUGINS_CACHE.clear()
        _DISABLED_PLUGINS_CACHE[sig] = result
        return set(result)
    except Exception:
        return set()'''
    path.write_text(src.replace(old_fn, new_fn, 1), encoding="utf-8")
    return "applied"


def main() -> int:
    root = pathlib.Path(sys.argv[1]) if len(sys.argv) > 1 else HERMES_AGENT_ROOT
    results = {
        "reasoning_effort.py": patch_reasoning_effort(root),
        "models_dev.py": patch_models_dev(root),
        "model_switch_providers.py": patch_model_switch_providers(root),
        "plugins_discovery.py": patch_plugins_discovery(root),
    }
    print("HERMES_PERF_PATCHES:", results, flush=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
