"""Token usage normalization, pricing resolution, and cache-savings math.

Zero private Hermes core imports: resolves pricing from explicit overrides,
Model Studio's local discovery/catalog cache, and a bundled official rate
snapshot aligned with Hermes's pricing metadata.
"""
from __future__ import annotations

from dataclasses import dataclass
import json
from pathlib import Path
from typing import Any, Mapping, Optional

_ONE_MILLION = 1_000_000.0

# Subscription-included providers where requests incur no per-token invoice.
SUBSCRIPTION_PROVIDERS = frozenset({
    "openai-codex",
    "xai-oauth",
    "claude-oauth",
    "antigravity-oauth",
    "github-copilot",
})


@dataclass(frozen=True)
class ModelPrice:
    """Per-million-token USD pricing for a model route."""

    input_per_million: float
    output_per_million: float
    cache_read_per_million: Optional[float] = None
    cache_write_per_million: Optional[float] = None
    request_cost_usd: float = 0.0
    source: str = "official_docs_snapshot"
    pricing_version: str = "studio-telemetry-2026-12"
    subscription_included: bool = False

    @property
    def effective_cache_read_per_million(self) -> float:
        if self.cache_read_per_million is not None:
            return self.cache_read_per_million
        return self.input_per_million

    @property
    def effective_cache_write_per_million(self) -> float:
        if self.cache_write_per_million is not None:
            return self.cache_write_per_million
        return self.input_per_million


@dataclass(frozen=True)
class UsageCostBreakdown:
    estimated_cost_usd: float
    actual_cost_usd: Optional[float]
    effective_cost_usd: float
    cache_savings_usd: float
    cache_write_surcharge_usd: float
    net_cache_savings_usd: float
    cost_status: str  # actual | estimated | included | unknown
    cost_source: str


# Bundled official rate card (USD per 1M tokens: input, output, cache_read, cache_write).
# Mirrors Hermes's official docs pricing snapshot so standalone & offline analytics stay accurate.
_BUNDLED_RATES: dict[str, tuple[float, float, Optional[float], Optional[float]]] = {
    # Anthropic Claude
    "claude-opus-4-8": (5.00, 25.00, 0.50, 6.25),
    "claude-opus-4-7": (5.00, 25.00, 0.50, 6.25),
    "claude-opus-4-6": (5.00, 25.00, 0.50, 6.25),
    "claude-opus-4-5": (5.00, 25.00, 0.50, 6.25),
    "claude-opus-4-8-fast": (10.00, 50.00, 1.00, 12.50),
    "claude-opus-5": (5.00, 25.00, 0.50, 6.25),
    "claude-opus-5-5": (4.00, 20.00, 0.20, 5.00),
    "claude-sonnet-5": (2.00, 10.00, 0.20, 2.50),
    "claude-sonnet-4-6": (3.00, 15.00, 0.30, 3.75),
    "claude-sonnet-4-5": (3.00, 15.00, 0.30, 3.75),
    "claude-3-5-sonnet-20241022": (3.00, 15.00, 0.30, 3.75),
    "claude-haiku-4-5": (1.00, 5.00, 0.10, 1.25),
    "claude-3-5-haiku-20241022": (0.80, 4.00, 0.08, 1.00),
    "claude-3-haiku-20240307": (0.25, 1.25, 0.03, 0.30),
    "claude-opus-4-20250514": (15.00, 75.00, 1.50, 18.75),
    # OpenAI
    "gpt-5.6-sol": (5.00, 30.00, 0.50, 6.25),
    "gpt-5.6-terra": (2.50, 15.00, 0.25, 3.125),
    "gpt-5.6-luna": (1.00, 6.00, 0.10, 1.25),
    "gpt-5": (1.25, 10.00, 0.125, None),
    "gpt-5-mini": (0.25, 2.00, 0.025, None),
    "gpt-4.1": (2.00, 8.00, 0.50, None),
    "gpt-4.1-mini": (0.40, 1.60, 0.10, None),
    "gpt-4.1-nano": (0.10, 0.40, 0.025, None),
    "gpt-4o": (2.50, 10.00, 1.25, None),
    "gpt-4o-mini": (0.15, 0.60, 0.075, None),
    "o3": (10.00, 40.00, 2.50, None),
    "o3-mini": (1.10, 4.40, 0.55, None),
    # Google Gemini
    "gemini-4-neon": (3.00, 15.00, 0.15, None),
    "gemini-4-hydrogen": (1.50, 7.50, 0.075, None),
    "gemini-4-carbon": (4.00, 20.00, 0.20, None),
    "gemini-4-argon": (2.00, 10.00, 0.10, None),
    "gemini-3.8-flash": (0.75, 3.75, 0.075, None),
    "gemini-3.7-flash": (0.75, 3.75, 0.075, None),
    "gemini-3.6-flash": (1.50, 7.50, 0.15, None),
    "gemini-3.5-flash": (1.50, 9.00, 0.15, None),
    "gemini-3.5-flash-lite": (0.30, 2.50, 0.03, None),
    "gemini-3-pro-preview": (2.00, 12.00, 0.20, None),
    "gemini-3-flash-preview": (0.50, 3.00, 0.05, None),
    "gemini-2.5-pro": (1.25, 10.00, 0.125, None),
    "gemini-2.5-flash": (0.15, 0.60, 0.015, None),
    "gemini-2.0-flash": (0.10, 0.40, 0.01, None),
    # DeepSeek
    "deepseek-v4-pro": (0.66, 1.98, 0.022, None),
    "deepseek-v4-flash": (0.15, 0.60, 0.003, None),
    "deepseek-flash": (0.15, 0.60, 0.003, None),
    "deepseek-chat": (0.15, 0.60, 0.003, None),
    "deepseek-reasoner": (0.15, 0.60, 0.003, None),
    # xAI Grok
    "grok-4": (3.00, 15.00, 0.75, None),
    "grok-4-fast": (0.20, 0.50, 0.05, None),
}


def _safe_int(value: Any) -> int:
    if value is None or isinstance(value, bool):
        return 0
    try:
        return max(0, int(value))
    except (TypeError, ValueError):
        return 0


def _safe_float(value: Any) -> Optional[float]:
    if value is None or isinstance(value, bool):
        return None
    try:
        f = float(value)
    except (TypeError, ValueError):
        return None
    if f != f or f in (float("inf"), float("-inf")):
        return None
    return f


def _nested_get(obj: Any, *path: str) -> Any:
    cur = obj
    for key in path:
        if cur is None:
            return None
        if isinstance(cur, Mapping):
            cur = cur.get(key)
        else:
            cur = getattr(cur, key, None)
    return cur


def _first_nonzero_int(obj: Any, *paths: tuple[str, ...]) -> int:
    for path in paths:
        val = _safe_int(_nested_get(obj, *path))
        if val > 0:
            return val
    return 0


def normalize_usage_dict(
    raw_usage: Any,
    *,
    provider: str = "",
    api_mode: str = "",
) -> dict[str, Any]:
    """Normalize any Hermes/OpenAI/Anthropic/Responses usage mapping into canonical buckets.

    Returns dict with: input_tokens, output_tokens, reasoning_tokens,
    cache_read_tokens, cache_write_tokens, prompt_tokens, total_tokens,
    and optional actual_cost_usd.
    """
    if not raw_usage:
        return {
            "input_tokens": 0,
            "output_tokens": 0,
            "reasoning_tokens": 0,
            "cache_read_tokens": 0,
            "cache_write_tokens": 0,
            "prompt_tokens": 0,
            "total_tokens": 0,
            "actual_cost_usd": None,
        }

    # Check if already Hermes CanonicalUsage summary shape (as emitted by post_api_request)
    # where input_tokens is already uncached input and prompt_tokens == input + cache_read + cache_write.
    has_canonical = (
        isinstance(raw_usage, Mapping)
        and "input_tokens" in raw_usage
        and "output_tokens" in raw_usage
        and ("cache_read_tokens" in raw_usage or "cache_write_tokens" in raw_usage or "reasoning_tokens" in raw_usage)
    )

    actual_cost = _safe_float(
        _nested_get(raw_usage, "actual_cost_usd")
        if _nested_get(raw_usage, "actual_cost_usd") is not None
        else _nested_get(raw_usage, "cost")
    )
    if actual_cost is not None and actual_cost < 0:
        actual_cost = None

    if has_canonical:
        inp = _safe_int(raw_usage.get("input_tokens"))
        out = _safe_int(raw_usage.get("output_tokens"))
        cread = _safe_int(raw_usage.get("cache_read_tokens"))
        cwrite = _safe_int(raw_usage.get("cache_write_tokens"))
        reas = _safe_int(raw_usage.get("reasoning_tokens"))
        prompt = inp + cread + cwrite
        total = prompt + out
        return {
            "input_tokens": inp,
            "output_tokens": out,
            "reasoning_tokens": reas,
            "cache_read_tokens": cread,
            "cache_write_tokens": cwrite,
            "prompt_tokens": prompt,
            "total_tokens": total,
            "actual_cost_usd": actual_cost,
        }

    prov = (provider or "").strip().lower()
    mode = (api_mode or "").strip().lower()
    is_anthropic = mode == "anthropic_messages" or prov == "anthropic"
    is_codex = mode == "codex_responses"

    if is_anthropic:
        prompt_total = _first_nonzero_int(raw_usage, ("input_tokens",))
        out = _first_nonzero_int(raw_usage, ("output_tokens",))
        cread = _first_nonzero_int(raw_usage, ("cache_read_input_tokens",), ("cache_read_tokens",))
        cwrite = _first_nonzero_int(raw_usage, ("cache_creation_input_tokens",), ("cache_write_tokens",))
        inp = prompt_total
    elif is_codex:
        prompt_total = _first_nonzero_int(raw_usage, ("input_tokens",), ("prompt_tokens",))
        out = _first_nonzero_int(raw_usage, ("output_tokens",), ("completion_tokens",))
        cread = _first_nonzero_int(raw_usage, ("input_tokens_details", "cached_tokens"), ("cache_read_tokens",))
        cwrite = _first_nonzero_int(
            raw_usage,
            ("input_tokens_details", "cache_write_tokens"),
            ("input_tokens_details", "cache_creation_tokens"),
            ("cache_write_tokens",),
        )
        inp = max(0, prompt_total - cread - cwrite)
    else:
        prompt_total = _first_nonzero_int(raw_usage, ("prompt_tokens",), ("input_tokens",))
        out = _first_nonzero_int(raw_usage, ("completion_tokens",), ("output_tokens",))
        cread = _first_nonzero_int(
            raw_usage,
            ("prompt_tokens_details", "cached_tokens"),
            ("cache_read_input_tokens",),
            ("prompt_cache_hit_tokens",),
            ("cached_tokens",),
            ("cache_read_tokens",),
        )
        cwrite = _first_nonzero_int(
            raw_usage,
            ("prompt_tokens_details", "cache_write_tokens"),
            ("prompt_tokens_details", "cache_creation_input_tokens"),
            ("cache_creation_input_tokens",),
            ("cache_write_tokens",),
        )
        inp = max(0, prompt_total - cread - cwrite)

    reas = _first_nonzero_int(
        raw_usage,
        ("reasoning_tokens",),
        ("output_tokens_details", "reasoning_tokens"),
        ("completion_tokens_details", "reasoning_tokens"),
        ("output_tokens_details", "thinking_tokens"),
    )
    prompt = inp + cread + cwrite
    total = prompt + out
    return {
        "input_tokens": inp,
        "output_tokens": out,
        "reasoning_tokens": reas,
        "cache_read_tokens": cread,
        "cache_write_tokens": cwrite,
        "prompt_tokens": prompt,
        "total_tokens": total,
        "actual_cost_usd": actual_cost,
    }


def _canonical_model_key(model: str) -> str:
    """Normalize model IDs for pricing lookup (strip provider prefix, effort suffixes)."""
    cleaned = (model or "").strip().lower()
    if not cleaned:
        return ""
    # Strip common provider prefix like 'anthropic/claude-opus-4.6'
    if "/" in cleaned:
        cleaned = cleaned.rsplit("/", 1)[-1]
    # Normalize dot versions in Claude/Gemini names when checking snapshot aliases
    return cleaned


def _parse_catalog_rate_per_million(raw: Any) -> Optional[float]:
    """Convert OpenRouter/Model-Studio pricing scalar (per-token USD string/float) to per-1M USD."""
    val = _safe_float(raw)
    if val is None or val < 0:
        return None
    # OpenRouter/Model Studio discovery reports per-token rates (e.g. '0.000003' = $3/1M).
    # Values > 0.01 per token ($10,000/1M) are practically always already per-1M; guard conservatively.
    if val == 0.0:
        return 0.0
    if val < 0.01:
        return round(val * _ONE_MILLION, 8)
    return round(val, 8)


def _is_loopback_url(url: str) -> bool:
    from urllib.parse import urlsplit
    import ipaddress

    try:
        parsed = urlsplit(url)
    except ValueError:
        return False
    if parsed.scheme not in ("http", "https") or not parsed.hostname:
        return False
    host = parsed.hostname.lower()
    if host in ("localhost", "localhost.localdomain"):
        return True
    try:
        return ipaddress.ip_address(host).is_loopback
    except ValueError:
        return False


def _normalize_discovery_provider_key(prov_key: Any) -> str:
    raw = str(prov_key or "").strip()
    if raw.startswith("[") and raw.endswith("]"):
        try:
            parsed = json.loads(raw)
            if isinstance(parsed, list):
                for item in reversed(parsed):
                    if isinstance(item, str) and item.strip():
                        raw = item.strip()
                        break
        except ValueError:
            pass
    return raw.lower()


_LOCAL_OR_PROXY_PROVIDERS = frozenset({
    "custom",
    "ollama",
    "lmstudio",
    "lm-studio",
    "vllm",
    "llamacpp",
    "llama.cpp",
    "local",
    "localhost",
    "cliproxyapi",
})


def _is_non_canonical_bare_provider(prov_norm: str, entry: Mapping[str, Any]) -> bool:
    if not prov_norm:
        return True
    if (
        prov_norm.startswith("custom:")
        or prov_norm.startswith("local:")
        or prov_norm in _LOCAL_OR_PROXY_PROVIDERS
        or prov_norm in SUBSCRIPTION_PROVIDERS
    ):
        return True
    for url_key in ("baseURL", "baseUrl", "base_url", "url", "endpoint"):
        url_val = entry.get(url_key)
        if isinstance(url_val, str) and url_val and _is_loopback_url(url_val):
            return True
    return False


class PricingCatalog:
    """Resolves model pricing from overrides, Model Studio discovery cache, and official rates."""

    def __init__(
        self,
        *,
        discovery_paths: Optional[list[Path]] = None,
        overrides: Optional[dict[str, ModelPrice]] = None,
    ) -> None:
        self._discovery_paths = list(discovery_paths or [])
        self._overrides: dict[str, ModelPrice] = {}
        if overrides:
            for k, v in overrides.items():
                self._overrides[k.strip().lower()] = v
        self._catalog_cache: dict[str, ModelPrice] = {}
        self._catalog_bare: dict[str, ModelPrice] = {}
        self._catalog_mtimes: dict[str, float] = {}

    def set_override(self, model: str, price: ModelPrice, *, provider: str = "") -> None:
        key = f"{provider.strip().lower()}/{model.strip().lower()}" if provider else model.strip().lower()
        self._overrides[key] = price

    def _load_discovery_caches(self) -> None:
        for path in self._discovery_paths:
            if not path or not path.is_file():
                continue
            try:
                mtime = path.stat().st_mtime
            except OSError:
                continue
            key_str = str(path)
            if self._catalog_mtimes.get(key_str) == mtime:
                continue
            self._catalog_mtimes[key_str] = mtime
            try:
                data = json.loads(path.read_text(encoding="utf-8"))
            except (OSError, ValueError):
                continue
            self._ingest_discovery_payload(data)

    def _ingest_discovery_payload(self, data: Any) -> None:
        if not isinstance(data, dict):
            return
        # Model Studio discovery.json shape: {'hermes:discovery:v1': {providerKey: {'rawById': {mid: {'pricing': ...}}}}} or flat dict
        buckets = data.get("hermes:discovery:v1") if isinstance(data.get("hermes:discovery:v1"), dict) else data
        if not isinstance(buckets, dict):
            return
        for prov_key, entry in buckets.items():
            if not isinstance(entry, dict):
                continue
            raw_by_id = entry.get("rawById")
            if not isinstance(raw_by_id, dict):
                continue
            prov_norm = _normalize_discovery_provider_key(prov_key)
            for model_id, rec in raw_by_id.items():
                if not isinstance(rec, dict):
                    continue
                pricing = rec.get("pricing")
                if not isinstance(pricing, dict):
                    continue
                currency = str(pricing.get("currency") or "USD").strip().upper()
                if currency and currency != "USD":
                    continue
                inp = _parse_catalog_rate_per_million(pricing.get("prompt") if "prompt" in pricing else pricing.get("input"))
                out = _parse_catalog_rate_per_million(pricing.get("completion") if "completion" in pricing else pricing.get("output"))
                if inp is None and out is None:
                    continue
                cread = _parse_catalog_rate_per_million(
                    pricing.get("input_cache_read")
                    if "input_cache_read" in pricing
                    else pricing.get("cache_read")
                    if "cache_read" in pricing
                    else pricing.get("cached_prompt")
                )
                cwrite = _parse_catalog_rate_per_million(
                    pricing.get("input_cache_write")
                    if "input_cache_write" in pricing
                    else pricing.get("cache_write")
                    if "cache_write" in pricing
                    else pricing.get("cache_creation")
                )
                req_cost = _safe_float(pricing.get("request")) or 0.0
                mp = ModelPrice(
                    input_per_million=inp or 0.0,
                    output_per_million=out or 0.0,
                    cache_read_per_million=cread,
                    cache_write_per_million=cwrite,
                    request_cost_usd=max(0.0, req_cost),
                    source="model_studio_catalog",
                    pricing_version="discovery-cache",
                )
                mid_norm = str(model_id).strip().lower()
                if not mid_norm:
                    continue
                if prov_norm:
                    self._catalog_cache[f"{prov_norm}/{mid_norm}"] = mp
                if (
                    not _is_non_canonical_bare_provider(prov_norm, entry)
                    and (mp.input_per_million > 0.0 or mp.output_per_million > 0.0)
                ):
                    self._catalog_bare.setdefault(mid_norm, mp)

    def _lookup_bundled(self, mod: str) -> Optional[ModelPrice]:
        canon = _canonical_model_key(mod)
        candidates = [mod, canon, canon.replace(".", "-")]
        for suffix in ("-high", "-medium", "-low", "-max", "-xhigh", "-minimal", "-thinking"):
            if canon.endswith(suffix):
                stem = canon[: -len(suffix)]
                candidates.extend([stem, stem.replace(".", "-")])
        for cand in candidates:
            row = _BUNDLED_RATES.get(cand)
            if row is not None:
                return ModelPrice(
                    input_per_million=row[0],
                    output_per_million=row[1],
                    cache_read_per_million=row[2],
                    cache_write_per_million=row[3],
                    source="official_docs_snapshot",
                )
        return None

    def lookup(self, model: str, *, provider: str = "", billing_mode: str = "") -> Optional[ModelPrice]:
        prov = (provider or "").strip().lower()
        mod = (model or "").strip().lower()
        mode = (billing_mode or "").strip().lower()

        # 1. Explicit override always wins (provider/model then model)
        if prov and f"{prov}/{mod}" in self._overrides:
            return self._overrides[f"{prov}/{mod}"]
        if mod in self._overrides:
            return self._overrides[mod]

        # 2. Subscription-included routes
        if mode == "subscription_included" or prov in SUBSCRIPTION_PROVIDERS:
            return ModelPrice(
                input_per_million=0.0,
                output_per_million=0.0,
                cache_read_per_million=0.0,
                cache_write_per_million=0.0,
                source="subscription_included",
                pricing_version="included-route",
                subscription_included=True,
            )

        # 3. Free tier suffixes (e.g. ':free')
        if mod.endswith(":free"):
            return ModelPrice(
                input_per_million=0.0,
                output_per_million=0.0,
                cache_read_per_million=0.0,
                cache_write_per_million=0.0,
                source="free_tier_suffix",
                pricing_version="free-route",
            )

        # 4. Model Studio discovery/catalog cache
        self._load_discovery_caches()
        if prov and f"{prov}/{mod}" in self._catalog_cache:
            return self._catalog_cache[f"{prov}/{mod}"]
        bundled = self._lookup_bundled(mod)
        if mod in self._catalog_bare:
            bare_mp = self._catalog_bare[mod]
            if bare_mp.input_per_million > 0.0 or bare_mp.output_per_million > 0.0 or bundled is None:
                return bare_mp

        # 5. Official docs snapshot (exact, stripped provider prefix, dot->hyphen alias, effort suffix strip)
        return bundled

    def calculate_cost(
        self,
        *,
        model: str,
        provider: str = "",
        billing_mode: str = "",
        input_tokens: int = 0,
        output_tokens: int = 0,
        cache_read_tokens: int = 0,
        cache_write_tokens: int = 0,
        actual_cost_usd: Optional[float] = None,
        request_count: int = 1,
    ) -> UsageCostBreakdown:
        """Compute estimated USD, actual vs effective USD, and cache savings USD."""
        price = self.lookup(model, provider=provider, billing_mode=billing_mode)
        actual = _safe_float(actual_cost_usd)
        if actual is not None and actual < 0:
            actual = None

        if price is None:
            eff = actual if actual is not None else 0.0
            return UsageCostBreakdown(
                estimated_cost_usd=0.0,
                actual_cost_usd=actual,
                effective_cost_usd=round(eff, 8),
                cache_savings_usd=0.0,
                cache_write_surcharge_usd=0.0,
                net_cache_savings_usd=0.0,
                cost_status="actual" if actual is not None else "unknown",
                cost_source="provider_reported" if actual is not None else "none",
            )

        if price.subscription_included:
            return UsageCostBreakdown(
                estimated_cost_usd=0.0,
                actual_cost_usd=actual,
                effective_cost_usd=0.0 if actual is None else round(actual, 8),
                cache_savings_usd=0.0,
                cache_write_surcharge_usd=0.0,
                net_cache_savings_usd=0.0,
                cost_status="included",
                cost_source=price.source,
            )

        in_rate = price.input_per_million
        out_rate = price.output_per_million
        cr_rate = price.effective_cache_read_per_million
        cw_rate = price.effective_cache_write_per_million

        in_cost = (max(0, input_tokens) * in_rate) / _ONE_MILLION
        out_cost = (max(0, output_tokens) * out_rate) / _ONE_MILLION
        cr_cost = (max(0, cache_read_tokens) * cr_rate) / _ONE_MILLION
        cw_cost = (max(0, cache_write_tokens) * cw_rate) / _ONE_MILLION
        req_cost = max(0, request_count) * price.request_cost_usd

        estimated = in_cost + out_cost + cr_cost + cw_cost + req_cost

        # Cache savings = what those cached reads would have cost at full uncached input rate minus cached read cost
        gross_savings = (max(0, cache_read_tokens) * max(0.0, in_rate - cr_rate)) / _ONE_MILLION
        write_surcharge = (max(0, cache_write_tokens) * max(0.0, cw_rate - in_rate)) / _ONE_MILLION
        net_savings = gross_savings - write_surcharge

        eff = actual if actual is not None else estimated
        status = "actual" if actual is not None else "estimated"
        source = "provider_reported" if actual is not None else price.source

        return UsageCostBreakdown(
            estimated_cost_usd=round(estimated, 8),
            actual_cost_usd=round(actual, 8) if actual is not None else None,
            effective_cost_usd=round(eff, 8),
            cache_savings_usd=round(gross_savings, 8),
            cache_write_surcharge_usd=round(write_surcharge, 8),
            net_cache_savings_usd=round(net_savings, 8),
            cost_status=status,
            cost_source=source,
        )
