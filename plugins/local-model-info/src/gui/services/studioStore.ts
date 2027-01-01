import { createMemo, createRoot, createSignal } from "solid-js";
import { createStore, reconcile } from "solid-js/store";
import type { Context, MountedSession, ServerRef } from "@opencode/plugin/gui";
import {
  DEFAULT_BENCHMARK,
  applyTaskScoring,
  buildAAIndex,
  computeParetoFrontier,
  filterModels,
  indexBenchmarkRows,
  matchAnalysis,
  modelRef,
  rankModels,
} from "../../shared/explorer.js";
import { StudioRpc } from "../../shared/rpc.js";
import type { ModelEndpointInfo, ModelEndpointMode } from "../../shared/endpoints.js";
import type {
  AAResponse,
  BridgeHealthResponse,
  CatalogModel,
  CatalogResponse,
  CcfpResult,
  CheckProgress,
  ConfigScope,
  EnrichedModel,
  ExplorerFilters,
  ManagedProviderInfo,
  ProviderApiMode,
  ProviderEndpointResult,
  ProviderKeyResult,
  ProviderKeyRotationMode,
  ProviderRefreshResult,
  ProviderRemoveResult,
  ProviderSaveResult,
  ProviderTestResult,
  ProvidersListResponse,
  SettingsUpdatePatch,
  StudioSettings,
  StyleClassificationResult,
  StyleTemplate,
  VerificationMethod,
  VerificationOptions,
  VerificationProvenance,
  VerificationRecord,
  WorkloadConfig,
} from "../../shared/types.js";
import { STYLE_VECTOR_DIM } from "../../shared/style-classifier.js";
import { SEED_STYLE_TEMPLATES } from "../../shared/style-seed-bank.js";
import { runCcfpCheck } from "./ccfpDetector.js";
import { isConfirmedFreeModel, verificationBudget } from "../../shared/verification.js";
import { runAudit } from './verificationAudit.js';
import { checkFailureMessage, extractFailureReason, runVerificationCheck } from "./detector.js";
import { runStyleCheck } from "./styleDetector.js";
import { createQuickTests } from "./quickTests.js";
import { parseLeaderboard, validateLeaderboard, type Leaderboard } from "./leaderboards.js";

const LEGACY_VERIFY_DB_KEY = "local-model-info:verification-db:v1";
// Passive reopening reuses the last successful catalog/analysis for this long;
// fixed from that success (never sliding), then the next passive load refetches.
const CATALOG_FRESH_MS = 300_000;

// Both the full Hermes response and the decoded OpenCode columns arrive here.
// Validate before publishing: Solid can render synchronously on setCatalog().
function checkedCatalog(value: CatalogResponse): CatalogResponse {
  if (!Array.isArray(value?.models)) throw new Error("Missing catalog rows");
  const models = value.models.map((row) => {
    if (typeof row?.id !== "string" || !row.id || typeof row.providerID !== "string" || !row.providerID) {
      throw new Error("Invalid catalog identity");
    }
    if (!row.price || typeof row.price !== "object" || !row.limit || typeof row.limit !== "object") {
      throw new Error("Missing catalog metadata");
    }
    if (typeof row.name === "string" && typeof row.provider === "string" && Array.isArray(row.variants)) return row;
    return {
      ...row,
      name: typeof row.name === "string" ? row.name : row.id,
      provider: typeof row.provider === "string" ? row.provider : row.providerID,
      variants: Array.isArray(row.variants) ? row.variants : [],
    };
  });
  const providers = Array.isArray(value.providers) ? value.providers.filter(p => typeof p?.id === "string") : [];
  return { ...value, models, providers };
}

export function formatCount(value: number | null | undefined): string {
  return value == null ? "—" : Number(value).toLocaleString();
}

export function formatPrice(value: number | null | undefined, currency?: string | null): string {
  if (value == null) return "—";
  if (value === 0) return "$0";
  const prefix = typeof currency === "string" && currency !== "USD" ? `${currency} ` : "$";
  return `${prefix}${Number(value).toLocaleString(undefined, { maximumFractionDigits: 4 })}`;
}

export function formatRelativeTime(ts: number | undefined | null): string {
  if (!ts || !Number.isFinite(ts)) return "Never";
  const diff = Date.now() - ts;
  if (diff < 60_000) return "just now";
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)}m ago`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)}h ago`;
  return `${Math.floor(diff / 86_400_000)}d ago`;
}

export interface StudioClientState extends ReturnType<typeof createQuickTests> {
  readonly visibleModels: () => CatalogModel[];
  readonly selectableModels: () => EnrichedModel[];
  readonly showHiddenModels: () => boolean;
  readonly setShowHiddenModels: (value: boolean) => void;
  readonly hiddenModelCount: () => number;
  readonly externalIndexes: () => Leaderboard["indexes"];
  readonly benchmarkStatus: () => string;
  readonly importBenchmarks: (file: File) => Promise<void>;
  readonly clearBenchmarks: () => Promise<void>;
  readonly catalog: () => CatalogResponse | null;
  readonly endpointRevision: () => number;
  readonly catalogLoading: () => boolean;
  readonly catalogStatus: () => string;
  readonly catalogError: () => string;
  readonly analysis: () => AAResponse | null;
  readonly analysisLoading: () => boolean;
  readonly analysisStatus: () => string;
  readonly providersData: () => ProvidersListResponse | null;
  readonly providersLoading: () => boolean;
  readonly bridgeHealth: () => BridgeHealthResponse | null;
  readonly bridgeHealthLoading: () => boolean;
  readonly settings: () => StudioSettings;
  readonly verifications: Readonly<Record<string, VerificationRecord>>;
  readonly styleBank: () => StyleTemplate[];
  readonly activeChecks: Readonly<Record<string, CheckProgress>>;
  readonly favorites: () => string[];
  readonly recentModels: () => string[];
  readonly compared: () => string[];
  readonly filters: () => ExplorerFilters;
  readonly workload: () => WorkloadConfig;
  readonly aaIndex: () => ReturnType<typeof buildAAIndex> | null;
  readonly enrichedModels: () => EnrichedModel[];
  readonly rankedModels: () => EnrichedModel[];
  readonly filteredModels: () => EnrichedModel[];
  loadCatalog: (refresh?: boolean, catalogOnly?: boolean, force?: boolean) => Promise<void>;
  loadAnalysis: (refresh?: boolean) => Promise<void>;
  loadProviders: (refresh?: boolean) => Promise<void>;
  loadBridgeHealth: () => Promise<void>;
  loadVerifications: () => Promise<void>;
  loadStyleBank: () => Promise<void>;
  loadSettings: () => Promise<void>;
  updateSettings: (patch: SettingsUpdatePatch) => Promise<StudioSettings>;
  connectAnalysis: (key: string) => Promise<{ readonly connected: boolean; readonly status?: string }>;
  toggleFavorite: (ref: string) => void;
  recordRecentModel: (ref: string) => void;
  getModelEffort: (ref: string) => string | undefined;
  setModelEffort: (ref: string, effort: string | undefined) => void;
  toggleCompare: (ref: string) => { readonly ok: boolean; readonly reason?: string };
  clearCompare: () => void;
  setFilters: (next: ExplorerFilters | ((prev: ExplorerFilters) => ExplorerFilters)) => void;
  resetFilters: () => void;
  setWorkload: (next: WorkloadConfig | ((prev: WorkloadConfig) => WorkloadConfig)) => void;
  readonly supportsAudits:boolean;
  cancelAudit:(ref:string)=>void;
  publicEvidence:(input:{host?:string;free?:boolean})=>Promise<{status:string;items:{title:string;detail:string;url:string}[]}>;
  verifyModel: (
    model: Pick<CatalogModel, "providerID" | "id" | "name" | "price" | "metadata"> & { readonly variant?: string },
     source: "manual" | "pill",
    method?: VerificationMethod,
    options?:VerificationOptions,
  ) => Promise<VerificationRecord | null>;
  enrollStyleReference: (
    model: Pick<CatalogModel, "providerID" | "id" | "name" | "price" | "metadata"> & { readonly variant?: string },
    existingStyle?: StyleClassificationResult,
  ) => Promise<StyleTemplate | null>;
  removeStyleReference: (id: string) => Promise<void>;
  clearVerifications: (ref?: string) => Promise<void>;
  testProvider: (input: { readonly providerID?: string; readonly baseURL: string; readonly apiKey?: string; readonly keyId?: string }) => Promise<ProviderTestResult>;
  addProviderKey: (input: { readonly providerID: string; readonly label: string; readonly apiKey: string; readonly activate?: boolean }) => Promise<ProviderKeyResult>;
  selectProviderKey: (input: { readonly providerID: string; readonly keyId: string }) => Promise<ProviderKeyResult>;
  removeProviderKey: (input: { readonly providerID: string; readonly keyId: string }) => Promise<ProviderKeyResult>;
  importProviderKeys: (input: { readonly providerID: string; readonly entries: ReadonlyArray<{ readonly label: string; readonly apiKey: string }>; readonly activateFirst?: boolean }) => Promise<ProviderKeyResult>;
  testAllProviderKeys: (input: { readonly providerID: string }) => Promise<ProviderKeyResult>;
  rotateProviderKey: (input: { readonly providerID: string; readonly reason?: "manual" | "rate_limited" | "billing_required" | "auth_failed"; readonly cooldownSeconds?: number }) => Promise<ProviderKeyResult>;
  setProviderKeyPolicy: (input: { readonly providerID: string; readonly rotation: ProviderKeyRotationMode }) => Promise<ProviderKeyResult>;
  saveProvider: (input: {
    readonly providerID: string;
    readonly baseURL: string;
    readonly name?: string;
    readonly apiKey?: string;
    readonly scope?: ConfigScope;
    readonly overwrite?: boolean;
    readonly discover?: boolean;
    readonly apiMode?: ProviderApiMode;
  }) => Promise<ProviderSaveResult>;
  setProviderEndpoint: (input: { readonly providerID: string; readonly apiMode: ProviderApiMode; readonly scope?: ConfigScope }) => Promise<ProviderEndpointResult>;
  removeProvider: (input: { readonly providerID: string; readonly scope?: ConfigScope }) => Promise<ProviderRemoveResult>;
  refreshProviders: (providerID?: string) => Promise<ProviderRefreshResult>;
  setModelEndpoint: (model: Pick<CatalogModel, "id" | "providerID">, mode: ModelEndpointMode) => Promise<void>;
  resolveEndpoint: (model: Pick<CatalogModel, "id" | "providerID">) => Promise<ModelEndpointInfo | null>;
  dispose: () => void;
}

const DEFAULT_SETTINGS: StudioSettings = {
  aaUsePro: false,
  universalReasoningEfforts: true,
  defaultProviderScope: "global",
  displayStyle: "slug",
  providerDiscoverOverrides: {},
  aaMatches: {},
};

export interface StudioSessionTarget {
  readonly key?: string;
  readonly server: ServerRef;
  readonly directory: string;
}

const instances = new Map<string, StudioClientState>();

export function getStudioStore(session: StudioSessionTarget): StudioClientState {
  const serverId = session.server.id ?? "";
  // Hermes profiles share one store across chats regardless of transient workspace hydration.
  const scopeKey = serverId.startsWith("hermes:") ? serverId : `${serverId}\0${session.directory}`;
  const existing = instances.get(scopeKey);
  if (existing) return existing;

  const sessionLike = {
    key: session.key ?? scopeKey,
    server: session.server,
    directory: session.directory,
  };

  return createRoot((disposeRoot) => {
  const client = sessionLike.server.client.rpc(StudioRpc) as any;
  const locationOpt = { location: { directory: sessionLike.directory } };
  const favKey = serverId.startsWith("hermes:")
    ? `local-model-info:favorites:${serverId}`
    : `local-model-info:favorites:${serverId}:${sessionLike.directory}`;
  const recentKey = `local-model-info:recent:${sessionLike.server.id ?? ""}`;
  const effortKey = `local-model-info:efforts:${sessionLike.server.id ?? ""}`;
  const hostPreferences = (sessionLike.server.client as unknown as {
    readonly studioPreferences?: { get(): Promise<{ favorites: string[] }>; set(input: { favorites: string[] }): Promise<unknown> };
  }).studioPreferences;

  let initialFavs: string[] = [];
  let initialRecent: string[] = [];
  let savedEfforts: Record<string, string> = {};
  try {
    const parsed = JSON.parse(localStorage.getItem(favKey) ?? "[]");
    if (Array.isArray(parsed)) initialFavs = parsed.filter((r): r is string => typeof r === "string").slice(0, 2000);
  } catch {
    initialFavs = [];
  }
  try {
    const parsed = JSON.parse(localStorage.getItem(recentKey) ?? "[]");
    if (Array.isArray(parsed)) initialRecent = parsed.filter((r): r is string => typeof r === "string").slice(0, 12);
  } catch {
    initialRecent = [];
  }
  try {
    const parsed = JSON.parse(localStorage.getItem(effortKey) ?? "{}");
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) savedEfforts = parsed;
  } catch {
    savedEfforts = {};
  }

  const [catalog, setCatalog] = createSignal<CatalogResponse | null>(null);
  const [endpointRevision, setEndpointRevision] = createSignal(0);
  const [catalogLoading, setCatalogLoading] = createSignal(false);
  const [catalogStatus, setCatalogStatus] = createSignal("Catalog ready");
  const [catalogError, setCatalogError] = createSignal("");
  const [analysis, setAnalysis] = createSignal<AAResponse | null>(null);
  const [analysisLoading, setAnalysisLoading] = createSignal(false);
  const [analysisStatus, setAnalysisStatus] = createSignal("AA not loaded");
  const [providersData, setProvidersData] = createSignal<ProvidersListResponse | null>(null);
  const [providersLoading, setProvidersLoading] = createSignal(false);
  const [bridgeHealth, setBridgeHealth] = createSignal<BridgeHealthResponse | null>(null);
  const [bridgeHealthLoading, setBridgeHealthLoading] = createSignal(false);
  const [settings, setSettings] = createSignal<StudioSettings>(DEFAULT_SETTINGS);
  const [verifications, setVerifications] = createStore<Record<string, VerificationRecord>>({});
  const [styleBank, setStyleBank] = createSignal<StyleTemplate[]>([...SEED_STYLE_TEMPLATES]);
  const [activeChecks, setActiveChecks] = createStore<Record<string, CheckProgress>>({});
  const [favorites, setFavorites] = createSignal<string[]>(initialFavs);
  const [recentModels, setRecentModels] = createSignal<string[]>(initialRecent);
  let favoritesEdited = false;
  let favoritesQueue: Promise<unknown> = Promise.resolve();
  if (hostPreferences) {
    void hostPreferences.get().then(value => {
      if (!favoritesEdited && Array.isArray(value.favorites)) setFavorites(value.favorites.filter(ref => typeof ref === "string").slice(0, 2000));
    }).catch(() => {});
  }
  const [compared, setCompared] = createSignal<string[]>([]);
  const [filters, setFilters] = createSignal<ExplorerFilters>({
    currency: "USD",
    benchmark: DEFAULT_BENCHMARK,
    sort: "name",
  });
  const [workload, setWorkload] = createSignal<WorkloadConfig>({ input: 1000, output: 500, tasks: 1 });

  let catalogController: AbortController | undefined;
  let catalogSeq = 0;
  let catalogLoadedAt = 0;
  let aaController: AbortController | undefined;
  let aaSeq = 0;
  let analysisLoadedAt = 0;
  let settingsUpdatesInFlight = 0;
  let settingsLoadSeq = 0;
  let settingsMutationSeq = 0;
  let migratedLegacyDb = false;
  const verificationLifetime = new AbortController();
  const quickTests = createQuickTests(client, sessionLike.directory, verificationLifetime.signal);
  const [showHiddenModels, setShowHiddenModels] = createSignal(false);
  const hiddenRefs = createMemo(() => new Set(settings().hiddenModelRefs ?? []));
  const hiddenProviders = createMemo(() => new Set(settings().hiddenProviderIDs ?? []));
  const hidden = (model: CatalogModel) => model.missingFromProvider || hiddenRefs().has(modelRef(model));
  const providerModels = createMemo(() => (catalog()?.models ?? []).filter(m => !hiddenProviders().has(m.providerID)));
  const activeModels = createMemo(() => providerModels().filter(m => !hidden(m)));
  const hiddenModelCount = () => providerModels().length - activeModels().length;
  const visibleModels = createMemo(() => showHiddenModels() ? providerModels() : activeModels());

  const benchmarkKey = `local-model-info:benchmark:v1:${scopeKey}`;
  const [leaderboard, setLeaderboard] = createSignal<Leaderboard | null>(null);
  const [benchmarkNote, setBenchmarkNote] = createSignal("");
  try {
    const raw = localStorage.getItem(benchmarkKey);
    if (raw && raw.length <= 4_000_000) setLeaderboard(validateLeaderboard(JSON.parse(raw)));
  } catch { /* A missing or damaged local cache must not block the catalog. */ }
  const externalIndexes = () => leaderboard()?.indexes ?? [];
  const externalMatch = createMemo(() => leaderboard() ? indexBenchmarkRows(leaderboard()!.rows) : null);
  async function importBenchmarks(file: File) {
    const board = await parseLeaderboard(file);
    try {
      localStorage.setItem(benchmarkKey, JSON.stringify(board));
      setBenchmarkNote("");
    } catch { setBenchmarkNote("Not saved on this device."); }
    setLeaderboard(board);
    setFilters(prev => ({ ...prev, benchmark: board.indexes[0].key, version: undefined, matched: undefined,
      taskPreset: undefined, sort: "score", sortDirection: "desc", scoreOrder: "high" }));
  }
  async function clearBenchmarks() {
    try { localStorage.removeItem(benchmarkKey); } catch {
      if (!benchmarkNote()) throw new Error("Could not remove stored scores");
    }
    setLeaderboard(null);
    setBenchmarkNote("");
    if (filters().benchmark?.startsWith("external:")) {
      setFilters(prev => ({ ...prev, benchmark: DEFAULT_BENCHMARK, matched: undefined, sort: "name", sortDirection: "asc" }));
    }
  }

  function verificationSignal(): AbortSignal {
    const signal = (sessionLike.server.client as unknown as { readonly studioSignal?: AbortSignal }).studioSignal;
    return signal ? AbortSignal.any([signal, verificationLifetime.signal]) : verificationLifetime.signal;
  }

  const aaIndex = createMemo(() => {
    const records = analysis()?.models;
    return records?.length ? buildAAIndex(records) : null;
  });

  const enrichedModels = createMemo<EnrichedModel[]>(() => {
    const models = visibleModels();
    const records = analysis()?.models ?? [];
    const idx = aaIndex();
    const manual = settings().aaMatches ?? {};
    if (!models.length) return [];
    const lookup = externalMatch();
    if (!idx && !lookup) return models;
    return models.map((row) => {
      const externalBenchmark = lookup?.(row);
      const model = externalBenchmark ? { ...row, externalBenchmark } : row;
      if (!idx) return model;
      const savedId = manual[modelRef(model)];
      if (savedId) {
        // Manual corrections resolve only a unique current AA record; stale/ambiguous IDs stay unmatched.
        const exact = idx.byId.get(savedId) ?? [];
        return exact.length === 1
          ? { ...model, analysis: exact[0], matchMethod: "Manual correction", matchConfidence: 1 }
          : model;
      }
      const match = matchAnalysis(model, records, idx);
      return match
        ? { ...model, analysis: match.record, matchMethod: match.method, matchConfidence: match.confidence }
        : model;
    });
  });

  const benchmarkStatus = createMemo(() => {
    const board = leaderboard();
    if (!board) return "";
    const matched = enrichedModels().filter(m => m.externalBenchmark).length;
    return `${board.label}: ${board.rows.length.toLocaleString()} models · ${matched.toLocaleString()} matching routes. ${benchmarkNote()}`.trim();
  });

  // Only these filter fields affect ranking/scoring. Reading filters()
  // directly in rankedModels made every keystroke/toggle re-run
  // rankModels + task scoring + Pareto over the full catalog; this memo
  // only notifies when a scoring input actually changes.
  const scoringInputs = createMemo(
    () => {
      const f = filters();
      return {
        currency: f.currency || "USD",
        benchmark: f.benchmark || DEFAULT_BENCHMARK,
        scoreOrder: f.scoreOrder || "high",
        taskPreset: f.taskPreset,
        workload: workload(),
      };
    },
    undefined,
    {
      equals: (a, b) =>
        a.currency === b.currency &&
        a.benchmark === b.benchmark &&
        a.scoreOrder === b.scoreOrder &&
        a.taskPreset === b.taskPreset &&
        a.workload === b.workload,
    },
  );

  const rankedModels = createMemo<EnrichedModel[]>(() => {
    const inputs = scoringInputs();
    const wl = { ...inputs.workload, currency: inputs.currency };
    const ranked = rankModels(enrichedModels(), inputs.benchmark, inputs.scoreOrder);
    const scored = applyTaskScoring(ranked, inputs.taskPreset, wl);
    return computeParetoFrontier(scored, wl, inputs.benchmark);
  });

  const filteredModels = createMemo<EnrichedModel[]>(() => {
    const f = filters();
    return filterModels(
      rankedModels(),
      { ...f, compared: compared() },
      favorites(),
      workload(),
      verifications,
    );
  });
  const selectableModels = createMemo(() => showHiddenModels() ? rankedModels().filter(m => !hidden(m)) : rankedModels());

  async function migrateLegacyVerificationsIfNeeded() {
    if (migratedLegacyDb) return;
    migratedLegacyDb = true;
    try {
      const raw = localStorage.getItem(LEGACY_VERIFY_DB_KEY);
      if (!raw) return;
      const parsed = JSON.parse(raw) as Record<string, any>;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
      const toImport: Record<string, Partial<VerificationRecord>> = {};
      for (const [ref, entry] of Object.entries(parsed)) {
        if (!entry || typeof entry !== "object") continue;
        try {
          const [providerID, modelID] = JSON.parse(ref) as [string, string];
          if (!providerID || !modelID) continue;
          toImport[ref] = {
            ref,
            providerID,
            modelID,
            label: typeof entry.label === "string" ? entry.label : null,
            probability: typeof entry.probability === "number" ? entry.probability : null,
            decision: typeof entry.decision === "string" ? entry.decision : null,
            matches: entry.label
              ? [{ label: entry.label, model: entry.label, probability: entry.probability ?? null }]
              : [],
            free: entry.free === true,
            source: "auto",
            attempts: entry.attempts ?? 1,
            checkedAt: entry.checkedAt ?? Date.now(),
            ...(entry.errorStage ? { errorStage: entry.errorStage } : {}),
            ...(entry.lastErrorStage ? { lastErrorStage: entry.lastErrorStage } : {}),
          };
        } catch {
          // skip malformed legacy ref
        }
      }
      if (Object.keys(toImport).length > 0) {
        await client.verificationImport({ records: toImport }, locationOpt).catch(() => {});
      }
    } catch {
      // ignore migration errors
    }
  }

  let verificationRevision=0;
  async function loadVerifications() {
    const revision=++verificationRevision;
    await migrateLegacyVerificationsIfNeeded();
    try {
      const res = await client.verificationList({}, locationOpt);
      if (revision!==verificationRevision) return;
      if (res?.records && typeof res.records === "object" && !Array.isArray(res.records)) {
        const valid = Object.entries<VerificationRecord>(res.records).filter(([, record]) =>
          record && typeof record === "object" && !Array.isArray(record));
        // Older embeds blamed the provider when Dubias failed to prepare its first challenge.
        // Correct only the view; leave the saved audit and previous attempts intact.
        const display = Object.fromEntries(valid.map(([ref,record]) => {
          if (record.decision === 'failed' && record.errorStage === 'model' && record.audit?.requests === 0 &&
              ['both','deep','dubias','resume'].includes(record.audit.mode) && !record.evidence?.valid) {
            return [ref,{...record,errorStage:'preparation',errorMessage:checkFailureMessage({},'preparation')}];
          }
          return [ref,record];
        }));
        setVerifications(reconcile(display));
      }
    } catch {
      // ignore
    }
  }

  async function recheckRoutes(providerID?:string) {
    if (!supportsAudits) return;
    const rows=Object.values(verifications).filter(r=>r.provenance?.host==='opencode' && (!providerID || providerID===r.providerID));
    if (!rows.length) return;
    for (const row of rows) setVerifications(row.ref,'routeStale',true);
    await loadVerifications();
  }

  async function loadStyleBank() {
    try {
      const res = await client.styleBankList?.({}, locationOpt);
      if (Array.isArray(res?.templates)) {
        setStyleBank(res.templates as StyleTemplate[]);
      }
    } catch {
      // keep pre-seeded templates if RPC unavailable
    }
  }

  async function loadSettings(force = false) {
    const loadSeq = ++settingsLoadSeq;
    const mutationAtStart = settingsMutationSeq;
    try {
      // A signaled call bypasses the Hermes host's read-only dedupe, which could
      // otherwise resolve a settingsUpdated event with a pre-change snapshot.
      const res = await client.settingsGet({}, force ? { ...locationOpt, signal: new AbortController().signal } : locationOpt);
      if (res && typeof res === "object") {
        // Discard responses superseded by a newer load or overtaken by a successful
        // local update while in flight; retained settings stay the newest known.
        if (loadSeq !== settingsLoadSeq || mutationAtStart !== settingsMutationSeq) return;
        const loaded = res as StudioSettings;
        setSettings({ ...DEFAULT_SETTINGS, ...loaded, aaMatches: loaded.aaMatches ?? {} });
      }
    } catch {
      // ignore; current settings (including newer successful updates) are retained
    }
  }

  async function updateSettings(patch: SettingsUpdatePatch): Promise<StudioSettings> {
    const prev = settings();
    settingsUpdatesInFlight++;
    let res: StudioSettings;
    try {
      // Never send an untrusted aaMatches map; single aaMatch entries merge server-side.
      const { aaMatches: _ignored, ...wirePatch } = patch as SettingsUpdatePatch & { aaMatches?: unknown };
      res = (await client.settingsUpdate(wirePatch, locationOpt)) as StudioSettings;
      if ((res as { ok?: unknown } | null)?.ok === false) {
        throw new Error((res as { message?: string }).message || "Settings update was rejected.");
      }
    } finally {
      settingsUpdatesInFlight--;
    }
    if (res) {
      settingsMutationSeq++;
      setSettings({ ...res, aaMatches: res.aaMatches ?? prev.aaMatches ?? {} });
    }
    if (patch.aaUsePro !== undefined && patch.aaUsePro !== prev.aaUsePro) {
      void loadAnalysis(false, true);
    }
    if (
      (patch.universalReasoningEfforts !== undefined && patch.universalReasoningEfforts !== prev.universalReasoningEfforts) ||
      (patch.displayStyle !== undefined && patch.displayStyle !== prev.displayStyle) ||
      (patch.providerDiscoverOverrides !== undefined &&
        JSON.stringify(patch.providerDiscoverOverrides) !== JSON.stringify(prev.providerDiscoverOverrides))
    ) {
      void loadCatalog(false, false, true);
    } else if (patch.limitOverride && JSON.stringify(res?.limitOverrides ?? {}) !== JSON.stringify(prev.limitOverrides ?? {})) {
      await loadCatalog(false, true, true);
    }
    return res ?? settings();
  }

  // Force bypasses the passive freshness window; events/mutations call it
  // directly so a stale cache never survives a known change.
  async function loadCatalog(refresh = false, catalogOnly = false, force = false) {
    if (!refresh && !force && catalogLoadedAt && Date.now() - catalogLoadedAt < CATALOG_FRESH_MS && catalog()) return;
    catalogController?.abort();
    catalogController = new AbortController();
    const signal = catalogController.signal;
    const seq = ++catalogSeq;
    setCatalogLoading(true);
    setCatalogError("");
    if (!catalog()) setCatalogStatus(refresh ? "Refreshing provider API metadata…" : "Loading provider catalog…");
    try {
      const result = await client.catalog({ refresh, ...(catalogOnly ? { catalogOnly: true } : {}) }, { ...locationOpt, signal });
      if (signal.aborted || seq !== catalogSeq) return;
      const updated = checkedCatalog(result);
      const available = new Set(updated.models.map(modelRef));
      catalogLoadedAt = catalogOnly ? 0 : Date.now();
      setCatalog(updated);
      setCompared((prev) => prev.filter((ref) => available.has(ref)));
      setCatalogStatus(
        `Updated ${new Date(updated.updatedAt).toLocaleTimeString()} · ${updated.models.length.toLocaleString()} models across ${updated.providers.length} providers`,
      );
    } catch {
      if (!signal.aborted && seq === catalogSeq) {
        catalogLoadedAt = 0;
        if (!catalog()) setCatalogStatus("");
        setCatalogError(catalog() ? "Refresh failed. Showing the last loaded catalog." : "Could not load the model catalog.");
      }
    } finally {
      if (seq === catalogSeq) setCatalogLoading(false);
    }
  }

  async function loadAnalysis(refresh = false, force = false) {
    if (!refresh && !force && analysisLoadedAt && Date.now() - analysisLoadedAt < CATALOG_FRESH_MS && analysis()) return;
    aaController?.abort();
    aaController = new AbortController();
    const signal = aaController.signal;
    const seq = ++aaSeq;
    setAnalysisLoading(true);
    setAnalysisStatus("Loading Artificial Analysis benchmarks…");
    try {
      const res = (await client.analysis(
        { refresh, pro: settings().aaUsePro },
        { ...locationOpt, signal },
      )) as AAResponse;
      if (signal.aborted || seq !== aaSeq) return;
      if (!res || typeof res.status !== "string" || !Array.isArray(res.models)) {
        analysisLoadedAt = 0;
        setAnalysisStatus("Artificial Analysis unavailable.");
        return;
      }
      analysisLoadedAt = res.status === "Loaded" || res.status === "Not connected" || (res.stale === true && res.models.length > 0)
        ? Date.now()
        : 0;
      setAnalysis(res);
      setAnalysisStatus(
        `${res.status} · ${res.models?.length ?? 0} AA configs${res.tier ? ` (${res.tier})` : ""}${res.stale ? " · stale cache" : ""}${res.quota?.remaining != null ? ` · ${res.quota.remaining} req left` : ""}`,
      );
    } catch {
      if (!signal.aborted && seq === aaSeq) {
        analysisLoadedAt = 0;
        setAnalysisStatus("Artificial Analysis unavailable.");
      }
    } finally {
      if (seq === aaSeq) setAnalysisLoading(false);
    }
  }

  async function loadProviders(refresh = false) {
    setProvidersLoading(true);
    try {
      const res = (await client.providersList(refresh ? { refresh: true } : {}, locationOpt)) as ProvidersListResponse;
      if (Array.isArray(res?.providers) && res.providers.every(p => typeof p?.id === "string")) setProvidersData(res);
    } catch {
      // ignore
    } finally {
      setProvidersLoading(false);
    }
  }

  async function loadBridgeHealth() {
    if (typeof client.bridgeHealth !== "function") return;
    setBridgeHealthLoading(true);
    try {
      const res = (await client.bridgeHealth({}, locationOpt)) as BridgeHealthResponse;
      if (res && Array.isArray(res.bridges)) setBridgeHealth(res);
    } catch {
      // ignore
    } finally {
      setBridgeHealthLoading(false);
    }
  }

  function recordRecentModel(ref: string) {
    if (!ref) return;
    setRecentModels((prev) => {
      const next = [ref, ...prev.filter((item) => item !== ref)].slice(0, 12);
      try { localStorage.setItem(recentKey, JSON.stringify(next)); } catch { /* ignore */ }
      return next;
    });
  }

  function getModelEffort(ref: string): string | undefined {
    const val = savedEfforts[ref];
    return typeof val === "string" && val ? val : undefined;
  }

  function setModelEffort(ref: string, effort: string | undefined) {
    if (!ref) return;
    if (effort) savedEfforts = { ...savedEfforts, [ref]: effort };
    else {
      const next = { ...savedEfforts };
      delete next[ref];
      savedEfforts = next;
    }
    try { localStorage.setItem(effortKey, JSON.stringify(savedEfforts)); } catch { /* ignore */ }
  }

  async function connectAnalysis(key: string) {
    const res = (await client.connectAnalysis({ key }, locationOpt)) as { connected: boolean; status?: string };
    if (res?.connected) void loadAnalysis(true);
    return res;
  }

  function toggleFavorite(ref: string) {
    favoritesEdited = true;
    setFavorites((prev) => {
      const next = prev.includes(ref) ? prev.filter((item) => item !== ref) : [...prev, ref];
      try {
        localStorage.setItem(favKey, JSON.stringify(next));
      } catch {
        // best-effort persistence
      }
      if (hostPreferences) favoritesQueue = favoritesQueue.catch(() => {}).then(() => hostPreferences.set({ favorites: next }));
      return next;
    });
    void favoritesQueue.catch(() => {});
  }

  function toggleCompare(ref: string): { ok: boolean; reason?: string } {
    const current = compared();
    if (current.includes(ref)) {
      setCompared(current.filter((item) => item !== ref));
      return { ok: true };
    }
    if (current.length >= 4) {
      return { ok: false, reason: "Comparison supports up to four models. Remove one first." };
    }
    setCompared([...current, ref]);
    return { ok: true };
  }

  function clearCompare() {
    setCompared([]);
  }

  function resetFilters() {
    setFilters((prev) => ({
      currency: prev.currency || "USD",
      benchmark: DEFAULT_BENCHMARK,
      sort: "name",
    }));
  }

  const runs = new Map<string,AbortController>();
  const approvals = new WeakMap<AbortSignal,{route:string;minutes:number;remaining:number}>();
  const supportsAudits = !(sessionLike.server.client as any).studioVerification && typeof client.verificationRoute==='function';
  async function verifyModel(
    model: Pick<CatalogModel, "providerID" | "id" | "name" | "price" | "metadata"> & { readonly variant?: string },
    source: "manual" | "pill",
    method: VerificationMethod = "dubias",
    options:VerificationOptions = {},
  ): Promise<VerificationRecord | null> {
    const signal = options.signal ? AbortSignal.any([options.signal,verificationLifetime.signal]) : verificationSignal();
    const ref = modelRef(model);
    if (catalog()?.models.some(m => m.missingFromProvider && modelRef(m) === ref)) return null;
    const cancelled = () => {
      if (!signal.aborted) return false;
      setActiveChecks(ref, undefined!);
      return true;
    };
    if (cancelled()) return null;
    if (supportsAudits) {
      if (runs.has(ref)) return null;
      const controller=new AbortController();
      const runSignal=AbortSignal.any([signal,controller.signal]);
      runs.set(ref,controller);
      const previous=verifications[ref];
      const {providerID,id,variant}=model;
      try {
        const route=method==='rescore' ? {ok:true,routeFingerprint:previous?.provenance?.routeFingerprint ?? previous?.provenance?.route,endpoint:previous?.audit?.endpoint,credentialLabel:previous?.audit?.credentialLabel}
          : await client.verificationRoute({providerID,modelID:id,variant},locationOpt);
        if (!route?.ok || !route.routeFingerprint) throw Error('Verification route unavailable. Check that the server and UI versions match.');
        if (options.expectedRoute && options.expectedRoute !== route.routeFingerprint) throw Error('Verification route changed. Monitoring stopped.');
        if (runSignal.aborted) return null;
        const budget=verificationBudget(method,options.contextChars,options.contextSteps);
        const price=model.price;
        const cost=price.input!=null && price.output!=null ? `Estimated ${price.currency ?? 'USD'} ${((budget.inputTokens*price.input+budget.outputTokens*price.output)/1e6).toFixed(4)} at catalog rates.` : 'Price unavailable.';
        const confirm=(sessionLike.server.client as any).confirmAudit;
        if (budget.requests && typeof confirm!=='function') throw Error('Verification confirmation is required before sending probes.');
        const monitor=options.monitorMinutes && method==='both' ? Math.max(15,Math.min(1440,options.monitorMinutes)) : 0;
        if (monitor && options.expectedRoute) {
          const approval=options.signal && approvals.get(options.signal);
          if (!approval || approval.route!==route.routeFingerprint || approval.minutes!==monitor || !approval.remaining || options.retainSamples) throw Error('Monitoring confirmation expired.');
          approval.remaining--;
        } else if (budget.requests) {
          const approved=await confirm({title:`Verify ${providerID}/${id}?`,confirm:monitor?'Start monitoring':'Run verification',description:
            `${monitor?`Three Standard runs at ${monitor}-minute intervals, up to 36 requests. Per run: `:''}${route.endpoint} · ${route.credentialLabel ?? 'host'} · ${variant || 'default effort'}. Up to ${budget.requests} request${budget.requests===1?'':'s'}, one at a time. Estimated input ${budget.inputTokens} tokens, output budget ${budget.outputTokens}. ${cost} Actual usage may vary. ${options.retainSamples || method==='resume'?'Keep numeric samples on the server.':''}`});
          if (approved!==true) return null;
          if (monitor && options.signal) approvals.set(options.signal,{route:route.routeFingerprint,minutes:monitor,remaining:2});
        }
        if (runSignal.aborted) return null;
        const result=await runAudit({...options,model,method,ref,source,client,route,previous,signal:runSignal,directory:sessionLike.directory,
          free:isConfirmedFreeModel(model),styleBank:styleBank(),onProgress:p=>setActiveChecks(ref,p)});
        if (runSignal.aborted) return null;
        const saved=await client.verificationSave({ref,entry:result},locationOpt);
        if (!saved?.ok || !saved.record) throw Error(saved?.message || 'Verification was not saved.');
        if (runSignal.aborted) return null;
        ++verificationRevision;
        setVerifications(ref,reconcile(saved.record));
        return saved.record;
      } catch (err) {
        if (runSignal.aborted) return null;
        throw err;
      } finally {runs.delete(ref);setActiveChecks(ref,undefined!);}
    }
    if (!['ccfp','dubias','style','both'].includes(method)) throw Error('This mode requires the OpenCode server plugin.');
    const beginVerification = (sessionLike.server.client as unknown as {
      studioVerification?: (model: { providerID: string; id: string; variant?: string }, signal: AbortSignal) => Promise<{
        provenance: VerificationProvenance; session: { directory: string; server: { client: any } };
      }>;
    }).studioVerification;
    const verification = await beginVerification?.(model, signal).catch(error => {
      if (signal.aborted) return undefined;
      throw error;
    });
    if (cancelled()) return null;
    const checkSession = verification ? { ...sessionLike, ...verification.session } : sessionLike;
    const checkClient = checkSession.server.client.rpc(StudioRpc) as any;
    const previous = verifications[ref];
    const prev = verification && previous?.provenance?.route !== verification.provenance.route ? undefined : previous;
    const free = isConfirmedFreeModel(model);
    let combinedRecord: VerificationRecord | undefined;
    const save = async (record: VerificationRecord) => {
      const entry = { ...record, ...(verification ? { provenance: verification.provenance } : {}) };
      const result = await checkClient.verificationSave({ ref, entry }, locationOpt);
      if (result?.ok === false) {
        await loadVerifications();
        throw new Error(result.message || "Verification evidence could not be saved.");
      }
      if (cancelled()) return null;
      setVerifications(ref, entry);
      return entry;
    };

    if (method === "ccfp" || method === "both") {
      let ccfpResult: CcfpResult;
      try {
        ccfpResult = await runCcfpCheck({
          session: checkSession,
          model,
          ref,
          source,
          signal,
          onProgress: (p) => { if (!signal.aborted) setActiveChecks(ref, { ...p, method }); },
          onClearProgress: () => {
            if (method === "ccfp") setActiveChecks(ref, undefined!);
          },
        });
      } catch (err: any) {
        if (cancelled()) return null;
        ccfpResult = {
          decision: "failed",
          datasetVersion: "2.7.0",
          datasetUpdated: "2026-12",
          claimedIdentity: null,
          declaredIdentity: null,
          estimatedCutoff: null,
          capabilityScore: null,
          capabilityPassed: 0,
          capabilityTotal: 4,
          knowledgePassed: 0,
          knowledgeTotal: 3,
          probesAnswered: 0,
          probesTotal: 8,
          reasons: [],
          checkedAt: Date.now(),
          errorMessage: extractFailureReason(err, err?.checkStage ?? "model"),
        };
      }
      if (cancelled()) return null;
      const baseRecord: VerificationRecord = prev
        ? { ...prev, ccfp: ccfpResult, checkedAt: Date.now() }
        : {
            ref,
            providerID: model.providerID,
            modelID: model.id,
            ...(model.variant ? { variant: model.variant } : {}),
            label: null,
            probability: null,
            decision: null,
            matches: [],
            mismatch: "unknown",
            free,
            source,
            attempts: 1,
            checkedAt: Date.now(),
            ccfp: ccfpResult,
          };
      if (method === "ccfp") {
        return save(baseRecord);
      }
      combinedRecord = baseRecord;
    }

    if (method === "style") {
      let styleResult: StyleClassificationResult | undefined;
      try {
        styleResult = await runStyleCheck({
          session: checkSession,
          model,
          ref,
          bank: styleBank(),
          source,
          signal,
          onProgress: (p) => { if (!signal.aborted) setActiveChecks(ref, { ...p, method }); },
          onClearProgress: () => setActiveChecks(ref, undefined!),
        });
      } catch (err: any) {
        if (cancelled()) return null;
        styleResult = {
          probeVersion: "style-v1",
          decision: "failed",
          topModel: null,
          topDisplayName: null,
          topSimilarity: null,
          topProbability: null,
          claimedSimilarity: null,
          claimedInBank: false,
          margin: null,
          probesAnswered: 0,
          probesTotal: 6,
          matches: [],
          signals: { jsonRawValid: false, jsonFenced: false, usesLatex: false, usesCodeFence: false, usesTypeHints: false },
          vector: [],
          checkedAt: Date.now(),
          errorMessage: extractFailureReason(err, err?.checkStage ?? "model"),
        };
      }
      if (cancelled()) return null;
      const baseRecord: VerificationRecord = prev
        ? { ...prev, style: styleResult, checkedAt: Date.now() }
        : {
            ref,
            providerID: model.providerID,
            modelID: model.id,
            ...(model.variant ? { variant: model.variant } : {}),
            label: null,
            probability: null,
            decision: null,
            matches: [],
            mismatch: "unknown",
            free,
            source,
            attempts: 1,
            checkedAt: Date.now(),
            style: styleResult,
          };
      return save(baseRecord);
    }

    if (cancelled()) return null;
    const latest = combinedRecord ?? (verification ? prev : verifications[ref] ?? prev);
    try {
      const record = await runVerificationCheck({
        session: checkSession,
        model,
        ref,
        free,
        source,
        signal,
        prevAttempts: latest?.attempts ?? 0,
        prevLabel: latest?.label ?? null,
        onProgress: (p) => { if (!signal.aborted) setActiveChecks(ref, { ...p, method }); },
        onClearProgress: () => setActiveChecks(ref, undefined!),
      });
      if (cancelled()) return null;
      const merged: VerificationRecord = {
        ...record,
        ...(latest?.ccfp ? { ccfp: latest.ccfp } : {}),
        ...(latest?.style ? { style: latest.style } : {}),
      };
      return save(merged);
    } catch (error: any) {
      if (cancelled()) return null;
      if (error?.alreadyRunning) return null;
      const stage = error?.checkStage ?? "model";
      const reason = extractFailureReason(error, stage);
      const attempts = (latest?.attempts ?? 0) + 1;
      const failedRecord: VerificationRecord = latest?.label
        ? { ...latest, attempts, lastErrorStage: stage, errorMessage: reason, checkedAt: latest.checkedAt }
        : {
            ref,
            providerID: model.providerID,
            modelID: model.id,
            ...(model.variant ? { variant: model.variant } : {}),
            label: null,
            probability: null,
            decision: "failed",
            matches: [],
            mismatch: "unknown",
            free,
            source,
            attempts,
            checkedAt: Date.now(),
            errorStage: stage,
            errorMessage: reason,
            ...(latest?.ccfp ? { ccfp: latest.ccfp } : {}),
            ...(latest?.style ? { style: latest.style } : {}),
          };
      const saved = await save(failedRecord);
      if (method !== "both") {
        throw Object.assign(new Error(checkFailureMessage(error, stage)), { cause: error });
      }
      return saved;
    }
  }

  async function enrollStyleReference(
    model: Pick<CatalogModel, "providerID" | "id" | "name" | "price" | "metadata"> & { readonly variant?: string },
    existingStyle?: StyleClassificationResult,
  ): Promise<StyleTemplate | null> {
    const signal = verificationSignal();
    if (signal.aborted) return null;
    let style = existingStyle;
    if (!style || style.vector.length !== STYLE_VECTOR_DIM || style.probesAnswered < 4) {
      const rec = await verifyModel(model, "manual", "style", {signal});
      if (signal.aborted || !rec) return null;
      style = rec.style;
    }
    if (!style || style.vector.length !== STYLE_VECTOR_DIM || style.probesAnswered < 4) {
      throw new Error(style?.errorMessage || "Not enough style probe responses to create a reference template.");
    }
    if (signal.aborted) return null;
    const res = await client.styleBankEnroll(
      {
        id: model.id,
        displayName: model.name || model.id,
        providerSource: model.providerID,
        vector: [...style.vector],
        signals: style.signals,
      },
      { ...locationOpt, signal },
    ).catch((error: unknown) => { if (!signal.aborted) throw error; });
    if (signal.aborted) return null;
    if (Array.isArray(res?.bank)) {
      setStyleBank(res.bank as StyleTemplate[]);
    }
    return (res?.template as StyleTemplate) ?? null;
  }

  async function removeStyleReference(id: string): Promise<void> {
    const res = await client.styleBankRemove({ id }, locationOpt).catch(() => null);
    if (Array.isArray(res?.bank)) setStyleBank(res.bank as StyleTemplate[]);
  }

  async function clearVerifications(ref?: string) {
    ++verificationRevision;
    if (ref) setVerifications(ref, undefined!);
    else {
      for (const key of Object.keys(verifications)) setVerifications(key, undefined!);
    }
    await client.verificationClear(ref ? { ref } : {}, locationOpt).catch(() => {});
  }

  async function testProvider(input: { readonly providerID?: string; readonly baseURL: string; readonly apiKey?: string; readonly keyId?: string }) {
    return (await client.providerTest(input, locationOpt)) as ProviderTestResult;
  }

  async function addProviderKey(input: { readonly providerID: string; readonly label: string; readonly apiKey: string; readonly activate?: boolean }) {
    const res = (await client.providerKeyAdd(input, locationOpt)) as ProviderKeyResult;
    if (res?.ok) {
      await Promise.all([loadProviders(),recheckRoutes(input.providerID)]);
    }
    return res;
  }

  async function selectProviderKey(input: { readonly providerID: string; readonly keyId: string }) {
    const res = (await client.providerKeySelect(input, locationOpt)) as ProviderKeyResult;
    if (res?.ok) {
      await Promise.all([loadProviders(),recheckRoutes(input.providerID)]);
    }
    return res;
  }

  async function removeProviderKey(input: { readonly providerID: string; readonly keyId: string }) {
    const res = (await client.providerKeyRemove(input, locationOpt)) as ProviderKeyResult;
    if (res?.ok) {
      await Promise.all([loadProviders(),recheckRoutes(input.providerID)]);
    }
    return res;
  }

  async function importProviderKeys(input: {
    readonly providerID: string;
    readonly entries: ReadonlyArray<{ readonly label: string; readonly apiKey: string }>;
    readonly activateFirst?: boolean;
  }) {
    const res = (await client.providerKeysImport(input, locationOpt)) as ProviderKeyResult;
    if (res?.ok) await Promise.all([loadProviders(),recheckRoutes(input.providerID)]);
    return res;
  }

  async function testAllProviderKeys(input: { readonly providerID: string }) {
    const res = (await client.providerKeysTestAll(input, locationOpt)) as ProviderKeyResult;
    if (res?.ok) await loadProviders();
    return res;
  }

  async function rotateProviderKey(input: {
    readonly providerID: string;
    readonly reason?: "manual" | "rate_limited" | "billing_required" | "auth_failed";
    readonly cooldownSeconds?: number;
  }) {
    const res = (await client.providerKeyRotate(input, locationOpt)) as ProviderKeyResult;
    if (res?.ok) await Promise.all([loadProviders(),recheckRoutes(input.providerID)]);
    return res;
  }

  async function setProviderKeyPolicy(input: { readonly providerID: string; readonly rotation: ProviderKeyRotationMode }) {
    const res = (await client.providerKeyPolicySet(input, locationOpt)) as ProviderKeyResult;
    if (res?.ok) await loadProviders();
    return res;
  }

  const endpointCache = new Map<string, Promise<ModelEndpointInfo | null>>();
  function invalidateEndpointCache(providerID?: string, modelID?: string) {
    void recheckRoutes(providerID);
    if (providerID && modelID) endpointCache.delete(JSON.stringify([providerID, modelID]));
    else endpointCache.clear();
    setEndpointRevision(revision => revision + 1);
  }

  async function saveProvider(input: {
    readonly providerID: string;
    readonly baseURL: string;
    readonly name?: string;
    readonly apiKey?: string;
    readonly scope?: ConfigScope;
    readonly overwrite?: boolean;
    readonly discover?: boolean;
    readonly apiMode?: ProviderApiMode;
  }) {
    const res = (await client.providerSave(input, locationOpt)) as ProviderSaveResult;
    if (res?.ok) {
      invalidateEndpointCache();
      await Promise.all([loadProviders(), loadCatalog(false, false, true)]);
    }
    return res;
  }

  async function setProviderEndpoint(input: { readonly providerID: string; readonly apiMode: ProviderApiMode; readonly scope?: ConfigScope }) {
    const res = (await client.providerEndpointSet(input, locationOpt)) as ProviderEndpointResult;
    if (res?.ok) {
      invalidateEndpointCache();
      await Promise.all([loadProviders(), loadCatalog(false, false, true)]);
    }
    return res;
  }

  async function removeProvider(input: { readonly providerID: string; readonly scope?: ConfigScope }) {
    const res = (await client.providerRemove(input, locationOpt)) as ProviderRemoveResult;
    if (res?.ok) {
      invalidateEndpointCache();
      await Promise.all([loadProviders(), loadCatalog(false, false, true)]);
    }
    return res;
  }

  async function refreshProviders(providerID?: string) {
    const res = (await client.providerRefresh(providerID ? { providerID, clearCache: true } : { clearCache: true }, locationOpt)) as ProviderRefreshResult;
    invalidateEndpointCache();
    await Promise.all([loadProviders(), loadCatalog(false, false, true)]);
    return res;
  }

  async function setModelEndpoint(model: Pick<CatalogModel, "id" | "providerID">, mode: ModelEndpointMode) {
    const revision = endpointRevision();
    const result = await client.modelEndpointSet({ providerID: model.providerID, modelID: model.id, mode }, locationOpt);
    if (!result?.ok) throw new Error(result?.message || "Could not update the model endpoint.");
    await loadCatalog(false, true, true);
    if (endpointRevision() === revision) invalidateEndpointCache(model.providerID, model.id);
  }

  // Lazy one-model endpoint resolution (catalog no longer ships it per row).
  async function resolveEndpoint(model: Pick<CatalogModel, "id" | "providerID">): Promise<ModelEndpointInfo | null> {
    const key = JSON.stringify([model.providerID, model.id]);
    const hit = endpointCache.get(key);
    if (hit) return hit;
    let pending!: Promise<ModelEndpointInfo | null>;
    pending = (async () => {
      try {
        // The store already deduplicates endpoint reads. A signaled read bypasses
        // the Hermes host's broader in-flight read dedupe, so an invalidation
        // cannot join a request that captured the old provider configuration.
        const res = await client.endpointResolve?.(
          { providerID: model.providerID, modelID: model.id },
          { ...locationOpt, signal: new AbortController().signal },
        );
        return (res && typeof res === "object") ? res as ModelEndpointInfo : null;
      } catch {
        if (endpointCache.get(key) === pending) endpointCache.delete(key);
        return null;
      }
    })();
    endpointCache.set(key, pending);
    return pending;
  }

  // Subscribe to server RPC push events when supported by client
  const unsubs: Array<() => void> = [];
  try {
    if (client.events?.on) {
      unsubs.push(client.events.on("catalogUpdated", () => {
        invalidateEndpointCache();
        void loadCatalog(false, false, true);
      }));
      unsubs.push(client.events.on("modelEndpointUpdated", () => {
        invalidateEndpointCache();
        void loadCatalog(false, true, true);
      }));
      unsubs.push(client.events.on("providersUpdated", () => {
        invalidateEndpointCache();
        void loadProviders();
      }));
      unsubs.push(client.events.on("verificationUpdated", () => void loadVerifications()));
      unsubs.push(client.events.on("settingsUpdated", () => {
        const previousOverrides = JSON.stringify(settings().providerDiscoverOverrides);
        const previousLimits = JSON.stringify(settings().limitOverrides ?? {});
        const localUpdate = settingsUpdatesInFlight > 0;
        void loadSettings(true).then(() => {
          if (!localUpdate && JSON.stringify(settings().providerDiscoverOverrides) !== previousOverrides) {
            void loadCatalog(false, false, true);
            // Discovery-mode labels live in providersList; without this the
            // Providers tab keeps stale explicit/auto labels after an
            // external override change (e.g. bulk-enable via RPC).
            void loadProviders(true);
          } else if (!localUpdate && JSON.stringify(settings().limitOverrides ?? {}) !== previousLimits) {
            void loadCatalog(false, true, true);
          }
        });
      }));
    }
  } catch {
    // ignore in minimal mocks
  }

  // Settings are tiny widgets read on open. Verifications/style bank load lazily:
  // ModelsTab badges read them once their surface is shown; VerificationTab and
  // style-check call sites load on demand (see parts below).
  void loadSettings();

  const state: StudioClientState = {
    ...quickTests,
    visibleModels, selectableModels, showHiddenModels, setShowHiddenModels, hiddenModelCount,
    externalIndexes, benchmarkStatus, importBenchmarks, clearBenchmarks,
    catalog,
    endpointRevision,
    catalogLoading,
    catalogStatus,
    catalogError,
    analysis,
    analysisLoading,
    analysisStatus,
    providersData,
    providersLoading,
    bridgeHealth,
    bridgeHealthLoading,
    settings,
    verifications,
    styleBank,
    activeChecks,
    favorites,
    recentModels,
    compared,
    filters,
    workload,
    aaIndex,
    enrichedModels,
    rankedModels,
    filteredModels,
    loadCatalog,
    loadAnalysis,
    loadProviders,
    loadBridgeHealth,
    loadVerifications,
    loadStyleBank,
    loadSettings,
    updateSettings,
    connectAnalysis,
    toggleFavorite,
    recordRecentModel,
    getModelEffort,
    setModelEffort,
    toggleCompare,
    clearCompare,
    setFilters,
    resetFilters,
    setWorkload,
    verifyModel, supportsAudits, cancelAudit:ref=>runs.get(ref)?.abort(),
    publicEvidence:input=>client.publicEvidence(input,locationOpt),
    enrollStyleReference,
    removeStyleReference,
    clearVerifications,
    testProvider,
    addProviderKey,
    selectProviderKey,
    removeProviderKey,
    importProviderKeys,
    testAllProviderKeys,
    rotateProviderKey,
    setProviderKeyPolicy,
    saveProvider,
    setProviderEndpoint,
    removeProvider,
    refreshProviders,
    setModelEndpoint,
    resolveEndpoint,
    dispose() {
      if (verificationLifetime.signal.aborted) return;
      verificationLifetime.abort();
      catalogController?.abort();
      aaController?.abort();
      for (const unsub of unsubs) unsub();
      instances.delete(scopeKey);
      disposeRoot();
    },
  };

  instances.set(scopeKey, state);
  return state;
  });
}

export function getFallbackStudioStore(ctx: Context): StudioClientState | null {
  const current = ctx.sessions.current();
  if (current) return getStudioStore(current);
  const listed = ctx.sessions.list().find((s) => typeof s.location?.directory === "string" && s.location.directory.length > 0);
  if (listed?.location?.directory) {
    return getStudioStore({ key: listed.key, server: listed.server, directory: listed.location.directory });
  }
  const first = instances.values().next();
  return first.done ? null : first.value;
}

export function clearAllStudioStores(): void {
  for (const inst of instances.values()) inst.dispose();
  instances.clear();
}
