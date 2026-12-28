import type { CatalogModel, TokenLimits } from "../shared/types.js";

export interface ModelLimits { context?: number; input?: number; output?: number }

export function overrideLimits(base: ModelLimits, provider?: TokenLimits, specific?: TokenLimits, tier?: number): ModelLimits {
  const requested = { ...base, ...provider, ...specific };
  // A manual window is not evidence of the upstream model's native capacity.
  // Preserve the tier's reply headroom and never fill unknown output limits.
  const context = tier ? Math.min(requested.context ?? tier, tier) : requested.context;
  const input = requested.input;
  const output = requested.output;
  return {
    ...(context ? { context } : {}),
    ...(input ? { input: Math.min(input, context ?? input, tier && base.input ? base.input : input) } : {}),
    ...(output ? { output: Math.min(output, context ?? output) } : {}),
  };
}

export function applyCatalogLimits<T extends Pick<CatalogModel, "providerID" | "id" | "limit">>(
  model: T,
  overrides: Record<string, TokenLimits> = {},
  tier?: number,
): T {
  const provider = overrides[JSON.stringify([model.providerID])];
  const specific = overrides[JSON.stringify([model.providerID, model.id])];
  if (!provider && !specific) return model;
  const limits = overrideLimits(readLimits(model.limit), provider, specific, tier);
  return {
    ...model,
    limit: {
      ...model.limit,
      context: limits.context ?? null,
      input: limits.input ?? null,
      output: limits.output ?? null,
      ...(specific?.context !== undefined ? { contextSource: "Model override" } : provider?.context !== undefined ? { contextSource: "Provider override" } : {}),
      ...(specific?.output !== undefined ? { outputSource: "Model override" } : provider?.output !== undefined ? { outputSource: "Provider override" } : {}),
      ...(specific?.input !== undefined ? { inputSource: "Model override" } : provider?.input !== undefined ? { inputSource: "Provider override" } : {}),
    },
  };
}

function positive(...values: unknown[]): number | undefined {
  for (const value of values) {
    const n = typeof value === "string" && /^\d+$/.test(value.trim()) ? Number(value) : value;
    if (typeof n === "number" && Number.isSafeInteger(n) && n > 0) return n;
  }
}

function record(raw: unknown): Record<string, unknown> {
  return raw && typeof raw === "object" && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
}

// Keep input and output independent; neither is a substitute for the whole window.
export function readLimits(raw: unknown): ModelLimits {
  const item = record(raw);
  const limits: ModelLimits = {};
  const top = record(item.top_provider);
  const capabilities = record(item.capabilities);
  for (const source of [top, top.limit, top.limits, item, item.limit, item.limits, item.model_info,
    capabilities, capabilities.limit, capabilities.limits]) {
    if (!source) continue;
    const s = record(source);
    limits.context ??= positive(s.context_window, s.context_window_tokens, s.max_model_len, s.context_length,
      s.max_context_length, s.max_context_tokens, s.max_context_window, s.contextWindow, s.contextLength,
      s.maxContextLength, s.maxContextTokens, s.max_context_window_tokens, s.contextWindowTokens,
      s.maxModelLen, s.maxContextWindow, s.context_size, s.context, s.max_position_embeddings);
    limits.input ??= positive(s.max_input_tokens, s.input_token_limit, s.inputTokenLimit, s.maxInputTokens, s.max_prompt_tokens, s.input);
    limits.output ??= positive(s.max_completion_tokens, s.max_output_tokens, s.output_token_limit, s.outputTokenLimit,
      s.maxOutputTokens, s.maxCompletionTokens, s.output);
  }
  if (!limits.output) {
    limits.output = positive(top.max_tokens, item.max_tokens, record(item.model_info).max_tokens);
  }
  for (const key of ["context", "input", "output"] as const) if (limits[key] === undefined) delete limits[key];
  return limits;
}

export function resolveLimits(...sources: ModelLimits[]) {
  const context = positive(...sources.map(s => s.context)) ?? 128_000;
  const input = positive(...sources.map(s => s.input));
  const output = positive(...sources.map(s => s.output)) ?? 4096;
  return { context, ...(input ? { input: Math.min(input, context) } : {}), output: Math.min(output, context) };
}

// https://docs.literouter.com/model-naming — decimal input budgets, not binary Ki tokens.
export function tierBudget(id: string, providerID?: string, baseURL?: string): number | undefined {
  if (providerID !== "literouter" && !/^https:\/\/api\.literouter\.com(?:\/|$)/i.test(baseURL ?? "")) return;
  const tier = /^(?:[^:]+)(?::metered)?:(32|64|128|256)k-context$/.exec(id);
  return tier ? Number(tier[1]) * 1000 : undefined;
}

export function cappedLimits(tier: number | undefined, ...sources: ModelLimits[]) {
  if (!tier) return resolveLimits(...sources);
  const native = positive(...sources.map(s => s.context));
  const context = Math.min(native ?? tier, tier);
  const input = Math.min(positive(...sources.map(s => s.input)) ?? tier,
    native && native > tier ? native - 8192 : tier);
  return resolveLimits({ context, input }, ...sources);
}
