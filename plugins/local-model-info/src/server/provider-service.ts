import { applyCatalogLimits, cappedLimits, overrideLimits, readLimits, tierBudget, type ModelLimits } from "./model-limits.js";
import { createCliStatusReader, resolveProviderSecret } from "./cli-provider.js";
import { createHash } from "node:crypto";
import { reconcileInventory, type ModelInventory } from "./inventory-reconciliation.js";
import { cliEndpointPackage, isCliEndpointMode, isEndpointMode, packageCliMode, packageProtocol, protocolPackage, type ModelEndpointMode, type ModelEndpointInfo } from "../shared/endpoints.js";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type {
  AuthSource,
  BridgeHealthResponse,
  CatalogResponse,
  CompactCatalogResponse,
  ConfigScope,
  DiscoveryMode,
  LoopbackBridgeStatus,
  ManagedProviderInfo,
  ProviderKeyResult,
  ProviderKeyRotationMode,
  ProviderRefreshResult,
  ProviderRemoveResult,
  ProviderSaveResult,
  ProviderTestResult,
  ProvidersListResponse,
} from "../shared/types.js";
import {
  ConfigError,
  persistProvider,
  readConfigInfo,
  readProviders,
  removeProviderFromConfig,
  scopeTarget,
} from "./config-store.js";
import {
  applyNativeModel,
  applyUniversalVariants,
  cachedRegistryLinks, cachedModelRegistry, getLookup, resolveMetadata,
  clearModelsDevCache,
  discoverAndEnrich,
  fetchEndpointModelsAndMeta,
  type NativeModelSpec,
} from "./discovery.js";
import { compactCatalogModels, fetchMetadata, normalizeModel, sanitize, type RawModelLike, type RawRemoteModel } from "./metadata.js";
import {
  CancelledError,
  SafeError,
  checkBaseURL,
  displayURL,
  fingerprint,
  isHttpUrl,
  legacyEnvName,
  originOf,
  safeMessage,
  urlSecrets,
  validateProviderId,
} from "./secure.js";
import type { PluginOptionsSnapshot, StudioStore } from "./storage.js";

export const NATIVE_PACKAGE = "@opencode/ai/providers/openai-compatible";
export const NATIVE_RESPONSES_PACKAGE = "@opencode/ai/providers/openai-compatible/responses";

const COMPATIBLE_DISCOVERY_PACKAGES = new Set([
  "",
  NATIVE_PACKAGE,
  NATIVE_RESPONSES_PACKAGE,
  "@ai-sdk/openai-compatible",
  "aisdk:@ai-sdk/openai-compatible",
]);
const METADATA_COMPATIBLE_RE = /\/(?:openai-compatible(?:\/responses)?|openrouter)$/;
const NATIVE_DISCOVERY = new Set(["ollama", "lmstudio", "vllm", "llama.cpp", "llamacpp"]);
const CONFIG_SETTLE = 1_000;
const DISPOSE_TIMEOUT = 10_000;
const METADATA_CACHE_TTL = 5 * 60_000;
const CONCURRENCY = 6;

interface Candidate {
  readonly id: string;
  readonly baseURL: string;
  readonly integrationID: string;
  readonly settingsKey?: string;
  readonly displayStyle: "slug" | "name";
  readonly source: string;
}

interface ProviderFact {
  readonly id: string;
  readonly integrationID: string;
  readonly baseURL?: string;
  readonly package?: string;
  readonly settingsKey?: string;
}

interface InventoryEntry extends ModelInventory {
  readonly legacyLimits?: boolean;
  readonly source: string;
  credential: string;
  readonly baseURL: string;
  readonly fingerprint?: string;
  readonly refreshedAt: number;
}

interface CachedProviderMeta {
  readonly fingerprint: string;
  readonly time: number;
  readonly history?: { readonly seen: Set<string>; readonly missing: Set<string> };
  readonly result: {
    readonly status: string;
    readonly updatedAt?: string;
    readonly models?: Map<string, RawRemoteModel>;
    readonly metadata?: Record<string, unknown>;
    readonly limits?: Record<string, unknown>;
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringSetting(settings: unknown, key: string): string | undefined {
  if (!isRecord(settings)) return undefined;
  const value = settings[key];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function normalizeBaseURL(raw: string): string {
  return raw.trim().replace(/\/+$/, "");
}

function sourceOf(baseURL: string, pkg: string | undefined, integrationID: string): string {
  return JSON.stringify([normalizeBaseURL(baseURL), pkg || NATIVE_PACKAGE, integrationID]);
}

function requestFingerprint(source: string, key?: string, headers: Record<string, string> = {}) {
  return createHash("sha256").update(JSON.stringify([source, key, Object.entries(headers).sort()])).digest("hex");
}

function checkpoint(signal: AbortSignal): void {
  if (signal.aborted) throw new CancelledError();
}

export interface HostContextLike {
  readonly location?: { readonly directory?: string };
  readonly integration?: {
    readonly transform?: (fn: (editor: any) => void) => Promise<unknown>;
    readonly reload?: () => Promise<void>;
    readonly connection?: {
      readonly active: (id: string) => Promise<any>;
      readonly resolve: (conn: any) => Promise<any>;
    };
    readonly connect?: {
      readonly key: (input: { readonly integrationID: string; readonly key: string }) => Promise<void>;
    };
  };
  readonly provider?: {
    readonly transform?: (fn: (editor: any) => void) => Promise<unknown>;
    readonly list: () => Promise<{ readonly data: any[] }>;
    readonly reload?: () => Promise<void>;
  };
  readonly model?: {
    readonly transform?: (fn: (editor: any) => void) => Promise<unknown>;
    readonly list: () => Promise<{ readonly data: any[] }>;
    readonly reload?: () => Promise<void>;
  };
  readonly event?: {
    readonly subscribe?: (opts?: { readonly signal?: AbortSignal }) => AsyncIterable<{ readonly type: string }>;
  };
  readonly experimental?: {
    readonly usage?: { readonly limits?: () => Promise<{ readonly data?: unknown }> };
  };
}

export function createProviderService(
  host: HostContextLike,
  options: PluginOptionsSnapshot,
  store: StudioStore,
  emitEvent?: (name: "catalogUpdated" | "providersUpdated", data: Record<string, unknown>) => void,
  cliHookAvailable = false,
) {
  const readCliStatus = createCliStatusReader();
  const inventory = new Map<string, InventoryEntry>();
  const withdrawnHostRefs = new Set<string>();
  const metadataCache = new Map<string, CachedProviderMeta>();
  const inventoryCachePath = path.join(
    process.env.XDG_CACHE_HOME || path.join(os.homedir() || os.tmpdir(), ".cache"),
    "opencode-model-studio",
    "provider-inventory.json",
  );
  if (host.provider?.transform && host.model?.transform) {
    try {
      const raw = JSON.parse(fs.readFileSync(inventoryCachePath, "utf8")) as Record<string, any>;
      if (isRecord(raw)) {
        for (const [id, item] of Object.entries(raw)) {
          if (!isRecord(item)) continue;
          const history = item.history;
          if (isRecord(history) && typeof history.fingerprint === "string" && Array.isArray(history.seen) && Array.isArray(history.missing)) {
            metadataCache.set(id, {
              fingerprint: history.fingerprint, time: 0, result: { status: "API metadata not loaded yet" },
              history: { seen: new Set(history.seen), missing: new Set(history.missing) },
            });
          }
          if (
            typeof item.source === "string" &&
            typeof item.baseURL === "string" &&
            Array.isArray(item.models) &&
            (item.models.length > 0 || (Array.isArray(item.missing) && item.missing.length > 0))
          ) {
            inventory.set(id, {
              source: item.source,
              legacyLimits: item.limitsVersion !== 2,
              credential: "",
              baseURL: item.baseURL,
              models: item.models as NativeModelSpec[],
              missing: Array.isArray(item.missing) ? item.missing.filter(m => isRecord(m) && typeof m.id === "string") : [],
              fingerprint: typeof item.fingerprint === "string" ? item.fingerprint : undefined,
              refreshedAt: typeof item.refreshedAt === "number" ? item.refreshedAt : 0,
            });
          }
        }
      }
    } catch {
      // no offline cache yet
    }
  }
  function saveInventoryCache(): void {
    if (!host.provider?.transform || !host.model?.transform) return;
    try {
      const snapshot: Record<string, Record<string, unknown>> = Object.create(null);
      for (const [id, entry] of inventory) {
        if ((!entry.models.length && !entry.missing?.length) || urlSecrets(entry.baseURL).length) continue;
        snapshot[id] = {
          limitsVersion: entry.legacyLimits ? undefined : 2,
          source: entry.source,
          baseURL: entry.baseURL,
          models: entry.models,
          missing: entry.missing,
          fingerprint: entry.fingerprint,
          refreshedAt: entry.refreshedAt,
        };
      }
      for (const [id, { fingerprint, history }] of metadataCache) {
        if (!history) continue;
        (snapshot[id] ??= {}).history = { fingerprint, seen: [...history.seen], missing: [...history.missing] };
      }
      fs.mkdirSync(path.dirname(inventoryCachePath), { recursive: true, mode: 0o700 });
      fs.writeFileSync(inventoryCachePath, JSON.stringify(snapshot), { mode: 0o600 });
    } catch {
      // best-effort offline cache
    }
  }
  const lastErrors = new Map<string, string>();
  const pending = new Map<string, { readonly baseURL: string; readonly source: string }>();
  const prepared = new Map<string, InventoryEntry>();
  const attempted = new Set<string>();

  let candidates = new Map<string, Candidate>();
  let facts = new Map<string, ProviderFact>();
  let injected = new Map<string, Set<string>>();
  let observed = false;
  let probing = false;
  let probeSeen: { readonly next: Map<string, Candidate>; readonly known: Map<string, ProviderFact> } | undefined;
  let ownershipStale = false;
  let selfReloads = 0;

  const lifetime = new AbortController();
  let queue: Promise<unknown> = Promise.resolve();
  let catalogQueue: Promise<unknown> = Promise.resolve();
  // Catalog-only reads are used by the live window and can repeat on host event
  // bursts. Cache the computed payload briefly; explicit refreshes and every
  // provider/config mutation bypass or clear it.
  const catalogCache = new Map<string, { readonly time: number; readonly result: CatalogResponse | CompactCatalogResponse }>();
  const CATALOG_CACHE_TTL = 5_000;
  let catalogRevision = 0;
  let providersCache: { readonly time: number; readonly result: ProvidersListResponse } | undefined;
  const PROVIDERS_CACHE_TTL = 3_000;
  function invalidateCatalogCache(): void {
    catalogRevision++;
    catalogCache.clear();
  }
  function invalidateProvidersCache(): void {
    providersCache = undefined;
  }
  function notifyEvent(name: "catalogUpdated" | "providersUpdated", data: Record<string, unknown>): void {
    invalidateCatalogCache();
    invalidateProvidersCache();
    emitEvent?.(name, data);
  }
  const background = new Set<Promise<unknown>>();
  let flags = { reload: false, discover: false, verify: false, pending: false, ownership: false };
  let timer: ReturnType<typeof setTimeout> | undefined;
  let followUp: ReturnType<typeof setTimeout> | undefined;

  let cachedUniversalEfforts = true;
  let cachedDisplayStyle: "slug" | "name" = options.displayStyle;
  let cachedDiscoverOverrides: Record<string, boolean> = {};
  let cachedLimitOverrides: Record<string, import("../shared/types.js").TokenLimits> = {};
  let cachedModelEndpoints: Record<string, ModelEndpointMode> = {};
  const registryPrices = new Set<string>();
  const registryLimits = new Set<string>();
  const remoteSources = new Map<string, string>();
  const configuredLimits = new Map<string, ModelLimits>();
  // Host drafts can already include 200k/32k defaults. Read only explicit limit fields
  // from the source config so synthesized values never mask real model metadata.
  const fileLimits = new Map<string, ModelLimits>();
  async function loadConfiguredLimits() {
    const { globalProviders, projectProviders } = await readAllConfiguredProviders();
    fileLimits.clear();
    for (const providers of [globalProviders, projectProviders]) {
      for (const [id, provider] of Object.entries(providers)) {
        if (!isRecord(provider?.models)) continue;
        for (const [modelID, model] of Object.entries(provider.models)) {
          const ref = JSON.stringify([id, modelID]);
          fileLimits.set(ref, { ...fileLimits.get(ref), ...readLimits(model) });
        }
      }
    }
  }

  function explicitLimits(ref: string, raw: unknown): ModelLimits {
    const explicit = fileLimits.get(ref);
    if (explicit) return explicit;
    const parsed = readLimits(raw);
    if (parsed.context === 200000 && parsed.output === 32000) return parsed.input ? { input: parsed.input } : {};
    return parsed;
  }
  const configuredModelPackages = new Map<string, string>();

  function endpointInfo(model: RawModelLike, providerPackage: string | undefined, configuredPackage?: string): ModelEndpointInfo {
    const ref = JSON.stringify([model.providerID, model.id]);
    const mode = cachedModelEndpoints[ref] ?? "auto";
    configuredPackage ??= configuredModelPackages.get(ref);
    const entry = inventory.get(model.providerID);
    const hint = entry?.source === candidates.get(model.providerID)?.source ?
      entry?.models.find(item => item.id === model.id)?.endpoint : undefined;
    const detected = hint === "responses" || hint === "chat-completions" ? hint : null;
    const selectedCli = packageCliMode(model.package);
    const originalPackage = selectedCli ? configuredPackage ?? providerPackage : model.package ?? providerPackage;
    const supportsCli = cliHookAvailable && (model.type === undefined || model.type === "chat" || model.type === "language" || model.type === "text") &&
      (!Array.isArray(model.capabilities?.output) || model.capabilities.output.includes("text"));
    // The native Codex client always sends Responses traffic. Permit it through
    // any selected OpenAI-compatible provider package; the provider's normal
    // Chat Completions default does not prove that its gateway rejects Responses.
    // CLI requests fail closed on upstream errors and never translate protocols.
    const providerProtocol = packageProtocol(providerPackage);
    const supportsCodexCli = supportsCli && (providerProtocol === "responses" || providerProtocol === "chat-completions");
    return {
      mode,
      effective: selectedCli ?? packageProtocol(model.package ?? providerPackage) ?? null,
      detected,
      source: mode !== "auto" ? "manual" : configuredPackage ? "configured" : detected ? "metadata" : "provider",
      editable: packageProtocol(providerPackage) !== undefined && packageProtocol(originalPackage) !== undefined,
      supportsCli, supportsCodexCli, supportsCodexAcp: supportsCodexCli,
      codexResponsesAdvertised: providerProtocol === "responses" || detected === "responses",
    };
  }

  // Lazy single-model resolution for the inspector; mirrors the former per-row payload.
  async function resolveModelEndpoint(input: { providerID: string; modelID: string }): Promise<ModelEndpointInfo> {
    const fallback: ModelEndpointInfo = { mode: "auto", effective: null, detected: null, source: "provider", editable: false };
    if (!input || typeof input.providerID !== "string" || typeof input.modelID !== "string" || !input.providerID || !input.modelID) return fallback;
    try {
      const [{ data: models }, { data: providers }] = await Promise.all([
        host.model?.list() ?? { data: [] }, host.provider?.list() ?? { data: [] },
      ]);
      const model = models.find((item: RawModelLike) => item.providerID === input.providerID && item.id === input.modelID);
      const provider = providers.find((item: any) => item.id === input.providerID);
      if (!provider) return fallback;
      if (!model) {
        const configured = configuredModelPackages.get(JSON.stringify([input.providerID, input.modelID]));
        const override = cachedModelEndpoints[JSON.stringify([input.providerID, input.modelID])] ?? "auto";
        const info = endpointInfo({ providerID: input.providerID, id: input.modelID }, provider.package, configured);
        const effective = override === "auto" ? (configured ? packageProtocol(configured) : info.detected ?? info.effective)
          : override === "provider-default" ? info.effective : isCliEndpointMode(override) ? null : override;
        return { ...info, supportsCli: false, effective: effective ?? null };
      }
      const info = endpointInfo(model, provider.package);
      return info.supportsCli ? { ...info, cli: await readCliStatus() } : info;
    } catch {
      return fallback;
    }
  }

  async function setModelEndpoint(input: { providerID: string; modelID: string; mode: ModelEndpointMode }) {
    if (!input || validateProviderId(input.providerID) || typeof input.modelID !== "string" ||
      !input.modelID || input.modelID.length > 1024 || !isEndpointMode(input.mode)) {
      return { ok: false, message: "Invalid model endpoint preference." };
    }
    return serialize(lifetime.signal, async () => {
      const [{ data: models }, { data: providers }] = await Promise.all([
        host.model?.list() ?? { data: [] }, host.provider?.list() ?? { data: [] },
      ]);
      const model = models.find((item: RawModelLike) => item.providerID === input.providerID && item.id === input.modelID);
      const provider = providers.find((item: any) => item.id === input.providerID);
      const info = model && provider ? endpointInfo(model, provider.package) : undefined;
      if (isCliEndpointMode(input.mode) && !info?.supportsCli) {
        return { ok: false, message: "CLI endpoint switching requires an OpenCode host with CLI routing and a text model." };
      }
      if ((input.mode === "codex-cli" || input.mode === "codex-acp") && !(input.mode === "codex-cli" ? info?.supportsCodexCli : info?.supportsCodexAcp)) {
        return { ok: false, message: "Codex routes require a text model on an OpenAI-compatible provider. Codex sends native Responses requests directly; unsupported upstream routes fail without protocol translation or fallback." };
      }
      const restore = input.mode === "auto" && isCliEndpointMode(info?.mode);
      if (!model || !provider || !(isCliEndpointMode(input.mode) || restore || info?.editable) || !host.model?.reload) {
        return { ok: false, message: "Endpoint switching is available for configured OpenAI-compatible text models only." };
      }
      if (input.mode === "anthropic-messages") {
        return { ok: false, message: "Anthropic Messages endpoint selection is available for Hermes custom providers, not OpenCode models." };
      }
      try {
        cachedModelEndpoints = await store.setModelEndpoint(JSON.stringify([input.providerID, input.modelID]), input.mode);
      } catch {
        return { ok: false, message: "Could not save the endpoint preference. Your previous choice is unchanged." };
      }
      try {
        await withSelfReload(() => host.model!.reload!());
      } catch {
        return { ok: false, message: "Preference saved, but models could not reload. Refresh the model list to apply it." };
      }
      return { ok: true, message: "Model endpoint updated. No detection requests were sent." };
    }, () => ({ ok: false, message: "Endpoint update cancelled." }));
  }

  function syncSettingsCache(settings: {
    readonly universalReasoningEfforts: boolean;
    readonly displayStyle: "slug" | "name";
    readonly providerDiscoverOverrides: Record<string, boolean>;
    readonly limitOverrides?: Record<string, import("../shared/types.js").TokenLimits>;
  }) {
    cachedUniversalEfforts = settings.universalReasoningEfforts;
    cachedDisplayStyle = settings.displayStyle;
    cachedDiscoverOverrides = settings.providerDiscoverOverrides;
    if (JSON.stringify(cachedLimitOverrides) !== JSON.stringify(settings.limitOverrides ?? {})) invalidateCatalogCache();
    cachedLimitOverrides = settings.limitOverrides ?? {};
  }

  function effectiveDiscoverOption(id: string): boolean | undefined {
    if (id in cachedDiscoverOverrides) return cachedDiscoverOverrides[id];
    return options.providers[id]?.discover;
  }

  function effectiveDisplayStyle(id: string): "slug" | "name" {
    return options.providers[id]?.displayStyle ?? cachedDisplayStyle;
  }

  const attemptKey = (candidate: Candidate) => `${candidate.id}\n${candidate.source}`;

  function link(signal?: AbortSignal): AbortSignal {
    return signal ? AbortSignal.any([lifetime.signal, signal]) : lifetime.signal;
  }

  function serialize<T>(signal: AbortSignal, run: () => Promise<T>, cancelled: () => T): Promise<T> {
    const start = () => (signal.aborted ? cancelled() : run());
    const next = queue.then(start, start).catch((error) => {
      if (signal.aborted || error instanceof CancelledError) return cancelled();
      throw error;
    });
    queue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  function track<T>(promise: Promise<T>): Promise<T> {
    background.add(promise);
    promise.then(
      () => background.delete(promise),
      () => background.delete(promise),
    );
    return promise;
  }

  function explicitModels(id: string, record: { readonly models: ReadonlyMap<string, unknown> }): boolean {
    const ours = injected.get(id);
    for (const modelID of record.models.keys()) {
      if (!ours?.has(modelID)) return true;
    }
    return false;
  }

  function selectCandidates(records: ReadonlyArray<{ readonly provider: any; readonly models: ReadonlyMap<string, unknown> }>) {
    const next = new Map<string, Candidate>();
    const known = new Map<string, ProviderFact>();
    for (const record of records) {
      const id = record.provider.id as string;
      const baseURL = stringSetting(record.provider.settings, "baseURL");
      const integrationID = (record.provider.integrationID ?? id) as string;
      const settingsKey = stringSetting(record.provider.settings, "apiKey");
      const pkg = record.provider.package as string | undefined;
      known.set(id, {
        id,
        integrationID,
        ...(baseURL ? { baseURL } : {}),
        ...(pkg ? { package: pkg } : {}),
        ...(settingsKey ? { settingsKey } : {}),
      });
      const discoverFlag = effectiveDiscoverOption(id);
      if (discoverFlag === false) continue;
      if (!baseURL || !isHttpUrl(baseURL)) continue;
      if (!COMPATIBLE_DISCOVERY_PACKAGES.has(pkg ?? "")) continue;
      if (discoverFlag !== true) {
        if (NATIVE_DISCOVERY.has(id)) continue;
        if (explicitModels(id, record)) continue;
      }
      next.set(id, {
        id,
        baseURL,
        integrationID,
        ...(settingsKey ? { settingsKey } : {}),
        displayStyle: effectiveDisplayStyle(id),
        source: sourceOf(baseURL, pkg, integrationID),
      });
    }
    return { next, known };
  }

  function drop(id: string): void {
    inventory.delete(id);
    metadataCache.delete(id);
    invalidateCatalogCache();
    lastErrors.delete(id);
    for (const key of [...attempted]) {
      if (key.startsWith(`${id}\n`)) attempted.delete(key);
    }
  }

  function retirePending(id: string): void {
    pending.delete(id);
    drop(id);
  }

  function transformProviders(editor: any): void {
    const next = new Map<string, Set<string>>();
    try {
      if (lifetime.signal.aborted) return;
      if (probing) {
        injected = next;
        return;
      }
      configuredLimits.clear();
      const hostModels = typeof editor.models?.list === "function" ? editor.models.list() : [];
      for (const model of hostModels) {
        const missing = metadataCache.get(model.providerID)?.history?.missing;
        if (!missing || !missing.has(fingerprint(model.modelID ?? model.id))) continue;
        withdrawnHostRefs.add(JSON.stringify([model.providerID, model.id]));
        editor.models.update(model.providerID, model.id, (draft: Record<string, unknown>) => { draft.enabled = false; });
      }
      for (const [id, entry] of inventory) {
        // A persisted cache has not yet been checked against this connection.
        if (entry.fingerprint && !entry.credential) continue;
        const added = pending.get(id);
        if (added) {
          if (added.source !== entry.source) continue;
          editor.update(id, (provider: any) => {
            if (!provider.package) provider.package = NATIVE_PACKAGE;
            if (!stringSetting(provider.settings, "baseURL")) {
              provider.settings = { ...provider.settings, baseURL: added.baseURL };
            }
            provider.activation = "enabled";
          });
        } else {
          if (candidates.get(id)?.source !== entry.source) continue;
          editor.update(id, (provider: any) => {
            if (!provider.package) provider.package = NATIVE_PACKAGE;
          });
        }
        const ids = new Set<string>();
        for (const model of entry.models) {
          const ref = JSON.stringify([id, model.id]);
          const wasWithdrawn = withdrawnHostRefs.delete(ref);
          editor.models.update(id, model.id, (draft: Record<string, unknown>) => {
            const original = draft.limit;
            const explicit = explicitLimits(JSON.stringify([id, model.id]), { limit: original });
            if (original) configuredLimits.set(JSON.stringify([id, model.id]), explicit);
            applyNativeModel(draft, model);
            if (wasWithdrawn) draft.enabled = true;
            // Pre-versioned inventories have no trustworthy limit provenance. Keep
            // offline model identities, but defer their limits to the normal refresh.
            const tier = tierBudget(model.upstreamID ?? model.id, id, entry.baseURL);
            if (tier) draft.limit = cappedLimits(tier, explicit, entry.legacyLimits ? {} : model.limit);
            else if (entry.legacyLimits) {
              if (original) draft.limit = original;
              else delete draft.limit;
            }
          });
          ids.add(model.id);
        }
        for (const model of entry.missing ?? []) {
          const ref = JSON.stringify([id, model.id]);
          withdrawnHostRefs.add(ref);
          editor.models.update(id, model.id, (draft: Record<string, unknown>) => { draft.enabled = false; });
          if (model.upstreamID) editor.models.update(id, model.upstreamID, (draft: Record<string, unknown>) => { draft.enabled = false; });
        }
        next.set(id, ids);
      }
    } catch {
      // keep host fold intact
    }
    injected = next;
  }

  function transformModels(editor: any): void {
    try {
      if (lifetime.signal.aborted) return;
      const selected = selectCandidates(editor.provider.list());
      if (probing) {
        probeSeen = selected;
        return;
      }
      const { next, known } = selected;
      const external = selfReloads === 0;
      const previous = candidates;
      candidates = next;
      facts = known;
      observed = true;

      const patch: Record<string, boolean> = {};
      for (const [id, before] of previous) {
        const now = next.get(id);
        if (now && now.source === before.source) continue;
        if (pending.has(id)) retirePending(id);
        else drop(id);
        if (prepared.get(id)?.source !== now?.source) prepared.delete(id);
        patch.reload = true;
      }
      for (const id of next.keys()) {
        if (!previous.has(id)) patch.reload = true;
      }
      for (const [id, entry] of [...prepared]) {
        const candidate = next.get(id);
        if (candidate?.source !== entry.source || inventory.has(id)) continue;
        prepared.delete(id);
        inventory.set(id, entry);
        attempted.add(attemptKey(candidate));
        patch.reload = true;
      }
      for (const [id, added] of pending) {
        if (next.get(id)?.source !== added.source) {
          retirePending(id);
          patch.reload = true;
        }
      }
      for (const candidate of next.values()) {
        if (!attempted.has(attemptKey(candidate))) patch.discover = true;
      }
      if (inventory.size > 0 && (external || [...next.keys()].some(id => inventory.get(id)?.credential === ""))) patch.verify = true;
      if (external && pending.size > 0) patch.pending = true;
      if (external && needsOwnershipProbe()) {
        ownershipStale = true;
        patch.ownership = true;
      }

      if (cachedUniversalEfforts) {
        for (const model of editor.list()) {
          const pkg = model.package ?? editor.provider.get(model.providerID)?.provider?.package;
          editor.update(model.providerID, model.id, (draft: any) => applyUniversalVariants(draft, pkg));
        }
      }

      configuredModelPackages.clear();
      registryPrices.clear();
      registryLimits.clear();
      const registry = cachedModelRegistry();
      for (const model of editor.list()) {
        const record = editor.provider.get(model.providerID);
        const providerPackage = record?.provider?.package;
        const raw = record?.models?.get(model.id);
        const configuredPackage = raw?.package ?? (model.package !== providerPackage ? model.package : undefined);
        const ref = JSON.stringify([model.providerID, model.id]);
        if (!injected.get(model.providerID)?.has(model.id)) {
          if (raw?.limit || fileLimits.has(ref)) configuredLimits.set(ref, explicitLimits(ref, raw));
          else configuredLimits.delete(ref);
        }
        if (packageProtocol(providerPackage)) {
          const provider = record.provider;
          const url = stringSetting(provider.settings, "baseURL") ?? "";
          const upstream = model.modelID ?? model.id;
          const source = sourceOf(url, providerPackage, provider.integrationID ?? model.providerID);
          const cached = metadataCache.get(model.providerID);
          const remote = remoteSources.get(model.providerID) === source ? cached?.result.models?.get(upstream) : undefined;
          const { limits, cost, reported } = resolveMetadata(registry, model.providerID, url, remote ?? { id: upstream });
          const configured = configuredLimits.get(ref);
          const injectedModel = injected.get(model.providerID)?.has(model.id);
          const current = readLimits(model);
          const defaults = !model.limit || (current.context === 200000 && current.output === 32000) ||
            (current.context === 128000 && current.output === 4096);
          const canFill = !injectedModel || defaults || !!remote;
          const fillCost = cost.length && (!model.cost?.length || (reported && !raw?.cost?.length));
          if (canFill && Object.keys(limits).length || fillCost) editor.update(model.providerID, model.id, (draft: any) => {
            if (canFill && Object.keys(limits).length) {
              const merged = { ...current, ...limits, ...configured };
              if (merged.context) {
                if (merged.output) merged.output = Math.min(merged.output, merged.context);
                if (merged.input) merged.input = Math.min(merged.input, merged.context);
              }
              draft.limit = { ...draft.limit, ...merged };
              if (limits.context && !configured?.context && !readLimits(remote).context) registryLimits.add(ref);
            }
            if (fillCost) {
              draft.cost = cost;
              if (!reported) registryPrices.add(ref);
            }
          });
        }
        const tier = tierBudget(model.modelID ?? model.id, model.providerID, record?.provider?.settings?.baseURL);
        if (tier) editor.update(model.providerID, model.id, (draft: any) => {
          draft.limit = cappedLimits(tier, configuredLimits.get(ref) ?? {}, readLimits(draft));
        });
        const providerLimitOverride = cachedLimitOverrides[JSON.stringify([model.providerID])];
        const modelLimitOverride = cachedLimitOverrides[ref];
        if (providerLimitOverride || modelLimitOverride) editor.update(model.providerID, model.id, (draft: any) => {
          const effective = overrideLimits(readLimits(draft), providerLimitOverride, modelLimitOverride, tier);
          draft.limit = { ...draft.limit, ...effective };
        });
        if (typeof configuredPackage === "string") configuredModelPackages.set(JSON.stringify([model.providerID, model.id]), configuredPackage);
        const info = endpointInfo(model, providerPackage, configuredPackage);
        if (isCliEndpointMode(info.mode)) {
          // A saved CLI preference must never silently fall back to HTTP after a host downgrade.
          const cliPackage = cliEndpointPackage(info.mode);
          editor.update(model.providerID, model.id, (draft: any) => {
            if (info.mode === "claude-cli" ? info.supportsCli : info.supportsCodexCli) draft.package = cliPackage;
            else draft.enabled = false;
          });
          continue;
        }
        if (!info.editable) continue;
        const protocol = info.mode === "responses" || info.mode === "chat-completions" ? info.mode :
          info.mode === "auto" && !configuredPackage ? info.detected : null;
        const packageName = protocol ? protocolPackage(protocol) : undefined;
        if (info.mode === "provider-default" || packageName) {
          editor.update(model.providerID, model.id, (draft: any) => {
            draft.package = packageName ?? providerPackage;
          });
        }
      }

      if (Object.keys(patch).length > 0) scheduleReconcile(patch);
    } catch {
      // keep host fold intact
    }
  }

  function transformIntegrations(editor: any): void {
    try {
      if (lifetime.signal.aborted) return;
      const ids = new Set([...candidates.keys(), ...pending.keys()]);
      for (const id of ids) {
        const integrationID = candidates.get(id)?.integrationID ?? id;
        const methods = editor.method.list(integrationID) as Array<{ type: string }>;
        if (!editor.get(integrationID) || !methods.some((method) => method.type === "key")) {
          editor.method.update({ integrationID, method: { type: "key", label: "API key" } });
        }
        if (!methods.some((method) => method.type === "env")) {
          editor.method.update({ integrationID, method: { type: "env", names: [legacyEnvName(id)] } });
        }
      }
    } catch {
      // keep host fold intact
    }
  }

  function scheduleReconcile(patch: Record<string, boolean>): void {
    if (lifetime.signal.aborted) return;
    flags = {
      reload: flags.reload || patch.reload === true,
      discover: flags.discover || patch.discover === true,
      verify: flags.verify || patch.verify === true,
      pending: flags.pending || patch.pending === true,
      ownership: flags.ownership || patch.ownership === true,
    };
    if (timer) return;
    timer = setTimeout(() => {
      timer = undefined;
      const run = flags;
      flags = { reload: false, discover: false, verify: false, pending: false, ownership: false };
      void track(serialize(lifetime.signal, () => reconcile(run), () => undefined)).catch(() => undefined);
    }, 0);
  }

  async function reconcile(run: typeof flags): Promise<void> {
    const signal = lifetime.signal;
    let reload = run.reload;
    if (run.pending && pending.size > 0) reload = (await checkPendingConfig(signal)) || reload;
    if (run.verify) reload = (await verifyConnections(signal)) || reload;
    if (reload) await reloadHost(signal);
    await ensureOwnership(signal);
    await refreshLocked({ unattempted: true }, signal);
  }

  async function withSelfReload(run: () => Promise<void>): Promise<void> {
    selfReloads++;
    try {
      await run();
    } finally {
      selfReloads--;
    }
  }

  async function reloadHost(signal: AbortSignal): Promise<void> {
    checkpoint(signal);
    await withSelfReload(async () => {
      await host.integration?.reload?.();
      checkpoint(signal);
      await host.provider?.reload?.();
      checkpoint(signal);
      await host.model?.reload?.();
      checkpoint(signal);
      invalidateCatalogCache();
    });
  }

  async function ensureObserved(signal: AbortSignal): Promise<void> {
    if (observed) return;
    checkpoint(signal);
    await withSelfReload(async () => {
      await host.provider?.reload?.();
      checkpoint(signal);
      await host.model?.reload?.();
      checkpoint(signal);
      if (!observed && host.model) await host.model.list();
      checkpoint(signal);
    });
  }

  async function readAllConfiguredProviders(): Promise<{
    readonly globalProviders: Record<string, Record<string, unknown>>;
    readonly projectProviders: Record<string, Record<string, unknown>>;
    readonly globalPath: string | null;
    readonly projectPath: string | null;
    readonly defaultModel: string | null;
  }> {
    const globalInfo = await readConfigInfo({ scope: "global" }).catch(() => ({
      path: null,
      providers: {},
      defaultModel: null,
    }));
    const dir = host.location?.directory;
    const projectInfo =
      dir && pathIsAbsoluteSafe(dir)
        ? await readConfigInfo({ scope: "project", directory: dir }).catch(() => ({
            path: null,
            providers: {},
            defaultModel: null,
          }))
        : { path: null, providers: {}, defaultModel: null };

    return {
      globalProviders: globalInfo.providers,
      projectProviders: projectInfo.providers,
      globalPath: globalInfo.path,
      projectPath: projectInfo.path,
      defaultModel: projectInfo.defaultModel ?? globalInfo.defaultModel,
    };
  }

  function pathIsAbsoluteSafe(value: string): boolean {
    return value.startsWith("/") || /^[a-zA-Z]:[\\/]/.test(value);
  }

  async function checkPendingConfig(signal: AbortSignal): Promise<boolean> {
    let allProviders: Record<string, Record<string, unknown>>;
    try {
      const cfg = await readAllConfiguredProviders();
      allProviders = { ...cfg.globalProviders, ...cfg.projectProviders };
    } catch {
      return false;
    }
    checkpoint(signal);
    let retired = false;
    for (const [id, added] of [...pending]) {
      const entry = allProviders[id];
      const settings = isRecord(entry) ? entry.settings : undefined;
      const baseURL = stringSetting(settings, "baseURL");
      const pkg = isRecord(entry) && typeof entry.package === "string" ? entry.package : "";
      const models = isRecord(entry) && isRecord(entry.models) ? Object.keys(entry.models).length : 0;
      const same =
        isRecord(entry) &&
        baseURL !== undefined &&
        normalizeBaseURL(baseURL) === added.baseURL &&
        COMPATIBLE_DISCOVERY_PACKAGES.has(pkg) &&
        (models === 0 || effectiveDiscoverOption(id) === true);
      if (!same) {
        retirePending(id);
        retired = true;
      }
    }
    return retired;
  }

  function needsOwnershipProbe(): boolean {
    if (pending.size > 0) return true;
    for (const id of inventory.keys()) {
      if (effectiveDiscoverOption(id) !== true) return true;
    }
    return false;
  }

  async function ensureOwnership(signal: AbortSignal): Promise<void> {
    if (!ownershipStale) return;
    if (!needsOwnershipProbe()) {
      ownershipStale = false;
      return;
    }
    await probeOwnership(signal);
  }

  async function probeOwnership(signal: AbortSignal, decide?: (refresh: () => void) => Promise<void>): Promise<void> {
    checkpoint(signal);
    ownershipStale = false;
    probeSeen = undefined;
    probing = true;
    let applied: { readonly next: Map<string, Candidate>; readonly known: Map<string, ProviderFact> } | undefined;
    const refresh = () => {
      const seen = probeSeen as typeof applied;
      if (!seen || seen === applied) return;
      applied = seen;
      applyProbe(seen);
    };
    try {
      await reloadHost(signal);
      refresh();
      if (decide) await decide(refresh);
      refresh();
    } finally {
      probing = false;
    }
    await reloadHost(signal);
  }

  function applyProbe(seen: { readonly next: Map<string, Candidate>; readonly known: Map<string, ProviderFact> }): void {
    const merged = new Map(seen.next);
    const mergedFacts = new Map(seen.known);
    for (const [id, added] of [...pending]) {
      if (seen.next.get(id)?.source === added.source) {
        pending.delete(id);
      } else if (seen.known.has(id)) {
        retirePending(id);
      } else {
        const candidate = candidates.get(id);
        const fact = facts.get(id);
        if (candidate) merged.set(id, candidate);
        if (fact) mergedFacts.set(id, fact);
      }
    }
    for (const [id, entry] of [...inventory]) {
      if (!pending.has(id) && merged.get(id)?.source !== entry.source) drop(id);
    }
    for (const id of [...prepared.keys()]) {
      if (seen.known.has(id) && !seen.next.has(id)) prepared.delete(id);
    }
    candidates = merged;
    facts = mergedFacts;
  }

  async function verifyConnections(signal: AbortSignal): Promise<boolean> {
    let changed = false;
    for (const [id, entry] of [...inventory]) {
      const candidate = candidates.get(id);
      if (!candidate) continue;
      let identity: string;
      try {
        const resolved = await executionCredential(candidate);
        if (entry.fingerprint && requestFingerprint(candidate.source, resolved.key) !== entry.fingerprint) identity = "unavailable";
        else identity = resolved.identity;
      } catch {
        identity = "unavailable";
      }
      checkpoint(signal);
      if (inventory.get(id) !== entry || identity === entry.credential) continue;
      if (!entry.credential && identity !== "unavailable") {
        entry.credential = identity;
        changed = true;
        continue;
      }
      drop(id);
      lastErrors.set(id, `${id}: active connection changed; models discovered with previous connection were removed`);
      changed = true;
    }
    return changed;
  }

  async function credentialIdentity(target: { readonly id: string; readonly integrationID: string; readonly settingsKey?: string }): Promise<string> {
    let connection: any;
    try {
      connection = await host.integration?.connection?.active(target.integrationID);
    } catch {
      throw new SafeError(`could not read the active connection for ${target.id}`, "credential");
    }
    if (connection?.type === "credential") return `credential:${connection.id}`;
    if (connection?.type === "env") return `env:${connection.name}:${fingerprint(process.env[connection.name])}`;
    if (target.settingsKey) return `settings:${fingerprint(target.settingsKey)}`;
    return "none";
  }

  async function executionCredential(target: {
    readonly id: string;
    readonly integrationID: string;
    readonly settingsKey?: string;
  }): Promise<{ readonly identity: string; readonly key?: string }> {
    const identity = await credentialIdentity(target);
    if (identity.startsWith("credential:") || identity.startsWith("env:")) {
      let credential: any;
      try {
        const connection = await host.integration?.connection?.active(target.integrationID);
        credential = connection ? await host.integration?.connection?.resolve(connection) : undefined;
      } catch {
        throw new SafeError(`could not resolve the active connection for ${target.id}`, "credential");
      }
      if (credential?.type === "key") return { identity, key: credential.key };
      if (credential) {
        throw new SafeError(`${target.id} uses an OAuth connection, which model discovery does not support`, "credential");
      }
    }
    return { identity, ...(target.settingsKey ? { key: resolveProviderSecret(target.settingsKey) } : {}) };
  }

  function cacheDiscoveryMetadata(
    candidate: Candidate,
    apiKey: string | undefined,
    extra: Record<string, unknown>,
    headers: Record<string, string>,
    rawById: Map<string, RawRemoteModel>,
    fetchedAt: number,
    secrets: readonly string[],
  ): void {
    const fp = requestFingerprint(candidate.source, apiKey);
    const sanitizedModels = new Map<string, RawRemoteModel>();
    for (const [id, raw] of rawById) {
      sanitizedModels.set(id, sanitize(raw, secrets));
    }
    const limits = sanitize(
      Object.fromEntries(
        Object.entries(extra).filter(([key]) => /quota|rate.?limit|allowance|remaining|reset|budget|credit|^limits$/.test(key)),
      ),
      secrets,
    ) as Record<string, unknown>;
    limits.responseLimits = sanitize(headers, secrets);
    metadataCache.set(candidate.id, {
      fingerprint: fp,
      time: fetchedAt,
      result: {
        status: "Provider API loaded",
        updatedAt: new Date(fetchedAt).toISOString(),
        models: sanitizedModels,
        metadata: sanitize(extra, secrets),
        limits,
      },
    });
  }

  async function discoverCandidate(candidate: Candidate, signal: AbortSignal) {
    const secrets = [candidate.settingsKey, ...urlSecrets(candidate.baseURL)].filter((v): v is string => Boolean(v));
    let identity: string | undefined;
    let fp: string | undefined;
    try {
      const credential = await executionCredential(candidate);
      identity = credential.identity;
      fp = requestFingerprint(candidate.source, credential.key);
      if (credential.key) secrets.push(credential.key);
      checkpoint(signal);
      const output = await discoverAndEnrich(candidate.baseURL, {
        providerID: candidate.id,
        ...(credential.key ? { apiKey: credential.key } : {}),
        signal,
        displayStyle: candidate.displayStyle,
        secrets,
      });
      cacheDiscoveryMetadata(
        candidate,
        credential.key,
        output.extra,
        output.headers,
        output.rawById,
        output.fetchedAt,
        secrets,
      );
      return { ok: true as const, candidate, identity, models: output.nativeModels,
        fingerprint: fp, complete: output.complete === true };
    } catch (error) {
      if (signal.aborted) throw new CancelledError();
      return { ok: false as const, candidate, fingerprint: fp, ...(identity ? { identity } : {}), message: safeMessage(error, secrets) };
    }
  }

  function statusList() {
    const ids = new Set([...candidates.keys(), ...pending.keys()]);
    return [...ids].sort().map((id) => {
      const entry = inventory.get(id);
      const baseURL = candidates.get(id)?.baseURL ?? pending.get(id)?.baseURL ?? "";
      const error = lastErrors.get(id);
      return {
        id,
        baseURL: baseURL ? displayURL(baseURL) : "",
        models: entry?.models.length ?? 0,
        modelIDs: entry?.models.map((model) => model.id) ?? [],
        ...(entry ? { refreshedAt: entry.refreshedAt } : {}),
        ...(error !== undefined ? { lastError: error } : {}),
        ...(pending.has(id) ? { pending: true } : {}),
      };
    });
  }

  function emptyRefresh(extra: Partial<ProviderRefreshResult> = {}): ProviderRefreshResult {
    return {
      providerCount: 0,
      totalModels: 0,
      failures: 0,
      updatedProviderIds: [],
      warnings: [],
      errors: [],
      providers: statusList(),
      ...extra,
    };
  }

  function cancelledRefresh(): ProviderRefreshResult {
    return emptyRefresh({
      errors: ["Cancelled: the request was aborted or the plugin was unloaded. Nothing was changed."],
      cancelled: true,
    });
  }

  async function refreshLocked(input: { readonly providerID?: string; readonly unattempted?: boolean; readonly clearCache?: boolean }, signal: AbortSignal): Promise<ProviderRefreshResult> {
    await ensureObserved(signal);
    if (!input.unattempted && needsOwnershipProbe()) ownershipStale = true;
    await ensureOwnership(signal);

    const selected = [...candidates.values()].filter(
      (c) => (!input.providerID || c.id === input.providerID) && (!input.unattempted || !attempted.has(attemptKey(c))),
    );
    if (input.providerID && selected.length === 0 && !input.unattempted) {
      return emptyRefresh({
        failures: 1,
        errors: [`Provider '${input.providerID}' is not eligible for dynamic discovery.`],
      });
    }
    if (selected.length === 0) return emptyRefresh();

    for (const candidate of selected) attempted.add(attemptKey(candidate));
    if (input.clearCache) clearModelsDevCache();

    // Concurrent bounded worker pool instead of sequential blocking
    const outcomes: Array<Awaited<ReturnType<typeof discoverCandidate>>> = new Array(selected.length);
    let cursor = 0;
    await Promise.all(
      Array.from({ length: Math.min(CONCURRENCY, selected.length) }, async () => {
        while (cursor < selected.length) {
          checkpoint(signal);
          const idx = cursor++;
          outcomes[idx] = await discoverCandidate(selected[idx], signal);
        }
      }),
    );

    checkpoint(signal);
    await ensureOwnership(signal);

    const warnings: string[] = [];
    const errors: string[] = [];
    const updated: string[] = [];
    let failures = 0;
    let totalModels = 0;
    let changed = false;

    for (const outcome of outcomes) {
      const { id, source } = outcome.candidate;
      if (candidates.get(id)?.source !== source) {
        warnings.push(`${id} changed while it was being refreshed; the result was discarded`);
        continue;
      }
      const previous = inventory.get(id);
      const keep =
        previous !== undefined &&
        previous.source === source &&
        (!previous.fingerprint || previous.fingerprint === outcome.fingerprint) &&
        (previous.credential === "" || (outcome.identity !== undefined && previous.credential === outcome.identity));
      if (previous && !keep && (!outcome.ok || outcome.models.length === 0)) {
        inventory.delete(id);
        changed = true;
      }
      const kept = keep
        ? ` (keeping ${previous.models.length} previous model(s))`
        : previous
          ? " (previous models from another source or connection were removed)"
          : "";
      if (!outcome.ok) {
        failures++;
        const message = `Failed to refresh ${id}: ${outcome.message}`;
        lastErrors.set(id, message);
        errors.push(`${message}${kept}`);
        continue;
      }
      if (outcome.models.length === 0) {
        const message = `${id} returned 0 models`;
        lastErrors.set(id, message);
        warnings.push(keep ? `${message} (keeping previous models). Check endpoint status.` : `${message}${kept}`);
        continue;
      }
      lastErrors.delete(id);
      inventory.set(id, {
        source,
        credential: outcome.identity,
        baseURL: outcome.candidate.baseURL,
        fingerprint: outcome.fingerprint,
        ...reconcileInventory(keep && previous.fingerprint ? previous : undefined, outcome.models, outcome.complete),
        refreshedAt: Date.now(),
      });
      updated.push(id);
      totalModels += outcome.models.length;
      changed = true;
    }

    if (changed) {
      saveInventoryCache();
      await reloadHost(signal);
      notifyEvent("providersUpdated", { updatedAt: new Date().toISOString() });
      notifyEvent("catalogUpdated", { updatedAt: new Date().toISOString(), modelCount: totalModels });
    }
    return {
      providerCount: selected.length,
      totalModels,
      failures,
      updatedProviderIds: updated,
      warnings,
      errors,
      providers: statusList(),
    };
  }

  function refresh(
    input: { readonly providerID?: string; readonly clearCache?: boolean } = {},
    call: { readonly caller?: "agent" | "user"; readonly signal?: AbortSignal } = {},
  ): Promise<ProviderRefreshResult> {
    const signal = link(call.signal);
    return serialize(signal, () => refreshLocked(input, signal), cancelledRefresh);
  }

  function trustedOrigins(): Set<string> {
    const origins = new Set(options.agentOrigins);
    for (const candidate of candidates.values()) {
      const value = originOf(candidate.baseURL);
      if (value) origins.add(value);
    }
    return origins;
  }

  function hostState(id: string): string {
    const fact = facts.get(id);
    return JSON.stringify([
      fact
        ? [fact.baseURL ? normalizeBaseURL(fact.baseURL) : null, fact.package ?? null, fact.integrationID, fingerprint(fact.settingsKey)]
        : null,
      candidates.get(id)?.source ?? null,
      pending.get(id)?.source ?? null,
    ]);
  }

  async function testProvider(
    input: { readonly providerID?: string; readonly baseURL: string; readonly apiKey?: string; readonly keyId?: string },
    callerSignal?: AbortSignal,
  ): Promise<ProviderTestResult> {
    const signal = link(callerSignal);
    const checked = checkBaseURL(normalizeBaseURL(input.baseURL));
    if (!checked.ok) return { ok: false, message: checked.message };
    const baseURL = normalizeBaseURL(checked.url.href);
    let apiKey = typeof input.apiKey === "string" && input.apiKey ? input.apiKey : undefined;
    if (!apiKey && input.providerID) {
      const fact = facts.get(input.providerID);
      const approved = originOf(fact?.baseURL);
      if (approved === checked.url.origin) {
        if (input.keyId && input.keyId !== "host-active") {
          const resolved = await store.resolveProviderKey(input.providerID, input.keyId);
          if (!resolved) return { ok: false, message: "Selected API key was not found." };
          apiKey = resolved;
        } else {
          const cred = await executionCredential({
            id: input.providerID,
            integrationID: fact?.integrationID ?? input.providerID,
            settingsKey: fact?.settingsKey,
          }).catch(() => ({ identity: "none", key: undefined }));
          apiKey = cred.key;
        }
      }
    }
    const secrets = [apiKey, ...urlSecrets(baseURL)].filter((v): v is string => Boolean(v));
    try {
      const res = await fetchEndpointModelsAndMeta(baseURL, { apiKey, signal });
      const sampleModels = res.items.slice(0, 6).map((m) => m.id);
      const pricingDetected = res.items.some((m) => Boolean(m.pricing));
      return {
        ok: res.items.length > 0,
        modelCount: res.items.length,
        sampleModels,
        latencyMs: res.latencyMs,
        pricingDetected,
        message:
          res.items.length > 0
            ? `Connected in ${res.latencyMs}ms · ${res.items.length} model(s) discovered${pricingDetected ? " · pricing metadata found" : ""}.`
            : `Endpoint answered in ${res.latencyMs}ms, but returned 0 models.`,
      };
    } catch (error) {
      return { ok: false, message: `Connection failed: ${safeMessage(error, secrets)}.` };
    }
  }

  async function addLocked(
    input: {
      readonly providerID: string;
      readonly baseURL: string;
      readonly name?: string;
      readonly apiKey?: string;
      readonly apiMode?: "auto" | "responses" | "chat-completions" | "anthropic-messages";
      readonly scope?: ConfigScope;
      readonly overwrite?: boolean;
      readonly discover?: boolean;
    },
    caller: "agent" | "user",
    signal: AbortSignal,
  ): Promise<ProviderSaveResult> {
    const idError = validateProviderId(input.providerID);
    if (idError) return { ok: false, code: "invalid", message: idError };
    const id = input.providerID;
    const checked = checkBaseURL(normalizeBaseURL(input.baseURL));
    if (!checked.ok) return { ok: false, code: "invalid", message: checked.message };
    const baseURL = normalizeBaseURL(checked.url.href);
    const targetOrigin = checked.url.origin;
    if (input.apiMode === "anthropic-messages") {
      return { ok: false, code: "invalid", message: "Anthropic Messages discovery is not supported by the OpenAI-compatible provider manager." };
    }

    const currentSettings = await store.getSettings();
    const scope: ConfigScope =
      caller === "agent" ? "project" : (input.scope ?? currentSettings.defaultProviderScope ?? "global");
    const targetConfig = scopeTarget(scope, host.location?.directory);
    if (scope === "project" && !host.location?.directory) {
      return { ok: false, code: "invalid", message: "No active project directory for project-scoped config." };
    }

    if (input.discover !== undefined && caller === "user") {
      await store.setProviderDiscoverOverride(id, input.discover);
      syncSettingsCache(await store.getSettings());
    }

    const discoverFlag = effectiveDiscoverOption(id);
    if (discoverFlag === false) {
      return { ok: false, code: "invalid", message: `Dynamic discovery is disabled for '${id}'.` };
    }
    if (NATIVE_DISCOVERY.has(id) && discoverFlag !== true) {
      return { ok: false, code: "invalid", message: `'${id}' uses OpenCode's native discovery. Enable discovery override first.` };
    }
    if (caller === "agent" && input.apiKey) {
      return { ok: false, code: "invalid", message: "The agent tool does not accept API keys." };
    }

    await ensureObserved(signal);
    await ensureOwnership(signal);

    let fileProviders: Record<string, Record<string, unknown>>;
    try {
      fileProviders = await readProviders(targetConfig);
    } catch (error) {
      return { ok: false, code: "config_error", message: safeMessage(error) };
    }
    checkpoint(signal);

    const fact = facts.get(id);
    const exists = fact !== undefined || id in fileProviders || pending.has(id);
    if (exists && !input.overwrite) {
      return {
        ok: false,
        code: "duplicate",
        message: `A provider with ID '${id}' already exists. Confirm update to change its base URL.`,
      };
    }

    const fileEntry = fileProviders[id];
    const selectedPackage = input.apiMode === "responses"
      ? NATIVE_RESPONSES_PACKAGE
      : input.apiMode === "chat-completions" || input.apiMode === "auto"
        ? NATIVE_PACKAGE
        : isRecord(fileEntry) && typeof fileEntry.package === "string" && fileEntry.package
          ? fileEntry.package
          : NATIVE_PACKAGE;
    const startState = hostState(id);
    const startSource = candidates.get(id)?.source;
    const conflict = (): ProviderSaveResult => ({
      ok: false,
      code: "conflict",
      message: `'${id}' was changed, removed or taken over while its endpoint was being checked. Nothing was saved.`,
    });

    const fileURL = isRecord(fileEntry) ? stringSetting(fileEntry.settings, "baseURL") : undefined;
    const approved = originOf(candidates.get(id)?.baseURL ?? pending.get(id)?.baseURL ?? fact?.baseURL ?? fileURL);
    const target = {
      id,
      integrationID: candidates.get(id)?.integrationID ?? fact?.integrationID ?? id,
      ...(fact?.settingsKey ? { settingsKey: fact.settingsKey } : {}),
    };

    let apiKey: string | undefined;
    let identity = "none";
    let viaLegacyEnv = false;
    try {
      if (caller === "agent") {
        if (exists) {
          if (approved === undefined || approved !== targetOrigin) {
            return {
              ok: false,
              code: "approval_required",
              message: `Changing the endpoint origin of '${id}' needs user approval: ask the user to run /add-provider. Nothing was saved.`,
            };
          }
          ({ identity, key: apiKey } = await executionCredential(target));
        } else {
          if (!trustedOrigins().has(targetOrigin)) {
            return {
              ok: false,
              code: "approval_required",
              message: `${targetOrigin} is not an approved endpoint origin. Ask the user to run /add-provider. Nothing was saved.`,
            };
          }
          identity = await credentialIdentity(target);
          if (identity !== "none" || process.env[legacyEnvName(id)]) {
            return {
              ok: false,
              code: "approval_required",
              message: `Credentials already exist for '${id}'; binding them to a new endpoint needs user approval via /add-provider.`,
            };
          }
        }
      } else if (input.apiKey) {
        apiKey = input.apiKey;
        identity = `supplied:${fingerprint(apiKey)}`;
      } else if (exists && approved !== targetOrigin) {
        identity = await credentialIdentity(target);
        if (identity !== "none") {
          return {
            ok: false,
            code: "approval_required",
            message: `The new base URL is on a different origin (${targetOrigin}) than the approved one${approved ? ` (${approved})` : ""}. Enter the API key again to authorize it.`,
          };
        }
      } else {
        ({ identity, key: apiKey } = await executionCredential(target));
        if (!exists && apiKey === undefined && process.env[legacyEnvName(id)]) {
          apiKey = process.env[legacyEnvName(id)];
          identity = `env:${legacyEnvName(id)}:${fingerprint(apiKey)}`;
          viaLegacyEnv = true;
        }
      }
    } catch (error) {
      if (error instanceof CancelledError) throw error;
      return { ok: false, code: "discovery_failed", message: `Failed to discover models: ${safeMessage(error)}` };
    }

    checkpoint(signal);
    const secrets = [apiKey, input.apiKey, target.settingsKey].filter((v): v is string => Boolean(v));
    let discovered: Awaited<ReturnType<typeof discoverAndEnrich>>;
    try {
      discovered = await discoverAndEnrich(baseURL, {
        providerID: id,
        ...(apiKey ? { apiKey } : {}),
        signal,
        displayStyle: effectiveDisplayStyle(id),
        secrets,
      });
    } catch (error) {
      if (signal.aborted || error instanceof CancelledError) throw new CancelledError();
      const hint =
        error instanceof SafeError && /^HTTP 40[13]\b/.test(error.message) && !apiKey
          ? caller === "agent"
            ? " The endpoint requires authentication: ask the user to run /add-provider."
            : " The endpoint requires authentication: enter its API key."
          : "";
      return { ok: false, code: "discovery_failed", message: `Failed to discover models: ${safeMessage(error, secrets)}.${hint}` };
    }

    if (discovered.nativeModels.length === 0) {
      return { ok: false, code: "discovery_failed", message: "No models found at the given endpoint. Provider not added." };
    }

    checkpoint(signal);
    await ensureOwnership(signal);
    if (hostState(id) !== startState) return conflict();

    let configPath: string;
    try {
      const result = await persistProvider(
        targetConfig,
        id,
        {
          name: input.name?.trim() || undefined,
          package: selectedPackage,
          baseURL,
        },
        { overwrite: input.overwrite, signal, expect: { entry: fileEntry } },
      );
      configPath = result.path;
    } catch (error) {
      if (error instanceof ConfigError && error.code === "duplicate") return { ok: false, code: "duplicate", message: error.message };
      if (error instanceof ConfigError && error.code === "changed") return conflict();
      if (signal.aborted || (error instanceof ConfigError && error.code === "cancelled")) throw new CancelledError();
      return { ok: false, code: "config_error", message: safeMessage(error, secrets) };
    }

    const saved = (step: string): ProviderSaveResult => ({
      ok: false,
      code: "cancelled",
      message: `Cancelled after '${id}' was saved to ${configPath}; ${step}`,
    });
    if (signal.aborted) return saved("the API key was not stored and models were not loaded.");

    const savedPkg = isRecord(fileEntry) && typeof fileEntry.package === "string" ? fileEntry.package : NATIVE_PACKAGE;
    const source = sourceOf(baseURL, savedPkg, target.integrationID);
    const savedSource = source;
    const previous = inventory.get(id);
    const fp = requestFingerprint(source, apiKey);
    const entry: InventoryEntry = {
      source,
      credential: identity,
      baseURL,
      fingerprint: fp,
      ...reconcileInventory(previous?.fingerprint === fp ? previous : undefined, discovered.nativeModels, discovered.complete),
      refreshedAt: discovered.fetchedAt,
    };

    const fileSaved = async () => {
      try {
        const current = (await readProviders(targetConfig))[id];
        const savedURL = isRecord(current) ? stringSetting(current.settings, "baseURL") : undefined;
        const pkg = isRecord(current) && typeof current.package === "string" ? current.package : "";
        return savedURL !== undefined && COMPATIBLE_DISCOVERY_PACKAGES.has(pkg) && sourceOf(savedURL, pkg, target.integrationID) === savedSource;
      } catch {
        return false;
      }
    };

    if (!(await fileSaved())) {
      return { ok: false, code: "conflict", message: `'${id}' changed immediately after saving.` };
    }

    const live = !fact || pending.has(id);
    if (live) {
      drop(id);
      prepared.delete(id);
      pending.set(id, { baseURL, source });
      attempted.add(`${id}\n${source}`);
      inventory.set(id, entry);
      await reloadHost(signal);
    } else {
      prepared.set(id, entry);
    }

    const warnings: string[] = [];
    let credentialStored = false;

    if (caller === "user" && input.apiKey) {
      try {
        await host.integration?.connect?.key({ integrationID: target.integrationID, key: input.apiKey });
        credentialStored = true;
      } catch (error) {
        warnings.push(`Provider saved, but the API key could not be stored (${safeMessage(error, secrets)}). Run /connect for '${id}' later.`);
      }
    }

    if (credentialStored || viaLegacyEnv) {
      try {
        entry.credential = await credentialIdentity(target);
      } catch {
        // verified on next reconcile
      }
    }

    cacheDiscoveryMetadata(
      { id, baseURL, integrationID: target.integrationID, displayStyle: effectiveDisplayStyle(id), source },
      apiKey,
      discovered.extra,
      discovered.headers,
      discovered.rawById,
      discovered.fetchedAt,
      secrets,
    );

    if (!live) {
      // Force host reload so global/project edit becomes active immediately
      if (candidates.get(id)?.source === source) {
        prepared.delete(id);
        inventory.set(id, entry);
      }
      await reloadHost(signal);
    }
    saveInventoryCache();
    scheduleReconcile({ verify: true });
    notifyEvent("providersUpdated", { updatedAt: new Date().toISOString() });
    notifyEvent("catalogUpdated", { updatedAt: new Date().toISOString(), modelCount: discovered.nativeModels.length });

    return {
      ok: true,
      message: `Provider '${id}' ${exists ? "updated" : "added"} (${discovered.nativeModels.length} model(s)) in ${configPath}.`,
      modelCount: discovered.nativeModels.length,
      configPath,
      credentialStored,
      warnings,
    };
  }

  function addProvider(
    input: {
      readonly providerID: string;
      readonly baseURL: string;
      readonly name?: string;
      readonly apiKey?: string;
      readonly apiMode?: "auto" | "responses" | "chat-completions" | "anthropic-messages";
      readonly scope?: ConfigScope;
      readonly overwrite?: boolean;
      readonly discover?: boolean;
    },
    call: { readonly caller?: "agent" | "user"; readonly signal?: AbortSignal } = {},
  ): Promise<ProviderSaveResult> {
    const caller = call.caller ?? "agent";
    const signal = link(call.signal);
    return serialize(
      signal,
      () => addLocked(input, caller, signal),
      () => ({ ok: false, code: "cancelled", message: "Cancelled: the request was aborted. Nothing was saved." }),
    );
  }

  async function removeLocked(
    input: { readonly providerID: string; readonly scope?: ConfigScope },
    signal: AbortSignal,
  ): Promise<ProviderRemoveResult> {
    const idError = validateProviderId(input.providerID);
    if (idError) return { ok: false, code: "invalid", message: idError };
    const id = input.providerID;

    let scope = input.scope;
    if (!scope) {
      const cfg = await readAllConfiguredProviders();
      if (id in cfg.projectProviders) scope = "project";
      else if (id in cfg.globalProviders) scope = "global";
      else return { ok: false, code: "not_found", message: `Provider '${id}' is not configured in global or project config.` };
    }
    const targetConfig = scopeTarget(scope, host.location?.directory);
    try {
      const result = await removeProviderFromConfig(targetConfig, id, { signal });
      pending.delete(id);
      prepared.delete(id);
      drop(id);
      saveInventoryCache();
      await reloadHost(signal);
      notifyEvent("providersUpdated", { updatedAt: new Date().toISOString() });
      notifyEvent("catalogUpdated", { updatedAt: new Date().toISOString(), modelCount: 0 });
      return {
        ok: true,
        message: `Removed '${id}' from ${result.path}${result.cleanedDiscover ? " and cleared its discover override" : ""}. Credentials/env vars were kept.`,
        configPath: result.path,
        cleanedDiscover: result.cleanedDiscover,
      };
    } catch (error) {
      if (error instanceof ConfigError) {
        return { ok: false, code: error.code as ProviderRemoveResult["code"], message: error.message };
      }
      return { ok: false, code: "config_error", message: safeMessage(error) };
    }
  }

  function removeProvider(
    input: { readonly providerID: string; readonly scope?: ConfigScope },
    call: { readonly signal?: AbortSignal } = {},
  ): Promise<ProviderRemoveResult> {
    const signal = link(call.signal);
    return serialize(
      signal,
      () => removeLocked(input, signal),
      () => ({ ok: false, code: "cancelled", message: "Cancelled while removing provider." }),
    );
  }

  async function addProviderKey(input: {
    readonly providerID: string;
    readonly label: string;
    readonly apiKey: string;
    readonly activate?: boolean;
  }): Promise<ProviderKeyResult> {
    const idError = validateProviderId(input.providerID);
    if (idError) return { ok: false, message: idError };
    try {
      const fact = facts.get(input.providerID);
      const integrationID = fact?.integrationID ?? input.providerID;
      const existingCred = await executionCredential({
        id: input.providerID,
        integrationID,
        settingsKey: fact?.settingsKey,
      }).catch(() => ({ identity: "none", key: undefined }));
      const res = await store.addProviderKey(input.providerID, input, existingCred.key);
      if (input.activate !== false && res.activeKeyValue) {
        await host.integration?.connect?.key({ integrationID, key: res.activeKeyValue }).catch(() => {});
        metadataCache.delete(input.providerID);
      }
      notifyEvent("providersUpdated", { updatedAt: new Date().toISOString() });
      return {
        ok: true,
        message: `Added API key '${input.label.trim()}' for '${input.providerID}'.`,
        activeApiKeyId: res.activeApiKeyId,
        apiKeys: res.apiKeys,
      };
    } catch (error) {
      return { ok: false, message: safeMessage(error, [input.apiKey]) };
    }
  }

  async function selectProviderKey(input: { readonly providerID: string; readonly keyId: string }): Promise<ProviderKeyResult> {
    const idError = validateProviderId(input.providerID);
    if (idError) return { ok: false, message: idError };
    try {
      const fact = facts.get(input.providerID);
      const integrationID = fact?.integrationID ?? input.providerID;
      const existingCred = await executionCredential({
        id: input.providerID,
        integrationID,
        settingsKey: fact?.settingsKey,
      }).catch(() => ({ identity: "none", key: undefined }));
      const res = await store.selectProviderKey(input.providerID, input.keyId, existingCred.key);
      await host.integration?.connect?.key({ integrationID, key: res.selectedKeyValue });
      metadataCache.delete(input.providerID);
      notifyEvent("providersUpdated", { updatedAt: new Date().toISOString() });
      return {
        ok: true,
        message: `Switched active API key for '${input.providerID}'.`,
        activeApiKeyId: res.activeApiKeyId,
        apiKeys: res.apiKeys,
      };
    } catch (error) {
      return { ok: false, message: safeMessage(error) };
    }
  }

  async function removeProviderKey(input: { readonly providerID: string; readonly keyId: string }): Promise<ProviderKeyResult> {
    const idError = validateProviderId(input.providerID);
    if (idError) return { ok: false, message: idError };
    try {
      const fact = facts.get(input.providerID);
      const integrationID = fact?.integrationID ?? input.providerID;
      const res = await store.removeProviderKey(input.providerID, input.keyId);
      if (res.removedWasActive && res.nextActiveKeyValue) {
        await host.integration?.connect?.key({ integrationID, key: res.nextActiveKeyValue }).catch(() => {});
        metadataCache.delete(input.providerID);
      }
      notifyEvent("providersUpdated", { updatedAt: new Date().toISOString() });
      return {
        ok: true,
        message: `Removed API key from '${input.providerID}'.`,
        activeApiKeyId: res.activeApiKeyId,
        keyRotation: res.keyRotation,
        apiKeys: res.apiKeys,
      };
    } catch (error) {
      return { ok: false, message: safeMessage(error) };
    }
  }

  async function importProviderKeys(input: {
    readonly providerID: string;
    readonly entries: ReadonlyArray<{ readonly label: string; readonly apiKey: string }>;
    readonly activateFirst?: boolean;
  }): Promise<ProviderKeyResult> {
    const idError = validateProviderId(input.providerID);
    if (idError) return { ok: false, message: idError };
    try {
      const fact = facts.get(input.providerID);
      const integrationID = fact?.integrationID ?? input.providerID;
      const existingCred = await executionCredential({
        id: input.providerID,
        integrationID,
        settingsKey: fact?.settingsKey,
      }).catch(() => ({ identity: "none", key: undefined }));
      const res = await store.importProviderKeys(input.providerID, input.entries, input.activateFirst === true, existingCred.key);
      if (input.activateFirst && res.activeKeyValue) {
        await host.integration?.connect?.key({ integrationID, key: res.activeKeyValue }).catch(() => {});
        metadataCache.delete(input.providerID);
      }
      notifyEvent("providersUpdated", { updatedAt: new Date().toISOString() });
      return {
        ok: true,
        message: `Imported ${res.imported} API key(s) for '${input.providerID}'.`,
        imported: res.imported,
        activeApiKeyId: res.activeApiKeyId,
        keyRotation: res.keyRotation,
        apiKeys: res.apiKeys,
      };
    } catch (error) {
      return { ok: false, message: safeMessage(error, input.entries.map((e) => e.apiKey)) };
    }
  }

  async function setProviderKeyPolicy(input: {
    readonly providerID: string;
    readonly rotation: ProviderKeyRotationMode;
  }): Promise<ProviderKeyResult> {
    const idError = validateProviderId(input.providerID);
    if (idError) return { ok: false, message: idError };
    try {
      const res = await store.setProviderKeyPolicy(input.providerID, input.rotation);
      notifyEvent("providersUpdated", { updatedAt: new Date().toISOString() });
      return { ok: true, message: `Rotation policy set to '${res.keyRotation}'.`, ...res };
    } catch (error) {
      return { ok: false, message: safeMessage(error) };
    }
  }

  async function rotateProviderKey(input: {
    readonly providerID: string;
    readonly reason?: "manual" | "rate_limited" | "billing_required" | "auth_failed";
    readonly cooldownSeconds?: number;
  }): Promise<ProviderKeyResult> {
    const idError = validateProviderId(input.providerID);
    if (idError) return { ok: false, message: idError };
    try {
      const fact = facts.get(input.providerID);
      const integrationID = fact?.integrationID ?? input.providerID;
      const res = await store.rotateProviderKey(input.providerID, { reason: input.reason, cooldownSeconds: input.cooldownSeconds });
      if (res.selectedKeyValue) {
        await host.integration?.connect?.key({ integrationID, key: res.selectedKeyValue }).catch(() => {});
        metadataCache.delete(input.providerID);
      }
      notifyEvent("providersUpdated", { updatedAt: new Date().toISOString() });
      return {
        ok: true,
        message: `Rotated '${input.providerID}' to API key '${res.selectedLabel}'.`,
        activeApiKeyId: res.activeApiKeyId,
        keyRotation: res.keyRotation,
        apiKeys: res.apiKeys,
      };
    } catch (error) {
      return { ok: false, message: safeMessage(error) };
    }
  }

  async function testAllProviderKeys(
    input: { readonly providerID: string },
    callerSignal?: AbortSignal,
  ): Promise<ProviderKeyResult> {
    const idError = validateProviderId(input.providerID);
    if (idError) return { ok: false, message: idError };
    const saved = (await store.listProviderKeys())[input.providerID];
    const baseURL = facts.get(input.providerID)?.baseURL;
    if (!baseURL || !saved?.apiKeys.length) {
      return { ok: false, message: "No saved API keys or endpoint found for this provider." };
    }
    const results = await Promise.all(
      saved.apiKeys.map(async (slot) => {
        const res = await testProvider({ providerID: input.providerID, baseURL, keyId: slot.id }, callerSignal);
        const msg = res.message ?? "";
        const status = res.ok
          ? "ok" as const
          : /401|403|unauthoriz|forbidden/i.test(msg)
            ? "auth_failed" as const
            : /402|quota|billing|credit/i.test(msg)
              ? "billing_required" as const
              : /429|rate.?limit/i.test(msg)
                ? "rate_limited" as const
                : "error" as const;
        await store.recordProviderKeyHealth(input.providerID, slot.id, {
          status,
          checkedAt: Date.now(),
          ...(typeof res.latencyMs === "number" ? { latencyMs: res.latencyMs } : {}),
          message: msg.slice(0, 160),
        });
        return {
          keyId: slot.id,
          label: slot.label,
          ok: res.ok,
          status,
          ...(typeof res.latencyMs === "number" ? { latencyMs: res.latencyMs } : {}),
          message: msg.slice(0, 160),
        };
      }),
    );
    const updated = (await store.listProviderKeys())[input.providerID];
    const okCount = results.filter((r) => r.ok).length;
    notifyEvent("providersUpdated", { updatedAt: new Date().toISOString() });
    return {
      ok: true,
      message: `Tested ${results.length} key(s): ${okCount} healthy.`,
      activeApiKeyId: updated?.activeApiKeyId ?? null,
      keyRotation: updated?.keyRotation ?? "manual",
      apiKeys: updated?.apiKeys ?? [],
      results,
    };
  }

  async function bridgeHealth(callerSignal?: AbortSignal): Promise<BridgeHealthResponse> {
    const signal = link(callerSignal);
    const managed = await listManagedProviders();
    const loopback = managed.providers.filter((p) => {
      try {
        const u = new URL(p.baseURL);
        return (u.protocol === "http:" || u.protocol === "https:") && (u.hostname === "127.0.0.1" || u.hostname === "localhost" || u.hostname === "::1");
      } catch {
        return false;
      }
    });
    const bridges: LoopbackBridgeStatus[] = await Promise.all(
      loopback.map(async (p) => {
        const started = Date.now();
        try {
          const fact = facts.get(p.id);
          const cred = await executionCredential({ id: p.id, integrationID: fact?.integrationID ?? p.id, settingsKey: fact?.settingsKey }).catch(() => ({ key: undefined }));
          const ctrl = new AbortController();
          const timerId = setTimeout(() => ctrl.abort(), 2000);
          try {
            const resp = await fetch(`${p.baseURL.replace(/\/+$/, "")}/models`, {
              headers: { Accept: "application/json", ...(cred.key ? { Authorization: `Bearer ${cred.key}` } : {}) },
              signal: AbortSignal.any([signal, ctrl.signal]),
            });
            const latencyMs = Date.now() - started;
            if (resp.ok) {
              const body = await resp.json().catch(() => null) as any;
              return { providerID: p.id, name: p.name, baseURL: p.baseURL, ok: true, status: "online" as const, latencyMs, ...(Array.isArray(body?.data) ? { modelCount: body.data.length } : {}), checkedAt: Date.now(), message: "Online" };
            }
            const status = resp.status === 401 || resp.status === 403 ? "auth_required" as const : resp.status === 402 ? "quota_exhausted" as const : "offline" as const;
            return { providerID: p.id, name: p.name, baseURL: p.baseURL, ok: false, status, latencyMs, checkedAt: Date.now(), message: `HTTP ${resp.status}` };
          } finally {
            clearTimeout(timerId);
          }
        } catch {
          return { providerID: p.id, name: p.name, baseURL: p.baseURL, ok: false, status: "offline" as const, latencyMs: Date.now() - started, checkedAt: Date.now(), message: "Bridge unreachable" };
        }
      }),
    );
    return { checkedAt: Date.now(), bridges };
  }

  async function listManagedProviders(refresh = false): Promise<ProvidersListResponse> {
    if (refresh) invalidateProvidersCache();
    const cached = providersCache;
    if (cached && Date.now() - cached.time < PROVIDERS_CACHE_TTL) return cached.result;
    const [{ data: hostProviders }, { data: hostModels }, cfg, currentSettings] = await Promise.all([
      host.provider?.list() ?? Promise.resolve({ data: [] }),
      host.model?.list() ?? Promise.resolve({ data: [] }),
      readAllConfiguredProviders(),
      store.getSettings(),
    ]);
    syncSettingsCache(currentSettings);

    const savedKeys = await store.listProviderKeys();

    const modelCounts = new Map<string, number>();
    for (const model of hostModels) {
      if (model.enabled === false) continue;
      modelCounts.set(model.providerID, (modelCounts.get(model.providerID) ?? 0) + 1);
    }

    const hostMap = new Map(hostProviders.map((p: any) => [p.id as string, p]));
    const allIds = new Set<string>([
      ...hostProviders.map((p: any) => p.id as string),
      ...Object.keys(cfg.globalProviders),
      ...Object.keys(cfg.projectProviders),
      ...candidates.keys(),
      ...pending.keys(),
    ]);

    const defaultProviderId = cfg.defaultModel?.split("/")[0] ?? null;

    const list: ManagedProviderInfo[] = await Promise.all(
      [...allIds].sort().map(async (id) => {
        const hp = hostMap.get(id);
        const gp = cfg.globalProviders[id];
        const pp = cfg.projectProviders[id];
        const inGlobalConfig = id in cfg.globalProviders;
        const inProjectConfig = id in cfg.projectProviders;
        const scope = inProjectConfig ? "project" : inGlobalConfig ? "global" : "builtin";
        const baseURL =
          stringSetting(hp?.settings, "baseURL") ??
          stringSetting(pp?.settings, "baseURL") ??
          stringSetting(gp?.settings, "baseURL") ??
          candidates.get(id)?.baseURL ??
          "";
        const pkg = (hp?.package ?? pp?.package ?? gp?.package ?? "") as string;
        const name = (hp?.name ?? pp?.name ?? gp?.name ?? id) as string;

        let authSource: AuthSource = "none";
        try {
          const identity = await credentialIdentity({
            id,
            integrationID: (hp?.integrationID ?? id) as string,
            settingsKey: stringSetting(hp?.settings, "apiKey"),
          });
          if (identity.startsWith("credential:")) authSource = "credential";
          else if (identity.startsWith("env:")) authSource = "env";
          else if (identity.startsWith("settings:")) authSource = "settings";
        } catch {
          authSource = "none";
        }

        const discoverOverride = effectiveDiscoverOption(id);
        const hasExplicitConfigModels =
          (isRecord(pp?.models) && Object.keys(pp.models).length > 0) ||
          (isRecord(gp?.models) && Object.keys(gp.models).length > 0);
        let discoveryMode: DiscoveryMode = "auto";
        if (discoverOverride === false) discoveryMode = "disabled";
        else if (discoverOverride === true) discoveryMode = "opt-in";
        else if (NATIVE_DISCOVERY.has(id)) discoveryMode = "native";
        else if (hasExplicitConfigModels || !COMPATIBLE_DISCOVERY_PACKAGES.has(pkg) || !baseURL) discoveryMode = "explicit";

        const inv = inventory.get(id);
        const meta = metadataCache.get(id);
        const lastError = lastErrors.get(id);
        const status =
          lastError ??
          meta?.result.status ??
          (inv ? `Discovered ${inv.models.length} model(s)` : discoveryMode === "explicit" ? "Configured / static" : "Ready");

        const apiMode = packageProtocol(pkg);
        // Merely listing providers must never persist host credentials in plugin storage.
        const hostKey = !savedKeys[id]?.apiKeys.length && authSource !== "none" ? {
          id: "host-active", active: true, label: "OpenCode active", maskedKey: "••••••", source: "settings" as const,
        } : undefined;
        return {
          id,
          name,
          baseURL: baseURL ? displayURL(baseURL) : "",
          package: pkg,
          scope,
          inGlobalConfig,
          inProjectConfig,
          authSource,
          ...(apiMode ? { apiMode } : {}),
          discoveryMode,
          ...(discoverOverride !== undefined ? { discoverOverride } : {}),
          modelCount: modelCounts.get(id) ?? 0,
          dynamicModelCount: inv?.models.length ?? 0,
          status,
          ...(lastError ? { lastError } : {}),
          ...(inv?.refreshedAt ? { refreshedAt: inv.refreshedAt } : {}),
          ...(pending.has(id) ? { pending: true } : {}),
          ...(defaultProviderId === id ? { isDefaultModelProvider: true } : {}),
          routeFingerprint: createHash("sha256").update(JSON.stringify([baseURL, savedKeys[id]?.activeApiKeyId ?? authSource, pkg])).digest("hex").slice(0, 16),
          ...(hostKey ? { apiKeys: [hostKey], activeApiKeyId: hostKey.id, keyRotation: savedKeys[id]?.keyRotation ?? "manual" } :
            savedKeys[id]?.apiKeys.length || (savedKeys[id]?.keyRotation && savedKeys[id].keyRotation !== "manual")
            ? { apiKeys: savedKeys[id].apiKeys, activeApiKeyId: savedKeys[id].activeApiKeyId, keyRotation: savedKeys[id].keyRotation }
            : {}),
        };
      }),
    );

    const result = {
      providers: list,
      globalConfigPath: cfg.globalPath ?? "",
      projectConfigPath: cfg.projectPath,
      defaultModel: cfg.defaultModel,
    };
    providersCache = { time: Date.now(), result };
    return result;
  }

  async function buildCatalog(
    input: { readonly refresh?: boolean; readonly catalogOnly?: boolean; readonly compact?: boolean },
    callerSignal?: AbortSignal,
  ): Promise<CatalogResponse | CompactCatalogResponse> {
    const signal = link(callerSignal);
    signal.throwIfAborted();
    const [{ data: models }, { data: providers }] = await Promise.all([
      host.model?.list() ?? Promise.resolve({ data: [] as RawModelLike[] }),
      host.provider?.list() ?? Promise.resolve({ data: [] as any[] }),
    ]);

    const secrets = new Set<string>();
    const collect = (value: unknown) => {
      if (!value || typeof value !== "object") return;
      for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
        if (typeof item === "string" && /key|token|auth|password|secret|cookie/i.test(key)) secrets.add(item);
        else if (item && typeof item === "object") collect(item);
      }
    };
    const collectHeaders = (headers: Record<string, unknown>) => {
      for (const [name, value] of Object.entries(headers)) {
        // OpenCode's public client title also names its built-in provider.
        if (name.toLowerCase() === "x-title" && value === "opencode") continue;
        if (typeof value === "string") secrets.add(value);
      }
    };
    for (const model of models) {
      collect(model.settings);
      collect(model.headers);
      collectHeaders(model.headers ?? {});
    }
    for (const provider of providers) collect(provider.settings);

    const modelsByProvider = new Map<string, RawModelLike[]>();
    for (const model of models) {
      const group = modelsByProvider.get(model.providerID);
      if (group) group.push(model);
      else modelsByProvider.set(model.providerID, [model]);
    }
    const targets = await Promise.all(
      providers
        .filter((p: any) => modelsByProvider.has(p.id) || inventory.get(p.id)?.missing?.length)
        .map(async (provider: any) => {
          const model = modelsByProvider.get(provider.id)?.[0];
          const target: {
            provider: any;
            baseURL: string | undefined;
            headers: Record<string, string>;
            apiKey: string | undefined;
            skip?: string;
          } = {
            provider,
            baseURL: provider.settings?.baseURL,
            headers: provider.headers ?? provider.settings?.headers ?? {},
            apiKey: model?.settings?.apiKey ?? provider.settings?.apiKey,
          };
          collectHeaders(target.headers);
          if (typeof target.apiKey === "string") secrets.add(target.apiKey);
          if (!target.baseURL || !METADATA_COMPATIBLE_RE.test(provider.package ?? model?.package ?? "")) {
            target.skip = "No configured compatible /models endpoint";
            return target;
          }
          try {
            const connection = await host.integration?.connection?.active(provider.integrationID ?? provider.id);
            if (connection) {
              const credential = await host.integration?.connection?.resolve(connection);
              if (credential?.type === "key") target.apiKey = credential.key;
              else target.skip = "Model metadata unavailable for this authentication method";
            }
            target.apiKey = resolveProviderSecret(target.apiKey);
            if (target.apiKey) secrets.add(target.apiKey);
          } catch {
            target.skip = "Could not resolve provider authentication";
          }
          return target;
        }),
    );

    const secretList = [...secrets];
    const results = new Map<string, CachedProviderMeta["result"]>();
    const matchingInventory = new Map<string, InventoryEntry>();
    const missingConfigured = new Map<string, Set<string>>();
    let metadataChanged = false;
    let inventoryChanged = false;
    let historyChanged = false;
    let cursor = 0;

    await Promise.all(
      Array.from({ length: Math.min(CONCURRENCY, targets.length) }, async () => {
        while (cursor < targets.length) {
          signal.throwIfAborted();
          const target = targets[cursor++];
          const id = target.provider.id as string;
          const previous = metadataCache.get(id);
          if (target.skip) {
            results.set(id, { status: target.skip });
            continue;
          }
          const source = sourceOf(target.baseURL!, target.provider.package, target.provider.integrationID ?? id);
          const fp = requestFingerprint(source, target.apiKey, target.headers);
          const entry = inventory.get(id);
          if (entry?.fingerprint === fp) matchingInventory.set(id, entry);
          let history = previous?.fingerprint === fp ? previous.history : undefined;
          if (history?.missing.size) missingConfigured.set(id, history.missing);
          if (!input.refresh && previous?.fingerprint === fp && Date.now() - previous.time < METADATA_CACHE_TTL) {
            results.set(id, previous.result);
            continue;
          }
          if (input.catalogOnly) {
            results.set(id, { status: "API metadata not loaded yet" });
            continue;
          }
          let result: CachedProviderMeta["result"];
          try {
            const raw = await fetchMetadata({ baseURL: target.baseURL!, headers: target.headers, apiKey: target.apiKey }, signal);
            signal.throwIfAborted();
            if (metadataCache.get(id) !== previous || inventory.get(id) !== entry) continue;
            const listed = new Set(raw.models.map(model => model.id));
            const complete = raw.complete === true && listed.size > 0;
            if (entry?.fingerprint === fp) {
              // A metadata refresh can also retire or restore previously discovered
              // routes, but must never register a new, unenriched model.
              const known = entry.models.concat(entry.missing ?? []);
              const active = known.filter(model => listed.has(model.upstreamID ?? model.id));
              const next = reconcileInventory(entry, active, complete);
              if (next.models.length !== entry.models.length || next.models.some((model, i) => model !== entry.models[i])) {
                const updated = { ...entry, ...next };
                inventory.set(id, updated);
                matchingInventory.set(id, updated);
                inventoryChanged = true;
              }
            }
            // Explicit configuration isn't evidence that an endpoint ever listed
            // the model. Remember only hashes of previously confirmed upstream IDs.
            const seen = new Set<string>();
            const missing = new Set<string>();
            for (const model of modelsByProvider.get(id) ?? []) {
              if (injected.get(id)?.has(model.id)) continue;
              const upstream = model.modelID ?? model.id;
              const key = fingerprint(upstream);
              if (listed.has(upstream)) seen.add(key);
              else if (history?.seen.has(key)) {
                seen.add(key);
                if (complete || history.missing.has(key)) missing.add(key);
              }
            }
            if (seen.size || history) {
              history = { seen, missing };
              if (missing.size) missingConfigured.set(id, missing);
              else missingConfigured.delete(id);
              historyChanged = true;
            }
            const limits = sanitize(
              Object.fromEntries(
                Object.entries(raw.extra).filter(([key]) => /quota|rate.?limit|allowance|remaining|reset|budget|credit|^limits$/.test(key)),
              ),
              secretList,
            ) as Record<string, unknown>;
            limits.responseLimits = sanitize(raw.headers, secretList);
            result = {
              status: "Provider API loaded",
              updatedAt: new Date().toISOString(),
              models: new Map(raw.models.map((m) => [m.id, sanitize(m, secretList)])),
              metadata: sanitize(raw.extra, secretList),
              limits,
            };
          } catch (error) {
            signal.throwIfAborted();
            if (metadataCache.get(id) !== previous || inventory.get(id) !== entry) continue;
            const message = error instanceof Error ? error.message : "";
            const status = /^HTTP \d+$|^Model response exceeds 8 MiB$|^Unrecognized model response$/.test(message)
              ? message
              : "Metadata unavailable (timeout, network or invalid response)";
            // Preserve previously cached models/pricing/limits during transient network errors.
            if (previous?.fingerprint === fp && previous.result.models) {
              result = { ...previous.result, status: `Using cached metadata (${status})` };
            } else {
              result = { status };
            }
          }
          if (result.models && result.models !== previous?.result.models) {
            remoteSources.set(id, source);
            metadataChanged = true;
          }
          metadataCache.set(id, { fingerprint: fp, time: Date.now(), result, history });
          results.set(id, result);
        }
      }),
    );

    for (const id of metadataCache.keys()) {
      if (!targets.some((t) => t.provider.id === id)) metadataCache.delete(id);
    }

    if (metadataChanged) invalidateCatalogCache();
    if (metadataChanged && !inventoryChanged && !historyChanged && host.model?.reload && observed) {
      await withSelfReload(() => host.model!.reload!());
    }
    if (inventoryChanged || historyChanged) {
      saveInventoryCache();
      invalidateCatalogCache();
      await reloadHost(signal);
    }
    if (inventoryChanged) {
      invalidateProvidersCache();
      await reloadHost(signal);
    }

    const providerByID = new Map(providers.map((p: any) => [p.id as string, p]));
    const registry = cachedRegistryLinks();
    // Per-row endpoint info is resolved lazily by the inspector (endpointResolve);
    // shipping it for every row cost ~110B × N on every catalog fetch.
    const catalogModels: RawModelLike[] = [...((inventoryChanged || metadataChanged && observed) && host.model ? (await host.model.list()).data : models)];
    const withdrawn = new Set<string>();
    for (const [providerID, entry] of matchingInventory) {
      if (!entry.missing?.length || entry !== inventory.get(providerID)) continue;
      const hostIDs = new Set(catalogModels.filter(m => m.providerID === providerID && m.enabled !== false).map(m => m.id));
      for (const model of entry.missing) {
        const ref = JSON.stringify([providerID, model.id]);
        withdrawn.add(ref);
        if (!hostIDs.has(model.id)) catalogModels.push({ ...model, providerID, modelID: model.upstreamID });
      }
    }
    const withdrawnRefs = new Set<string>();
    for (const [providerID, entry] of matchingInventory) {
      for (const model of entry.missing ?? []) withdrawnRefs.add(JSON.stringify([providerID, model.id]));
    }
    for (const [providerID, missing] of missingConfigured) {
      for (const model of catalogModels) {
        if (model.providerID === providerID && missing.has(fingerprint(model.modelID ?? model.id))) {
          withdrawnRefs.add(JSON.stringify([providerID, model.id]));
        }
      }
    }
    const rows = catalogModels
      .filter((m: RawModelLike) => m.enabled !== false || withdrawnRefs.has(JSON.stringify([m.providerID, m.id])))
      .map((model: RawModelLike) => {
        const byID = results.get(model.providerID)?.models;
        const remote = byID?.get(model.modelID ?? model.id) ?? byID?.get(model.id);
        const linked = registry?.get(`${model.providerID}/${model.id}`);
        const metadata = linked && !remote?.canonical_model_id ? { id: model.id, ...remote, canonical_model_id: linked } : remote;
        const ref = JSON.stringify([model.providerID, model.id]);
        const row = normalizeModel(
          model,
          (providerByID.get(model.providerID) ?? {}) as { name?: string },
          metadata,
          secretList,
          { skipSelectionKey: input.compact, configured: configuredLimits.get(ref) },
        );
        const tier = tierBudget(model.modelID ?? model.id, model.providerID, providerByID.get(model.providerID)?.settings?.baseURL);
        const enriched = {
          ...row,
          price: registryPrices.has(ref) && row.price.source === "OpenCode catalog/config" ? { ...row.price, source: "models.dev (estimate)" } : row.price,
          limit: registryLimits.has(ref) && !tier && !readLimits(remote).context ? { ...row.limit, contextSource: "models.dev" } : row.limit,
        };
        const limited = applyCatalogLimits(enriched, cachedLimitOverrides, tier);
        return withdrawn.has(ref) ||
          missingConfigured.get(model.providerID)?.has(fingerprint(model.modelID ?? model.id))
          ? { ...limited, missingFromProvider: true } : limited;
      });

    let usage: unknown = null;
    try {
      usage = sanitize((await host.experimental?.usage?.limits?.())?.data, secretList) ?? null;
    } catch {
      usage = null;
    }

    const providerRows = targets.map(({ provider }) => {
      const result = results.get(provider.id);
      return sanitize(
        {
          id: provider.id,
          name: provider.name ?? provider.id,
          status: result?.status,
          updatedAt: result?.updatedAt ?? null,
          limits: result?.limits ?? null,
          metadata: result?.metadata ?? null,
        },
        secretList,
      );
    });
    const updatedAt = new Date().toISOString();
    if (input.compact) {
      return {
        compact: 1,
        ...compactCatalogModels(rows),
        providers: providerRows,
        updatedAt,
        usage,
      };
    }

    return {
      models: rows,
      providers: providerRows,
      updatedAt,
      usage,
    };
  }

  function getCatalog(
    input: { readonly refresh?: boolean; readonly catalogOnly?: boolean; readonly compact?: boolean } = {},
    callerSignal?: AbortSignal,
  ): Promise<CatalogResponse | CompactCatalogResponse> {
    if (input.catalogOnly) {
      if (!input.refresh) {
        const cacheKey = input.compact ? "compact" : "full";
        const cached = catalogCache.get(cacheKey);
        if (cached && Date.now() - cached.time < CATALOG_CACHE_TTL) return Promise.resolve(cached.result);
        const revision = catalogRevision;
        return buildCatalog(input, callerSignal).then((result) => {
          if (revision === catalogRevision) catalogCache.set(cacheKey, { time: Date.now(), result });
          return result;
        });
      }
      return buildCatalog(input, callerSignal);
    }
    const run = () => buildCatalog(input, callerSignal);
    const result = catalogQueue.then(run, run);
    catalogQueue = result.catch(() => {});
    return result;
  }

  function configChanged(): void {
    invalidateCatalogCache();
    invalidateProvidersCache();
    void track(loadConfiguredLimits().then(() => reloadHost(lifetime.signal))).catch(() => {});
    const recheck = () => {
      if (lifetime.signal.aborted) return;
      if (needsOwnershipProbe()) ownershipStale = true;
      scheduleReconcile({ pending: pending.size > 0, verify: inventory.size > 0, ownership: true });
    };
    recheck();
    if (followUp) clearTimeout(followUp);
    followUp = setTimeout(() => {
      followUp = undefined;
      recheck();
    }, CONFIG_SETTLE);
  }

  function watchConnections(): void {
    const subscribe = host.event?.subscribe;
    if (!subscribe) return;
    void (async () => {
      try {
        for await (const event of subscribe.call(host.event, { signal: lifetime.signal })) {
          if (lifetime.signal.aborted) break;
          if (event.type === "credential.updated" || event.type === "credential.switched") {
            invalidateCatalogCache();
            invalidateProvidersCache();
            scheduleReconcile({ verify: true });
          }
          if (event.type === "config.updated") {
            configChanged();
          }
        }
      } catch {
        // stream unavailable
      }
    })();
  }

  return {
    loadConfiguredLimits,
    transformProviders,
    transformIntegrations,
    transformModels,
    refresh,
    addProvider,
    removeProvider,
    testProvider,
    addProviderKey,
    selectProviderKey,
    removeProviderKey,
    importProviderKeys,
    testAllProviderKeys,
    rotateProviderKey,
    setProviderKeyPolicy,
    bridgeHealth,
    listManagedProviders,
    getCatalog,
    syncSettingsCache,
    setModelEndpoint,
    resolveModelEndpoint,
    syncModelEndpoints: (overrides: Record<string, ModelEndpointMode>) => { cachedModelEndpoints = overrides; },
    reloadHost: () => reloadHost(lifetime.signal),
    start() {
      void store.getSettings().then(syncSettingsCache);
      watchConnections();
      const before = cachedModelRegistry();
      void track(getLookup(lifetime.signal).then(async () => {
        if (!lifetime.signal.aborted && cachedModelRegistry() !== before && host.model?.reload) {
          await withSelfReload(() => host.model!.reload!());
          notifyEvent("catalogUpdated", { updatedAt: new Date().toISOString() });
        }
      })).catch(() => {});
      scheduleReconcile({ discover: true });
    },
    async dispose() {
      if (!lifetime.signal.aborted) lifetime.abort();
      if (timer) clearTimeout(timer);
      timer = undefined;
      if (followUp) clearTimeout(followUp);
      followUp = undefined;
      metadataCache.clear();
      let bound: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        Promise.allSettled([queue, catalogQueue, ...background]),
        new Promise<void>((resolve) => {
          bound = setTimeout(resolve, DISPOSE_TIMEOUT);
        }),
      ]);
      if (bound) clearTimeout(bound);
    },
  };
}
