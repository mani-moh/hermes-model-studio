import type { CatalogModel, VerificationMatch, VerificationMismatch, VerificationRecord, VerificationMethod, VerificationEvidence } from "./types.js";

export function isConfigZeroUnverified(model: Pick<CatalogModel, "id" | "price">): boolean {
  return (
    model.price?.input === 0 &&
    model.price?.output === 0 &&
    model.price?.source !== "Provider API" &&
    !/(:free|-free)$/i.test(model.id)
  );
}

/**
 * Only treats models as confirmed free when the provider API explicitly reports
 * zero input and output prices, or the model ID explicitly carries a `:free` /
 * `-free` tier suffix. Config/discovery `$0` defaults are excluded.
 */
export function isConfirmedFreeModel(
  model: Pick<CatalogModel, "id" | "price">,
): boolean {
  if (!model.price || model.price.input !== 0 || model.price.output !== 0) {
    return /(:free|-free)$/i.test(model.id);
  }
  if (model.price.source === "Provider API") return true;
  return /(:free|-free)$/i.test(model.id);
}

const FAMILY_RULES: ReadonlyArray<readonly [string, RegExp]> = [
  ["claude", /\bclaude\b|anthropic/i],
  ["gpt-oss", /\bgpt[-_.\s]?oss\b/i],
  ["gpt", /\bgpt[-_.\s]?\d|\bo[134](?:-|\b)|chatgpt|openai/i],
  ["gemini", /\bgemini\b/i],
  ["gemma", /\bgemma\b/i],
  ["deepseek", /\bdeepseek\b/i],
  ["qwen", /\bqwen\b|qwq/i],
  ["llama", /\bllama\b|meta-llama/i],
  ["muse", /\bmuse\b/i],
  ["flint", /\bflint\b|\brecursive\b/i],
  ["mistral", /\bmistral\b|\bdevstral\b|\bcodestral\b|\bmixtral\b/i],
  ["glm", /\bglm\b|chatglm|zhipu|z-ai/i],
  ["grok", /\bgrok\b|xai/i],
  ["minimax", /\bminimax\b/i],
  ["kimi", /\bkimi\b|\bmoonshot\b/i],
  ["nemotron", /\bnemotron\b/i],
  ["cohere", /\bcommand\b|\bcohere\b/i],
  ["mimo", /\bmimo\b/i],
  ["phi", /\bphi[-_.\s]?\d/i],
  ["nova", /\bamazon\b.*\bnova\b|\bnova-(?:pro|lite|micro|premier)\b/i],
  ["ergo", /\bergo\b/i],
  ["jamba", /\bjamba\b/i],
  ["step", /\bstep[-_.\s]?\d/i],
  ["ernie", /\bernie\b/i],
  ["doubao", /\bdoubao\b|\bseed\b/i],
  ["hunyuan", /\bhunyuan\b|\bhy\d\b/i],
  ["openpangu", /\bopenpangu\b|\bpangu\b/i],
  ["swe", /\bswe[-_.\s]?\d/i],
  ["mercury", /\bmercury\b/i],
  ["lfm", /\blfm\b|\bliquid\b/i],
];

// Routing/umbrella aliases advertise no single model family, so any detected model is plausible.
// Do NOT match tier suffixes like `:free` on real models (e.g. `meta/muse-ember-1.1:free`).
const GENERIC_ALIAS = /^(?:openrouter\/free|free-coding|auto|free|router|default|fallback)$/i;

function isGenericAlias(modelId: string): boolean {
  const trimmed = modelId.trim();
  if (GENERIC_ALIAS.test(trimmed)) return true;
  const slash = trimmed.lastIndexOf("/");
  const base = slash >= 0 ? trimmed.slice(slash + 1) : trimmed;
  return GENERIC_ALIAS.test(base);
}

export function normalizedSlug(value: string | null | undefined): string {
  if (!value) return "";
  const cleaned = value
    .trim()
    .toLowerCase()
    .replace(/^~/, "")
    .replace(/(:free|-free)$/i, "");
  const slash = cleaned.lastIndexOf("/");
  return (slash >= 0 ? cleaned.slice(slash + 1) : cleaned).replace(/[^a-z0-9]+/g, "-");
}

export function validSamples(value: unknown): value is NonNullable<VerificationEvidence['samples']> {
  return Array.isArray(value) && value.length > 0 && value.length <= 3 && value.every(s =>
    Number.isInteger(s?.expected_count) && s.expected_count >= 292 && s.expected_count <= 332 &&
    Array.isArray(s.numbers) && s.numbers.length >= Math.ceil(s.expected_count * .55) && s.numbers.length <= 512 &&
    s.numbers.every((n: number) => Number.isInteger(n) && n >= 1 && n <= 355)) &&
    new Set(value.map(s => s.expected_count)).size === value.length && new Set(value.map(s => s.numbers.join(','))).size === value.length;
}

export function extractModelFamily(value: string | null | undefined): string | null {
  if (!value) return null;
  for (const [family, pattern] of FAMILY_RULES) {
    if (pattern.test(value)) return family;
  }
  return null;
}

export function classifyVerificationMismatch(
  model: { readonly id: string; readonly name?: string; readonly metadata?: Record<string, unknown> | null },
  topMatch: VerificationMatch | null | undefined,
  decision: string | null | undefined,
  covered?: boolean,
): VerificationMismatch {
  if (decision === "not_model" || decision === "failed" || decision === "unscorable") {
    return "unknown";
  }
  if (covered === false) return "unavailable";
  if (decision === "partial" || !topMatch || topMatch.probability == null || !Number.isFinite(topMatch.probability) || topMatch.probability < 0.5 || topMatch.probability > 1) {
    return "low_confidence";
  }

  const canonical = typeof model.metadata?.canonical_slug === "string" ? model.metadata.canonical_slug : "";
  const advertisedRaw = `${model.id} ${model.name ?? ""} ${canonical}`;
  if (isGenericAlias(model.id)) {
    return "unknown";
  }

  // Direct slug match catches models whose family is newer than FAMILY_RULES.
  const advSlug = normalizedSlug(model.id);
  const detSlug = normalizedSlug(topMatch.model) || normalizedSlug(topMatch.label);
  if (advSlug.length >= 4 && advSlug === detSlug && !topMatch.label.includes("/")) {
    return "match";
  }

  const advertisedFamily = extractModelFamily(advertisedRaw);
  const detectedFamily =
    extractModelFamily(topMatch.family) ??
    extractModelFamily(topMatch.label) ??
    extractModelFamily(topMatch.model);

  if (!advertisedFamily || !detectedFamily) {
    return "unknown";
  }
  if (advertisedFamily === detectedFamily) {
    return "family";
  }
  return topMatch.probability >= 0.65 ? "mismatch" : "low_confidence";
}

const verdicts = {
  exact: ["Strong exact match", "success"], family: ["Family match only", "warn"],
  ambiguous: ["Ambiguous versions", "warn"], unavailable: ["Reference unavailable", "warn"],
  insufficient: ["Insufficient evidence", "warn"], downgrade: ["Possible downgrade", "warn"],
  inconsistent: ["Inconsistent rounds", "warn"], mismatch: ["Cross-family mismatch", "danger"],
  degraded: ["Capability discrepancy", "warn"], failed: ["Verification failed", "danger"],
  historical: ["Historical route evidence", "warn"],
  preparation: ["Check did not start", "warn"],
} as const;

function verdict(kind: keyof typeof verdicts) {
  const [label, tone] = verdicts[kind];
  return {kind, label, tone};
}

/** A detector score is conditional on the bank. Require independent corroboration for green. */
export function verificationVerdict(record: VerificationRecord) {
  const {evidence, matches, decision, ccfp} = record;
  if (record.routeStale) return verdict("historical");
  if (decision === 'failed' && record.errorStage === 'preparation') return verdict('preparation');
  if (decision === "failed" || record.lastErrorStage || (!record.label && ccfp?.decision === "failed")) return verdict("failed");
  if (evidence?.covered === false) return verdict("unavailable");
  if (!evidence?.covered || evidence.valid !== 3 || record.staleDetector || decision === "partial" || !matches?.[0] ||
      !/^[a-f0-9]{64}$/.test(evidence.sha256) || !Number.isFinite(Date.parse(evidence.bankDate)) || !evidence.bankSize ||
      (evidence.secondProbability != null && (!Number.isFinite(evidence.secondProbability) || evidence.secondProbability < 0 || evidence.secondProbability > 1))) return verdict("insufficient");
  const top = matches[0];
  if (!record.modelID || typeof top.label !== 'string' || typeof top.model !== 'string' || evidence.rescored) return verdict('insufficient');
  if (record.label && record.label !== top.label) return verdict('inconsistent');
  const classification = classifyVerificationMismatch({id:record.modelID}, top, decision);
  const second = evidence.secondLabel;
  const currentRoute = record.provenance?.routeFingerprint ?? record.provenance?.route;
  const hasRoute = typeof currentRoute === "string" && /^[a-f0-9]{64}$/.test(currentRoute);
  const currentBank = evidence.sha256;
  const history = Array.isArray(record.history) ? record.history : [];
  const conflicting = hasRoute && (top.probability ?? 0) >= .8 && history.some((entry) => {
    if (!entry || entry.checkedAt >= record.checkedAt || record.checkedAt-entry.checkedAt > 7*86400000) return false;
    const route = entry.provenance?.routeFingerprint ?? entry.provenance?.route;
    return entry.provenance?.host === record.provenance?.host && route === currentRoute && entry.evidence?.sha256 === currentBank &&
      entry.evidence?.covered === true && entry.evidence.valid === 3 &&
      !entry.evidence.rescored && entry.probability != null && entry.probability >= .8 && entry.probability <= 1 &&
      !['failed','not_model','partial','unscorable'].includes(entry.decision ?? '') && !entry.staleDetector &&
      !entry.audit?.checks?.some(c=>c.status==='fail') && entry.label && entry.label !== top.label;
  });
  if (conflicting) return verdict("inconsistent");
  if (second && second !== top.label) return verdict("inconsistent");
  if (classification === "unknown" || classification === "low_confidence") return verdict("insufficient");
  const repeated = second === top.label && (evidence.secondProbability ?? 0) >= .8;
  const strong = (top.probability ?? 0) >= .8;
  if (classification === "mismatch") return verdict(repeated && strong ? "mismatch" : "insufficient");
  if (classification === 'family' && repeated && strong && ccfp?.decision === 'degraded') {
    const version = (id:string) => normalizedSlug(id).match(/^gpt-(\d+)-(\d+)-(astra|sol)$/);
    const advertised=version(record.modelID), detected=version(top.model);
    if (advertised && detected && advertised[3]===detected[3] &&
        (+detected[1]<+advertised[1] || (detected[1]===advertised[1] && +detected[2]<+advertised[2]))) return verdict('downgrade');
  }
  if (ccfp?.decision === "degraded" || ccfp?.decision === "mismatch") return verdict("degraded");
  if (classification === "family") {
    if (top.label.includes("/") || normalizedSlug(matches[1]?.model) === normalizedSlug(record.modelID)) return verdict("ambiguous");
    return verdict("family");
  }
  if (!strong || (second && !repeated) || (Array.isArray(record.audit?.checks) && record.audit.checks.some(c => c?.status === "fail"))) return verdict("ambiguous");
  if (ccfp?.decision === "failed" || ccfp?.decision === "unknown") return verdict("family");
  const complete = ccfp?.decision === "match" && ccfp.probesAnswered === ccfp.probesTotal && ccfp.probesTotal >= 8 &&
    ccfp.capabilityPassed >= 3 && ccfp.knowledgePassed >= 2 && !!ccfp.claimedIdentity && ccfp.claimedIdentity === ccfp.declaredIdentity;
  return verdict(hasRoute && (repeated || complete) ? "exact" : "family");
}

/** Upper bound on probe dispatches including retries, and indicative token budgets. */
export function verificationBudget(method: VerificationMethod, contextChars = 8192, contextSteps = 1) {
  const chars = Math.min(32000, Math.max(1024, Math.trunc(contextChars) || 8192));
  const [requests, inputTokens, outputTokens] = ({
    quick: [3, 300, 768], both: [12, 3500, 16640], deep: [50, 16000, 45056],
    context: [1, Math.ceil(chars / 2) + 100, 256], rescore: [0,0,0], resume: [4,2400,16384],
    dubias: [5,3000,20480], style: [6,3000,3072], ccfp: [8,1800,4096],
  } as const)[method];
  if (method === "context") {
    const steps = Math.min(3, Math.max(1, Math.trunc(contextSteps) || 1));
    return {requests:steps, inputTokens:inputTokens * steps, outputTokens:outputTokens * steps};
  }
  return {requests, inputTokens, outputTokens};
}

export function monitorCanContinue(record: VerificationRecord): boolean {
  if (!['exact','family'].includes(verificationVerdict(record).kind) || (record.probability ?? 0)<.8 ||
      !/^[a-f0-9]{64}$/.test(record.provenance?.routeFingerprint ?? record.provenance?.route ?? '')) return false;
  if (record.routeStale || record.decision === "failed" || record.staleDetector) return false;
  if (!record.evidence?.covered || record.evidence.valid !== 3 || record.evidence.rescored) return false;
  if (record.evidence.secondLabel && record.evidence.secondLabel !== record.label) return false;
  if (record.ccfp?.decision === "degraded" || record.ccfp?.decision === "mismatch" || record.ccfp?.decision === "failed") return false;
  return !record.audit?.checks?.some((check) => check.status === "fail");
}
