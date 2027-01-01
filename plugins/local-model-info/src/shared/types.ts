export interface ModelPrice {
  readonly input: number | null;
  readonly output: number | null;
  readonly currency: string | null;
  readonly source: string;
  readonly unit: string;
}

export interface ModelLimit {
  readonly context: number | null;
  readonly input?: number | null;
  readonly output: number | null;
  readonly contextSource: string;
  readonly inputSource?: string;
  readonly outputSource: string;
}

export interface TokenLimits {
  readonly context?: number;
  readonly input?: number;
  readonly output?: number;
}

export interface CatalogModel {
  readonly missingFromProvider?: boolean;
  readonly endpoint?: import("./endpoints.js").ModelEndpointInfo;
  readonly id: string;
  readonly providerID: string;
  readonly name: string;
  readonly provider: string;
  readonly price: ModelPrice;
  readonly limit: ModelLimit;
  readonly variants: readonly string[];
  // Compact capability projection: only the fields explorer.capabilities() reads
  // (tools/reasoning booleans + image input signal). Raw provider blobs stay server-side.
  readonly capabilities: {
    readonly tools?: boolean;
    readonly reasoning?: boolean;
    readonly image?: boolean;
  };
  // Deprecated wire field; dropped from payloads (price is derived upstream).
  // Kept optional for type compat with legacy fixtures/consumers.
  readonly catalogPrices?: readonly Record<string, unknown>[];
  readonly metadata: Record<string, unknown> | null;
  readonly selectionKey: string;
}

export interface CatalogProvider {
  readonly id: string;
  readonly name: string;
  readonly status?: string;
  readonly updatedAt: string | null;
  readonly limits: Record<string, unknown> | null;
  readonly metadata: Record<string, unknown> | null;
}

export interface CatalogResponse {
  readonly models: CatalogModel[];
  readonly providers: CatalogProvider[];
  readonly updatedAt: string;
  readonly usage: unknown;
}

/**
 * Column-oriented catalog payload used by the native OpenCode window.
 * Shared dictionary strings and compact columns keep large imported catalogs
 * (thousands of models) small enough to transfer and parse without blocking
 * the GUI, while preserving the same sanitized model data as CatalogResponse.
 */
export interface CompactCatalogResponse {
  readonly compact: 1;
  readonly dictionaries: {
    readonly providers: readonly string[];
    readonly providerNames: readonly string[];
    readonly variants: readonly (readonly string[])[];
    readonly priceSources: readonly string[];
    readonly limitSources: readonly string[];
  };
  readonly columns: {
    readonly missingFromProvider?: boolean[];
    readonly provider: readonly number[];
    readonly providerName: readonly number[];
    readonly id: readonly string[];
    readonly name: readonly string[];
    readonly priceInput: readonly (number | null)[];
    readonly priceOutput: readonly (number | null)[];
    readonly priceCurrency: readonly (string | null)[];
    readonly priceSource: readonly number[];
    readonly limitContext: readonly (number | null)[];
    readonly limitInput?: readonly (number | null)[];
    readonly limitOutput: readonly (number | null)[];
    readonly contextSource: readonly number[];
    readonly inputSource?: readonly number[];
    readonly outputSource: readonly number[];
    readonly capabilities: readonly number[];
    readonly variants: readonly number[];
  };
  readonly metadata: readonly (Record<string, unknown> | null)[] | null;
  readonly providers: readonly CatalogProvider[];
  readonly updatedAt: string;
  readonly usage: unknown;
}

export interface AAModelRecord {
  readonly id: string;
  readonly slug: string;
  readonly name: string;
  readonly creator: string | null;
  readonly version: string | null;
  readonly evaluations: Record<string, number | null>;
  readonly costPerTask: number | null;
  // Legacy raw blocks, no longer shipped (GUI derives cost/speed from the
  // scalar fields below). Kept optional for type compat with fixtures.
  readonly benchmarkCosts?: Record<string, unknown> | null;
  readonly pricing?: Record<string, unknown> | null;
  readonly speed: number | null;
  readonly latency: number | null;
  readonly firstAnswer?: number | null;
  readonly performanceSource?: string;
  readonly performance?: Record<string, unknown> | null;
  readonly releaseDate: string | null;
  readonly reasoning: boolean;
  readonly openWeights: boolean;
  readonly trustedAccess: boolean;
  readonly modalities?: Record<string, unknown> | null;
  readonly context: number | null;
  readonly openrouterID: string | null;
}

export interface AAResponse {
  readonly status: string;
  readonly models: AAModelRecord[];
  readonly tier?: string | null;
  readonly version?: string | null;
  readonly quota?: {
    readonly limit?: string | null;
    readonly remaining?: string | null;
    readonly reset?: string | null;
  } | null;
  readonly updatedAt?: string;
  readonly source?: string;
  readonly stale?: boolean;
  readonly retryAt?: string;
}

export interface AAMatchResult {
  readonly record: AAModelRecord;
  readonly method: string;
  readonly confidence: number;
}

export type TaskPreset = "" | "coding" | "reasoning" | "fast" | "budget";

export interface EnrichedModel extends CatalogModel {
  readonly externalBenchmark?: { readonly id: string; readonly scores: Readonly<Record<string, number>> };
  readonly analysis?: AAModelRecord;
  readonly matchMethod?: string;
  readonly matchConfidence?: number;
  readonly rank?: number | null;
  readonly rankTotal?: number;
  readonly percentile?: number | null;
  readonly ratingTier?: "S" | "A" | "B" | "C" | "D" | null;
  readonly smartScore?: number | null;
  readonly isParetoOptimal?: boolean;
}

export interface ModelMetrics {
  readonly score: number | null;
  readonly taskCost: number | null;
  readonly totalCost: number | null;
  readonly costPerPoint: number | null;
}

export interface WorkloadConfig {
  readonly input?: number;
  readonly output?: number;
  readonly tasks?: number;
  readonly currency?: string;
}

export type VerificationFilter = "" | "verified" | "mismatch" | "unverified" | "failed" | "not_model";

export interface ExplorerFilters {
  readonly query?: string;
  readonly provider?: string;
  readonly version?: string;
  readonly benchmark?: string;
  readonly scoreOrder?: "high" | "low";
  readonly currency?: string;
  readonly sort?: string;
  readonly sortDirection?: "asc" | "desc";
  readonly favorites?: boolean;
  readonly compareOnly?: boolean;
  readonly compared?: readonly string[];
  readonly matched?: "" | "yes" | "scored" | "unscored" | "no";
  readonly freeOnly?: boolean;
  readonly verification?: VerificationFilter;
  readonly tools?: boolean;
  readonly image?: boolean;
  readonly reasoning?: boolean;
  readonly open?: boolean;
  readonly apiPrices?: boolean;
  readonly paretoOnly?: boolean;
  readonly groupByModel?: boolean;
  readonly taskPreset?: TaskPreset;
  readonly maxInput?: number | string | null;
  readonly maxOutput?: number | string | null;
  readonly minContext?: number | string | null;
  readonly minScore?: number | string | null;
  readonly minSpeed?: number | string | null;
  readonly maxLatency?: number | string | null;
}

export type ConfigScope = "global" | "project";
export type ProviderScope = ConfigScope | "builtin";
export type AuthSource = "credential" | "env" | "settings" | "none";
export type DiscoveryMode = "auto" | "opt-in" | "explicit" | "native" | "disabled";

export type ProviderKeyRotationMode = "manual" | "failover" | "round-robin";
export type ProviderApiMode = "auto" | "responses" | "chat-completions" | "anthropic-messages";

export interface ProviderApiKeyHealth {
  readonly status: "ok" | "auth_failed" | "billing_required" | "rate_limited" | "error";
  readonly latencyMs?: number | null;
  readonly checkedAt: number;
  readonly rateLimitRemaining?: string | null;
  readonly cooldownUntil?: number | null;
  readonly message?: string;
}

export interface ProviderApiKeySummary {
  readonly id: string;
  readonly label: string;
  readonly maskedKey: string;
  readonly active: boolean;
  readonly source?: "stored" | "inline" | "env" | "settings";
  readonly envVar?: string;
  readonly createdAt?: number;
  readonly health?: ProviderApiKeyHealth;
}

export interface ManagedProviderInfo {
  readonly id: string;
  readonly name: string;
  readonly baseURL: string;
  readonly package: string;
  readonly scope: ProviderScope;
  readonly inGlobalConfig: boolean;
  readonly inProjectConfig: boolean;
  readonly authSource: AuthSource;
  readonly apiMode?: ProviderApiMode;
  readonly discoveryMode: DiscoveryMode;
  readonly discoverOverride?: boolean;
  readonly modelCount: number;
  readonly dynamicModelCount: number;
  readonly status: string;
  readonly lastError?: string;
  readonly refreshedAt?: number;
  readonly pending?: boolean;
  readonly isDefaultModelProvider?: boolean;
  readonly apiKeys?: readonly ProviderApiKeySummary[];
  readonly activeApiKeyId?: string | null;
  readonly keyRotation?: ProviderKeyRotationMode;
  readonly routeFingerprint?: string;
}

export interface ProviderKeyResult {
  readonly ok: boolean;
  readonly code?: "invalid" | "not_found" | "config_error" | "conflict" | "cancelled";
  readonly message: string;
  readonly key?: ProviderApiKeySummary;
  readonly apiKeys?: readonly ProviderApiKeySummary[];
  readonly activeApiKeyId?: string | null;
  readonly keyRotation?: ProviderKeyRotationMode;
  readonly imported?: number;
  readonly results?: ReadonlyArray<{
    readonly keyId: string;
    readonly label: string;
    readonly ok: boolean;
    readonly status: ProviderApiKeyHealth["status"];
    readonly latencyMs?: number | null;
    readonly message: string;
  }>;
}

export interface LoopbackBridgeStatus {
  readonly providerID: string;
  readonly name: string;
  readonly baseURL: string;
  readonly ok: boolean;
  readonly status: "online" | "auth_required" | "quota_exhausted" | "offline" | "unreachable";
  readonly httpStatus?: number | null;
  readonly latencyMs?: number | null;
  readonly modelCount?: number | null;
  readonly message: string;
}

export interface BridgeHealthResponse {
  readonly checkedAt: number;
  readonly bridges: LoopbackBridgeStatus[];
}

export interface ProvidersListResponse {
  readonly providers: ManagedProviderInfo[];
  readonly globalConfigPath: string;
  readonly projectConfigPath: string | null;
  readonly defaultModel: string | null;
}

export interface ProviderTestResult {
  readonly ok: boolean;
  readonly modelCount?: number;
  readonly sampleModels?: string[];
  readonly latencyMs?: number;
  readonly pricingDetected?: boolean;
  readonly message: string;
}

export interface ProviderSaveResult {
  readonly ok: boolean;
  readonly code?: "invalid" | "duplicate" | "approval_required" | "discovery_failed" | "config_error" | "conflict" | "cancelled";
  readonly message: string;
  readonly modelCount?: number;
  readonly configPath?: string;
  readonly credentialStored?: boolean;
  readonly warnings?: string[];
}

export interface ProviderEndpointResult {
  readonly ok: boolean;
  readonly code?: string;
  readonly message: string;
  readonly apiMode?: ProviderApiMode;
  readonly configPath?: string;
}

export interface ProviderRemoveResult {
  readonly ok: boolean;
  readonly code?: "invalid" | "not_found" | "default_model" | "config_error" | "conflict" | "cancelled";
  readonly message: string;
  readonly configPath?: string;
  readonly cleanedDiscover?: boolean;
}

export interface ProviderRefreshResult {
  readonly providerCount: number;
  readonly totalModels: number;
  readonly failures: number;
  readonly updatedProviderIds: string[];
  readonly warnings: string[];
  readonly errors: string[];
  readonly providers: Array<{
    readonly id: string;
    readonly baseURL: string;
    readonly models: number;
    readonly modelIDs: string[];
    readonly refreshedAt?: number;
    readonly lastError?: string;
    readonly pending?: boolean;
  }>;
  readonly cancelled?: boolean;
}

import type { CcfpResult } from "./ccfingerprint.js";
import type { StyleClassificationResult, StyleTemplate } from "./style-classifier.js";

export type { CcfpResult, StyleClassificationResult, StyleTemplate };

export interface VerificationMatch {
  readonly label: string;
  readonly model: string;
  readonly family?: string;
  readonly probability: number | null;
}

export type VerificationMismatch = "match" | "family" | "unavailable" | "mismatch" | "inconsistent" | "low_confidence" | "unknown";
export type VerificationSource = "auto" | "manual" | "pill";
export type VerificationMethod = "dubias" | "ccfp" | "style" | "both" | "quick" | "deep" | "context" | "resume" | "rescore";

export interface VerificationOptions {
  readonly signal?: AbortSignal;
  readonly retainSamples?: boolean;
  readonly contextChars?: number;
  readonly contextSteps?: number;
  readonly requestLimit?: number;
  readonly expectedRoute?: string;
  readonly monitorMinutes?: number;
}

export interface VerificationEvidence {
  bankDate: string;
  bankSize: number;
  sha256: string;
  covered: boolean;
  valid: number;
  secondLabel?: string;
  secondProbability?: number;
  samples?: {expected_count:number; numbers:number[]}[];
  resumed?: boolean;
  rescored?: boolean;
  collectedAt?: number;
}

export interface VerificationAudit {
  mode: string;
  requests: number;
  inputTokens?: number;
  outputTokens?: number;
  endpoint?: string;
  credentialLabel?: string;
  probes?: VerificationProbe[];
  checks: {name:string; status:"pass"|"warn"|"fail"|"unknown"; detail:string}[];
}

export interface VerificationProbe {
  readonly probe: string;
  readonly status: "completed" | "failed";
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly totalTokens?: number;
  readonly cachedTokens?: number;
  readonly modelMatches?: boolean;
  readonly elapsedMs?: number;
  readonly streamConsistent?: boolean;
}

export interface VerificationProvenance {
  readonly host: "opencode" | "hermes";
  readonly route?: string;
  readonly endpoint?: "responses" | "chat-completions";
  readonly routeFingerprint?: string;
}

export interface VerificationHistoryEntry {
  readonly staleDetector?: boolean;
  readonly evidence?: Omit<VerificationEvidence, "samples">;
  readonly audit?: VerificationAudit;
  readonly provenance?: VerificationProvenance;
  readonly checkedAt: number;
  readonly label: string | null;
  readonly probability: number | null;
  readonly decision: string | null;
  readonly mismatch: VerificationMismatch;
}

export interface VerificationRecord {
  readonly evidence?: VerificationEvidence;
  readonly audit?: VerificationAudit;
  readonly provenance?: VerificationProvenance;
  readonly ref: string;
  readonly providerID: string;
  readonly modelID: string;
  readonly variant?: string;
  readonly label: string | null;
  readonly probability: number | null;
  readonly decision: string | null;
  readonly matches: VerificationMatch[];
  readonly mismatch: VerificationMismatch;
  readonly free: boolean;
  readonly source: VerificationSource;
  readonly staleDetector?: boolean;
  readonly routeStale?: boolean;
  readonly attempts: number;
  readonly checkedAt: number;
  readonly errorStage?: string;
  readonly lastErrorStage?: string;
  readonly errorMessage?: string;
  readonly ccfp?: CcfpResult;
  readonly style?: StyleClassificationResult;
  readonly history?: VerificationHistoryEntry[];
}

export interface QuickTestDiagnostic {
  readonly hint?: string;
  readonly elapsedMs?: number;
  readonly tag?: string;
  readonly name?: string;
  readonly reason?: string;
  readonly causeName?: string;
  readonly causeStatus?: number;
}

export interface QuickTestFailure extends QuickTestDiagnostic {
  readonly checkedAt: number;
  readonly httpStatus?: number;
  readonly timeout?: boolean;
}

export interface QuickTestRecord {
  readonly providerID: string;
  readonly modelID: string;
  readonly status: "success" | "error";
  readonly completionTokens?: number;
  readonly tokensPerSecond?: number;
  readonly estimated?: boolean;
  readonly httpStatus?: number;
  readonly timeout?: boolean;
  readonly failures?: readonly QuickTestFailure[];
  readonly checkedAt: number;
}
export type QuickTestInput = Omit<QuickTestRecord, "checkedAt" | "failures"> & { diagnostic?: QuickTestDiagnostic };

export interface StudioSettings {
  readonly limitOverrides?: Record<string, TokenLimits>;
  readonly hiddenProviderIDs?: string[];
  readonly hiddenModelRefs?: string[];
  readonly aaUsePro: boolean;
  readonly universalReasoningEfforts: boolean;
  readonly defaultProviderScope: ConfigScope;
  readonly displayStyle: "slug" | "name";
  readonly providerDiscoverOverrides: Record<string, boolean>;
  // Manual AA corrections keyed by modelRef(providerID, modelID); values are stable AA record IDs.
  readonly aaMatches?: Record<string, string>;
}

// Single-entry settings patch: empty id returns that exact provider/model to automatic matching.
export interface AAMatchPatch {
  readonly providerID: string;
  readonly modelID: string;
  readonly id: string;
}

export type SettingsUpdatePatch = Partial<Omit<StudioSettings, "aaMatches" | "hiddenProviderIDs" | "hiddenModelRefs" | "limitOverrides">> & {
  readonly limitOverride?: { readonly providerID: string; readonly modelID?: string; readonly limits: TokenLimits };
  readonly providerVisibility?: { readonly providerID: string; readonly hidden: boolean };
  readonly modelVisibility?: { readonly providerID: string; readonly modelID: string; readonly hidden: boolean };
  readonly aaMatch?: AAMatchPatch;
  readonly aaMatchBatch?: readonly AAMatchPatch[];
};

export interface CheckProgress {
  readonly ref: string;
  readonly method?: VerificationMethod;
  readonly stage: "detector" | "sampling" | "scoring";
  readonly samplesDone: number;
  readonly samplesTotal: number;
  readonly staleDetector?: boolean;
  readonly startedAt: number;
}
