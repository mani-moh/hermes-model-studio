import { randomUUID } from "node:crypto";
import type { AAMatchPatch, ConfigScope, ProviderApiKeyHealth, ProviderApiKeySummary, ProviderKeyRotationMode, QuickTestRecord, SettingsUpdatePatch, StudioSettings, StyleClassificationResult, StyleTemplate, TokenLimits, VerificationHistoryEntry, VerificationRecord, VerificationProvenance } from "../shared/types.js";
import { STYLE_PROBE_VERSION, STYLE_VECTOR_DIM, mergeStyleTemplate, normalizeModelKey } from "../shared/style-classifier.js";
import { SEED_STYLE_TEMPLATES } from "../shared/style-seed-bank.js";
import { classifyVerificationMismatch, validSamples } from "../shared/verification.js";
import { stringArray } from "../shared/verification-arrays.js";
import { isEndpointMode, type ModelEndpointMode } from "../shared/endpoints.js";
import { modelRef } from "../shared/explorer.js";
import { FAILURE_LIMIT, failureOf, projectDiagnostic } from "../shared/quick-test.js";
import type { QuickTestFailure } from "../shared/types.js";

const SETTINGS_KEY = "studio:settings:v1";
const QUICK_TESTS_KEY = "studio:quick-tests:v1";
const QUICK_TEST_LIMIT = 500;
const HIDDEN_PROVIDER_LIMIT = 2000;
const HIDDEN_MODEL_LIMIT = 5000;
const MODEL_ENDPOINTS_KEY = "studio:model-endpoints:v1";
const VERIFICATION_KEY = "studio:verification:v1";
const STYLE_BANK_KEY = "studio:style-bank:v1";
const PROVIDER_KEYS_KEY = "studio:provider-keys:v1";
const PROVIDER_KEYS_PER_PROVIDER_LIMIT = 32;
const VERIFICATION_LIMIT = 5000;
const STYLE_BANK_LIMIT = 500;
const HISTORY_LIMIT = 10;
const AA_MATCHES_LIMIT = 2000;
const TOKEN_LIMITS_MAX = 100_000_000;
const MAX_LIMIT_OVERRIDES = 5000;
const CONTROL_CHARS = /[\x00-\x1f\x7f]/;

function boundedId(value: unknown, max: number, allowEmpty = false): string | null {
  if (typeof value !== "string" || value.length > max || CONTROL_CHARS.test(value)) return null;
  if (!allowEmpty && !value.trim()) return null;
  return value;
}

function readFailures(value: unknown): QuickTestFailure[] {
  if (!Array.isArray(value)) return [];
  const failures: QuickTestFailure[] = [];
  for (const item of value.slice(0, FAILURE_LIMIT)) {
    if (!isRecord(item)) continue;
    const { checkedAt, httpStatus, timeout } = item;
    if (typeof checkedAt !== "number" || !Number.isSafeInteger(checkedAt) || checkedAt <= 0) continue;
    const diagnostic = projectDiagnostic(item);
    if (item.hint !== diagnostic.hint) continue;
    failures.push({ ...diagnostic, checkedAt, ...(timeout === true && { timeout }),
      ...(typeof httpStatus === "number" && Number.isInteger(httpStatus) && httpStatus >= 100 && httpStatus <= 599 && { httpStatus }) });
  }
  return failures;
}

function normalizeQuickTest(raw: unknown, checkedAt: unknown): QuickTestRecord | null {
  if (!isRecord(raw) || typeof checkedAt !== "number" || !Number.isSafeInteger(checkedAt) || checkedAt <= 0) return null;
  const providerID = boundedId(raw.providerID, 128);
  const modelID = boundedId(raw.modelID, 1024);
  if (!providerID || !modelID || modelRef({ providerID, id: modelID }).length > 2048) return null;
  const { status, completionTokens, tokensPerSecond, estimated, httpStatus, timeout } = raw;
  if (status !== "success" && status !== "error") return null;
  if (completionTokens !== undefined && (typeof completionTokens !== "number" || !Number.isSafeInteger(completionTokens) || completionTokens < 0)) return null;
  if (tokensPerSecond !== undefined && (typeof tokensPerSecond !== "number" || !Number.isFinite(tokensPerSecond) || tokensPerSecond < 0)) return null;
  if (estimated !== undefined && typeof estimated !== "boolean") return null;
  if (httpStatus !== undefined && (typeof httpStatus !== "number" || !Number.isInteger(httpStatus) || httpStatus < 100 || httpStatus > 599)) return null;
  if (timeout !== undefined && typeof timeout !== "boolean") return null;
  // Never persist arbitrary generation payloads, responses or error details.
  return {
    providerID, modelID, status, checkedAt,
    ...(completionTokens !== undefined && { completionTokens }),
    ...(tokensPerSecond !== undefined && { tokensPerSecond }),
    ...(estimated !== undefined && { estimated }),
    ...(httpStatus !== undefined && { httpStatus }),
    ...(timeout !== undefined && { timeout }),
  };
}

function canonicalModelRef(ref: unknown): string | null {
  if (typeof ref !== "string" || ref.length > 2048 || CONTROL_CHARS.test(ref)) return null;
  try {
    const parsed = JSON.parse(ref) as unknown;
    if (!Array.isArray(parsed) || parsed.length !== 2) return null;
    const providerID = boundedId(parsed[0], 128);
    const id = boundedId(parsed[1], 1024);
    if (!providerID || !id) return null;
    const canonical = modelRef({ providerID, id });
    return canonical.length <= 2048 ? canonical : null;
  } catch { return null; }
}

function normalizeTokenLimits(raw: unknown): TokenLimits | null {
  if (!isRecord(raw) || Object.keys(raw).some(key => !["context", "input", "output"].includes(key))) return null;
  const result: { context?: number; input?: number; output?: number } = {};
  for (const key of ["context", "input", "output"] as const) {
    const value = raw[key];
    if (value === undefined) continue;
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1 || value > TOKEN_LIMITS_MAX) return null;
    result[key] = value;
  }
  if (result.context !== undefined && ((result.input !== undefined && result.input > result.context) ||
      (result.output !== undefined && result.output > result.context))) return null;
  return result;
}

function sanitizeLimitOverrides(raw: unknown): Record<string, TokenLimits> {
  if (!isRecord(raw)) return {};
  const result: Record<string, TokenLimits> = {};
  for (const [key, value] of Object.entries(raw).slice(0, MAX_LIMIT_OVERRIDES)) {
    let parsed: unknown;
    try { parsed = JSON.parse(key); } catch { continue; }
    if (!Array.isArray(parsed) || (parsed.length !== 1 && parsed.length !== 2)) continue;
    const providerID = boundedId(parsed[0], 128);
    const modelID = parsed.length === 2 ? boundedId(parsed[1], 1024) : undefined;
    if (!providerID || (parsed.length === 2 && !modelID)) continue;
    const canonical = JSON.stringify(parsed.length === 1 ? [providerID] : [providerID, modelID]);
    const limits = normalizeTokenLimits(value);
    if (limits && Object.keys(limits).length && canonical === key) result[key] = limits;
  }
  return result;
}

function validateLimitOverride(patch: unknown): { key: string; limits: TokenLimits } {
  if (!isRecord(patch) || Object.keys(patch).some(key => !["providerID", "modelID", "limits"].includes(key))) {
    throw Object.assign(new Error("Invalid token limit override."), { code: "invalid_input" });
  }
  const providerID = boundedId(patch.providerID, 128);
  const modelID = patch.modelID === undefined ? undefined : boundedId(patch.modelID, 1024);
  const limits = normalizeTokenLimits(patch.limits);
  if (!providerID || (patch.modelID !== undefined && !modelID) || !limits) {
    throw Object.assign(new Error("Token limits must be positive whole numbers no greater than 100000000; input and output must fit the context window."), { code: "invalid_input" });
  }
  return { key: JSON.stringify(modelID ? [providerID, modelID] : [providerID]), limits };
}

function updateVisibility(current: string[] | undefined, patch: unknown, kind: "model" | "provider"): string[] {
  if (patch === undefined) return current ?? [];
  const invalid = () => Object.assign(new Error(`Invalid ${kind} visibility update.`), { code: "invalid_input" });
  if (!isRecord(patch) || typeof patch.hidden !== "boolean" ||
      Object.keys(patch).some(k => k !== "providerID" && k !== "hidden" && !(kind === "model" && k === "modelID"))) throw invalid();
  const providerID = boundedId(patch.providerID, 128);
  if (!providerID) throw invalid();
  let key = providerID;
  if (kind === "model") {
    const id = boundedId(patch.modelID, 1024);
    if (!id) throw invalid();
    key = modelRef({ providerID, id });
    if (key.length > 2048) throw invalid();
  }
  const hidden = new Set(current);
  if (patch.hidden) hidden.add(key);
  else hidden.delete(key);
  if (hidden.size > (kind === "model" ? HIDDEN_MODEL_LIMIT : HIDDEN_PROVIDER_LIMIT)) {
    throw Object.assign(new Error(`Hidden ${kind} limit reached.`), { code: "invalid_input" });
  }
  return [...hidden];
}

function sanitizeAaMatches(raw: unknown): Record<string, string> {
  if (!isRecord(raw)) return {};
  const matches: Record<string, string> = {};
  let accepted = 0;
  for (const [ref, value] of Object.entries(raw)) {
    if (accepted >= AA_MATCHES_LIMIT) break;
    const aaId = boundedId(value, 512);
    const canonical = canonicalModelRef(ref);
    if (!aaId || !canonical) continue;
    if (!(canonical in matches)) accepted++;
    matches[canonical] = aaId;
  }
  return matches;
}

function validateAaMatch(value: unknown): AAMatchPatch {
  if (!isRecord(value)) throw Object.assign(new Error("Invalid AA match update."), { code: "invalid_input" });
  if (Object.keys(value).some(key => key !== "providerID" && key !== "modelID" && key !== "id")) {
    throw Object.assign(new Error("Invalid AA match update."), { code: "invalid_input" });
  }
  const providerID = boundedId(value.providerID, 128);
  const modelID = boundedId(value.modelID, 1024);
  const id = boundedId(value.id, 512, true);
  // Only exactly empty id clears; whitespace-only ids would sanitize away silently.
  if (!providerID || !modelID || id === null || (id !== "" && !id.trim())) {
    throw Object.assign(new Error("Invalid AA match update."), { code: "invalid_input" });
  }
  // Reject refs whose canonical serialization exceeds the stored-key bound instead of dropping them later.
  if (modelRef({ providerID, id: modelID }).length > 2048) {
    throw Object.assign(new Error("Invalid AA match update."), { code: "invalid_input" });
  }
  return { providerID, modelID, id };
}
const INVALID_DUBIAS_LABELS = new Set(["暂不可评分", "不像语言模型回答"]);

export interface StorageBackendLike {
  get(key: string): Promise<unknown>;
  set(key: string, value: unknown): Promise<void>;
  remove?(key: string): Promise<void>;
}

export interface PluginOptionsSnapshot {
  readonly displayStyle: "slug" | "name";
  readonly providers: Record<string, { readonly discover?: boolean; readonly displayStyle?: "slug" | "name" }>;
  readonly agentOrigins: string[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function originOfStrict(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  try {
    const url = new URL(value);
    if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
    if (url.username || url.password || url.search || url.hash) return undefined;
    if (url.pathname !== "/" && url.pathname !== "") return undefined;
    return url.origin;
  } catch {
    return undefined;
  }
}

export function parseOptions(raw: unknown): PluginOptionsSnapshot {
  const input = isRecord(raw) ? raw : {};
  const displayStyle = (v: unknown): "slug" | "name" | undefined => (v === "slug" || v === "name" ? v : undefined);
  const providers: Record<string, { discover?: boolean; displayStyle?: "slug" | "name" }> = {};
  if (isRecord(input.providers)) {
    for (const [id, value] of Object.entries(input.providers)) {
      if (!isRecord(value)) continue;
      providers[id] = {
        ...(typeof value.discover === "boolean" ? { discover: value.discover } : {}),
        ...(displayStyle(value.displayStyle) ? { displayStyle: displayStyle(value.displayStyle) } : {}),
      };
    }
  }
  const agentOrigins = Array.isArray(input.agentOrigins)
    ? [...new Set(input.agentOrigins.map(originOfStrict).filter((v): v is string => v !== undefined))]
    : [];
  return {
    displayStyle: displayStyle(input.displayStyle) ?? "slug",
    providers,
    agentOrigins,
  };
}

export function defaultSettings(options: PluginOptionsSnapshot): StudioSettings {
  return {
    limitOverrides: {},
    aaUsePro: false,
    universalReasoningEfforts: true,
    defaultProviderScope: "global",
    displayStyle: options.displayStyle,
    providerDiscoverOverrides: {},
    hiddenProviderIDs: [],
    hiddenModelRefs: [],
    aaMatches: {},
  };
}

function sanitizeSettings(raw: unknown, fallback: StudioSettings): StudioSettings {
  if (!isRecord(raw)) return fallback;
  const scope = (v: unknown): ConfigScope | undefined => (v === "global" || v === "project" ? v : undefined);
  const style = (v: unknown): "slug" | "name" | undefined => (v === "slug" || v === "name" ? v : undefined);

  const overrides: Record<string, boolean> = {};
  if (isRecord(raw.providerDiscoverOverrides)) {
    for (const [k, v] of Object.entries(raw.providerDiscoverOverrides)) {
      if (typeof v === "boolean") overrides[k] = v;
    }
  }

  return {
    limitOverrides: sanitizeLimitOverrides(raw.limitOverrides),
    aaUsePro: typeof raw.aaUsePro === "boolean" ? raw.aaUsePro : fallback.aaUsePro,
    universalReasoningEfforts:
      typeof raw.universalReasoningEfforts === "boolean" ? raw.universalReasoningEfforts : fallback.universalReasoningEfforts,
    defaultProviderScope: scope(raw.defaultProviderScope) ?? fallback.defaultProviderScope,
    displayStyle: style(raw.displayStyle) ?? fallback.displayStyle,
    providerDiscoverOverrides: overrides,
    hiddenProviderIDs: Array.isArray(raw.hiddenProviderIDs)
      ? [...new Set(raw.hiddenProviderIDs.filter(id => boundedId(id, 128) !== null))].slice(0, HIDDEN_PROVIDER_LIMIT)
      : [],
    hiddenModelRefs: Array.isArray(raw.hiddenModelRefs)
      ? [...new Set(raw.hiddenModelRefs.map(canonicalModelRef).filter((ref): ref is string => ref !== null))].slice(0, HIDDEN_MODEL_LIMIT)
      : [],
    aaMatches: sanitizeAaMatches(raw.aaMatches),
  };
}

function provenance(value: unknown): VerificationProvenance | undefined {
  if (!isRecord(value) || value.host !== "opencode" && value.host !== "hermes") return undefined;
  return { host: value.host,
    ...(typeof value.route === "string" ? { route: value.route.slice(0, 2048) } : {}),
    ...(value.endpoint === "responses" || value.endpoint === "chat-completions" ? { endpoint: value.endpoint } : {}),
    ...(typeof value.routeFingerprint === "string" && value.routeFingerprint.length <= 64 ? { routeFingerprint: value.routeFingerprint } : {}),
  };
}

function evidence(raw: any, retain = false): VerificationRecord['evidence'] {
  if (!raw || typeof raw.covered !== 'boolean' || !/^[a-f0-9]{64}$/.test(raw.sha256) ||
      typeof raw.bankDate !== 'string' || raw.bankDate.length > 32 || !Number.isFinite(Date.parse(raw.bankDate)) ||
      !Number.isInteger(raw.bankSize) || raw.bankSize < 1 || raw.bankSize > 2000 || ![0,1,2,3].includes(raw.valid)) return;
  return {bankDate:raw.bankDate, bankSize:raw.bankSize, sha256:raw.sha256, covered:raw.covered, valid:raw.valid,
    ...(typeof raw.secondLabel === 'string' ? {secondLabel:raw.secondLabel.slice(0,128)} : {}),
    ...(Number.isFinite(raw.secondProbability) && raw.secondProbability >= 0 && raw.secondProbability <= 1 ? {secondProbability:raw.secondProbability} : {}),
    ...(Number.isSafeInteger(raw.collectedAt) ? {collectedAt:raw.collectedAt} : {}),
    ...(raw.resumed === true ? {resumed:true} : {}), ...(raw.rescored === true ? {rescored:true} : {}),
    ...(retain && validSamples(raw.samples) && raw.samples.length === raw.valid ? {samples:raw.samples.map(({numbers,expected_count}: {numbers:number[];expected_count:number}) => ({numbers:[...numbers],expected_count}))} : {})};
}

function audit(raw: any): VerificationRecord['audit'] {
  if (!raw || !['quick','both','deep','context','dubias','ccfp','style','resume','rescore'].includes(raw.mode) ||
      !Number.isInteger(raw.requests) || raw.requests < 0 || raw.requests > 50 || !Array.isArray(raw.checks)) return;
  const probes = Array.isArray(raw.probes) ? raw.probes.slice(0,raw.requests).filter((probe:any) =>
    ['fingerprint','capability','style','protocol','tokenizer','cache','tool','structured','image','context'].includes(probe?.probe) &&
    (probe.status === 'completed' || probe.status === 'failed')).map((probe:any) => ({
    probe:probe.probe, status:probe.status,
    ...(Number.isSafeInteger(probe.inputTokens) && probe.inputTokens >= 0 ? {inputTokens:probe.inputTokens} : {}),
    ...(Number.isSafeInteger(probe.outputTokens) && probe.outputTokens >= 0 ? {outputTokens:probe.outputTokens} : {}),
    ...(Number.isSafeInteger(probe.totalTokens) && probe.totalTokens >= 0 ? {totalTokens:probe.totalTokens} : {}),
    ...(Number.isSafeInteger(probe.cachedTokens) && probe.cachedTokens >= 0 ? {cachedTokens:probe.cachedTokens} : {}),
    ...(typeof probe.modelMatches === 'boolean' ? {modelMatches:probe.modelMatches} : {}),
    ...(typeof probe.streamConsistent === 'boolean' ? {streamConsistent:probe.streamConsistent} : {}),
    ...(Number.isSafeInteger(probe.elapsedMs) && probe.elapsedMs >= 0 ? {elapsedMs:probe.elapsedMs} : {}),
  })) : undefined;
  return {mode:raw.mode, requests:raw.requests,
    ...(Number.isSafeInteger(raw.inputTokens) && raw.inputTokens >= 0 ? {inputTokens:raw.inputTokens} : {}),
    ...(Number.isSafeInteger(raw.outputTokens) && raw.outputTokens >= 0 ? {outputTokens:raw.outputTokens} : {}),
    ...(['responses','chat-completions','host','anthropic-messages'].includes(raw.endpoint) ? {endpoint:raw.endpoint} : {}),
    ...(typeof raw.credentialLabel === 'string' && /^(?:host|key [a-f0-9]{8})$/.test(raw.credentialLabel) ? {credentialLabel:raw.credentialLabel} : {}),
    ...(probes?.length ? {probes} : {}),
    checks:raw.checks.slice(0,20).filter((c:any) => ['pass','warn','fail','unknown'].includes(c?.status) && typeof c.name === 'string' && typeof c.detail === 'string')
      .map((c:any) => ({name:c.name.slice(0,48),status:c.status,detail:c.detail.slice(0,180)}))};
}

function scalarFields(raw: Record<string,unknown>, fields:string) {
  const out:Record<string,unknown> = {};
  for (const field of fields.split(' ')) {
    const value = raw[field];
    if (typeof value === 'string') out[field] = value.slice(0,240);
    else if (value === null || typeof value === 'boolean' || Number.isFinite(value)) out[field] = value;
  }
  return out;
}
function styleSignals(raw:unknown) {
  return scalarFields(isRecord(raw) ? raw : {},'jsonRawValid jsonFenced usesLatex usesCodeFence usesTypeHints claimedFamily');
}

function normalizeVerificationEntry(ref: string, raw: unknown): VerificationRecord | null {
  if (!isRecord(raw)) return null;
  let providerID = typeof raw.providerID === "string" ? raw.providerID : "";
  let modelID = typeof raw.modelID === "string" ? raw.modelID : "";
  if (!providerID || !modelID) {
    try {
      const parsed = JSON.parse(ref) as unknown;
      if (Array.isArray(parsed) && typeof parsed[0] === "string" && typeof parsed[1] === "string") {
        providerID ||= parsed[0];
        modelID ||= parsed[1];
      }
    } catch {
      return null;
    }
  }
  if (!providerID || !modelID) return null;

  const matches = Array.isArray(raw.matches)
    ? raw.matches
        .filter((m): m is Record<string, unknown> => isRecord(m) && typeof m.label === "string")
        .slice(0, 5)
        .map((m) => ({
          label: m.label as string,
          model: typeof m.model === "string" ? m.model : (m.label as string),
          ...(typeof m.family === "string" ? { family: m.family } : {}),
          probability: typeof m.probability === "number" && Number.isFinite(m.probability) ? m.probability : null,
        }))
    : [];

  const history: VerificationHistoryEntry[] = Array.isArray(raw.history)
    ? raw.history
        .filter((h): h is Record<string, unknown> => isRecord(h) && typeof h.checkedAt === "number")
        .slice(0, HISTORY_LIMIT)
        .map((h) => ({
          ...(evidence(h.evidence) ? {evidence:evidence(h.evidence)} : {}),
          ...(h.staleDetector===true ? {staleDetector:true} : {}),
          ...(audit(h.audit) ? {audit:audit(h.audit)} : {}),
          ...(provenance(h.provenance) ? { provenance: provenance(h.provenance) } : {}),
          checkedAt: h.checkedAt as number,
          label: typeof h.label === "string" ? h.label : null,
          probability: typeof h.probability === "number" && Number.isFinite(h.probability) ? h.probability : null,
          decision: typeof h.decision === "string" ? h.decision : null,
          mismatch:
            h.mismatch === 'family' || h.mismatch === 'unavailable' || h.mismatch === "match" || h.mismatch === "mismatch" || h.mismatch === "inconsistent" || h.mismatch === "low_confidence"
              ? h.mismatch
              : "unknown",
        }))
    : [];

  const rawLabel = typeof raw.label === "string" ? raw.label : null;
  const label = rawLabel && !INVALID_DUBIAS_LABELS.has(rawLabel) ? rawLabel : null;
  const probability = typeof raw.probability === "number" && Number.isFinite(raw.probability) ? raw.probability : null;
  const decision = typeof raw.decision === "string" ? raw.decision : null;
  const topMatch = matches[0] && !INVALID_DUBIAS_LABELS.has(matches[0].label) ? matches[0] : (label ? { label, model: label, probability } : null);
  const bank = evidence(raw.evidence, true);
  const mismatch = classifyVerificationMismatch({ id: modelID }, topMatch, decision, bank?.covered);
  const cf = isRecord(raw.ccfp) ? raw.ccfp : undefined;
  const st = isRecord(raw.style) ? raw.style : undefined;
  const ccfp = cf && typeof cf.decision === 'string' ? {
    ...scalarFields(cf, 'decision datasetVersion datasetUpdated claimedIdentity declaredIdentity estimatedCutoff capabilityScore capabilityPassed capabilityTotal knowledgePassed knowledgeTotal probesAnswered probesTotal durationMs checkedAt errorMessage'),
    reasons:stringArray(cf.reasons).slice(0,12).map(r=>r.slice(0,240)),
    outcomes:Array.isArray(cf.outcomes) ? cf.outcomes.filter(isRecord).slice(0,50).map(v=>scalarFields(v,'id kind passed date tier')) : [],
  } as unknown as VerificationRecord['ccfp'] : undefined;
  const style = st && typeof st.decision === 'string' ? {
    ...scalarFields(st,'probeVersion decision topModel topDisplayName topSimilarity topProbability claimedSimilarity claimedInBank margin probesAnswered probesTotal durationMs checkedAt errorMessage'),
    matches:Array.isArray(st.matches) ? st.matches.filter(isRecord).slice(0,10).map(v=>scalarFields(v,'id displayName family similarity probability providerSource')) : [],
    signals:styleSignals(st.signals),
    vector:Array.isArray(st.vector) && st.vector.length===STYLE_VECTOR_DIM && st.vector.every(Number.isFinite) ? st.vector : [],
  } as unknown as StyleClassificationResult : undefined;

  return {
    ref,
    ...(bank ? {evidence:bank} : {}), ...(audit(raw.audit) ? {audit:audit(raw.audit)} : {}),
    ...(provenance(raw.provenance) ? { provenance: provenance(raw.provenance) } : {}),
    providerID,
    modelID,
    ...(typeof raw.variant === "string" ? { variant: raw.variant } : {}),
    label,
    probability,
    decision,
    matches: matches.filter((m) => !INVALID_DUBIAS_LABELS.has(m.label)),
    mismatch,
    free: raw.free === true,
    source: raw.source === "auto" || raw.source === "pill" ? raw.source : "manual",
    ...(raw.staleDetector === true ? { staleDetector: true } : {}),
    attempts: typeof raw.attempts === "number" && Number.isFinite(raw.attempts) ? Math.max(1, raw.attempts) : 1,
    checkedAt: typeof raw.checkedAt === "number" && Number.isFinite(raw.checkedAt) ? raw.checkedAt : Date.now(),
    ...(typeof raw.errorStage === "string" ? { errorStage: raw.errorStage } : {}),
    ...(typeof raw.lastErrorStage === "string" ? { lastErrorStage: raw.lastErrorStage } : {}),
    ...(typeof raw.errorMessage === "string" && raw.errorMessage.trim() ? { errorMessage: raw.errorMessage.slice(0, 240) } : {}),
    ...(ccfp ? { ccfp } : {}),
    ...(style ? { style } : {}),
    ...(history.length ? { history } : {}),
  };
}

function normalizeStyleTemplate(raw: unknown): StyleTemplate | null {
  if (!isRecord(raw)) return null;
  if (typeof raw.id !== "string" || !raw.id.trim()) return null;
  if (raw.probeVersion !== STYLE_PROBE_VERSION) return null;
  if (!Array.isArray(raw.vector) || raw.vector.length !== STYLE_VECTOR_DIM) return null;
  if (!raw.vector.every((v) => typeof v === "number" && Number.isFinite(v))) return null;
  return {
    id: normalizeModelKey(raw.id),
    displayName: typeof raw.displayName === "string" && raw.displayName.trim() ? raw.displayName : raw.id,
    family: typeof raw.family === "string" ? raw.family : null,
    providerSource: typeof raw.providerSource === "string" && raw.providerSource.trim() ? raw.providerSource : "local",
    probeVersion: STYLE_PROBE_VERSION,
    sampleCount: typeof raw.sampleCount === "number" && Number.isInteger(raw.sampleCount) && raw.sampleCount > 0 ? raw.sampleCount : 1,
    vector: raw.vector as number[],
    ...(typeof raw.intraSim === "number" && Number.isFinite(raw.intraSim) ? { intraSim: raw.intraSim } : { intraSim: null }),
    capturedAt: typeof raw.capturedAt === "number" && Number.isFinite(raw.capturedAt) ? raw.capturedAt : Date.now(),
    ...(isRecord(raw.signals) ? { signals: styleSignals(raw.signals) as unknown as StyleTemplate["signals"] } : {}),
  };
}

const ENV_REF_RE = /^\$([A-Za-z_][A-Za-z0-9_]{0,63})$/;
const ROTATION_MODES = new Set<ProviderKeyRotationMode>(["manual", "failover", "round-robin"]);
const HEALTH_STATUSES = new Set(["ok", "auth_failed", "billing_required", "rate_limited", "error", "unknown"]);

export function parseEnvRef(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const m = ENV_REF_RE.exec(value.trim());
  return m ? m[1] : null;
}

function sanitizeKeyHealth(raw: unknown): ProviderApiKeyHealth | undefined {
  if (!isRecord(raw) || typeof raw.status !== "string" || !HEALTH_STATUSES.has(raw.status)) return undefined;
  return {
    status: raw.status as ProviderApiKeyHealth["status"],
    checkedAt: typeof raw.checkedAt === "number" && Number.isFinite(raw.checkedAt) ? Math.round(raw.checkedAt) : Date.now(),
    ...(typeof raw.latencyMs === "number" && Number.isFinite(raw.latencyMs) ? { latencyMs: Math.round(raw.latencyMs) } : {}),
    ...(typeof raw.rateLimitRemaining === "string" || typeof raw.rateLimitRemaining === "number" ? { rateLimitRemaining: String(raw.rateLimitRemaining).slice(0, 64) } : {}),
    ...(typeof raw.cooldownUntil === "number" && Number.isFinite(raw.cooldownUntil) ? { cooldownUntil: Math.round(raw.cooldownUntil) } : {}),
    ...(typeof raw.message === "string" && raw.message.trim() ? { message: raw.message.trim().slice(0, 160) } : {}),
  };
}

interface StoredProviderKeySlot {
  readonly id: string;
  readonly label: string;
  readonly key: string;
  readonly source?: "stored" | "env";
  readonly envVar?: string;
  readonly createdAt: number;
  health?: ProviderApiKeyHealth;
}

interface StoredProviderKeyBucket {
  activeId: string | null;
  rotation?: ProviderKeyRotationMode;
  keys: StoredProviderKeySlot[];
}

export function maskApiKey(raw: string): string {
  const text = String(raw ?? "").trim();
  if (!text) return "";
  if (text.length <= 8) return `${text.slice(0, 2)}••••`;
  const prefix = text.slice(0, Math.min(6, text.length - 4));
  const suffix = text.slice(-4);
  return `${prefix}…${suffix}`;
}

function resolveSlotSecret(slot: StoredProviderKeySlot): string {
  if (slot.source === "env" && slot.envVar) {
    return process.env[slot.envVar] ?? "";
  }
  return slot.key;
}

function summarizeKeyBucket(bucket: StoredProviderKeyBucket | undefined): {
  readonly activeApiKeyId: string | null;
  readonly keyRotation: ProviderKeyRotationMode;
  readonly apiKeys: ProviderApiKeySummary[];
} {
  const keyRotation: ProviderKeyRotationMode = bucket?.rotation && ROTATION_MODES.has(bucket.rotation) ? bucket.rotation : "manual";
  if (!bucket || bucket.keys.length === 0) return { activeApiKeyId: null, keyRotation, apiKeys: [] };
  const activeId = bucket.keys.some((k) => k.id === bucket.activeId) ? bucket.activeId : bucket.keys[0].id;
  return {
    activeApiKeyId: activeId,
    keyRotation,
    apiKeys: bucket.keys.map((slot) => ({
      id: slot.id,
      label: slot.label,
      maskedKey: slot.source === "env" && slot.envVar ? `$${slot.envVar}` : maskApiKey(slot.key),
      active: slot.id === activeId,
      source: slot.source === "env" ? "env" : "stored",
      ...(slot.source === "env" && slot.envVar ? { envVar: slot.envVar } : {}),
      createdAt: slot.createdAt,
      ...(slot.health ? { health: slot.health } : {}),
    })),
  };
}

export class StudioStore {
  private readonly backend: StorageBackendLike | undefined;
  private readonly defaults: StudioSettings;
  private settingsCache: StudioSettings | null = null;
  private verificationCache: Record<string, VerificationRecord> | null = null;
  private styleBankCache: Record<string, StyleTemplate> | null = null;
  private providerKeysCache: Record<string, StoredProviderKeyBucket> | null = null;
  private writeQueue: Promise<unknown> = Promise.resolve();

  constructor(backend: StorageBackendLike | undefined, options: PluginOptionsSnapshot) {
    this.backend = backend;
    this.defaults = defaultSettings(options);
  }

  private serialize<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.writeQueue.then(fn, fn);
    this.writeQueue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  async getSettings(): Promise<StudioSettings> {
    if (this.settingsCache) return this.settingsCache;
    if (!this.backend) {
      this.settingsCache = this.defaults;
      return this.settingsCache;
    }
    try {
      const raw = await this.backend.get(SETTINGS_KEY);
      this.settingsCache = sanitizeSettings(raw, this.defaults);
    } catch {
      this.settingsCache = this.defaults;
    }
    return this.settingsCache;
  }

  async updateSettings(patch: SettingsUpdatePatch): Promise<StudioSettings> {
    return this.serialize(async () => {
      // Do not overwrite persisted settings with the read-only fallback on a failed read.
      const current = this.backend ? sanitizeSettings(await this.backend.get(SETTINGS_KEY), this.defaults) : await this.getSettings();
      // aaMatches maps are never accepted from callers; only validated aaMatch / aaMatchBatch entries merge.
      const { aaMatch, aaMatchBatch, providerVisibility, modelVisibility, limitOverride, ...rest } = patch ?? {};
      if (Object.hasOwn(rest, "hiddenProviderIDs") || Object.hasOwn(rest, "hiddenModelRefs") || Object.hasOwn(rest, "limitOverrides")) {
        throw Object.assign(new Error("Update one provider or model at a time."), { code: "invalid_input" });
      }
      const aaMatches = { ...(current.aaMatches ?? {}) };
      const limitOverrides = { ...(current.limitOverrides ?? {}) };
      if (limitOverride !== undefined) {
        const validated = validateLimitOverride(limitOverride);
        if (Object.keys(validated.limits).length) limitOverrides[validated.key] = validated.limits;
        else delete limitOverrides[validated.key];
        if (Object.keys(limitOverrides).length > MAX_LIMIT_OVERRIDES) {
          throw Object.assign(new Error("Token limit override limit reached."), { code: "invalid_input" });
        }
      }
      const pendingPatches: AAMatchPatch[] = [];
      if (aaMatch !== undefined) pendingPatches.push(validateAaMatch(aaMatch));
      if (aaMatchBatch !== undefined) {
        if (!Array.isArray(aaMatchBatch) || aaMatchBatch.length === 0 || aaMatchBatch.length > 100) {
          throw Object.assign(new Error("Invalid AA match batch update."), { code: "invalid_input" });
        }
        for (const item of aaMatchBatch) pendingPatches.push(validateAaMatch(item));
      }
      for (const valid of pendingPatches) {
        const ref = modelRef({ providerID: valid.providerID, id: valid.modelID });
        if (valid.id) {
          if (!(ref in aaMatches) && Object.keys(aaMatches).length >= AA_MATCHES_LIMIT) {
            throw Object.assign(new Error("AA match limit reached."), { code: "invalid_input" });
          }
          aaMatches[ref] = valid.id;
        } else {
          delete aaMatches[ref];
        }
      }
      const merged = sanitizeSettings(
        {
          ...current,
          ...rest,
          providerDiscoverOverrides: rest.providerDiscoverOverrides ?? current.providerDiscoverOverrides,
          hiddenProviderIDs: updateVisibility(current.hiddenProviderIDs, providerVisibility, "provider"),
          hiddenModelRefs: updateVisibility(current.hiddenModelRefs, modelVisibility, "model"),
          limitOverrides,
          aaMatches,
        },
        this.defaults,
      );
      // Persist before caching: a failed write must surface and leave current settings intact.
      if (this.backend) {
        await this.backend.set(SETTINGS_KEY, merged);
      }
      this.settingsCache = merged;
      return merged;
    });
  }

  async setProviderDiscoverOverride(providerID: string, discover: boolean | undefined): Promise<StudioSettings> {
    const current = await this.getSettings();
    const nextOverrides = { ...current.providerDiscoverOverrides };
    if (discover === undefined) delete nextOverrides[providerID];
    else nextOverrides[providerID] = discover;
    return this.updateSettings({ providerDiscoverOverrides: nextOverrides });
  }

  async getModelEndpoints(): Promise<Record<string, ModelEndpointMode>> {
    const raw = await this.backend?.get(MODEL_ENDPOINTS_KEY);
    if (!isRecord(raw)) return {};
    return Object.fromEntries(Object.entries(raw).filter((entry): entry is [string, ModelEndpointMode] => {
      const [ref, mode] = entry;
      if (!isEndpointMode(mode) || mode === "auto" || ref.length > 2048) return false;
      try {
        const ids = JSON.parse(ref);
        return Array.isArray(ids) && ids.length === 2 && ids.every(id => typeof id === "string" && id.length > 0);
      } catch { return false; }
    }));
  }

  async setModelEndpoint(ref: string, mode: ModelEndpointMode): Promise<Record<string, ModelEndpointMode>> {
    return this.serialize(async () => {
      if (!this.backend) throw new Error("Persistent endpoint storage unavailable");
      const next = await this.getModelEndpoints();
      if (mode === "auto") delete next[ref];
      else next[ref] = mode;
      await this.backend.set(MODEL_ENDPOINTS_KEY, next);
      return next;
    });
  }

  async listQuickTests(): Promise<Record<string, QuickTestRecord>> {
    const raw = await this.backend?.get(QUICK_TESTS_KEY);
    if (!isRecord(raw)) return {};
    const entries: [string, QuickTestRecord][] = [];
    for (const [ref, value] of Object.entries(raw)) {
      if (!isRecord(value)) continue;
      const record = normalizeQuickTest(value, value.checkedAt);
      if (!record || ref !== modelRef({ providerID: record.providerID, id: record.modelID })) continue;
      const failures = readFailures(value.failures);
      entries.push([ref, failures.length ? { ...record, failures } : record]);
    }
    entries.sort((a, b) => b[1].checkedAt - a[1].checkedAt);
    return Object.fromEntries(entries.slice(0, QUICK_TEST_LIMIT));
  }

  async saveQuickTest(input: unknown): Promise<QuickTestRecord> {
    return this.serialize(async () => {
      const record = normalizeQuickTest(input, Date.now());
      const raw = isRecord(input) ? input.diagnostic : undefined;
      const diagnostic = isRecord(raw) ? projectDiagnostic(raw) : undefined;
      const invalidDiagnostic = raw !== undefined && (!isRecord(raw) || !diagnostic || record?.status !== "error" ||
        ["hint", "elapsedMs", "tag", "name", "reason", "causeName", "causeStatus"].some(k => Object.hasOwn(raw, k) && !Object.hasOwn(diagnostic, k)));
      if (!record || invalidDiagnostic) {
        throw Object.assign(new Error("Invalid quick test result."), { code: "invalid_input" });
      }
      if (!this.backend) throw new Error("Persistent quick test storage unavailable");
      const records = await this.listQuickTests();
      const ref = modelRef({ providerID: record.providerID, id: record.modelID });
      const previous = records[ref];
      const failures = [...(previous?.failures ?? [])];
      // Older clients only saved a timestamp and HTTP code. Keep that evidence,
      // but never infer technical labels or duration for those tests.
      if (previous?.status === "error" && !failures.length) failures.push(failureOf(previous));
      if (record.status === "error") failures.unshift(failureOf(record, diagnostic));
      const saved = failures.length ? { ...record, failures: failures.slice(0, FAILURE_LIMIT) } : record;
      delete records[ref];
      // Insert first so an update wins even when timestamps tie.
      const retained = Object.fromEntries(Object.entries(records).slice(0, QUICK_TEST_LIMIT - 1));
      await this.backend.set(QUICK_TESTS_KEY, { [ref]: saved, ...retained });
      return saved;
    });
  }

  async listVerifications(): Promise<Record<string, VerificationRecord>> {
    if (this.verificationCache) return { ...this.verificationCache };
    const loaded: Record<string, VerificationRecord> = {};
    if (this.backend) {
      try {
        const raw = await this.backend.get(VERIFICATION_KEY);
        if (isRecord(raw)) {
          for (const [ref, entry] of Object.entries(raw)) {
            const normalized = normalizeVerificationEntry(ref, entry);
            if (normalized) loaded[ref] = normalized;
          }
        }
      } catch {
        throw new Error('Verification history could not be read. No changes were saved.');
      }
    }
    this.verificationCache = loaded;
    return { ...loaded };
  }

  private async pruneAndPersist(records: Record<string, VerificationRecord>): Promise<void> {
    const refs = Object.keys(records);
    if (refs.length > VERIFICATION_LIMIT) {
      refs.sort((a, b) => (records[a]?.checkedAt ?? 0) - (records[b]?.checkedAt ?? 0));
      for (const stale of refs.slice(0, refs.length - VERIFICATION_LIMIT)) {
        delete records[stale];
      }
    }
    if (this.backend) await this.backend.set(VERIFICATION_KEY, records);
    this.verificationCache = records;
  }

  async saveVerification(ref: string, entry: Partial<VerificationRecord>): Promise<VerificationRecord> {
    return this.serialize(async () => {
      const records = await this.listVerifications();
      const prev = records[ref];
      const normalized = normalizeVerificationEntry(ref, {
        ...entry,
        checkedAt: entry.checkedAt ?? Date.now(),
        attempts: entry.attempts ?? (prev?.attempts ?? 0) + 1,
      });
      if (!normalized) throw new Error("Invalid verification record");

      const prevHistory = prev?.history ?? [];
      const summary=normalized.audit && {...normalized.audit};
      if (summary) delete summary.probes;
      const newHistItem: VerificationHistoryEntry = {
        ...(normalized.staleDetector ? {staleDetector:true} : {}),
        ...(normalized.evidence ? {evidence:evidence(normalized.evidence)} : {}),
        ...(summary ? {audit:summary} : {}),
        ...(normalized.provenance ? { provenance: normalized.provenance } : {}),
        checkedAt: normalized.checkedAt,
        label: normalized.label,
        probability: normalized.probability,
        decision: normalized.decision,
        mismatch: normalized.mismatch,
      };
      const history = [newHistItem, ...prevHistory].slice(0, HISTORY_LIMIT);
      const saved: VerificationRecord = { ...normalized, history };
      records[ref] = saved;
      await this.pruneAndPersist(records);
      return saved;
    });
  }

  async importVerifications(
    incoming: Record<string, Partial<VerificationRecord>>,
  ): Promise<{ readonly imported: number; readonly total: number }> {
    return this.serialize(async () => {
      const records = await this.listVerifications();
      let imported = 0;
      for (const [ref, raw] of Object.entries(incoming)) {
        const normalized = normalizeVerificationEntry(ref, raw);
        if (!normalized) continue;
        const existing = records[ref];
        if (!existing || normalized.checkedAt > existing.checkedAt) {
          records[ref] = normalized;
          imported++;
        }
      }
      if (imported > 0) await this.pruneAndPersist(records);
      return { imported, total: Object.keys(records).length };
    });
  }

  async clearVerifications(ref?: string): Promise<void> {
    return this.serialize(async () => {
      const records = await this.listVerifications();
      if (ref) {
        delete records[ref];
        await this.pruneAndPersist(records);
        return;
      }
      if (this.backend?.remove) {
        await this.backend.remove(VERIFICATION_KEY);
      } else if (this.backend) {
        await this.backend.set(VERIFICATION_KEY, {});
      }
      this.verificationCache = {};
    });
  }

  private async loadUserStyleBank(): Promise<Record<string, StyleTemplate>> {
    if (this.styleBankCache) return { ...this.styleBankCache };
    const loaded: Record<string, StyleTemplate> = {};
    if (this.backend) {
      try {
        const raw = await this.backend.get(STYLE_BANK_KEY);
        if (isRecord(raw)) {
          for (const [k, entry] of Object.entries(raw)) {
            const norm = normalizeStyleTemplate(entry);
            if (norm) loaded[norm.id || normalizeModelKey(k)] = norm;
          }
        }
      } catch {
        // start empty on read failure
      }
    }
    this.styleBankCache = loaded;
    return { ...loaded };
  }

  async listStyleBank(): Promise<StyleTemplate[]> {
    const userBank = await this.loadUserStyleBank();
    const merged = new Map<string, StyleTemplate>();
    for (const seed of SEED_STYLE_TEMPLATES) {
      merged.set(normalizeModelKey(seed.id), seed);
    }
    for (const [id, tpl] of Object.entries(userBank)) {
      merged.set(id, tpl);
    }
    return [...merged.values()].sort((a, b) => b.capturedAt - a.capturedAt);
  }

  async enrollStyleTemplate(input: {
    readonly id: string;
    readonly displayName?: string;
    readonly family?: string | null;
    readonly providerSource: string;
    readonly vector: readonly number[];
    readonly signals?: StyleTemplate["signals"];
  }): Promise<{ readonly template: StyleTemplate; readonly bank: StyleTemplate[] }> {
    return this.serialize(async () => {
      if (!Array.isArray(input.vector) || input.vector.length !== STYLE_VECTOR_DIM) {
        throw new Error(`Invalid style vector length (expected ${STYLE_VECTOR_DIM}).`);
      }
      const key = normalizeModelKey(input.id);
      if (!key) throw new Error("Invalid model ID for style bank enrollment.");
      const userBank = await this.loadUserStyleBank();
      const seedExisting = SEED_STYLE_TEMPLATES.find((s) => normalizeModelKey(s.id) === key);
      const merged = mergeStyleTemplate(userBank[key] ?? seedExisting, {
        id: key,
        displayName: input.displayName?.trim() || input.id,
        family: input.family ?? null,
        providerSource: input.providerSource,
        vector: input.vector,
        ...(input.signals ? { signals: input.signals } : {}),
      });
      userBank[key] = merged;
      const keys = Object.keys(userBank);
      if (keys.length > STYLE_BANK_LIMIT) {
        keys.sort((a, b) => (userBank[a]?.capturedAt ?? 0) - (userBank[b]?.capturedAt ?? 0));
        for (const stale of keys.slice(0, keys.length - STYLE_BANK_LIMIT)) delete userBank[stale];
      }
      this.styleBankCache = userBank;
      if (this.backend) await this.backend.set(STYLE_BANK_KEY, userBank).catch(() => {});
      return { template: merged, bank: await this.listStyleBank() };
    });
  }

  async removeStyleTemplate(id: string): Promise<StyleTemplate[]> {
    return this.serialize(async () => {
      const key = normalizeModelKey(id);
      const userBank = await this.loadUserStyleBank();
      if (key && key in userBank) {
        delete userBank[key];
        this.styleBankCache = userBank;
        if (this.backend) await this.backend.set(STYLE_BANK_KEY, userBank).catch(() => {});
      }
      return this.listStyleBank();
    });
  }

  private async loadProviderKeysRaw(): Promise<Record<string, StoredProviderKeyBucket>> {
    if (this.providerKeysCache) return this.providerKeysCache;
    const loaded: Record<string, StoredProviderKeyBucket> = {};
    if (this.backend) {
      try {
        const raw = await this.backend.get(PROVIDER_KEYS_KEY);
        if (isRecord(raw)) {
          for (const [providerID, bucket] of Object.entries(raw)) {
            if (!isRecord(bucket) || !Array.isArray(bucket.keys)) continue;
            const keys: StoredProviderKeySlot[] = [];
            for (const slot of bucket.keys) {
              if (!isRecord(slot) || typeof slot.id !== "string") continue;
              const isEnv = slot.source === "env" && typeof slot.envVar === "string" && slot.envVar.trim();
              if (!isEnv && (typeof slot.key !== "string" || !slot.key.trim())) continue;
              const health = sanitizeKeyHealth(slot.health);
              keys.push({
                id: slot.id,
                label: typeof slot.label === "string" && slot.label.trim() ? slot.label.trim().slice(0, 64) : "Key",
                key: isEnv ? `$${String(slot.envVar).trim()}` : (slot.key as string),
                ...(isEnv ? { source: "env" as const, envVar: String(slot.envVar).trim() } : { source: "stored" as const }),
                createdAt: typeof slot.createdAt === "number" && Number.isFinite(slot.createdAt) ? slot.createdAt : Date.now(),
                ...(health ? { health } : {}),
              });
            }
            if (keys.length > 0 || (typeof bucket.rotation === "string" && ROTATION_MODES.has(bucket.rotation as ProviderKeyRotationMode))) {
              const activeId = typeof bucket.activeId === "string" && keys.some((k) => k.id === bucket.activeId)
                ? bucket.activeId
                : (keys[0]?.id ?? null);
              loaded[providerID] = {
                activeId,
                rotation: typeof bucket.rotation === "string" && ROTATION_MODES.has(bucket.rotation as ProviderKeyRotationMode)
                  ? (bucket.rotation as ProviderKeyRotationMode)
                  : "manual",
                keys,
              };
            }
          }
        }
      } catch {
        // start empty on read failure
      }
    }
    this.providerKeysCache = loaded;
    return loaded;
  }

  private async persistProviderKeys(next: Record<string, StoredProviderKeyBucket>): Promise<void> {
    this.providerKeysCache = next;
    if (this.backend) {
      await this.backend.set(PROVIDER_KEYS_KEY, next);
    }
  }

  async listProviderKeys(): Promise<Record<string, { readonly activeApiKeyId: string | null; readonly keyRotation: ProviderKeyRotationMode; readonly apiKeys: ProviderApiKeySummary[] }>> {
    const raw = await this.loadProviderKeysRaw();
    const out: Record<string, { readonly activeApiKeyId: string | null; readonly keyRotation: ProviderKeyRotationMode; readonly apiKeys: ProviderApiKeySummary[] }> = {};
    for (const [providerID, bucket] of Object.entries(raw)) {
      const summary = summarizeKeyBucket(bucket);
      if (summary.apiKeys.length > 0 || summary.keyRotation !== "manual") out[providerID] = summary;
    }
    return out;
  }

  async resolveProviderKey(providerID: string, keyId: string): Promise<string | null> {
    const raw = await this.loadProviderKeysRaw();
    const slot = raw[providerID]?.keys.find((k) => k.id === keyId);
    if (!slot) return null;
    const resolved = resolveSlotSecret(slot);
    return resolved || null;
  }

  async recordProviderKeyHealth(providerID: string, keyId: string, health: ProviderApiKeyHealth): Promise<void> {
    const sanitized = sanitizeKeyHealth(health);
    if (!sanitized) return;
    await this.serialize(async () => {
      const raw = await this.loadProviderKeysRaw();
      const bucket = raw[providerID];
      if (!bucket) return;
      const keys = bucket.keys.map((slot) => (slot.id === keyId ? { ...slot, health: sanitized } : slot));
      await this.persistProviderKeys({ ...raw, [providerID]: { ...bucket, keys } });
    });
  }

  private buildSlot(label: string, rawApiKey: string, createdAt: number): StoredProviderKeySlot {
    const envVar = parseEnvRef(rawApiKey);
    if (envVar) {
      return { id: randomUUID(), label, key: `$${envVar}`, source: "env", envVar, createdAt };
    }
    return { id: randomUUID(), label, key: rawApiKey, source: "stored", createdAt };
  }

  async addProviderKey(
    providerID: string,
    input: { readonly label: string; readonly apiKey: string; readonly activate?: boolean },
    existingActiveKey?: string,
  ): Promise<{
    readonly activeApiKeyId: string | null;
    readonly keyRotation: ProviderKeyRotationMode;
    readonly apiKeys: ProviderApiKeySummary[];
    readonly activeKeyValue: string | null;
  }> {
    return this.serialize(async () => {
      const label = boundedId(input.label?.trim(), 64);
      const apiKey = typeof input.apiKey === "string" ? input.apiKey.trim() : "";
      if (!label) throw new Error("API key label is required (max 64 characters).");
      if (!apiKey || apiKey.length > 4096 || CONTROL_CHARS.test(apiKey)) {
        throw new Error("Invalid API key value.");
      }
      const raw = await this.loadProviderKeysRaw();
      const bucket: StoredProviderKeyBucket = raw[providerID]
        ? { activeId: raw[providerID].activeId, rotation: raw[providerID].rotation ?? "manual", keys: [...raw[providerID].keys] }
        : { activeId: null, rotation: "manual", keys: [] };
      if (existingActiveKey && existingActiveKey.trim() && !bucket.keys.some((k) => k.key === existingActiveKey.trim())) {
        const preservedId = randomUUID();
        bucket.keys.push({ id: preservedId, label: "Default", key: existingActiveKey.trim(), source: "stored", createdAt: Date.now() - 1 });
        if (!bucket.activeId) bucket.activeId = preservedId;
      }
      if (bucket.keys.length >= PROVIDER_KEYS_PER_PROVIDER_LIMIT) {
        throw new Error(`Maximum of ${PROVIDER_KEYS_PER_PROVIDER_LIMIT} API keys reached for '${providerID}'.`);
      }
      const newSlot = this.buildSlot(label, apiKey, Date.now());
      bucket.keys.push(newSlot);
      const shouldActivate = input.activate !== false || !bucket.activeId;
      if (shouldActivate) bucket.activeId = newSlot.id;
      const next = { ...raw, [providerID]: bucket };
      await this.persistProviderKeys(next);
      const summary = summarizeKeyBucket(bucket);
      const activeSlot = bucket.keys.find((k) => k.id === summary.activeApiKeyId);
      return { ...summary, activeKeyValue: activeSlot ? resolveSlotSecret(activeSlot) || null : null };
    });
  }

  /**
   * Adopt the credential currently used by OpenCode without requiring the user
   * to re-enter it. This keeps the provider editor and the host credential
   * store in sync while preserving any previously named keys.
   */
  async ensureProviderKey(
    providerID: string,
    apiKey: string,
    label = "OpenCode active",
  ): Promise<{
    readonly activeApiKeyId: string | null;
    readonly keyRotation: ProviderKeyRotationMode;
    readonly apiKeys: ProviderApiKeySummary[];
  }> {
    return this.serialize(async () => {
      const key = typeof apiKey === "string" ? apiKey.trim() : "";
      if (!key || key.length > 4096 || CONTROL_CHARS.test(key)) throw new Error("Invalid API key value.");
      const raw = await this.loadProviderKeysRaw();
      const previous = raw[providerID];
      const bucket: StoredProviderKeyBucket = previous
        ? { activeId: previous.activeId, rotation: previous.rotation ?? "manual", keys: [...previous.keys] }
        : { activeId: null, rotation: "manual", keys: [] };
      const existing = bucket.keys.find((slot) => resolveSlotSecret(slot) === key);
      const target = existing ?? this.buildSlot(label, key, Date.now());
      if (!existing) bucket.keys.push(target);
      const changed = !existing || bucket.activeId !== target.id;
      bucket.activeId = target.id;
      if (changed) await this.persistProviderKeys({ ...raw, [providerID]: bucket });
      return summarizeKeyBucket(bucket);
    });
  }

  async importProviderKeys(
    providerID: string,
    entries: ReadonlyArray<{ readonly label: string; readonly apiKey: string }>,
    activateFirst = false,
    existingActiveKey?: string,
  ): Promise<{
    readonly imported: number;
    readonly activeApiKeyId: string | null;
    readonly keyRotation: ProviderKeyRotationMode;
    readonly apiKeys: ProviderApiKeySummary[];
    readonly activeKeyValue: string | null;
  }> {
    return this.serialize(async () => {
      if (!Array.isArray(entries) || entries.length === 0 || entries.length > 50) {
        throw new Error("Provide between 1 and 50 API key entries.");
      }
      const now = Date.now();
      const prepared = entries.map((item, idx) => {
        const label = boundedId(item.label?.trim(), 64);
        const apiKey = typeof item.apiKey === "string" ? item.apiKey.trim() : "";
        if (!label) throw new Error("API key label is required (max 64 characters).");
        if (!apiKey || apiKey.length > 4096 || CONTROL_CHARS.test(apiKey)) {
          throw new Error("Invalid API key value.");
        }
        return this.buildSlot(label, apiKey, now + idx);
      });
      const raw = await this.loadProviderKeysRaw();
      const bucket: StoredProviderKeyBucket = raw[providerID]
        ? { activeId: raw[providerID].activeId, rotation: raw[providerID].rotation ?? "manual", keys: [...raw[providerID].keys] }
        : { activeId: null, rotation: "manual", keys: [] };
      if (existingActiveKey && existingActiveKey.trim() && !bucket.keys.some((k) => k.key === existingActiveKey.trim())) {
        const preservedId = randomUUID();
        bucket.keys.push({ id: preservedId, label: "Default", key: existingActiveKey.trim(), source: "stored", createdAt: now - 1 });
        if (!bucket.activeId) bucket.activeId = preservedId;
      }
      let imported = 0;
      let firstId: string | null = null;
      for (const slot of prepared) {
        if (bucket.keys.some((k) => (slot.envVar ? k.envVar === slot.envVar : k.key === slot.key))) continue;
        if (bucket.keys.length >= PROVIDER_KEYS_PER_PROVIDER_LIMIT) {
          throw new Error(`Maximum of ${PROVIDER_KEYS_PER_PROVIDER_LIMIT} API keys reached for '${providerID}'.`);
        }
        bucket.keys.push(slot);
        if (!firstId) firstId = slot.id;
        imported++;
      }
      if (activateFirst && firstId) bucket.activeId = firstId;
      else if (!bucket.activeId && bucket.keys.length > 0) bucket.activeId = bucket.keys[0].id;
      await this.persistProviderKeys({ ...raw, [providerID]: bucket });
      const summary = summarizeKeyBucket(bucket);
      const activeSlot = bucket.keys.find((k) => k.id === summary.activeApiKeyId);
      return { imported, ...summary, activeKeyValue: activeSlot ? resolveSlotSecret(activeSlot) || null : null };
    });
  }

  async setProviderKeyPolicy(
    providerID: string,
    rotation: ProviderKeyRotationMode,
  ): Promise<{ readonly activeApiKeyId: string | null; readonly keyRotation: ProviderKeyRotationMode; readonly apiKeys: ProviderApiKeySummary[] }> {
    if (!ROTATION_MODES.has(rotation)) throw new Error("Invalid key rotation mode.");
    return this.serialize(async () => {
      const raw = await this.loadProviderKeysRaw();
      const bucket: StoredProviderKeyBucket = raw[providerID]
        ? { ...raw[providerID], rotation }
        : { activeId: null, rotation, keys: [] };
      await this.persistProviderKeys({ ...raw, [providerID]: bucket });
      return summarizeKeyBucket(bucket);
    });
  }

  async rotateProviderKey(
    providerID: string,
    options: { readonly reason?: "manual" | "rate_limited" | "billing_required" | "auth_failed"; readonly cooldownSeconds?: number } = {},
  ): Promise<{
    readonly activeApiKeyId: string | null;
    readonly keyRotation: ProviderKeyRotationMode;
    readonly apiKeys: ProviderApiKeySummary[];
    readonly selectedKeyValue: string;
    readonly selectedLabel: string;
  }> {
    return this.serialize(async () => {
      const raw = await this.loadProviderKeysRaw();
      const bucket = raw[providerID];
      if (!bucket || bucket.keys.length < 2) throw new Error("Add at least two API keys to rotate credentials.");
      const now = Date.now();
      const reason = options.reason ?? "manual";
      const cdSec = options.cooldownSeconds ?? (reason === "rate_limited" ? 60 : reason === "manual" ? 0 : 300);
      const keys = bucket.keys.map((k) => ({ ...k }));
      let curIdx = keys.findIndex((k) => k.id === bucket.activeId);
      if (curIdx < 0) curIdx = 0;
      if (reason !== "manual") {
        keys[curIdx].health = {
          ...(keys[curIdx].health ?? { status: reason }),
          status: reason,
          checkedAt: now,
          ...(cdSec > 0 ? { cooldownUntil: now + cdSec * 1000 } : {}),
        };
      }
      const order = Array.from({ length: keys.length - 1 }, (_, i) => (curIdx + 1 + i) % keys.length);
      let nextIdx = order.find((idx) => !keys[idx].health?.cooldownUntil || keys[idx].health!.cooldownUntil! <= now);
      if (nextIdx === undefined) {
        nextIdx = order.reduce((best, idx) => ((keys[idx].health?.cooldownUntil ?? 0) < (keys[best].health?.cooldownUntil ?? 0) ? idx : best), order[0]);
      }
      const target = keys[nextIdx];
      const updatedBucket: StoredProviderKeyBucket = { activeId: target.id, rotation: bucket.rotation ?? "manual", keys };
      await this.persistProviderKeys({ ...raw, [providerID]: updatedBucket });
      return { ...summarizeKeyBucket(updatedBucket), selectedKeyValue: resolveSlotSecret(target), selectedLabel: target.label };
    });
  }

  async selectProviderKey(
    providerID: string,
    keyId: string,
    existingActiveKey?: string,
  ): Promise<{
    readonly activeApiKeyId: string | null;
    readonly keyRotation: ProviderKeyRotationMode;
    readonly apiKeys: ProviderApiKeySummary[];
    readonly selectedKeyValue: string;
  }> {
    return this.serialize(async () => {
      const raw = await this.loadProviderKeysRaw();
      const bucket = raw[providerID];
      if (!bucket) throw new Error(`No saved API keys found for '${providerID}'.`);
      const target = bucket.keys.find((k) => k.id === keyId);
      if (!target) throw new Error("Selected API key was not found.");
      const keys = [...bucket.keys];
      if (existingActiveKey && existingActiveKey.trim() && !keys.some((k) => k.key === existingActiveKey.trim())) {
        keys.push({ id: randomUUID(), label: "Previous", key: existingActiveKey.trim(), source: "stored", createdAt: Date.now() - 1 });
      }
      const updatedBucket: StoredProviderKeyBucket = { activeId: target.id, rotation: bucket.rotation ?? "manual", keys };
      await this.persistProviderKeys({ ...raw, [providerID]: updatedBucket });
      return { ...summarizeKeyBucket(updatedBucket), selectedKeyValue: resolveSlotSecret(target) };
    });
  }

  async removeProviderKey(
    providerID: string,
    keyId: string,
  ): Promise<{
    readonly activeApiKeyId: string | null;
    readonly keyRotation: ProviderKeyRotationMode;
    readonly apiKeys: ProviderApiKeySummary[];
    readonly nextActiveKeyValue: string | null;
    readonly removedWasActive: boolean;
  }> {
    return this.serialize(async () => {
      const raw = await this.loadProviderKeysRaw();
      const bucket = raw[providerID];
      if (!bucket || !bucket.keys.some((k) => k.id === keyId)) {
        throw new Error("API key was not found.");
      }
      const removedWasActive = bucket.activeId === keyId;
      const remaining = bucket.keys.filter((k) => k.id !== keyId);
      const next = { ...raw };
      if (remaining.length === 0) {
        delete next[providerID];
        await this.persistProviderKeys(next);
        return { activeApiKeyId: null, keyRotation: bucket.rotation ?? "manual", apiKeys: [], nextActiveKeyValue: null, removedWasActive };
      }
      const activeId = removedWasActive ? remaining[0].id : (bucket.activeId ?? remaining[0].id);
      const updatedBucket: StoredProviderKeyBucket = { activeId, rotation: bucket.rotation ?? "manual", keys: remaining };
      next[providerID] = updatedBucket;
      await this.persistProviderKeys(next);
      const summary = summarizeKeyBucket(updatedBucket);
      const activeSlot = remaining.find((k) => k.id === summary.activeApiKeyId);
      return { ...summary, nextActiveKeyValue: activeSlot ? resolveSlotSecret(activeSlot) || null : null, removedWasActive };
    });
  }
}
