import { createHash } from "node:crypto";
import type { CatalogModel } from "../shared/types.js";

const sensitive =
  /api(?:key|token)|authorization|credential|secret|password|cookie|access(?:key|token)|refresh(?:key|token)|privatekey|headers|settings|^auth(?:entication|token|key)?$|^bearer$|^token$/i;
const currencies = new Set(Intl.supportedValuesOf("currency"));

function redactText(text: string, secrets: readonly string[]): string {
  let out = text;
  for (const secret of secrets) {
    if (!secret) continue;
    out = out.split(secret).join("[redacted]");
    out = out.split(encodeURIComponent(secret)).join("[redacted]");
  }
  return out.replace(/\b(?:sk-|Bearer\s+)[A-Za-z0-9_.-]{8,}/gi, "[redacted]");
}

function isSensitiveKey(key: string, item: unknown, secrets: readonly string[]): boolean {
  return (
    (sensitive.test(key.replace(/[^a-z0-9]/gi, "")) && !(key.toLowerCase() === "token" && typeof item === "number")) ||
    secrets.some((secret) => secret && key.includes(secret))
  );
}

// Discovery model records (nativeModels entries, rawById values) cross into persisted
// state, where every entry must stay an object with a string id. The display budget in
// sanitize() below would replace overflow records with sentinel strings and discard the
// whole refresh, so record collections get field-level redaction with per-field caps
// instead: secret-bearing keys are dropped, secret values are redacted, and long
// strings are truncated — records themselves are never replaced. Plain display blobs
// keep the budget sentinels.
const RECORD_STRING_LIMIT = 4096;
const RECORD_DEPTH_LIMIT = 6;
const RECORD_ITEMS_LIMIT = 100;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function isModelRecord(value: unknown): boolean {
  return isPlainRecord(value) && typeof value.id === "string";
}

function isModelRecordArray(value: unknown): value is Record<string, unknown>[] {
  return Array.isArray(value) && value.length > 0 && value.every(isModelRecord);
}

function isModelRecordMap(value: unknown): value is Record<string, Record<string, unknown>> {
  if (!isPlainRecord(value)) return false;
  const entries = Object.entries(value);
  return entries.length > 0 && entries.every(([, item]) => isModelRecord(item));
}

function redactRecordValue(value: unknown, secrets: readonly string[], depth: number): unknown {
  if (typeof value === "string") return redactText(value, secrets).slice(0, RECORD_STRING_LIMIT);
  if (Array.isArray(value)) {
    if (depth > RECORD_DEPTH_LIMIT) return [];
    return value.slice(0, RECORD_ITEMS_LIMIT).map((item) => redactRecordValue(item, secrets, depth + 1));
  }
  if (isPlainRecord(value)) {
    if (depth > RECORD_DEPTH_LIMIT) {
      const id = value.id;
      return typeof id === "string" ? { id: redactText(id, secrets).slice(0, RECORD_STRING_LIMIT) } : {};
    }
    return Object.fromEntries(
      Object.entries(value)
        .slice(0, RECORD_ITEMS_LIMIT)
        .filter(([key, item]) => !isSensitiveKey(key, item, secrets))
        .map(([key, item]) => [redactText(key, secrets), redactRecordValue(item, secrets, depth + 1)]),
    );
  }
  return typeof value === "number" && !Number.isFinite(value) ? null : value;
}

export function redactModelRecord<T>(value: T, secrets: readonly string[] = []): T {
  return redactRecordValue(value, secrets, 0) as T;
}

export function sanitize<T>(
  value: T,
  secrets: readonly string[] = [],
  depth = 0,
  budget = { chars: 48000, nodes: 2000 },
): T {
  if (isModelRecordArray(value)) {
    return value.map((item) => redactRecordValue(item, secrets, 0)) as T;
  }
  if (isModelRecordMap(value)) {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [redactText(key, secrets), redactRecordValue(item, secrets, 0)]),
    ) as T;
  }
  if (--budget.nodes < 0 || budget.chars <= 0) return "[Additional metadata omitted]" as T;
  if (depth > 6) return "[Additional nesting omitted]" as T;
  if (typeof value === "string") {
    const text = redactText(value, secrets).slice(0, Math.min(12000, budget.chars));
    budget.chars -= text.length;
    return text as T;
  }
  if (Array.isArray(value)) {
    return value.slice(0, 100).map((item) => sanitize(item, secrets, depth + 1, budget)) as T;
  }
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .slice(0, 100)
        .filter(([key, item]) => !isSensitiveKey(key, item, secrets))
        .map(([key, item]) => [sanitize(key, secrets, depth + 1, budget), sanitize(item, secrets, depth + 1, budget)]),
    ) as T;
  }
  return (typeof value === "number" && !Number.isFinite(value) ? null : value) as T;
}

function number(value: unknown): number | null {
  if ((typeof value !== "number" && typeof value !== "string") || String(value).trim() === "") return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

export interface RawModelLike {
  readonly id: string;
  readonly providerID: string;
  readonly name?: string;
  readonly package?: string;
  readonly settings?: Record<string, unknown>;
  readonly headers?: Record<string, unknown>;
  readonly cost?: ReadonlyArray<{ readonly input?: unknown; readonly output?: unknown } & Record<string, unknown>>;
  readonly limit?: { readonly context?: unknown; readonly output?: unknown };
  readonly variants?: ReadonlyArray<{ readonly id: string } & Record<string, unknown>>;
  readonly capabilities?: Record<string, unknown>;
  readonly enabled?: boolean;
}

export interface RawRemoteModel {
  readonly id: string;
  readonly pricing?: Record<string, unknown>;
  readonly billing_currency?: unknown;
  readonly context_length?: unknown;
  readonly context_window?: unknown;
  readonly context_window_tokens?: unknown;
  readonly max_completion_tokens?: unknown;
  readonly max_output_tokens?: unknown;
  readonly top_provider?: { readonly max_completion_tokens?: unknown };
  readonly [key: string]: unknown;
}

// Only fields read downstream (explorer/verification/capabilities/endpoint evidence) ship in the catalog payload.
// Endpoint detection still receives the raw remote blob server-side; this projection is output-only.
// Pricing/limits are already extracted into row.price/row.limit above, so they are not repeated here.
const metadataAllowlist = [
  "tool_call",
  "reasoning",
  "supported_parameters",
  "api_type",
  "apiType",
  "endpoint",
  "endpoint_type",
  "supported_endpoints",
  "supported_endpoint_types",
  "endpoints",
] as const;

// Project raw provider capabilities to exactly what explorer.capabilities() reads:
// tools/reasoning booleans and an image-input signal (object flag or array member).
function slimCapabilities(caps: Record<string, unknown> | undefined): { tools?: boolean; reasoning?: boolean; image?: boolean } {
  if (!caps) return {};
  const out: { tools?: boolean; reasoning?: boolean; image?: boolean } = {};
  if (caps.tools === true) out.tools = true;
  if (caps.reasoning === true) out.reasoning = true;
  const input = caps.input as Record<string, unknown> | unknown[] | undefined;
  const image = Array.isArray(input) ? input.includes("image") : input?.image === true;
  if (image) out.image = true;
  return out;
}

const identityAllowlist = ["canonical_slug", "artificial_analysis_id", "canonical_model_id"] as const;

function slimMetadata(remote: RawRemoteModel | undefined): Record<string, unknown> | null {
  if (!remote) return null;
  const slim: Record<string, unknown> = {};
  for (const key of metadataAllowlist) {
    if (remote[key] !== undefined) slim[key] = remote[key];
  }
  for (const key of identityAllowlist) {
    const value = remote[key];
    if (typeof value === "string" && value.trim() && value.length <= 256) slim[key] = value;
  }
  const architecture = remote.architecture;
  if (architecture && typeof architecture === "object" && !Array.isArray(architecture)) {
    const inputModalities = (architecture as Record<string, unknown>).input_modalities;
    if (inputModalities !== undefined) slim.architecture = { input_modalities: inputModalities };
  }
  return slim;
}

export function normalizeModel(
  model: RawModelLike,
  provider: { readonly name?: string },
  remote: RawRemoteModel | undefined,
  secrets: readonly string[] = [],
): CatalogModel {
  const pricing = remote?.pricing;
  let input: number | null = null;
  let output: number | null = null;
  let currency: string | null = null;
  let source = "Not reported";

  if (pricing && typeof pricing === "object") {
    const reported = [pricing.currency, pricing.billing_currency, remote.billing_currency].filter((value) => value != null);
    const codes = reported.map((value) =>
      typeof value === "string" && /^[a-z]{3}$/i.test(value) && currencies.has(value.toUpperCase())
        ? value.toUpperCase()
        : null,
    );
    currency = codes.length && codes.every((code) => code && code === codes[0]) ? codes[0] : null;
    if ("prompt" in pricing || "completion" in pricing) {
      // OpenRouter-compatible prompt/completion prices are per token.
      const prompt = number(pricing.prompt);
      const completion = number(pricing.completion);
      input = prompt === null ? null : prompt * 1_000_000;
      output = completion === null ? null : completion * 1_000_000;
      if (!reported.length) currency = "USD";
      source = "Provider API";
    } else if ("input_usd_per_1m" in pricing || "output_usd_per_1m" in pricing) {
      input = number(pricing.input_usd_per_1m);
      output = number(pricing.output_usd_per_1m);
      currency = "USD";
      source = "Provider API";
    } else {
      source = "Provider API (units not reported)";
    }
  } else if (model.cost?.length) {
    input = number(model.cost[0].input);
    output = number(model.cost[0].output);
    currency = "USD";
    source = "OpenCode catalog/config";
  }

  const context = number(remote?.context_length ?? remote?.context_window ?? remote?.context_window_tokens);
  const outputLimit = number(
    remote?.top_provider?.max_completion_tokens ?? remote?.max_completion_tokens ?? remote?.max_output_tokens,
  );
  const variantIds = (model.variants ?? []).map((variant) => variant.id);

  const row = sanitize(
    {
      id: model.id,
      providerID: model.providerID,
      name: model.name ?? model.id,
      provider: provider.name ?? model.providerID,
      price: { input, output, currency, source, unit: "per 1M tokens" },
      limit: {
        context: context ?? number(model.limit?.context),
        output: outputLimit ?? number(model.limit?.output),
        contextSource: context === null ? "OpenCode catalog/config (may include defaults)" : "Provider API",
        outputSource: outputLimit === null ? "OpenCode catalog/config (may include defaults)" : "Provider API",
      },
      variants: variantIds,
      // Only the signals explorer.capabilities() reads ship; raw caps stay server-side.
      capabilities: slimCapabilities(model.capabilities),
      // catalogPrices intentionally omitted: row.price already carries the
      // extracted input/output/currency (see interface note in shared/types.ts).
      metadata: slimMetadata(remote) as Record<string, unknown> | null,
      selectionKey: "",
    },
    secrets,
  );

  // Bind selections to the displayed variant order; reject stale choices after refresh.
  row.selectionKey = createHash("sha256")
    .update(JSON.stringify([model.providerID, model.id, variantIds]))
    .digest("hex");
  return row;
}

export async function fetchMetadata(
  target: { readonly baseURL: string; readonly headers?: Record<string, string>; readonly apiKey?: string },
  signal?: AbortSignal,
): Promise<{
  readonly models: RawRemoteModel[];
  readonly headers: Record<string, string>;
  readonly extra: Record<string, unknown>;
}> {
  const endpoint = new URL(target.baseURL);
  if (
    !["https:", "http:"].includes(endpoint.protocol) ||
    endpoint.username ||
    endpoint.password ||
    endpoint.search ||
    endpoint.hash
  ) {
    throw new Error("Unsupported configured endpoint");
  }
  endpoint.pathname = endpoint.pathname.replace(/\/$/, "") + "/models";
  let response: Response | undefined;
  let lastErr: unknown;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      response = await fetch(endpoint, {
        headers: {
          ...(target.headers ?? {}),
          ...(target.apiKey ? { Authorization: `Bearer ${target.apiKey}` } : {}),
        },
        redirect: "error",
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(15_000)]) : AbortSignal.timeout(15_000),
      });
      if (response.ok || ![408, 429, 502, 503, 504].includes(response.status) || attempt === 1) break;
      await response.body?.cancel().catch(() => {});
    } catch (err) {
      if (signal?.aborted) throw err;
      lastErr = err;
      if (attempt === 1) throw err;
    }
    await new Promise((r) => setTimeout(r, 700));
  }
  if (!response) throw lastErr instanceof Error ? lastErr : new Error("Network error");
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`HTTP ${response.status}`);
  }
  const reader = response.body?.getReader();
  if (!reader) throw new Error("Empty model response");
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 8 * 1024 * 1024) throw new Error("Model response exceeds 8 MiB");
      chunks.push(Buffer.from(value));
    }
  } catch (error) {
    await reader.cancel().catch(() => {});
    throw error;
  }
  const raw = JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
  const models = Array.isArray(raw)
    ? raw
    : (raw as { data?: unknown; models?: unknown })?.data ?? (raw as { models?: unknown })?.models;
  if (!Array.isArray(models)) throw new Error("Unrecognized model response");
  const extra = !Array.isArray(raw)
    ? Object.fromEntries(
        Object.entries(raw as Record<string, unknown>).filter(([key]) => !["data", "models"].includes(key)),
      )
    : {};
  const headers = Object.fromEntries(
    [...response.headers].filter(([key]) => /^(?:x-)?(?:rate-?limit|quota)|^retry-after$/i.test(key)),
  );
  return {
    models: models.slice(0, 15000).filter((model): model is RawRemoteModel => Boolean(model && typeof model.id === "string")),
    headers,
    extra,
  };
}
