import { readLimits, tierBudget, type ModelLimits } from "./model-limits.js";
import { createHash } from "node:crypto";
import type { CatalogModel, CompactCatalogResponse } from "../shared/types.js";

const sensitive =
  /api(?:key|token)|authorization|credential|secret|password|cookie|access(?:key|token)|refresh(?:key|token)|privatekey|headers|settings|^auth(?:entication|token|key)?$|^bearer$|^token$/i;
const currencies = new Set(Intl.supportedValuesOf("currency"));

const GENERIC_SECRET = /\b(?:sk-|Bearer\s+)[A-Za-z0-9_.-]{8,}/gi;

interface Redactor {
  readonly snapshot: readonly string[];
  readonly pattern?: RegExp;
  readonly keyPattern?: RegExp;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function buildRedactor(secrets: readonly string[]): Redactor {
  const snapshot = [...secrets];
  const variants = new Set<string>();
  for (const secret of secrets) {
    if (!secret) continue;
    variants.add(secret);
    variants.add(encodeURIComponent(secret));
  }
  if (variants.size === 0) return { snapshot };
  // Longest first so a secret containing another secret is replaced whole.
  const alternatives = [...variants].sort((a, b) => b.length - a.length).map(escapeRegExp).join("|");
  return {
    snapshot,
    pattern: new RegExp(alternatives, "g"),
    keyPattern: new RegExp(alternatives),
  };
}

const redactorCache = new WeakMap<readonly string[], Redactor>();

function redactorFor(secrets: readonly string[]): Redactor {
  const cached = redactorCache.get(secrets);
  if (cached && cached.snapshot.length === secrets.length && cached.snapshot.every((value, index) => value === secrets[index])) {
    return cached;
  }
  const redactor = buildRedactor(secrets);
  redactorCache.set(secrets, redactor);
  return redactor;
}

function redactText(text: string, redactor: Redactor): string {
  const out = redactor.pattern ? text.replace(redactor.pattern, "[redacted]") : text;
  return out.replace(GENERIC_SECRET, "[redacted]");
}

function isSensitiveKey(key: string, item: unknown, redactor: Redactor): boolean {
  return (
    (sensitive.test(key.replace(/[^a-z0-9]/gi, "")) && !(key.toLowerCase() === "token" && typeof item === "number")) ||
    Boolean(redactor.keyPattern?.test(key))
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

function redactRecordValue(value: unknown, redactor: Redactor, depth: number): unknown {
  if (typeof value === "string") return redactText(value, redactor).slice(0, RECORD_STRING_LIMIT);
  if (Array.isArray(value)) {
    if (depth > RECORD_DEPTH_LIMIT) return [];
    return value.slice(0, RECORD_ITEMS_LIMIT).map((item) => redactRecordValue(item, redactor, depth + 1));
  }
  if (isPlainRecord(value)) {
    if (depth > RECORD_DEPTH_LIMIT) {
      const id = value.id;
      return typeof id === "string" ? { id: redactText(id, redactor).slice(0, RECORD_STRING_LIMIT) } : {};
    }
    return Object.fromEntries(
      Object.entries(value)
        .slice(0, RECORD_ITEMS_LIMIT)
        .filter(([key, item]) => !isSensitiveKey(key, item, redactor))
        .map(([key, item]) => [redactText(key, redactor), redactRecordValue(item, redactor, depth + 1)]),
    );
  }
  return typeof value === "number" && !Number.isFinite(value) ? null : value;
}

export function redactModelRecord<T>(value: T, secrets: readonly string[] = []): T {
  return redactRecordValue(value, redactorFor(secrets), 0) as T;
}

function sanitizeValue<T>(
  value: T,
  redactor: Redactor,
  depth: number,
  budget: { chars: number; nodes: number },
): T {
  if (isModelRecordArray(value)) {
    return value.map((item) => redactRecordValue(item, redactor, 0)) as T;
  }
  if (isModelRecordMap(value)) {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [redactText(key, redactor), redactRecordValue(item, redactor, 0)]),
    ) as T;
  }
  if (--budget.nodes < 0 || budget.chars <= 0) return "[Additional metadata omitted]" as T;
  if (depth > 6) return "[Additional nesting omitted]" as T;
  if (typeof value === "string") {
    const text = redactText(value, redactor).slice(0, Math.min(12000, budget.chars));
    budget.chars -= text.length;
    return text as T;
  }
  if (Array.isArray(value)) {
    return value.slice(0, 100).map((item) => sanitizeValue(item, redactor, depth + 1, budget)) as T;
  }
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .slice(0, 100)
        .filter(([key, item]) => !isSensitiveKey(key, item, redactor))
        .map(([key, item]) => [sanitizeValue(key, redactor, depth + 1, budget), sanitizeValue(item, redactor, depth + 1, budget)]),
    ) as T;
  }
  return (typeof value === "number" && !Number.isFinite(value) ? null : value) as T;
}

export function sanitize<T>(
  value: T,
  secrets: readonly string[] = [],
  depth = 0,
  budget = { chars: 48000, nodes: 2000 },
): T {
  return sanitizeValue(value, redactorFor(secrets), depth, budget);
}

function number(value: unknown): number | null {
  if ((typeof value !== "number" && typeof value !== "string") || String(value).trim() === "") return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

export interface RawModelLike {
  readonly type?: string;
  readonly modelID?: string;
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
  "recommended_api",
  "recommendedApi",
  "api_type",
  "apiType",
  "endpoint",
  "endpoint_type",
  "endpointType",
  "supportedEndpoints",
  "supportedEndpointTypes",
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

export function modelPrice(model: Pick<RawModelLike, "cost">, remote?: RawRemoteModel) {
  const pricing = remote?.pricing;
  let input: number | null = null;
  let output: number | null = null;
  let currency: string | null = null;
  let source = "Not reported";

  if (pricing && typeof pricing === "object") {
    const reported = [pricing.currency, pricing.billing_currency, remote?.billing_currency].filter((value) => value != null);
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
  } else if (remote && (remote.input_cost !== undefined || remote.output_cost !== undefined)) {
    input = number(remote.input_cost);
    output = number(remote.output_cost);
    currency = remote.billing_currency == null || remote.billing_currency === "USD" ? "USD" : null;
    source = "Provider API";
  } else if (model.cost?.length) {
    input = number(model.cost[0].input);
    output = number(model.cost[0].output);
    currency = "USD";
    source = "OpenCode catalog/config";
  }

  return { input, output, currency, source };
}

export function normalizeModel(
  model: RawModelLike,
  provider: { readonly name?: string; readonly settings?: { baseURL?: string } },
  remote: RawRemoteModel | undefined,
  secrets: readonly string[] = [],
  options: { readonly skipSelectionKey?: boolean; readonly configured?: ModelLimits } = {},
): CatalogModel {
  const { input, output, currency, source } = modelPrice(model, remote);
  const api = readLimits(remote);
  const catalog = readLimits({ limit: model.limit });
  const tier = tierBudget(model.modelID ?? model.id, model.providerID, provider.settings?.baseURL);
  const context = options.configured?.context ?? api.context ?? catalog.context;
  const inputLimit = options.configured?.input ?? api.input ?? catalog.input;
  const effectiveContext = tier ? Math.min(tier, context ?? tier, catalog.context ?? tier) : context;
  const outputLimit = options.configured?.output ?? api.output ?? catalog.output;
  const catalogSource = "OpenCode catalog/config (may include defaults)";
  const variantIds = (model.variants ?? []).map((variant) => variant.id);
  const redactor = redactorFor(secrets);
  const clean = (value: string): string => redactText(value, redactor);
  const slimmed = slimMetadata(remote);

  // The row is already assembled from typed, fixed-shape fields. Only the
  // model-derived strings and allowlisted remote metadata need redaction;
  // avoiding a generic recursive sanitize() here saves repeating thousands of
  // regex/allocations on every catalog read while preserving the same output.
  // Bind selections to the displayed variant order; reject stale choices after refresh.
  const selectionKey = options.skipSelectionKey
    ? ""
    : createHash("sha256")
        .update(JSON.stringify([model.providerID, model.id, variantIds]))
        .digest("hex");
  const row: CatalogModel = {
    id: clean(model.id),
    providerID: clean(model.providerID),
    name: clean(model.name ?? model.id),
    provider: clean(provider.name ?? model.providerID),
    price: { input, output, currency, source, unit: "per 1M tokens" },
    limit: {
      context: effectiveContext ?? null,
      input: inputLimit ? Math.min(inputLimit, effectiveContext ?? inputLimit) : null,
      output: outputLimit ? Math.min(outputLimit, effectiveContext ?? outputLimit) : null,
      contextSource: tier && effectiveContext === tier ? "LiteRouter context tier" :
        options.configured?.context || !api.context ? catalogSource : "Provider API",
      inputSource: options.configured?.input ? "OpenCode catalog/config" : !api.input ? catalogSource : "Provider API",
      outputSource: options.configured?.output || !api.output ? catalogSource : "Provider API",
    },
    variants: variantIds.map(clean),
    // Only the signals explorer.capabilities() reads ship; raw caps stay server-side.
    capabilities: slimCapabilities(model.capabilities),
    // catalogPrices intentionally omitted: row.price already carries the
    // extracted input/output/currency (see interface note in shared/types.ts).
    metadata: slimmed ? sanitize(slimmed, secrets) as Record<string, unknown> : null,
    selectionKey,
  };
  return row;
}

/**
 * Compact normalized rows into a dictionary/column payload. Used by the native
 * OpenCode window so a nine-thousand-model catalog is ~1 MB instead of >5 MB.
 * Rows are already sanitized by normalizeModel; this only re-encodes them.
 */
export function compactCatalogModels(rows: readonly CatalogModel[]): Pick<
  CompactCatalogResponse,
  "dictionaries" | "columns" | "metadata"
> {
  const providers: string[] = [];
  const providerNames: string[] = [];
  const variants: string[][] = [];
  const priceSources: string[] = [];
  const limitSources: string[] = [];
  const providerIndex = new Map<string, number>();
  const providerNameIndex = new Map<string, number>();
  const variantIndex = new Map<string, number>();
  const priceSourceIndex = new Map<string, number>();
  const limitSourceIndex = new Map<string, number>();
  const intern = (list: string[], map: Map<string, number>, value: string): number => {
    const existing = map.get(value);
    if (existing !== undefined) return existing;
    const index = list.length;
    list.push(value);
    map.set(value, index);
    return index;
  };
  type Mutable<T> = { -readonly [K in keyof T]: T[K] extends readonly (infer U)[] ? U[] : T[K] };
  const columns: Mutable<CompactCatalogResponse["columns"]> = {
    provider: [], providerName: [], id: [], name: [],
    priceInput: [], priceOutput: [], priceCurrency: [], priceSource: [],
    limitContext: [], limitOutput: [], contextSource: [], outputSource: [],
    capabilities: [], variants: [],
  };
  if (rows.some(row => row.missingFromProvider)) columns.missingFromProvider = rows.map(row => !!row.missingFromProvider);
  let hasMetadata = false;
  if (rows.some(row => row.limit.input != null)) {
    columns.limitInput = rows.map(row => row.limit.input ?? null);
    columns.inputSource = rows.map(row => intern(limitSources, limitSourceIndex, row.limit.inputSource ?? row.limit.contextSource));
  }
  const metadata: (Record<string, unknown> | null)[] = [];
  for (const row of rows) {
    columns.provider.push(intern(providers, providerIndex, row.providerID));
    columns.providerName.push(intern(providerNames, providerNameIndex, row.provider));
    columns.id.push(row.id);
    columns.name.push(row.name);
    columns.priceInput.push(row.price.input);
    columns.priceOutput.push(row.price.output);
    columns.priceCurrency.push(row.price.currency);
    columns.priceSource.push(intern(priceSources, priceSourceIndex, row.price.source));
    columns.limitContext.push(row.limit.context);
    columns.limitOutput.push(row.limit.output);
    columns.contextSource.push(intern(limitSources, limitSourceIndex, row.limit.contextSource));
    columns.outputSource.push(intern(limitSources, limitSourceIndex, row.limit.outputSource));
    const capabilities = row.capabilities;
    columns.capabilities.push(
      (capabilities.tools ? 1 : 0) |
      (capabilities.reasoning ? 2 : 0) |
      (capabilities.image ? 4 : 0),
    );
    const variantKey = JSON.stringify(row.variants);
    let variant = variantIndex.get(variantKey);
    if (variant === undefined) {
      variant = variants.length;
      variants.push([...row.variants]);
      variantIndex.set(variantKey, variant);
    }
    columns.variants.push(variant);
    if (row.metadata != null) hasMetadata = true;
    metadata.push(row.metadata ?? null);
  }
  return {
    dictionaries: { providers, providerNames, variants, priceSources, limitSources },
    columns,
    metadata: hasMetadata ? metadata : null,
  };
}

// A usable page is not necessarily an exhaustive inventory. Never infer removal
// from a partial page, a truncated/filtered list, or an error envelope with data.
export function completeModelList(raw: unknown, rows: unknown[], response: Response, url: URL): boolean {
  if (response.status !== 200 || rows.length === 0 || rows.length > 15_000) return false;
  const ids = new Set<string>();
  for (const row of rows) {
    if (!isPlainRecord(row) || typeof row.id !== "string" || !row.id || /[\u0000-\u001f\u007f\ufffd]/.test(row.id) || row.id.trim() !== row.id || ids.has(row.id)) return false;
    ids.add(row.id);
  }
  const pageKey = /^(?:page.*|perpage|cursor.*|after.*|before.*|offset|limit|start|end|continuation.*|next.*|prev.*|firstid|lastid|pagination.*|links?|contentrange|totalpages|totalpagecount|remaining|filter.*)$/;
  const keyOf = (key: string) => key.toLowerCase().replace(/[-_]/g, "");
  for (const key of url.searchParams.keys()) if (pageKey.test(keyOf(key))) return false;
  function partial(fields: Record<string, unknown>, depth = 0): boolean {
    for (const [key, value] of Object.entries(fields)) {
      const name = keyOf(key);
      if (pageKey.test(name) && value != null && value !== "") return true;
      if (/^(?:hasmore.*|hasnext.*|hasprev.*|more|partial|ispartial|truncated|istruncated|incomplete|paginated)$/.test(name) && value !== false && value !== "false") return true;
      if (/^(?:complete|iscomplete|success|ok)$/.test(name) && value !== true && value !== "true") return true;
      if (/^(?:errors?|failure|failed)$/.test(name) && value && !(Array.isArray(value) && !value.length)) return true;
      if (/^(?:total|totalcount|totalmodels|totalitems|totalrecords|count)$/.test(name) && value !== rows.length && value !== String(rows.length)) return true;
      if (name === "code" && ![0, "0", 200, "200"].includes(value as string | number)) return true;
      if (name === "status" && !["success", "ok", 200, "200"].includes(value as string | number)) return true;
      if (["meta", "metadata"].includes(name) && isPlainRecord(value) && (depth >= 2 || partial(value, depth + 1))) return true;
    }
    return false;
  }
  const headers = Object.fromEntries([...response.headers].map(([key, value]) => [key.replace(/^x-/i, ""), value]));
  if (partial(headers)) return false;
  return Array.isArray(raw) || (isPlainRecord(raw) && !("models" in raw && "data" in raw) && !partial(raw));
}

export async function fetchMetadata(
  target: { readonly baseURL: string; readonly headers?: Record<string, string>; readonly apiKey?: string },
  signal?: AbortSignal,
): Promise<{
  readonly models: RawRemoteModel[];
  readonly complete: boolean;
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
    complete: completeModelList(raw, models, response, endpoint),
    models: models.slice(0, 15000).filter((model): model is RawRemoteModel => Boolean(model && typeof model.id === "string")),
    headers,
    extra,
  };
}
