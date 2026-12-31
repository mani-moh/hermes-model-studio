import {verificationVerdict} from "./verification.js";
import type {
  AAMatchResult,
  AAModelRecord,
  CatalogModel,
  EnrichedModel,
  ExplorerFilters,
  ModelMetrics,
  TaskPreset,
  VerificationRecord,
  WorkloadConfig,
} from "./types.js";
import { isConfirmedFreeModel } from "./verification.js";
import aliasTable from "./aa-aliases.json" with { type: "json" };

export const DEFAULT_BENCHMARK = "artificial_analysis_intelligence_index";

const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
const nonnegative = (value: unknown): value is number => finite(value) && value >= 0;

const normalizeName = (value: unknown): string =>
  String(value ?? "")
    .toLowerCase()
    .trim()
    .replace(/(?<=\d)\.(?=\d)/g, "-")
    .replace(/[ _]+/g, "-")
    .replace(/[/,:]+/g, "-")
    .replace(/[()]/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "");

export const modelRef = (model: { readonly providerID: string; readonly id: string }): string =>
  JSON.stringify([model.providerID, model.id]);

// The Rune/PsychoScript VM has no Intl global; explorer is bundled into gui/init.js,
// so constructing a Collator unguarded at module load kills the whole plugin entry
// before defineWindow runs. Keep the real collator where Intl exists (server/embed).
const naturalCompare = (a: string, b: string): number => {
  const ax = String(a).split(/(\d+)/);
  const bx = String(b).split(/(\d+)/);
  for (let i = 0; i < Math.min(ax.length, bx.length); i++) {
    if (ax[i] === bx[i]) continue;
    const an = /^\d+$/.test(ax[i]) ? Number(ax[i]) : NaN;
    const bn = /^\d+$/.test(bx[i]) ? Number(bx[i]) : NaN;
    if (Number.isFinite(an) && Number.isFinite(bn)) return an - bn;
    const al = ax[i].toLowerCase();
    const bl = bx[i].toLowerCase();
    return al < bl ? -1 : al > bl ? 1 : 0;
  }
  return ax.length - bx.length;
};
const collator: { compare(a: string, b: string): number } =
  typeof Intl !== "undefined" && typeof Intl.Collator === "function"
    ? new Intl.Collator(undefined, { numeric: true, sensitivity: "base" })
    : { compare: naturalCompare };

const variantIdentityTokens = new Set([
  "base",
  "chat",
  "code",
  "coder",
  "experimental",
  "flash",
  "high",
  "instruct",
  "lite",
  "low",
  "max",
  "medium",
  "mini",
  "minimal",
  "nano",
  "preview",
  "pro",
  "reasoning",
  "thinking",
  "ultra",
  "vision",
  "vl",
  "xhigh",
]);

interface IdentityProfile {
  readonly tokens: Set<string>;
  readonly numbers: Set<string>;
  readonly numberSig: string;
  readonly dates: Set<string>;
  readonly variants: Set<string>;
  readonly family: string | null;
}

const validDate = (year: string, month: string, day: string): boolean => {
  const y = Number(year);
  const m = Number(month);
  const d = Number(day);
  const date = new Date(Date.UTC(y, m - 1, d));
  return date.getUTCFullYear() === y && date.getUTCMonth() === m - 1 && date.getUTCDate() === d;
};

// AA releaseDate ("2026-08-13") in the same compact form used for id dates.
const compactReleaseDate = (value: unknown): string | null => {
  if (typeof value !== "string") return null;
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value.trim());
  return match && validDate(match[1], match[2], match[3]) ? `${match[1]}${match[2]}${match[3]}` : null;
};

// Only evidenced routing wrappers are erased, each in its verified form and
// only at the very end (stackable). Colon flags and @regions are distinct
// lists; unverified cross-forms (@free, :eu, …) and inner tokens stay.
const trailingWrapper =
  /(?:\:(?:batch|tee|e2ee|free)|@(?:eu|us|apac)|\[(?:1m|aistudio|aistuidio)\]|_(?:1m|aistudio|aistuidio)_|-(?:free|api))$/i;

const stripTrailingWrappers = (value: string): string => {
  let result = value;
  while (trailingWrapper.test(result)) result = result.replace(trailingWrapper, "");
  return result;
};

const suffixOf = (value: string): string => stripTrailingWrappers(value.slice(value.lastIndexOf("/") + 1));

// https://docs.literouter.com/model-naming — only billing, routing and budget
// variants. Never erase -code, -thinking, unknown tiers or dated releases.
function routeIdentity(model: { id: string; providerID?: string }): string {
  if (model.providerID !== "literouter") return model.id;
  return model.id.replace(/(?::(?:payg|metered|free|(?:full|32k|64k|128k|256k)-context))+$/i, "")
    .replace(/-(?:cheap|flatcost|official)$/i, "");
}

type BenchmarkRow = NonNullable<EnrichedModel["externalBenchmark"]>;

export function indexBenchmarkRows(rows: readonly BenchmarkRow[]) {
  const full = new Map<string, BenchmarkRow | null>();
  const short = new Map<string, BenchmarkRow | null>();
  for (const row of rows) {
    const id = row.id.toLowerCase();
    const tail = id.slice(id.lastIndexOf("/") + 1);
    full.set(id, full.has(id) ? null : row);
    short.set(tail, short.has(tail) ? null : row);
  }
  return (model: Pick<CatalogModel, "id" | "providerID">): BenchmarkRow | undefined => {
    const raw = model.id.toLowerCase();
    const base = stripTrailingWrappers(routeIdentity(model)).toLowerCase();
    for (const id of [raw, base]) {
      if (full.has(id)) return full.get(id) ?? undefined;
      const tail = id.slice(id.lastIndexOf("/") + 1);
      const row = short.get(tail);
      if (row && (!id.includes("/") || !row.id.includes("/"))) return row;
    }
    return undefined;
  };
}

// Verified provider spellings whose date-like segment is not a version
// (public source metadata); stored in aa-aliases.json for data-driven auditing.
export const verifiedIdentityAliases: ReadonlyMap<string, string> = new Map(Object.entries(aliasTable));

function identityTokens(value: unknown): IdentityProfile {
  const str = String(value ?? "");
  const suffix = suffixOf(str);
  const rawTokens = normalizeName(suffix).split("-").filter(Boolean);
  const dates = new Set<string>();
  // A trailing ISO date arrives as three tokens (2024-11-20); treat it exactly
  // like the compact eight-digit form so both spellings compare equal.
  if (rawTokens.length >= 3) {
    const [year, month, day] = rawTokens.slice(-3);
    if (/^\d{4}$/.test(year) && /^\d{2}$/.test(month) && /^\d{2}$/.test(day) && validDate(year, month, day)) {
      dates.add(`${year}${month}${day}`);
      rawTokens.length -= 3;
    }
  }
  const tokens = rawTokens
    .filter((token) => {
      if (/^\d{8}$/.test(token) && validDate(token.slice(0, 4), token.slice(4, 6), token.slice(6))) {
        dates.add(token);
        return false;
      }
      return true;
    })
    // Split attached spellings (gpt5, 4o, 32b) into letter/digit chunks so they
    // compare equal to hyphenated forms without merging distinct numbers.
    .flatMap((token) => token.replace(/^v(?=\d)/, "").match(/[a-z]+|\d+/g) ?? [token]);
  const familyToken = tokens.find((token) => /[a-z]/.test(token));
  const numbers = new Set<string>();
  const numberSeq: string[] = [];
  for (const token of tokens) {
    if (/^\d+$/.test(token)) {
      numbers.add(token);
      numberSeq.push(token);
    }
  }
  // Ordered sequence, not sorted counts: 5.2 and 2.5 must stay distinct.
  const numberSig = numberSeq.join(",");
  return {
    tokens: new Set(tokens),
    numbers,
    numberSig,
    dates,
    variants: new Set(tokens.filter((token) => variantIdentityTokens.has(token))),
    family: familyToken ?? null,
  };
}

function identitiesForModel(model: Pick<CatalogModel, "id" | "metadata">): string[] {
  const values = [model.id].filter((value) => typeof value === "string" && value.trim());
  const verified = verifiedIdentityAliases.get(normalizeName(suffixOf(model.id)));
  if (verified) values.push(verified);
  const canonical = model.metadata?.canonical_slug;
  if (
    typeof canonical === "string" &&
    canonical.trim() &&
    equivalentIdentity(identityTokens(model.id), identityTokens(canonical))
  )
    values.push(canonical);
  return values;
}

const aliasesForRecord = (record: AAModelRecord): string[] => [
  ...new Set(
    [record.slug, record.name, record.openrouterID, record.id]
      .filter((value): value is string => typeof value === "string" && value.trim().length > 0)
      .flatMap((value) => [value, value.slice(value.lastIndexOf("/") + 1)]),
  ),
];

// No partial scores: identities must be equivalent after normalization.
// Family and variant tokens are part of the token set, so equality covers them.
function equivalentIdentity(left: IdentityProfile, right: IdentityProfile): boolean {
  if (left.tokens.size !== right.tokens.size || left.numberSig !== right.numberSig) return false;
  for (const token of left.tokens) {
    if (!right.tokens.has(token)) return false;
  }
  if (
    left.dates.size > 0 &&
    right.dates.size > 0 &&
    (left.dates.size !== right.dates.size || ![...left.dates].every((date) => right.dates.has(date)))
  )
    return false;
  return true;
}

interface CandidateEntry {
  readonly record: AAModelRecord;
  readonly profiles: IdentityProfile[];
  readonly slugProfile: IdentityProfile;
  // MMDD token corroborated by the record releaseDate (dated snapshot), if any.
  readonly recordMMDD: string | null;
  readonly releaseCompact: string | null;
}

// Release-identity guards shared by the exact and fuzzy paths. A display-name
// alias cannot erase slug tokens (e.g. preview), absorb a dated snapshot into
// a bare release, or override a conflicting slug/release date.
function recordEligible(entry: CandidateEntry, left: IdentityProfile, modelDates: ReadonlySet<string>): boolean {
  for (const token of entry.slugProfile.tokens) {
    if (!left.tokens.has(token)) return false;
  }
  if (entry.recordMMDD && !left.tokens.has(entry.recordMMDD)) return false;
  if (entry.slugProfile.dates.size > 0) {
    if (
      modelDates.size !== entry.slugProfile.dates.size ||
      ![...entry.slugProfile.dates].every((date) => modelDates.has(date))
    )
      return false;
  } else if (entry.releaseCompact && modelDates.size > 0) {
    if (modelDates.size !== 1 || !modelDates.has(entry.releaseCompact)) return false;
  }
  return true;
}

// Specific dated-pair rescue (e.g. deepseek-v4-pro-0813): the model is exactly
// the slug identity plus the corroborated MMDD release token, in order.
function datedPairRescue(entry: CandidateEntry, left: IdentityProfile): boolean {
  return (
    entry.recordMMDD !== null &&
    entry.slugProfile.numberSig !== "" &&
    left.numberSig === `${entry.slugProfile.numberSig},${entry.recordMMDD}` &&
    left.tokens.size === entry.slugProfile.tokens.size + 1 &&
    [...entry.slugProfile.tokens].every((token) => left.tokens.has(token))
  );
}

export interface AAIndex {
  readonly exact: Map<string, Set<AAModelRecord>>;
  readonly byId: Map<string, AAModelRecord[]>;
  readonly byNumbers: Map<string, CandidateEntry[]>;
  readonly entries: Map<AAModelRecord, CandidateEntry>;
}

const indexCache = new WeakMap<readonly AAModelRecord[], AAIndex>();

export function buildAAIndex(records: readonly AAModelRecord[]): AAIndex {
  const cached = indexCache.get(records);
  if (cached) return cached;

  const exact = new Map<string, Set<AAModelRecord>>();
  const byId = new Map<string, AAModelRecord[]>();
  const byNumbers = new Map<string, CandidateEntry[]>();
  const entries = new Map<AAModelRecord, CandidateEntry>();

  for (const record of records) {
    let idList = byId.get(record.id);
    if (!idList) {
      idList = [];
      byId.set(record.id, idList);
    }
    idList.push(record);

    const aliases = aliasesForRecord(record);
    const profiles = aliases.map(identityTokens);
    const slugProfile = identityTokens(record.slug);
    const releaseCompact = compactReleaseDate(record.releaseDate);
    const mmdd = releaseCompact ? releaseCompact.slice(4) : null;
    const nameProfile = identityTokens(record.name);
    const recordMMDD =
      mmdd && (slugProfile.tokens.has(mmdd) || nameProfile.tokens.has(mmdd)) ? mmdd : null;
    const entry: CandidateEntry = { record, profiles, slugProfile, recordMMDD, releaseCompact };
    entries.set(record, entry);
    const seenSigs = new Set<string>();

    for (const alias of aliases) {
      const normalized = normalizeName(alias);
      let set = exact.get(normalized);
      if (!set) {
        set = new Set();
        exact.set(normalized, set);
      }
      set.add(record);
    }
    for (const profile of profiles) {
      if (seenSigs.has(profile.numberSig)) continue;
      seenSigs.add(profile.numberSig);
      let bucket = byNumbers.get(profile.numberSig);
      if (!bucket) {
        bucket = [];
        byNumbers.set(profile.numberSig, bucket);
      }
      bucket.push(entry);
    }
  }

  const index: AAIndex = { exact, byId, byNumbers, entries };
  indexCache.set(records, index);
  return index;
}

export function matchAnalysis(
  model: Pick<CatalogModel, "id" | "metadata"> & { providerID?: string },
  records: readonly AAModelRecord[],
  precomputed?: AAIndex,
): AAMatchResult | null {
  if (!records.length) return null;
  const index = precomputed ?? buildAAIndex(records);

  const explicit = model.metadata?.artificial_analysis_id;
  if (typeof explicit === "string" && explicit.trim()) {
    const exact = index.byId.get(explicit) ?? [];
    return exact.length === 1 ? { record: exact[0], method: "Provider AA ID", confidence: 1 } : null;
  }

  // Aliases must keep the full identity suffix, including explicit effort/version.
  const suffix = (value: string) => normalizeName(value.slice(value.lastIndexOf("/") + 1));
  const canonical = model.metadata?.canonical_slug;
  const identities = [model.id];
  if (typeof canonical === "string" && suffix(canonical) === suffix(model.id)) identities.push(canonical);

  const identityProfiles = identities.map((value) => identityTokens(value));
  const exactDates = new Set<string>();
  for (const profile of identityProfiles) for (const date of profile.dates) exactDates.add(date);
  // One exact-lookup path for the raw and wrapper-stripped spellings. A shared
  // key is ambiguous at either stage and must never be narrowed by eligibility
  // filtering or later evidence; a real exact hit keeps priority over stripping.
  const exactLookup = (transform: (value: string) => string) => {
    const found = new Map<AAModelRecord, IdentityProfile[]>();
    identities.forEach((value, i) => {
      const transformed = transform(value);
      for (const candidate of [transformed, transformed.slice(transformed.lastIndexOf("/") + 1)]) {
        const set = index.exact.get(normalizeName(candidate));
        if (!set) continue;
        for (const record of set) {
          const list = found.get(record) ?? [];
          list.push(identityProfiles[i]);
          found.set(record, list);
        }
      }
    });
    return found;
  };
  const resolveExact = (found: Map<AAModelRecord, IdentityProfile[]>): AAMatchResult | null | undefined => {
    if (found.size > 1) return null;
    if (found.size !== 1) return undefined;
    const [only, profiles] = [...found.entries()][0];
    const entry = index.entries.get(only);
    return entry && profiles.some((profile) => recordEligible(entry, profile, exactDates))
      ? { record: only, method: "Exact model alias; inspect AA configuration", confidence: 1 }
      : undefined;
  };
  const exactHit = resolveExact(exactLookup((value) => value));
  if (exactHit !== undefined) return exactHit;
  const strippedHit = resolveExact(exactLookup(stripTrailingWrappers));
  if (strippedHit !== undefined) return strippedHit;

  const base = routeIdentity(model);
  if (base && base !== model.id) {
    const match = matchAnalysis({ id: base, metadata: model.metadata }, records, index);
    if (match && identityTokens(base).dates.size && !compactReleaseDate(match.record.releaseDate) && !identityTokens(match.record.slug).dates.size) return null;
    return match && { ...match, method: `LiteRouter route · ${match.method}` };
  }

  const modelProfiles = identitiesForModel(model).map(identityTokens);
  const modelDates = new Set<string>();
  for (const profile of modelProfiles) for (const date of profile.dates) modelDates.add(date);
  const matched = new Set<AAModelRecord>();
  for (const left of modelProfiles) {
    const bucket = index.byNumbers.get(left.numberSig);
    if (!bucket) continue;
    for (const candidate of bucket) {
      if (matched.has(candidate.record)) continue;
      if (!recordEligible(candidate, left, modelDates)) continue;
      if (datedPairRescue(candidate, left) || candidate.profiles.some((right) => equivalentIdentity(left, right))) {
        matched.add(candidate.record);
      }
    }
  }

  if (matched.size > 1) return null;
  if (matched.size === 1) {
    const [only] = matched;
    return {
      record: only,
      method: "Scored fuzzy model identity (1.00 confidence)",
      confidence: 1,
    };
  }

  // Guarded registry fallback: only after every primary path missed above
  // (explicit AA id, exact/stripped ambiguity included), and only for an
  // explicitly linked -fast tier. The tier must be a literal trailing "-fast"
  // on the requested suffix after known outer wrappers (suffixOf); only then
  // is its core compared, separator-normalized, to the plain linked suffix.
  // The linked id is re-resolved through this same matcher, so ambiguity and
  // release guards apply unchanged; the link never breaks a primary collision.
  const linked = model.metadata?.canonical_model_id;
  if (typeof linked !== "string" || !linked.trim()) return null;
  const requestedSuffix = suffixOf(model.id);
  if (!requestedSuffix.toLowerCase().endsWith("-fast")) return null;
  const linkedSuffix = normalizeName(suffixOf(linked));
  if (linkedSuffix.endsWith("-fast")) return null;
  if (normalizeName(requestedSuffix.slice(0, -5)) !== linkedSuffix) return null;
  const resolved = matchAnalysis({ id: linked, metadata: null }, records, index);
  return resolved
    ? { record: resolved.record, method: "Registry-linked -fast tier (canonical_model_id); inspect AA configuration", confidence: 1 }
    : null;
}

function scoreFor(model: Pick<EnrichedModel, "analysis" | "externalBenchmark">, benchmark: string) {
  return benchmark.startsWith("external:") ? model.externalBenchmark?.scores[benchmark] : model.analysis?.evaluations?.[benchmark];
}

export function metrics(
  model: { readonly price?: { readonly input?: number | null; readonly output?: number | null; readonly currency?: string | null }; readonly analysis?: AAModelRecord; readonly externalBenchmark?: BenchmarkRow },
  workload: WorkloadConfig = {},
  benchmark = DEFAULT_BENCHMARK,
): ModelMetrics {
  const { input = 1000, output = 500, tasks = 1, currency = "USD" } = workload;
  const score = scoreFor(model, benchmark);
  const intelligence = benchmark.startsWith("external:") ? score : model.analysis?.evaluations?.[DEFAULT_BENCHMARK];
  let taskCost: number | null = null;
  if (
    nonnegative(input) &&
    nonnegative(output) &&
    nonnegative(tasks) &&
    nonnegative(model.price?.input) &&
    nonnegative(model.price?.output) &&
    model.price?.currency === currency
  ) {
    const estimated = (input * model.price.input + output * model.price.output) / 1_000_000;
    if (Number.isFinite(estimated)) taskCost = estimated;
  }
  const total = taskCost === null ? null : taskCost * tasks;
  const perPoint = taskCost !== null && finite(intelligence) && intelligence > 0 ? taskCost / intelligence : null;
  return {
    score: finite(score) ? score : null,
    taskCost,
    totalCost: total !== null && Number.isFinite(total) ? total : null,
    costPerPoint: finite(perPoint) ? perPoint : null,
  };
}

export type RatingTier = "S" | "A" | "B" | "C" | "D";

export function ratingTierFromPercentile(percentile: number): RatingTier {
  if (percentile >= 90) return "S";
  if (percentile >= 75) return "A";
  if (percentile >= 50) return "B";
  if (percentile >= 25) return "C";
  return "D";
}

const PRIORITY_BENCHMARKS = [
  "artificial_analysis_intelligence_index",
  "artificial_analysis_coding_index",
  "artificial_analysis_engineering_index",
  "artificial_analysis_math_index",
];

export function formatBenchmarkLabel(key: string): string {
  if (key.startsWith("external:")) return key.slice("external:".length);
  return key
    .replace(/^artificial_analysis_|^aa_/, "")
    .replaceAll("_", " ")
    .replace(/\b\w/g, (ch) => ch.toUpperCase());
}

export function benchmarkRatings(model: {
  readonly analysis?: AAModelRecord;
}): Array<{ readonly key: string; readonly label: string; readonly score: number }> {
  const evals = model.analysis?.evaluations;
  if (!evals) return [];
  const entries: Array<{ key: string; label: string; score: number }> = [];
  for (const [key, value] of Object.entries(evals)) {
    if (finite(value)) {
      entries.push({ key, label: formatBenchmarkLabel(key), score: value });
    }
  }
  entries.sort((a, b) => {
    const ai = PRIORITY_BENCHMARKS.indexOf(a.key);
    const bi = PRIORITY_BENCHMARKS.indexOf(b.key);
    if (ai !== -1 || bi !== -1) return (ai === -1 ? 999 : ai) - (bi === -1 ? 999 : bi);
    return collator.compare(a.label, b.label);
  });
  return entries;
}

export function rankModels<T extends EnrichedModel>(
  models: readonly T[],
  benchmark = DEFAULT_BENCHMARK,
  scoreOrder: "high" | "low" = "high",
): Array<
  T & {
    readonly rank: number | null;
    readonly rankTotal: number;
    readonly percentile: number | null;
    readonly ratingTier: RatingTier | null;
  }
> {
  // Group by (version, trustedAccess) without JSON keys; sort each group once and binary-search the rank.
  const groups = new Map<string | null | undefined, Map<boolean, Map<string, number>>>();
  const external = benchmark.startsWith("external:");
  const cohort = (model: T) => external ? benchmark : model.analysis?.version;
  const restricted = (model: T) => !external && model.analysis?.trustedAccess === true;
  for (const model of models) {
    const id = external ? model.externalBenchmark?.id : model.analysis?.id;
    const version = cohort(model);
    const score = scoreFor(model, benchmark);
    if (!version || !id || !finite(score)) continue;
    let byTrusted = groups.get(version);
    if (!byTrusted) groups.set(version, (byTrusted = new Map()));
    const trustedKey = restricted(model);
    let group = byTrusted.get(trustedKey);
    if (!group) byTrusted.set(trustedKey, (group = new Map()));
    group.set(id, score);
  }
  const sortedGroups = new Map<string | null | undefined, Map<boolean, number[]>>();
  for (const [version, byTrusted] of groups) {
    const sortedByTrusted = new Map<boolean, number[]>();
    for (const [trusted, group] of byTrusted) {
      sortedByTrusted.set(trusted, [...group.values()].sort(scoreOrder === "low" ? (a, b) => a - b : (a, b) => b - a));
    }
    sortedGroups.set(version, sortedByTrusted);
  }
  return models.map((model) => {
    const sorted = sortedGroups.get(cohort(model))?.get(restricted(model));
    const score = scoreFor(model, benchmark);
    let rank: number | null = null;
    if (sorted && finite(score)) {
      // Prefix length of strictly-better scores: rank with ties (competition ranking, as before).
      let lo = 0;
      let hi = sorted.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (scoreOrder === "low" ? sorted[mid] < score : sorted[mid] > score) lo = mid + 1;
        else hi = mid;
      }
      rank = 1 + lo;
    }
    const rankTotal = sorted?.length ?? 0;
    const percentile =
      rank != null && rankTotal > 0
        ? rankTotal <= 1
          ? 100
          : Math.round(((rankTotal - rank) / (rankTotal - 1)) * 100)
        : null;
    const ratingTier = percentile != null ? ratingTierFromPercentile(percentile) : null;
    return { ...model, rank, rankTotal, percentile, ratingTier };
  });
}

export function capabilities(model: {
  readonly metadata?: Record<string, unknown> | null;
  readonly analysis?: AAModelRecord;
  readonly capabilities?: {
    readonly tools?: boolean;
    readonly reasoning?: boolean;
    readonly image?: boolean;
    // Legacy raw shape (fixtures/tests constructing rows by hand): still honored.
    readonly input?: Record<string, unknown> | unknown[];
  };
}) {
  const raw = (model.metadata ?? {}) as Record<string, unknown>;
  const aa = model.analysis;
  const caps = (model.capabilities ?? {}) as NonNullable<typeof model.capabilities>;
  const has = (value: unknown, item: string) => Array.isArray(value) && value.includes(item);
  const inputCaps = caps.input as Record<string, unknown> | unknown[] | undefined;
  const arch = raw.architecture as Record<string, unknown> | undefined;
  return {
    tools: caps.tools === true || raw.tool_call === true || has(raw.supported_parameters, "tools"),
    image:
      caps.image === true ||
      (!Array.isArray(inputCaps) && inputCaps?.image === true) ||
      has(inputCaps, "image") ||
      has(arch?.input_modalities, "image"),
    reasoning: caps.reasoning === true || raw.reasoning === true || has(raw.supported_parameters, "reasoning"),
    open: aa?.openWeights === true,
  };
}

export function filterModels<T extends EnrichedModel>(
  models: readonly T[],
  filters: ExplorerFilters = {},
  favorites: readonly string[] = [],
  workload: WorkloadConfig = {},
  verifications?: Readonly<Record<string, VerificationRecord>>,
): T[] {
  const benchmark = filters.benchmark || DEFAULT_BENCHMARK;
  const external = benchmark.startsWith("external:");
  const currency = filters.currency || "USD";
  const terms = String(filters.query ?? "")
    .toLowerCase()
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  const favSet = favorites.length ? new Set(favorites) : null;
  const compareSet = filters.compared?.length ? new Set(filters.compared) : null;
  const bounded = (value: unknown, bound: unknown, min = true) => {
    if (bound === "" || bound == null) return true;
    const numBound = Number(bound);
    return finite(value) && finite(numBound) && (min ? value >= numBound : value <= numBound);
  };

  const sortForDecorate = filters.sort || "name";
  const decoratedSortValue = (model: T, value: ModelMetrics): string | number | null | undefined => {
    switch (sortForDecorate) {
      case "provider":
        return model.provider ?? model.providerID;
      case "input":
      case "output":
        return model.price?.currency === currency ? model.price[sortForDecorate] : null;
      case "context":
        return model.limit?.context;
      case "score":
        return value.score;
      case "speed":
        return model.analysis?.speed;
      case "latency":
        return model.analysis?.latency;
      case "release":
        return model.analysis?.releaseDate;
      case "aaCost":
        return model.analysis?.costPerTask;
      case "taskCost":
      case "costPerPoint":
        return value[sortForDecorate];
      case "smartScore":
        return model.smartScore;
      default:
        return model.name ?? model.id;
    }
  };
  // Decorate once: filter + sort reuse these instead of recomputing per comparison.
  const rows = models
    .map((model) => {
      const cap = capabilities(model);
      const value = metrics(model, { ...workload, currency }, benchmark);
      const sortValue = decoratedSortValue(model, value);
      return {
        model,
        cap,
        value,
        ref: modelRef(model),
        sortValue,
        missing: sortValue == null || (typeof sortValue === "number" && !finite(sortValue)),
        nameKey: String(model.name ?? model.id),
        versionKey: String(model.analysis?.version ?? ""),
        trusted: Boolean(model.analysis?.trustedAccess),
      };
    })
    .filter((row) => {
    const model = row.model;
    const aa = model.analysis;
    const cap = row.cap;
    const value = row.value;
    const ref = row.ref;

    if (terms.length > 0) {
      const text = `${model.name} ${model.id} ${model.providerID}/${model.id} ${model.provider} ${aa?.creator ?? ""}`.toLowerCase();
      if (!terms.every((term) => text.includes(term))) return false;
    }
    if (filters.provider && model.providerID !== filters.provider) return false;
    if (!external && filters.version && aa?.version !== filters.version) return false;
    if (filters.favorites && !favSet?.has(ref)) return false;
    if (filters.compareOnly && !compareSet?.has(ref)) return false;
    const matched = external ? model.externalBenchmark : aa;
    if (filters.matched === "yes" && !matched) return false;
    if (filters.matched === "no" && matched) return false;
    if (filters.matched === "scored" && !finite(value.score)) return false;
    if (filters.matched === "unscored" && ((!external && !aa) || finite(value.score))) return false;
    if (filters.freeOnly && !isConfirmedFreeModel(model)) return false;
    if (filters.paretoOnly && model.isParetoOptimal !== true) return false;
    if (filters.verification && verifications) {
      const rec = verifications[ref];
      if (filters.verification === "verified" && (!rec || verificationVerdict(rec).kind !== "exact")) return false;
      if (filters.verification === "mismatch" && (!rec || verificationVerdict(rec).kind !== "mismatch")) return false;
      if (filters.verification === "unverified" && rec != null) return false;
      if (filters.verification === "failed" && rec?.decision !== "failed") return false;
      if (filters.verification === "not_model" && rec?.decision !== "not_model") return false;
    }
    if (filters.tools && !cap.tools) return false;
    if (filters.image && !cap.image) return false;
    if (filters.reasoning && !cap.reasoning) return false;
    if (filters.open && !cap.open) return false;
    if (filters.apiPrices && model.price?.source !== "Provider API") return false;
    if (
      filters.maxInput != null &&
      filters.maxInput !== "" &&
      (model.price?.currency !== currency || !bounded(model.price.input, filters.maxInput, false))
    ) {
      return false;
    }
    if (
      filters.maxOutput != null &&
      filters.maxOutput !== "" &&
      (model.price?.currency !== currency || !bounded(model.price.output, filters.maxOutput, false))
    ) {
      return false;
    }
    if (!bounded(model.limit?.context, filters.minContext)) return false;
    if (!bounded(value.score, filters.minScore)) return false;
    if (!bounded(aa?.speed, filters.minSpeed)) return false;
    if (!bounded(aa?.latency, filters.maxLatency, false)) return false;
    return true;
  });

  const sort = filters.sort || "name";
  const defaultDesc =
    ["speed", "context", "release", "smartScore"].includes(sort) || (sort === "score" && filters.scoreOrder !== "low");
  const descending = filters.sortDirection ? filters.sortDirection === "desc" : defaultDesc;

  const isScoreGroupSort = !external && (sort === "score" || sort === "costPerPoint");
  rows.sort((a, b) => {
    if (a.missing !== b.missing) return a.missing ? 1 : -1;
    // Different score versions are separate groups, never a shared leaderboard.
    if (isScoreGroupSort && a.model.analysis?.version !== b.model.analysis?.version) {
      return collator.compare(b.versionKey, a.versionKey);
    }
    if (isScoreGroupSort && a.trusted !== b.trusted) {
      return a.trusted ? 1 : -1;
    }
    const av = a.sortValue;
    const bv = b.sortValue;
    const result = a.missing
      ? 0
      : typeof av === "number" && typeof bv === "number"
        ? av - bv
        : collator.compare(String(av), String(bv));
    return (
      (descending ? -result : result) ||
      collator.compare(a.nameKey, b.nameKey) ||
      collator.compare(a.model.providerID, b.model.providerID)
    );
  });
  return rows.map((row) => row.model);
}

export function toCSV(
  models: readonly EnrichedModel[],
  workload: WorkloadConfig = {},
  benchmark = DEFAULT_BENCHMARK,
): string {
  const header = [
    "Provider",
    "Model",
    "Name",
    "Currency",
    "Input per 1M",
    "Output per 1M",
    "Price source",
    "Context tokens",
    "AA model",
    "AA configuration",
    "AA index version",
    "Benchmark",
    "Score",
    "Rank among matched models",
    "AA reference tokens/s",
    "AA reference TTFT seconds",
    "AA benchmark cost/task USD",
    "Estimated task cost",
    "Estimated total cost",
    benchmark.startsWith("external:") ? "Estimated cost per benchmark point" : "Estimated cost per intelligence point",
    "Input tokens/task",
    "Output including reasoning tokens/task",
    "Task count",
    "AA source",
    "Estimate currency",
    "Restricted access",
    "AA Intelligence Index",
  ];
  const rows: unknown[][] = [header];
  for (const model of models) {
    const aa = model.analysis;
    const value = metrics(model, workload, benchmark);
    rows.push([
      model.providerID,
      model.id,
      model.name,
      model.price?.currency,
      model.price?.input,
      model.price?.output,
      model.price?.source,
      model.limit?.context,
      aa?.id,
      aa?.name,
      aa?.version,
      benchmark,
      value.score,
      model.rank,
      aa?.speed,
      aa?.latency,
      aa?.costPerTask,
      value.taskCost,
      value.totalCost,
      value.costPerPoint,
      workload.input ?? 1000,
      workload.output ?? 500,
      workload.tasks ?? 1,
      aa ? "https://artificialanalysis.ai/" : "",
      workload.currency ?? "USD",
      aa ? aa.trustedAccess === true : "",
      metrics(model).score,
    ]);
  }
  return rows
    .map((row) =>
      row
        .map((value) => {
          let text = value == null ? "" : String(value);
          if (typeof value === "string" && /^[\s]*[=+\-@\t\r]/.test(text)) text = "'" + text;
          return '"' + text.replaceAll('"', '""') + '"';
        })
        .join(","),
    )
    .join("\r\n");
}

function clamp01(value: number): number {
  return value < 0 ? 0 : value > 1 ? 1 : value;
}

function weightedAverage(parts: ReadonlyArray<readonly [number | null | undefined, number]>): number | null {
  let num = 0;
  let den = 0;
  for (const [val, weight] of parts) {
    if (finite(val) && weight > 0) {
      num += val * weight;
      den += weight;
    }
  }
  return den > 0 ? Math.round((num / den) * 10) / 10 : null;
}

/**
 * Composite task-aware score (0-100) computed strictly from measured AA/price metrics.
 * Returns null when the preset's primary measured metric is absent (never fabricates defaults).
 */
export function applyTaskScoring<T extends EnrichedModel>(
  models: readonly T[],
  preset: TaskPreset | null | undefined,
  workload: WorkloadConfig = {},
): Array<T & { readonly smartScore: number | null }> {
  if (!preset) return models.map((m) => ({ ...m, smartScore: null }));
  const speeds = models.map((m) => m.analysis?.speed).filter(finite);
  const maxSpeed = speeds.length ? Math.max(...speeds, 1) : 1;
  const maxLogSpeed = Math.log1p(maxSpeed);
  const costs = models
    .map((m) => metrics(m, workload).taskCost)
    .filter((c): c is number => c !== null && finite(c) && c > 0);
  const maxCost = costs.length ? Math.max(...costs, 1e-6) : 1e-3;
  const logMaxCost = Math.log10(maxCost * 1_000_000 + 1);

  return models.map((model) => {
    const evals = model.analysis?.evaluations;
    const intel = evals?.artificial_analysis_intelligence_index;
    const coding = finite(evals?.artificial_analysis_coding_index)
      ? evals.artificial_analysis_coding_index
      : evals?.artificial_analysis_engineering_index;
    const math = evals?.artificial_analysis_math_index;
    const speed = model.analysis?.speed;
    const latency = model.analysis?.latency;
    const speedScore = finite(speed) && speed > 0 ? clamp01(Math.log1p(speed) / maxLogSpeed) * 100 : null;
    const latencyScore = finite(latency) && latency >= 0 ? clamp01(1 / (1 + latency / 2)) * 100 : null;
    const taskCost = metrics(model, workload).taskCost;
    const costScore =
      taskCost === null
        ? null
        : taskCost === 0
          ? 100
          : clamp01(1 - Math.log10(taskCost * 1_000_000 + 1) / Math.max(logMaxCost, 1)) * 100;

    let smartScore: number | null = null;
    if (preset === "coding") {
      if (finite(coding)) {
        smartScore = weightedAverage([
          [coding, 0.7],
          [intel, 0.2],
          [speedScore, 0.1],
        ]);
      }
    } else if (preset === "reasoning") {
      if (finite(intel)) {
        smartScore = weightedAverage([
          [intel, 0.65],
          [math, 0.25],
          [coding, 0.1],
        ]);
      }
    } else if (preset === "fast") {
      if (speedScore !== null) {
        smartScore = weightedAverage([
          [speedScore, 0.6],
          [latencyScore, 0.2],
          [intel, 0.2],
        ]);
      }
    } else if (preset === "budget") {
      if (finite(intel) && costScore !== null) {
        smartScore = weightedAverage([
          [intel, 0.62],
          [costScore, 0.38],
        ]);
      }
    }
    return { ...model, smartScore };
  });
}

/**
 * Flags models on the non-dominated (taskCost asc, score desc) Pareto frontier.
 * Models missing either a measured score or a measured cost in the active currency are not flagged.
 */
export function computeParetoFrontier<T extends EnrichedModel>(
  models: readonly T[],
  workload: WorkloadConfig = {},
  benchmark = DEFAULT_BENCHMARK,
): Array<T & { readonly isParetoOptimal: boolean }> {
  const candidates: Array<{ readonly index: number; readonly cost: number; readonly score: number }> = [];
  for (let i = 0; i < models.length; i++) {
    const m = metrics(models[i], workload, benchmark);
    if (m.taskCost !== null && finite(m.taskCost) && m.score !== null && finite(m.score)) {
      candidates.push({ index: i, cost: m.taskCost, score: m.score });
    }
  }
  candidates.sort((a, b) => a.cost - b.cost || b.score - a.score);
  const frontier = new Set<number>();
  let bestScore = -Infinity;
  let bestCostAtBestScore = Infinity;
  for (const item of candidates) {
    if (item.score > bestScore) {
      frontier.add(item.index);
      bestScore = item.score;
      bestCostAtBestScore = item.cost;
    } else if (item.score === bestScore && item.cost === bestCostAtBestScore) {
      // Exact ties at the same (cost, score) point stay on the frontier together.
      frontier.add(item.index);
    }
  }
  return models.map((model, index) => ({ ...model, isParetoOptimal: frontier.has(index) }));
}

export interface CanonicalModelGroup<T extends EnrichedModel = EnrichedModel> {
  readonly key: string;
  readonly representative: T;
  readonly routes: readonly T[];
  readonly providerCount: number;
  readonly minTaskCost: number | null;
}

export function canonicalModelGroupKey(model: Pick<EnrichedModel, "id" | "analysis">): string {
  if (model.analysis?.id) return `aa:${model.analysis.id}`;
  return `id:${normalizeName(suffixOf(model.id)) || normalizeName(model.id)}`;
}

/**
 * Groups filtered models sharing the same canonical identity across providers,
 * selecting the best route (verified match > lowest taskCost > highest speed > provider order).
 */
export function groupModelsByCanonical<T extends EnrichedModel>(
  models: readonly T[],
  workload: WorkloadConfig = {},
  benchmark = DEFAULT_BENCHMARK,
  verifications?: Readonly<Record<string, VerificationRecord>>,
): Array<CanonicalModelGroup<T>> {
  const groups = new Map<string, T[]>();
  const order: string[] = [];
  for (const model of models) {
    const key = canonicalModelGroupKey(model);
    let list = groups.get(key);
    if (!list) {
      list = [];
      groups.set(key, list);
      order.push(key);
    }
    list.push(model);
  }
  return order.map((key) => {
    const routes = [...(groups.get(key) ?? [])];
    const metricMap = new Map<T, ModelMetrics>();
    for (const r of routes) metricMap.set(r, metrics(r, workload, benchmark));
    routes.sort((a, b) => {
      const av = verifications?.[modelRef(a)] && verificationVerdict(verifications[modelRef(a)]).kind === "exact" ? 1 : 0;
      const bv = verifications?.[modelRef(b)] && verificationVerdict(verifications[modelRef(b)]).kind === "exact" ? 1 : 0;
      if (av !== bv) return bv - av;
      const ac = metricMap.get(a)?.taskCost;
      const bc = metricMap.get(b)?.taskCost;
      if (ac !== null && ac !== undefined && (bc === null || bc === undefined)) return -1;
      if (bc !== null && bc !== undefined && (ac === null || ac === undefined)) return 1;
      if (ac != null && bc != null && ac !== bc) return ac - bc;
      const as = a.analysis?.speed ?? -1;
      const bs = b.analysis?.speed ?? -1;
      if (as !== bs) return bs - as;
      return collator.compare(a.providerID, b.providerID);
    });
    const costs = routes.map((r) => metricMap.get(r)?.taskCost).filter((c): c is number => c !== null && c !== undefined);
    return {
      key,
      representative: routes[0],
      routes,
      providerCount: new Set(routes.map((r) => r.providerID)).size,
      minTaskCost: costs.length ? Math.min(...costs) : null,
    };
  });
}

export interface UnmatchedModelGroup {
  readonly key: string;
  readonly displayId: string;
  readonly providerCount: number;
  readonly models: ReadonlyArray<{ readonly providerID: string; readonly id: string; readonly name: string }>;
}

/**
 * Collects all AA-unmatched catalog models grouped by normalized bare ID,
 * ordered by number of affected providers descending for bulk AA pinning.
 */
export function collectUnmatchedGroups(models: readonly EnrichedModel[]): UnmatchedModelGroup[] {
  const buckets = new Map<string, { displayId: string; models: Array<{ providerID: string; id: string; name: string }> }>();
  for (const model of models) {
    if (model.analysis) continue;
    const bare = suffixOf(model.id) || model.id;
    const key = normalizeName(bare) || normalizeName(model.id);
    if (!key) continue;
    let bucket = buckets.get(key);
    if (!bucket) {
      bucket = { displayId: bare, models: [] };
      buckets.set(key, bucket);
    }
    bucket.models.push({ providerID: model.providerID, id: model.id, name: model.name });
  }
  return [...buckets.entries()]
    .map(([key, bucket]) => ({
      key,
      displayId: bucket.displayId,
      providerCount: new Set(bucket.models.map((m) => m.providerID)).size,
      models: bucket.models,
    }))
    .sort((a, b) => b.providerCount - a.providerCount || b.models.length - a.models.length || collator.compare(a.displayId, b.displayId));
}
