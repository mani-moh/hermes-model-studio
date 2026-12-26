import { createHash } from "node:crypto";
import { createAnalysis } from "../server/artificial-analysis.js";
import { discoverAndEnrich, fetchEndpointModelsAndMeta, applyUniversalVariants } from "../server/discovery.js";
import { normalizeModel, sanitize, type RawModelLike, type RawRemoteModel } from "../server/metadata.js";
import { applyCatalogLimits, readLimits, tierBudget } from "../server/model-limits.js";
import { checkBaseURL, safeMessage, validateProviderId } from "../server/secure.js";
import { StudioStore, parseOptions } from "../server/storage.js";

import { detectEndpoint, isCliEndpointMode, packageProtocol, type EndpointProtocol, type ModelEndpointInfo } from "../shared/endpoints.js";
import { StudioRpc } from "../shared/rpc.js";
import type { VerificationRecord } from "../shared/types.js";

type JsonRecord = Record<string, any>;
export interface CoreJob {
  readonly method: string;
  readonly input: JsonRecord;
  readonly state?: JsonRecord;
  readonly models?: JsonRecord[];
  readonly providers?: JsonRecord[];
  readonly credential?: string;
  readonly secrets?: string[];
  readonly defaultModel?: string;
}

const record = (value: unknown): value is JsonRecord => Boolean(value && typeof value === "object" && !Array.isArray(value));
const protocol = (value: unknown): EndpointProtocol | undefined =>
  value === "responses" || value === "chat-completions" || value === "anthropic-messages" ? value : undefined;
function invalid(): never {
  throw Object.assign(new Error("Invalid Model Studio request."), { code: "invalid_input" });
}

// Both hosts use the same contract; validate again at the native process boundary.
export function validateStudioInput(value: unknown, schema: JsonRecord): void {
  if (schema.type === "object") {
    if (!record(value)) invalid();
    for (const name of schema.required ?? []) if (!(Object.hasOwn(value, name))) invalid();
    for (const [name, item] of Object.entries(value)) {
      if (["__proto__", "constructor", "prototype"].includes(name)) invalid();
      const child = schema.properties?.[name];
      if (child) validateStudioInput(item, child);
      else if (schema.additionalProperties === false) invalid();
    }
  } else if (schema.type === "array") {
    if (!Array.isArray(value) || value.length > 20000) invalid();
    for (const item of value) validateStudioInput(item, schema.items ?? {});
  } else if (schema.type === "string") {
    if (typeof value !== "string" || value.length < (schema.minLength ?? 0) || value.length > (schema.maxLength ?? 48000)) invalid();
  } else if (schema.type === "number") {
    if (typeof value !== "number" || !Number.isFinite(value)) invalid();
  } else if (schema.type === "boolean" && typeof value !== "boolean") invalid();
  if (schema.enum && !schema.enum.includes(value)) invalid();
}

export function resolveEndpoint(input: JsonRecord, preferences: JsonRecord = {}): ModelEndpointInfo {
  const preference = preferences[JSON.stringify([input.providerID, input.modelID])];
  const mode = isCliEndpointMode(preference) ? "auto" : preference ?? "auto";
  const provider = protocol(input.providerProtocol) ?? packageProtocol(input.providerPackage);
  const providerExplicit = input.providerExplicit === true;
  const configured = protocol(input.configuredProtocol) ?? packageProtocol(input.configuredPackage);
  const detected = detectEndpoint(input.metadata);
  return {
    mode,
    effective: !provider ? null : mode === "provider-default" ? provider :
      protocol(mode) ?? configured ?? (providerExplicit ? provider : undefined) ?? detected ?? provider,
    detected: detected ?? null,
    source: mode !== "auto" ? "manual" : configured ? "configured" : providerExplicit ? "provider" : detected ? "metadata" : "provider",
    editable: provider !== undefined,
    ...(input.supportsAnthropic === true ? { supportsAnthropic: true } : {}),
  };
}

const internalSchemas: Record<string, JsonRecord> = {
  // Internal resolution accepts rich inputs (providerPackage/metadata/...) that
  // the server-side caller supplies; the public RPC schema is the strict subset.
  endpointResolve: { type: "object", required: ["providerID", "modelID"] },
  discover: { type: "object", required: ["baseURL"], properties: { baseURL: { type: "string", maxLength: 2048 }, apiKey: { type: "string", maxLength: 8192 }, headers: { type: "object" } } },
  preferencesGet: { type: "object", additionalProperties: false },
  preferencesUpdate: { type: "object", properties: { favorites: { type: "array", items: { type: "string", maxLength: 2048 } } }, additionalProperties: false },
};

export async function runStudioCore(job: CoreJob): Promise<{ result: any; state: JsonRecord }> {
  if (!record(job) || typeof job.method !== "string") invalid();
  // endpointResolve is internal-only: validate against the permissive internal
  // schema when invoked directly, not the strict public RPC subset (which would
  // reject the rich resolution inputs the server passes, e.g. metadata).
  const schema = job.method === "endpointResolve"
    ? internalSchemas[job.method]
    : (StudioRpc.methods as JsonRecord)[job.method]?.input ?? internalSchemas[job.method];
  if (!schema) invalid();
  validateStudioInput(job.input, schema);
  const state: JsonRecord = structuredClone(job.state ?? {});
  if (!record(state)) invalid();
  const store = new StudioStore({
    async get(key) { return structuredClone(state[key]); },
    async set(key, value) { state[key] = structuredClone(value); },
    async remove(key) { delete state[key]; },
  }, parseOptions({}));
  const input = job.input;
  const secrets = [...(job.secrets ?? []), job.credential ?? "", input.apiKey ?? "", ...Object.values(input.headers ?? {})]
    .filter((value): value is string => typeof value === "string" && value.length > 0);
  let result: any;
  switch (job.method) {
    case "quickTestList": result = { records: await store.listQuickTests() }; break;
    case "quickTestSave": result = { record: await store.saveQuickTest(input) }; break;
    case "settingsGet": result = await store.getSettings(); break;
    case "settingsUpdate": result = await store.updateSettings(input); break;
    case "modelEndpointSet": {
      if (isCliEndpointMode(input.mode)) {
        result = { ok: false, message: "Codex CLI and Claude Code routes are available on OpenCode hosts only." };
        break;
      }
      if (validateProviderId(input.providerID.replace(/^custom:/, "")) || /[\x00-\x1f]/.test(input.modelID)) invalid();
      await store.setModelEndpoint(JSON.stringify([input.providerID, input.modelID]), input.mode);
      result = { ok: true, message: "Model endpoint updated. No detection requests were sent." };
      break;
    }
    case "endpointResolve": result = resolveEndpoint(input, await store.getModelEndpoints()); break;
    case "verificationList": result = { records: await store.listVerifications() }; break;
    case "verificationSave": {
      const entry = { ...input.entry, provenance: input.entry.provenance ?? { host: "hermes" } };
      result = { ok: true, record: await store.saveVerification(input.ref, entry) };
      break;
    }
    case "verificationImport": {
      const records: Record<string, Partial<VerificationRecord>> = {};
      for (const [ref, entry] of Object.entries(input.records)) {
        if (!record(entry)) continue;
        const provenance = entry.provenance ?? { host: "opencode" };
        const targetRef = provenance.host === "hermes" ? ref : JSON.stringify(["opencode", ref]);
        records[targetRef] = { ...entry, ref: targetRef, provenance };
      }
      result = await store.importVerifications(records);
      break;
    }
    case "verificationClear": await store.clearVerifications(input.ref); result = { ok: true }; break;
    case "styleBankList": result = { templates: await store.listStyleBank() }; break;
    case "styleBankEnroll": result = { ok: true, ...await store.enrollStyleTemplate(input as Parameters<StudioStore["enrollStyleTemplate"]>[0]) }; break;
    case "styleBankRemove": result = { ok: true, bank: await store.removeStyleTemplate(input.id) }; break;
    case "preferencesGet": result = { favorites: state["studio:favorites:v1"] ?? [] }; break;
    case "preferencesUpdate": {
      if (input.favorites.length > 2000) invalid();
      state["studio:favorites:v1"] = [...new Set(input.favorites)];
      result = { favorites: state["studio:favorites:v1"] };
      break;
    }
    case "catalog": {
      const settings = await store.getSettings();
      const providers = new Map((job.providers ?? []).map(provider => [provider.id, provider]));
      result = {
        // Per-row endpoint resolved lazily via endpointResolve (inspector only).
        models: (job.models ?? []).filter(model => model.enabled !== false).map(model => {
          const provider = providers.get(model.providerID) ?? {};
          const draft = { ...model, limit: readLimits(model.limit), variants: (model.variants ?? []).map((variant: any) => typeof variant === "string" ? { id: variant } : variant) };
          if (settings.universalReasoningEfforts) applyUniversalVariants(draft, provider.package);
          const metadata = model.metadata ?? model.remote;
          const row = normalizeModel(draft as RawModelLike, provider, metadata as RawRemoteModel, secrets,
            { configured: model.configuredLimits ? readLimits(model.configuredLimits) : undefined });
          const limited = applyCatalogLimits(row, settings.limitOverrides ?? {}, tierBudget(model.modelID ?? model.id, model.providerID, provider.settings?.baseURL));
          return { ...limited,
            ...(model.missingFromProvider === true ? { missingFromProvider: true } : {}),
            price: { ...row.price, source: row.price.source.replace("OpenCode", "Hermes") },
            limit: { ...limited.limit, contextSource: limited.limit.contextSource.replace("OpenCode", "Hermes"),
              inputSource: limited.limit.inputSource?.replace("OpenCode", "Hermes"), outputSource: limited.limit.outputSource.replace("OpenCode", "Hermes") },
          };
        }),
        providers: [...providers.values()].map(provider => ({ id: provider.id, name: provider.name ?? provider.id,
          status: provider.status ?? "Hermes catalog", updatedAt: provider.updatedAt ?? null, limits: sanitize(provider.limits ?? null, secrets), metadata: sanitize(provider.metadata ?? null, secrets) })),
        updatedAt: new Date().toISOString(), usage: null,
      };
      break;
    }
    case "discover":
    case "providerTest": {
      const checked = checkBaseURL(input.baseURL);
      if (!checked.ok) invalid();
      const options = { apiKey: input.apiKey, headers: input.headers, secrets, displayStyle: input.displayStyle };
      try {
        if (job.method === "discover") {
          const output = await discoverAndEnrich(input.baseURL, options);
          result = sanitize({ ...output, rawById: Object.fromEntries(output.rawById) }, secrets);
        } else {
          const output = await fetchEndpointModelsAndMeta(input.baseURL, options);
          result = { ok: output.items.length > 0, modelCount: output.items.length, sampleModels: output.items.slice(0, 5).map(model => model.id),
            latencyMs: output.latencyMs, pricingDetected: output.items.some(model => Boolean(model.pricing)),
            message: `Connected in ${output.latencyMs}ms · ${output.items.length} model(s) discovered.` };
        }
      } catch (error) {
        if (job.method === "discover") throw Object.assign(new Error(safeMessage(error, secrets)), { code: "discovery_failed" });
        result = { ok: false, message: `Connection failed: ${safeMessage(error, secrets)}.` };
      }
      break;
    }
    case "connectAnalysis":
    case "analysis": {
      const analysis = createAnalysis({ integration: {
        connection: { async active() { return job.credential ? {} : undefined; }, async resolve() { return { type: "key", key: job.credential }; } },
        connect: { async key() {} },
      } });
      if (job.method === "connectAnalysis") {
        result = await analysis.connect(input.key);
        delete state["studio:analysis-cache:v1"];
      } else {
        const identity = createHash("sha256").update(JSON.stringify([job.credential ?? "", Boolean(input.pro)])).digest("hex");
        const cached = state["studio:analysis-cache:v1"];
        if (cached?.identity === identity && (!input.refresh && Date.now() - cached.time < 21_600_000 || input.catalogOnly)) result = cached.result;
        else {
          result = await analysis.get(input);
          if (result.status === "Loaded") state["studio:analysis-cache:v1"] = { identity, time: Date.now(), result };
          else if (cached?.identity === identity) result = { ...cached.result, status: result.status, stale: true };
        }
      }
      break;
    }
    default: invalid();
  }
  return { result, state };
}
