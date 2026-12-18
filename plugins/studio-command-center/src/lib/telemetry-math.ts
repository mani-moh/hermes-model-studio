import type {
  AttributionRow,
  BudgetAlertState,
  CostAnalytics,
  TelemetryWindow,
  TokenBreakdown,
} from "../types.ts";
import { csvCell } from "./format.ts";

export const WINDOW_HOURS: Record<TelemetryWindow, number> = {
  "1h": 1,
  "24h": 24,
  "7d": 24 * 7,
  "30d": 24 * 30,
  "all": 24 * 30,
};

export function computeCacheHitRatio(inputTokens: number, cacheReadTokens: number): number {
  const inp = Math.max(0, Number.isFinite(inputTokens) ? inputTokens : 0);
  const read = Math.max(0, Number.isFinite(cacheReadTokens) ? cacheReadTokens : 0);
  const denom = inp + read;
  if (denom <= 0) return 0;
  return Math.max(0, Math.min(1, read / denom));
}

export function computeTokenBreakdown(raw: Partial<TokenBreakdown>): TokenBreakdown {
  const input = Math.max(0, Number(raw.input ?? 0) || 0);
  const output = Math.max(0, Number(raw.output ?? 0) || 0);
  const reasoning = Math.max(0, Number(raw.reasoning ?? 0) || 0);
  const cacheRead = Math.max(0, Number(raw.cacheRead ?? 0) || 0);
  const cacheWrite = Math.max(0, Number(raw.cacheWrite ?? 0) || 0);
  const cacheHitRatio =
    typeof raw.cacheHitRatio === "number" && Number.isFinite(raw.cacheHitRatio)
      ? Math.max(0, Math.min(1, raw.cacheHitRatio))
      : computeCacheHitRatio(input, cacheRead);
  return { input, output, reasoning, cacheRead, cacheWrite, cacheHitRatio };
}

export function computeBurnRates(totalUsd: number, windowHours: number): {
  readonly burnRatePerHour: number;
  readonly burnRatePerDay: number;
  readonly projected30dUsd: number;
} {
  const spend = Math.max(0, Number.isFinite(totalUsd) ? totalUsd : 0);
  const hours = windowHours > 0 && Number.isFinite(windowHours) ? windowHours : 24;
  const burnRatePerHour = spend / hours;
  const burnRatePerDay = burnRatePerHour * 24;
  const projected30dUsd = burnRatePerDay * 30;
  return { burnRatePerHour, burnRatePerDay, projected30dUsd };
}

export function computeBudgetState(
  currentPeriodUsd: number,
  softLimitUsd: number,
  hardLimitUsd: number,
  existingAlerts: BudgetAlertState["alerts"] = [],
  periodLabel = "24h",
): BudgetAlertState {
  const spend = Math.max(0, Number.isFinite(currentPeriodUsd) ? currentPeriodUsd : 0);
  const soft = Math.max(0, Number.isFinite(softLimitUsd) ? softLimitUsd : 0);
  const hard = Math.max(soft, Number.isFinite(hardLimitUsd) ? hardLimitUsd : 0);
  const severity: BudgetAlertState["severity"] =
    hard > 0 && spend >= hard ? "hard" : soft > 0 && spend >= soft ? "soft" : "ok";
  const alerts = [...existingAlerts];
  if (alerts.length === 0) {
    if (severity === "hard") {
      alerts.push({
        id: "budget-hard-limit",
        severity: "critical",
        message: `Hard budget limit reached ($${spend.toFixed(2)} / $${hard.toFixed(2)} for ${periodLabel}).`,
        triggeredAt: Date.now(),
      });
    } else if (severity === "soft") {
      alerts.push({
        id: "budget-soft-limit",
        severity: "warn",
        message: `Soft budget threshold exceeded ($${spend.toFixed(2)} / $${soft.toFixed(2)} for ${periodLabel}).`,
        triggeredAt: Date.now(),
      });
    }
  }
  return { softLimitUsd: soft, hardLimitUsd: hard, currentPeriodUsd: spend, periodLabel, severity, alerts };
}

export type AttributionSortKey =
  | "label"
  | "requests"
  | "inputTokens"
  | "outputTokens"
  | "reasoningTokens"
  | "cacheHitRatio"
  | "estimatedUsd"
  | "actualUsd"
  | "cacheSavingsUsd"
  | "avgLatencyMs";

export function sortAndFilterAttribution(
  rows: readonly AttributionRow[],
  query: string,
  sortKey: AttributionSortKey,
  direction: "asc" | "desc",
): AttributionRow[] {
  const tokens = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const filtered = tokens.length
    ? rows.filter((r) => {
        const haystack = `${r.label} ${r.secondaryLabel ?? ""} ${r.key}`.toLowerCase();
        return tokens.every((tok) => haystack.includes(tok));
      })
    : [...rows];
  const factor = direction === "asc" ? 1 : -1;
  filtered.sort((a, b) => {
    if (sortKey === "label") {
      return a.label.localeCompare(b.label) * factor;
    }
    const av = a[sortKey] ?? -1;
    const bv = b[sortKey] ?? -1;
    if (av === bv) return a.label.localeCompare(b.label);
    return (av < bv ? -1 : 1) * factor;
  });
  return filtered;
}

export function attributionToCsv(rows: readonly AttributionRow[]): string {
  const header = [
    "Key",
    "Label",
    "Requests",
    "Input Tokens",
    "Output Tokens",
    "Reasoning Tokens",
    "Cache Read",
    "Cache Write",
    "Cache Hit Ratio",
    "Estimated USD",
    "Actual USD",
    "Cache Savings USD",
    "Avg Latency ms",
    "Errors",
    "429s",
  ];
  const lines = [header.map(csvCell).join(",")];
  for (const row of rows) {
    lines.push(
      [
        row.key,
        row.label,
        row.requests,
        row.inputTokens,
        row.outputTokens,
        row.reasoningTokens,
        row.cacheReadTokens,
        row.cacheWriteTokens,
        row.cacheHitRatio.toFixed(4),
        row.estimatedUsd.toFixed(6),
        row.actualUsd.toFixed(6),
        row.cacheSavingsUsd.toFixed(6),
        row.avgLatencyMs ?? "",
        row.errorCount,
        row.rateLimit429Count,
      ]
        .map(csvCell)
        .join(","),
    );
  }
  return lines.join("\n") + "\n";
}

export function buildEmptyCost(window: TelemetryWindow): CostAnalytics {
  return {
    estimatedUsd: 0,
    actualUsd: 0,
    cacheSavingsUsd: 0,
    burnRatePerHour: 0,
    burnRatePerDay: 0,
    projected30dUsd: 0,
    requestCount: 0,
    windowHours: WINDOW_HOURS[window],
  };
}
