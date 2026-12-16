// src/desktop-entry.ts
import * as React from "react";
import {
  PALETTE_AREA,
  ROUTES_AREA,
  SIDEBAR_NAV_AREA,
  host
} from "@hermes/plugin-sdk";

// src/sdk-bridge.ts
var PLUGIN_REST_PREFIX_MAPPINGS = [
  { from: "/api/plugins/studio-telemetry/", to: "/proxy/telemetry/", requireSlash: true },
  { from: "/api/plugins/kanban/", to: "/proxy/kanban/", requireSlash: true },
  { from: "/api/plugins/model-studio/rpc", to: "/proxy/model-studio/rpc", requireSlash: false },
  { from: "/api/analytics/usage", to: "/proxy/analytics/usage", requireSlash: false },
  { from: "/api/logs", to: "/proxy/logs", requireSlash: false },
  { from: "/api/dashboard/plugins/rescan", to: "/proxy/plugins/rescan", requireSlash: false }
];
function mapApiUrlToPluginRestPath(url) {
  if (typeof url !== "string" || !url.startsWith("/")) return null;
  for (const mapping of PLUGIN_REST_PREFIX_MAPPINGS) {
    if (!url.startsWith(mapping.from)) continue;
    const rest = url.slice(mapping.from.length);
    if (mapping.requireSlash) {
      if (!rest) return null;
      return `${mapping.to}${rest}`;
    }
    if (rest === "" || rest.startsWith("?") || rest.startsWith("/")) {
      return `${mapping.to}${rest}`;
    }
  }
  return null;
}
function parseJsonRequestBody(rawBody) {
  if (rawBody === void 0 || rawBody === null) return void 0;
  if (typeof rawBody === "string") {
    if (!rawBody.trim()) return void 0;
    try {
      return JSON.parse(rawBody);
    } catch {
      return rawBody;
    }
  }
  return rawBody;
}
function isHttpOriginProtocol(protocol) {
  return typeof protocol === "string" && /^https?:$/i.test(protocol);
}
function createDesktopFetchJSON(restFn, options = {}) {
  const getProtocol = options.getProtocol ?? (() => typeof window !== "undefined" && window.location?.protocol ? window.location.protocol : null);
  return async function desktopFetchJSON(url, init) {
    if (typeof restFn === "function") {
      const mappedPath = mapApiUrlToPluginRestPath(url);
      if (!mappedPath) {
        throw new Error(`Unsupported Desktop REST route: ${url}`);
      }
      const method = (init?.method ?? "GET").toUpperCase();
      const parsedBody = parseJsonRequestBody(init?.body);
      const restOptions = parsedBody !== void 0 ? { method, body: parsedBody } : { method };
      return restFn(mappedPath, restOptions);
    }
    const protocol = getProtocol();
    if (!isHttpOriginProtocol(protocol)) {
      throw new Error(
        `Desktop SDK ctx.rest is unavailable on non-HTTP origin (${protocol ?? "unknown"}) for ${url}`
      );
    }
    const fetchImpl = options.fetchImpl ?? (typeof fetch === "function" ? fetch : void 0);
    if (!fetchImpl) {
      throw new Error(`fetch is unavailable for ${url}`);
    }
    const res = await fetchImpl(url, {
      credentials: "same-origin",
      ...init,
      headers: {
        Accept: "application/json",
        ...init?.headers ?? {}
      }
    });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new Error(`${res.status}: ${text || res.statusText}`);
    }
    return await res.json();
  };
}
var activeBridge = null;
function setRuntimeBridge(bridge) {
  activeBridge = bridge;
}
function getRuntimeBridge() {
  if (activeBridge) return activeBridge;
  const sdk = typeof window !== "undefined" ? window.__HERMES_PLUGIN_SDK__ : void 0;
  if (sdk) {
    activeBridge = createBridgeFromDashboardSDK(sdk);
    return activeBridge;
  }
  throw new Error("Studio Command Center runtime bridge has not been initialized.");
}
function createBridgeFromDashboardSDK(sdk) {
  return {
    createElement: sdk.React.createElement.bind(sdk.React),
    Fragment: sdk.React.Fragment ?? "div",
    useState: sdk.hooks.useState,
    useEffect: sdk.hooks.useEffect,
    useMemo: sdk.hooks.useMemo,
    useCallback: sdk.hooks.useCallback,
    useRef: sdk.hooks.useRef,
    fetchJSON: (url, init) => sdk.fetchJSON(url, init),
    notify: (message, kind) => {
      if (kind === "error" && typeof console !== "undefined") {
        console.warn("[studio-command-center]", message);
      }
    }
  };
}
function h(type, props, ...children) {
  return getRuntimeBridge().createElement(type, props ?? null, ...children);
}
function useState(initial) {
  return getRuntimeBridge().useState(initial);
}
function useEffect(effect, deps) {
  return getRuntimeBridge().useEffect(effect, deps);
}
function useMemo(factory, deps) {
  return getRuntimeBridge().useMemo(factory, deps);
}
function useCallback(fn, deps) {
  return getRuntimeBridge().useCallback(fn, deps);
}
function useRef(initial) {
  return getRuntimeBridge().useRef(initial);
}

// src/types.ts
var CORE_STUDIO_PROFILES = [
  { name: "studio-systems", roleLabel: "Systems & Telemetry Backend" },
  { name: "studio-frontend", roleLabel: "Frontend & UX Craft" },
  { name: "studio-qa", roleLabel: "QA & Release Verification" },
  { name: "studio-tooling", roleLabel: "Tooling & Integration" },
  { name: "studio-ops", roleLabel: "Studio Ops & Infrastructure" }
];

// src/lib/format.ts
function formatUsd(value, digits = 4) {
  if (value == null || !Number.isFinite(value)) return "\u2014";
  const abs = Math.abs(value);
  if (abs === 0) return "$0.00";
  const sign = value < 0 ? "-" : "";
  if (abs >= 100) return `${sign}$${abs.toLocaleString(void 0, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  if (abs >= 1) return `${sign}$${abs.toFixed(2)}`;
  if (abs >= 0.01) return `${sign}$${abs.toFixed(Math.min(digits, 3))}`;
  return `${sign}$${abs.toFixed(digits)}`;
}
function formatTokens(value) {
  if (value == null || !Number.isFinite(value)) return "\u2014";
  const n = Math.round(value);
  if (Math.abs(n) >= 1e9) return `${(n / 1e9).toFixed(2)}B`;
  if (Math.abs(n) >= 1e6) return `${(n / 1e6).toFixed(2)}M`;
  if (Math.abs(n) >= 1e3) return `${(n / 1e3).toFixed(1)}K`;
  return n.toLocaleString();
}
function formatPercent(ratio, digits = 1) {
  if (ratio == null || !Number.isFinite(ratio)) return "\u2014";
  const clamped = Math.max(0, Math.min(1, ratio));
  return `${(clamped * 100).toFixed(digits)}%`;
}
function formatLatencyMs(ms) {
  if (ms == null || !Number.isFinite(ms)) return "\u2014";
  if (ms >= 1e4) return `${(ms / 1e3).toFixed(1)}s`;
  if (ms >= 1e3) return `${(ms / 1e3).toFixed(2)}s`;
  return `${Math.round(ms)}ms`;
}
function formatTokPerSec(value) {
  if (value == null || !Number.isFinite(value)) return "\u2014";
  return `${value.toFixed(1)} tok/s`;
}
function normalizeEpochMs(ts) {
  if (ts == null) return null;
  if (typeof ts === "string") {
    const trimmed = ts.trim();
    if (!trimmed) return null;
    const numeric = Number(trimmed);
    if (Number.isFinite(numeric) && numeric > 0) {
      return numeric < 1e12 ? Math.round(numeric * 1e3) : Math.round(numeric);
    }
    const parsed = Date.parse(trimmed);
    return Number.isFinite(parsed) ? parsed : null;
  }
  if (!Number.isFinite(ts) || ts <= 0) return null;
  return ts < 1e12 ? Math.round(ts * 1e3) : Math.round(ts);
}
function formatRelativeTime(ts, now = Date.now()) {
  const ms = normalizeEpochMs(ts);
  if (ms == null) return "never";
  const diff = Math.max(0, now - ms);
  if (diff < 5e3) return "just now";
  if (diff < 6e4) return `${Math.floor(diff / 1e3)}s ago`;
  if (diff < 36e5) return `${Math.floor(diff / 6e4)}m ago`;
  if (diff < 864e5) return `${Math.floor(diff / 36e5)}h ago`;
  return `${Math.floor(diff / 864e5)}d ago`;
}
function formatDuration(startedAt, now = Date.now()) {
  const ms = normalizeEpochMs(startedAt);
  if (ms == null) return "\u2014";
  const sec = Math.max(0, Math.floor((now - ms) / 1e3));
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m ${sec % 60}s`;
  const hr = Math.floor(min / 60);
  return `${hr}h ${min % 60}m`;
}
function shortPath(path, keepSegments = 2) {
  if (!path) return "\u2014";
  const normalized = path.replaceAll("\\", "/");
  const parts = normalized.split("/").filter(Boolean);
  if (parts.length <= keepSegments) return normalized;
  return `\u2026/${parts.slice(-keepSegments).join("/")}`;
}
function csvCell(value) {
  const str2 = value == null ? "" : String(value);
  if (/[",\n\r]/.test(str2)) {
    return `"${str2.replaceAll('"', '""')}"`;
  }
  return str2;
}

// src/lib/telemetry-math.ts
var WINDOW_HOURS = {
  "1h": 1,
  "24h": 24,
  "7d": 24 * 7,
  "30d": 24 * 30,
  "all": 24 * 30
};
function computeCacheHitRatio(inputTokens, cacheReadTokens) {
  const inp = Math.max(0, Number.isFinite(inputTokens) ? inputTokens : 0);
  const read = Math.max(0, Number.isFinite(cacheReadTokens) ? cacheReadTokens : 0);
  const denom = inp + read;
  if (denom <= 0) return 0;
  return Math.max(0, Math.min(1, read / denom));
}
function computeTokenBreakdown(raw) {
  const input = Math.max(0, Number(raw.input ?? 0) || 0);
  const output = Math.max(0, Number(raw.output ?? 0) || 0);
  const reasoning = Math.max(0, Number(raw.reasoning ?? 0) || 0);
  const cacheRead = Math.max(0, Number(raw.cacheRead ?? 0) || 0);
  const cacheWrite = Math.max(0, Number(raw.cacheWrite ?? 0) || 0);
  const cacheHitRatio = typeof raw.cacheHitRatio === "number" && Number.isFinite(raw.cacheHitRatio) ? Math.max(0, Math.min(1, raw.cacheHitRatio)) : computeCacheHitRatio(input, cacheRead);
  return { input, output, reasoning, cacheRead, cacheWrite, cacheHitRatio };
}
function computeBurnRates(totalUsd, windowHours) {
  const spend = Math.max(0, Number.isFinite(totalUsd) ? totalUsd : 0);
  const hours = windowHours > 0 && Number.isFinite(windowHours) ? windowHours : 24;
  const burnRatePerHour = spend / hours;
  const burnRatePerDay = burnRatePerHour * 24;
  const projected30dUsd = burnRatePerDay * 30;
  return { burnRatePerHour, burnRatePerDay, projected30dUsd };
}
function computeBudgetState(currentPeriodUsd, softLimitUsd, hardLimitUsd, existingAlerts = [], periodLabel = "24h") {
  const spend = Math.max(0, Number.isFinite(currentPeriodUsd) ? currentPeriodUsd : 0);
  const soft = Math.max(0, Number.isFinite(softLimitUsd) ? softLimitUsd : 0);
  const hard = Math.max(soft, Number.isFinite(hardLimitUsd) ? hardLimitUsd : 0);
  const severity = hard > 0 && spend >= hard ? "hard" : soft > 0 && spend >= soft ? "soft" : "ok";
  const alerts = [...existingAlerts];
  if (alerts.length === 0) {
    if (severity === "hard") {
      alerts.push({
        id: "budget-hard-limit",
        severity: "critical",
        message: `Hard budget limit reached ($${spend.toFixed(2)} / $${hard.toFixed(2)} for ${periodLabel}).`,
        triggeredAt: Date.now()
      });
    } else if (severity === "soft") {
      alerts.push({
        id: "budget-soft-limit",
        severity: "warn",
        message: `Soft budget threshold exceeded ($${spend.toFixed(2)} / $${soft.toFixed(2)} for ${periodLabel}).`,
        triggeredAt: Date.now()
      });
    }
  }
  return { softLimitUsd: soft, hardLimitUsd: hard, currentPeriodUsd: spend, periodLabel, severity, alerts };
}
function sortAndFilterAttribution(rows, query, sortKey, direction) {
  const tokens = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const filtered = tokens.length ? rows.filter((r) => {
    const haystack = `${r.label} ${r.secondaryLabel ?? ""} ${r.key}`.toLowerCase();
    return tokens.every((tok) => haystack.includes(tok));
  }) : [...rows];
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
function attributionToCsv(rows) {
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
    "429s"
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
        row.rateLimit429Count
      ].map(csvCell).join(",")
    );
  }
  return lines.join("\n") + "\n";
}
function buildEmptyCost(window2) {
  return {
    estimatedUsd: 0,
    actualUsd: 0,
    cacheSavingsUsd: 0,
    burnRatePerHour: 0,
    burnRatePerDay: 0,
    projected30dUsd: 0,
    requestCount: 0,
    windowHours: WINDOW_HOURS[window2]
  };
}

// src/api/client.ts
var TELEMETRY_BASE = "/api/plugins/studio-telemetry";
var KANBAN_BASE = "/api/plugins/kanban";
var MODEL_STUDIO_RPC = "/api/plugins/model-studio/rpc";
var TASK_STATUSES = /* @__PURE__ */ new Set(["triage", "todo", "ready", "running", "review", "blocked", "done"]);
function asRecord(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}
function asArray(value) {
  return Array.isArray(value) ? value : [];
}
function num(value, fallback = 0) {
  const n = typeof value === "number" ? value : typeof value === "string" ? Number(value) : NaN;
  return Number.isFinite(n) ? n : fallback;
}
function optNum(value) {
  const n = typeof value === "number" ? value : typeof value === "string" && value.trim() ? Number(value) : NaN;
  return Number.isFinite(n) ? n : null;
}
function str(value, fallback = "") {
  return typeof value === "string" ? value : value == null ? fallback : String(value);
}
function optStr(value) {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}
function normalizeHealth(value) {
  const raw = str(value).toLowerCase();
  if (raw === "healthy" || raw === "ok" || raw === "up" || raw === "online" || raw === "ready") return "healthy";
  if (raw === "degraded" || raw === "warn" || raw === "warning" || raw === "slow" || raw === "cooldown") return "degraded";
  if (raw === "down" || raw === "error" || raw === "offline" || raw === "unhealthy" || raw === "failed") return "down";
  return "unknown";
}
function normalizeTaskStatus(value) {
  const raw = str(value).toLowerCase();
  return TASK_STATUSES.has(raw) ? raw : "todo";
}
async function safeGet(fetchJSON, url, init) {
  try {
    const data = await fetchJSON(url, init);
    return { ok: true, data };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}
function normalizeAttributionRow(raw, index) {
  const r = asRecord(raw);
  const tok = asRecord(r.tokens);
  const cst = asRecord(r.costs ?? r.cost);
  const perf = asRecord(r.performance);
  const key = str(r.key ?? r.id ?? r.model ?? r.provider ?? r.session_id ?? r.role ?? r.task_id ?? r.window ?? `row-${index}`);
  const label = str(r.label ?? r.name ?? r.model ?? r.provider ?? r.role ?? r.task_title ?? r.task_id ?? key);
  const secondaryLabel = optStr(r.secondaryLabel ?? r.secondary_label ?? r.provider ?? r.profile ?? r.assignee ?? null);
  const inputTokens = Math.max(0, num(r.inputTokens ?? r.input_tokens ?? tok.input_tokens ?? tok.input ?? r.prompt_tokens ?? r.input, 0));
  const outputTokens = Math.max(0, num(r.outputTokens ?? r.output_tokens ?? tok.output_tokens ?? tok.output ?? r.completion_tokens ?? r.output, 0));
  const reasoningTokens = Math.max(0, num(r.reasoningTokens ?? r.reasoning_tokens ?? tok.reasoning_tokens ?? tok.reasoning ?? r.thinking_tokens ?? r.reasoning, 0));
  const cacheReadTokens = Math.max(0, num(r.cacheReadTokens ?? r.cache_read_tokens ?? tok.cache_read_tokens ?? tok.cache_read ?? r.cache_read, 0));
  const cacheWriteTokens = Math.max(0, num(r.cacheWriteTokens ?? r.cache_write_tokens ?? tok.cache_write_tokens ?? tok.cache_write ?? r.cache_write, 0));
  const cacheHitRatio = optNum(r.cacheHitRatio ?? r.cache_hit_ratio ?? tok.cache_hit_ratio) ?? computeCacheHitRatio(inputTokens, cacheReadTokens);
  const estimatedUsd = Math.max(0, num(r.estimatedUsd ?? r.estimated_usd ?? cst.estimated_usd ?? r.cost_usd ?? r.cost, 0));
  const actualUsd = Math.max(0, num(r.actualUsd ?? r.actual_usd ?? cst.actual_usd ?? cst.effective_usd ?? r.billed_usd ?? estimatedUsd, 0));
  const cacheSavingsUsd = Math.max(0, num(r.cacheSavingsUsd ?? r.cache_savings_usd ?? cst.cache_savings_usd ?? r.savings_usd, 0));
  return {
    key,
    label,
    secondaryLabel: secondaryLabel && secondaryLabel !== label ? secondaryLabel : null,
    requests: Math.max(0, num(r.requests ?? r.request_count ?? perf.requests ?? r.calls ?? r.count, 0)),
    inputTokens,
    outputTokens,
    reasoningTokens,
    cacheReadTokens,
    cacheWriteTokens,
    cacheHitRatio: Math.max(0, Math.min(1, cacheHitRatio)),
    estimatedUsd,
    actualUsd,
    cacheSavingsUsd,
    avgLatencyMs: optNum(r.avgLatencyMs ?? r.avg_latency_ms ?? perf.p50_latency_ms ?? perf.avg_latency_ms ?? r.latency_ms ?? r.p50_ms),
    errorCount: Math.max(0, num(r.errorCount ?? r.error_count ?? perf.error_count ?? r.errors, 0)),
    rateLimit429Count: Math.max(0, num(r.rateLimit429Count ?? r.rate_limit_429_count ?? perf.rate_limit_429_count ?? perf.rate_limit_count ?? r.rate_limits_429 ?? r.count_429, 0))
  };
}
function normalizeTelemetryPayload(window2, summaryRaw, costRaw, attributionRaw, healthRaw, fallbackAnalyticsRaw, localBudgetLimits) {
  const summary = asRecord(summaryRaw);
  const costEnvelope = asRecord(costRaw);
  const costBlock = asRecord(costEnvelope.costs ?? costEnvelope.cost ?? (Object.keys(costEnvelope).length ? costEnvelope : null) ?? summary.costs ?? summary.cost ?? summary.cost_analytics);
  const burnBlock = asRecord(costEnvelope.burn_rate ?? summary.burn_rate ?? costBlock.burn_rate);
  const tokenBlock = asRecord(summary.tokens ?? summary.token_breakdown ?? costEnvelope.tokens ?? costBlock.tokens ?? summary);
  const healthEnvelope = asRecord(healthRaw);
  const perfBlock = asRecord(healthEnvelope.performance ?? (Object.keys(healthEnvelope).length ? healthEnvelope : null) ?? summary.performance ?? summary.health);
  const budgetBlock = asRecord(costEnvelope.budgets ?? costBlock.budget ?? summary.budgets ?? summary.budget ?? summary.budget_alerts);
  const budgetThresholds = asRecord(budgetBlock.thresholds ?? budgetBlock);
  const attrRawRec = asRecord(attributionRaw);
  const hasAttributionRows = Object.values(attrRawRec).some((v) => Array.isArray(v) && v.length > 0);
  const hasTelemetry = Object.keys(summary).length > 0 || Object.keys(costBlock).length > 0 || hasAttributionRows;
  const fallback = asRecord(fallbackAnalyticsRaw);
  const hasFallback = !hasTelemetry && Object.keys(fallback).length > 0;
  const tokens = computeTokenBreakdown({
    input: num(tokenBlock.input ?? tokenBlock.input_tokens ?? fallback.input_tokens ?? fallback.total_input_tokens, 0),
    output: num(tokenBlock.output ?? tokenBlock.output_tokens ?? fallback.output_tokens ?? fallback.total_output_tokens, 0),
    reasoning: num(tokenBlock.reasoning ?? tokenBlock.reasoning_tokens ?? tokenBlock.thinking_tokens, 0),
    cacheRead: num(tokenBlock.cacheRead ?? tokenBlock.cache_read ?? tokenBlock.cache_read_tokens, 0),
    cacheWrite: num(tokenBlock.cacheWrite ?? tokenBlock.cache_write ?? tokenBlock.cache_write_tokens, 0),
    cacheHitRatio: optNum(tokenBlock.cacheHitRatio ?? tokenBlock.cache_hit_ratio) ?? void 0
  });
  const windowHours = num(costBlock.windowHours ?? costBlock.window_hours, WINDOW_HOURS[window2]);
  const estimatedUsd = Math.max(
    0,
    num(costBlock.estimatedUsd ?? costBlock.estimated_usd ?? summary.estimated_usd ?? fallback.estimated_cost_usd ?? fallback.total_cost_usd, 0)
  );
  const actualUsd = Math.max(
    0,
    num(costBlock.actualUsd ?? costBlock.actual_usd ?? costBlock.effective_usd ?? summary.actual_usd ?? estimatedUsd, 0)
  );
  const cacheSavingsUsd = Math.max(
    0,
    num(costBlock.cacheSavingsUsd ?? costBlock.cache_savings_usd ?? summary.cache_savings_usd, 0)
  );
  const derivedBurn = computeBurnRates(actualUsd || estimatedUsd, windowHours);
  const cost = hasTelemetry || hasFallback ? {
    estimatedUsd,
    actualUsd,
    cacheSavingsUsd,
    burnRatePerHour: num(burnBlock.usd_per_hour ?? burnBlock.burn_rate_per_hour ?? costBlock.burnRatePerHour ?? costBlock.burn_rate_per_hour ?? costBlock.usd_per_hour, derivedBurn.burnRatePerHour),
    burnRatePerDay: num(burnBlock.usd_per_day ?? burnBlock.burn_rate_per_day ?? costBlock.burnRatePerDay ?? costBlock.burn_rate_per_day ?? costBlock.usd_per_day, derivedBurn.burnRatePerDay),
    projected30dUsd: num(burnBlock.projected_30d_usd ?? burnBlock.forecast_30d_usd ?? costBlock.projected30dUsd ?? costBlock.projected_30d_usd ?? costBlock.forecast_30d_usd, derivedBurn.projected30dUsd),
    requestCount: Math.max(0, num(perfBlock.requests ?? perfBlock.total_requests ?? costBlock.requestCount ?? costBlock.request_count ?? summary.request_count ?? summary.requests ?? fallback.total_requests, 0)),
    windowHours
  } : buildEmptyCost(window2);
  const softLimitUsd = num(budgetThresholds.softLimitUsd ?? budgetThresholds.soft_limit_usd ?? budgetThresholds.soft_daily_usd, localBudgetLimits?.softLimitUsd ?? 25);
  const hardLimitUsd = num(budgetThresholds.hardLimitUsd ?? budgetThresholds.hard_limit_usd ?? budgetThresholds.hard_daily_usd, localBudgetLimits?.hardLimitUsd ?? 75);
  const rawAlerts = asArray(budgetBlock.alerts ?? budgetBlock.active_alerts).map((a, idx) => {
    const rec = asRecord(a);
    const sev = str(rec.severity ?? rec.level).toLowerCase() === "critical" || str(rec.severity ?? rec.level).toLowerCase() === "hard" ? "critical" : "warn";
    return {
      id: str(rec.id ?? `alert-${idx}`),
      severity: sev,
      message: str(rec.message ?? rec.detail ?? "Budget threshold triggered"),
      triggeredAt: normalizeEpochMs(rec.triggeredAt ?? rec.triggered_at ?? rec.created_at) ?? Date.now()
    };
  });
  const budget = computeBudgetState(
    num(budgetBlock.currentPeriodUsd ?? budgetBlock.current_period_usd ?? budgetBlock.daily_spend_usd, actualUsd || estimatedUsd),
    softLimitUsd,
    hardLimitUsd,
    rawAlerts,
    str(budgetBlock.periodLabel ?? budgetBlock.period_label ?? window2)
  );
  const totalRequests = Math.max(
    cost.requestCount,
    num(perfBlock.totalRequests ?? perfBlock.total_requests ?? perfBlock.requests, 0)
  );
  const errorCount = Math.max(0, num(perfBlock.errorCount ?? perfBlock.error_count ?? perfBlock.errors, 0));
  const performance = {
    ttftMs: optNum(perfBlock.ttftMs ?? perfBlock.ttft_ms ?? perfBlock.p50_ttft_ms ?? perfBlock.avg_ttft_ms),
    p50LatencyMs: optNum(perfBlock.p50LatencyMs ?? perfBlock.p50_latency_ms ?? perfBlock.p50_ms),
    p95LatencyMs: optNum(perfBlock.p95LatencyMs ?? perfBlock.p95_latency_ms ?? perfBlock.p95_ms),
    tokensPerSecond: optNum(perfBlock.tokensPerSecond ?? perfBlock.tokens_per_second ?? perfBlock.avg_tokens_per_sec ?? perfBlock.tok_s ?? perfBlock.tps),
    errorCount,
    errorRate: optNum(perfBlock.errorRate ?? perfBlock.error_rate) ?? (totalRequests > 0 ? errorCount / totalRequests : 0),
    rateLimit429Count: Math.max(0, num(perfBlock.rateLimit429Count ?? perfBlock.rate_limit_429_count ?? perfBlock.rate_limit_count ?? perfBlock.rate_limits_429 ?? perfBlock.count_429, 0)),
    totalRequests
  };
  const attrSource = asRecord(attributionRaw ?? summary.attribution);
  const emptyAttr = {
    model: [],
    provider: [],
    session: [],
    role: [],
    task: [],
    window: []
  };
  const dimensions = ["model", "provider", "session", "role", "task", "window"];
  for (const dim of dimensions) {
    const plural = dim === "window" ? "windows" : `${dim}s`;
    const list = asArray(attrSource[dim] ?? attrSource[plural] ?? attrSource[`by_${dim}`]);
    emptyAttr[dim] = list.map((item, i) => normalizeAttributionRow(item, i));
  }
  if (emptyAttr.model.length === 0 && Array.isArray(fallback.models)) {
    emptyAttr.model = fallback.models.map((item, i) => normalizeAttributionRow(item, i));
  }
  return {
    available: hasTelemetry || hasFallback,
    source: hasTelemetry ? "studio-telemetry" : hasFallback ? "hermes-analytics" : "empty",
    window: window2,
    tokens,
    cost,
    budget,
    performance,
    attribution: emptyAttr,
    updatedAt: normalizeEpochMs(summary.updated_at ?? summary.updatedAt ?? costBlock.updated_at) ?? (hasTelemetry || hasFallback ? Date.now() : null)
  };
}
function normalizeTasks(boardRaw) {
  const board = asRecord(boardRaw);
  const boardSlug = str(board.board ?? board.slug ?? "hermes-model-studio");
  const rawTasks = Array.isArray(board.tasks) ? board.tasks : board.columns && typeof board.columns === "object" ? Object.values(board.columns).flatMap((col) => Array.isArray(col) ? col : []) : [];
  const tasks = rawTasks.map((entry) => {
    const t = asRecord(entry);
    const parents = asArray(t.parents ?? t.parent_ids).map((p) => str(typeof p === "object" ? p?.id : p)).filter(Boolean);
    const unsatisfiedParents = asArray(t.unsatisfied_parents ?? t.unsatisfiedParents).map((p) => str(typeof p === "object" ? p?.id : p)).filter(Boolean);
    const children = asArray(t.children ?? t.child_ids).map((c) => str(typeof c === "object" ? c?.id : c)).filter(Boolean);
    return {
      id: str(t.id),
      title: str(t.title, "Untitled task"),
      status: normalizeTaskStatus(t.status),
      assignee: str(t.assignee, "unassigned"),
      priority: num(t.priority, 0),
      branch: optStr(t.branch_name ?? t.branch),
      worktree: optStr(t.workspace_path ?? t.worktree),
      modelOverride: optStr(t.model_override ?? t.modelOverride),
      providerOverride: optStr(t.provider_override ?? t.providerOverride),
      parents,
      unsatisfiedParents,
      children,
      blockedReason: optStr(t.blocked_reason ?? t.blockedReason ?? t.last_failure_error),
      latestSummary: optStr(t.latest_summary ?? t.latestSummary ?? t.result),
      currentRunId: optNum(t.current_run_id ?? t.currentRunId),
      createdAt: normalizeEpochMs(t.created_at ?? t.createdAt),
      startedAt: normalizeEpochMs(t.started_at ?? t.startedAt ?? t.current_run_started_at),
      updatedAt: normalizeEpochMs(t.updated_at ?? t.updatedAt ?? t.completed_at ?? t.started_at ?? t.created_at)
    };
  });
  return { tasks, boardSlug };
}
function buildRoster(profilesRaw, workersRaw, tasks, studioStateRaw) {
  const studioState = asRecord(studioStateRaw);
  const stateRoster = asArray(studioState.roster ?? studioState.profiles);
  const kanbanProfiles = asArray(asRecord(profilesRaw).profiles ?? profilesRaw);
  const activeWorkers = asArray(asRecord(workersRaw).workers ?? workersRaw);
  const workerByProfile = /* @__PURE__ */ new Map();
  for (const w of activeWorkers) {
    const rec = asRecord(w);
    const prof = str(rec.profile ?? rec.task_assignee);
    if (prof) workerByProfile.set(prof, rec);
  }
  const profileMeta = /* @__PURE__ */ new Map();
  for (const p of [...kanbanProfiles, ...stateRoster]) {
    const rec = asRecord(p);
    const name = str(rec.name ?? rec.profile);
    if (!name) continue;
    profileMeta.set(name, { ...profileMeta.get(name) ?? {}, ...rec });
  }
  const coreNames = new Set(CORE_STUDIO_PROFILES.map((p) => p.name));
  const orderedNames = [
    ...CORE_STUDIO_PROFILES.map((p) => p.name),
    ...[...profileMeta.keys()].filter((name) => !coreNames.has(name)).sort()
  ];
  return orderedNames.map((name) => {
    const coreInfo = CORE_STUDIO_PROFILES.find((p) => p.name === name);
    const meta = profileMeta.get(name) ?? {};
    const worker = workerByProfile.get(name);
    const runningTask = tasks.find((t) => t.assignee === name && t.status === "running") ?? null;
    const blockedTask = tasks.find((t) => t.assignee === name && t.status === "blocked") ?? null;
    const activeTask = runningTask ?? blockedTask ?? tasks.find((t) => t.assignee === name && (t.status === "review" || t.status === "ready")) ?? null;
    let status = "idle";
    const rawStatus = str(meta.status).toLowerCase();
    if (worker || runningTask || rawStatus === "active" || rawStatus === "running") {
      status = "active";
    } else if (blockedTask || rawStatus === "blocked") {
      status = "blocked";
    } else if (rawStatus === "offline" || !meta.name && !activeTask && !worker) {
      status = meta.name ? "idle" : "idle";
    }
    const provider = optStr(activeTask?.providerOverride) ?? optStr(meta.provider) ?? "default";
    const model = optStr(activeTask?.modelOverride) ?? optStr(meta.model) ?? "unassigned";
    return {
      name,
      roleLabel: optStr(meta.role_label ?? meta.roleLabel ?? meta.description) ?? coreInfo?.roleLabel ?? "Hermes Profile",
      status,
      provider,
      model,
      branch: optStr(meta.branch ?? activeTask?.branch),
      worktree: optStr(meta.worktree ?? activeTask?.worktree),
      currentTaskId: optStr(worker?.task_id ?? activeTask?.id),
      currentTaskTitle: optStr(worker?.task_title ?? activeTask?.title),
      currentRunId: optNum(worker?.run_id ?? activeTask?.currentRunId),
      workerPid: optNum(worker?.worker_pid ?? meta.worker_pid),
      startedAt: normalizeEpochMs(worker?.started_at ?? activeTask?.startedAt ?? meta.started_at),
      lastHeartbeatAt: normalizeEpochMs(worker?.last_heartbeat_at ?? meta.last_heartbeat_at),
      blockedReason: blockedTask?.blockedReason ?? optStr(meta.blocked_reason),
      skillCount: Math.max(0, num(meta.skill_count ?? meta.skillCount, 0)),
      isCoreStudio: Boolean(coreInfo)
    };
  });
}
function buildActivitiesAndCommits(tasks, workersRaw, studioStateRaw) {
  const studioState = asRecord(studioStateRaw);
  const activities = asArray(studioState.activities ?? studioState.events).map((ev, idx) => {
    const r = asRecord(ev);
    const kind = str(r.kind ?? r.type ?? "event");
    const sevRaw = str(r.severity).toLowerCase();
    const severity = sevRaw === "error" || kind.includes("fail") || kind.includes("error") ? "error" : sevRaw === "warn" || kind.includes("block") ? "warn" : sevRaw === "success" || kind.includes("complete") || kind.includes("done") ? "success" : "info";
    return {
      id: str(r.id ?? `ev-${idx}`),
      timestamp: normalizeEpochMs(r.timestamp ?? r.created_at) ?? Date.now(),
      kind,
      profile: str(r.profile ?? r.assignee ?? "system"),
      taskId: optStr(r.task_id ?? r.taskId),
      message: str(r.message ?? r.summary ?? kind),
      severity
    };
  });
  if (activities.length === 0) {
    for (const w of asArray(asRecord(workersRaw).workers)) {
      const r = asRecord(w);
      activities.push({
        id: `worker-${str(r.run_id ?? r.task_id)}`,
        timestamp: normalizeEpochMs(r.last_heartbeat_at ?? r.started_at) ?? Date.now(),
        kind: "heartbeat",
        profile: str(r.profile ?? r.task_assignee ?? "worker"),
        taskId: optStr(r.task_id),
        message: `Worker PID ${str(r.worker_pid, "?")} active on ${str(r.task_title ?? r.task_id)}`,
        severity: "info"
      });
    }
    for (const task of tasks) {
      if (task.status === "blocked" || task.status === "review" || task.status === "done") {
        activities.push({
          id: `task-${task.id}-${task.status}`,
          timestamp: task.updatedAt ?? task.createdAt ?? Date.now(),
          kind: task.status,
          profile: task.assignee,
          taskId: task.id,
          message: task.status === "blocked" && task.blockedReason ? `Blocked: ${task.blockedReason}` : `${task.title} (${task.status})`,
          severity: task.status === "blocked" ? "warn" : task.status === "done" ? "success" : "info"
        });
      }
    }
  }
  activities.sort((a, b) => b.timestamp - a.timestamp);
  const commits = asArray(studioState.commits ?? studioState.recent_commits ?? studioState.artifacts).map((c, idx) => {
    const r = asRecord(c);
    return {
      id: str(r.id ?? r.commit ?? `commit-${idx}`),
      commit: optStr(r.commit ?? r.sha),
      branch: optStr(r.branch),
      profile: str(r.profile ?? r.author ?? "studio"),
      taskId: optStr(r.task_id ?? r.taskId),
      summary: str(r.summary ?? r.message ?? "Task deliverable"),
      changedFiles: asArray(r.changed_files ?? r.changedFiles).map((f) => str(f)).filter(Boolean),
      artifacts: asArray(r.artifacts).map((a) => str(a)).filter(Boolean),
      timestamp: normalizeEpochMs(r.timestamp ?? r.created_at) ?? Date.now()
    };
  });
  if (commits.length === 0) {
    for (const task of tasks) {
      if ((task.status === "done" || task.status === "review") && task.latestSummary) {
        commits.push({
          id: `handoff-${task.id}`,
          commit: null,
          branch: task.branch,
          profile: task.assignee,
          taskId: task.id,
          summary: task.latestSummary,
          changedFiles: [],
          artifacts: [],
          timestamp: task.updatedAt ?? Date.now()
        });
      }
    }
  }
  commits.sort((a, b) => b.timestamp - a.timestamp);
  return { activities: activities.slice(0, 60), commits: commits.slice(0, 20) };
}
function buildHealthMatrix(bridgeRaw, providersRaw, telemetryHealthRaw, studioStateRaw, telemetryAvailable) {
  const items = [];
  const studioState = asRecord(studioStateRaw);
  const healthObj = asRecord(telemetryHealthRaw);
  const bridge = asRecord(bridgeRaw);
  const oracleState = asRecord(studioState.oracle ?? healthObj.oracle);
  items.push({
    id: "oracle-service",
    name: "Oracle Service",
    kind: "oracle",
    status: Object.keys(oracleState).length ? normalizeHealth(oracleState.status ?? (oracleState.ok ? "healthy" : "degraded")) : bridge.ok === true ? "healthy" : "unknown",
    endpoint: optStr(oracleState.endpoint ?? oracleState.url ?? bridge.oracleUrl ?? bridge.oracle_url),
    latencyMs: optNum(oracleState.latency_ms ?? oracleState.latencyMs ?? bridge.latencyMs),
    detail: str(oracleState.detail ?? oracleState.message ?? (bridge.ok ? "Connected via Model Studio RPC" : "Awaiting Oracle health probe")),
    checkedAt: normalizeEpochMs(oracleState.checked_at ?? bridge.checkedAt) ?? Date.now()
  });
  const bridgeState = asRecord(studioState.bridge ?? healthObj.bridge ?? bridge);
  items.push({
    id: "loopback-bridge",
    name: "Loopback Bridge",
    kind: "bridge",
    status: Object.keys(bridgeState).length ? normalizeHealth(bridgeState.status ?? (bridgeState.ok || bridgeState.listening || bridgeState.healthy ? "healthy" : "degraded")) : "unknown",
    endpoint: optStr(bridgeState.endpoint ?? bridgeState.url ?? bridgeState.bind ?? (bridgeState.port ? `127.0.0.1:${bridgeState.port}` : null)),
    latencyMs: optNum(bridgeState.latency_ms ?? bridgeState.latencyMs),
    detail: str(bridgeState.detail ?? bridgeState.error ?? (bridgeState.ok || bridgeState.listening ? "Loopback bridge responding" : "Bridge telemetry not reported")),
    errorCount: optNum(bridgeState.error_count ?? bridgeState.errors) ?? void 0,
    checkedAt: normalizeEpochMs(bridgeState.checked_at ?? bridgeState.checkedAt) ?? Date.now()
  });
  items.push({
    id: "studio-telemetry",
    name: "Studio Telemetry Collector",
    kind: "telemetry",
    status: telemetryAvailable ? "healthy" : "degraded",
    endpoint: TELEMETRY_BASE,
    latencyMs: optNum(healthObj.collector_latency_ms ?? healthObj.p50_latency_ms),
    detail: telemetryAvailable ? "SQLite WAL telemetry collector online" : "studio-telemetry plugin endpoint unreachable (fallback mode)",
    checkedAt: Date.now()
  });
  const vaultEntries = asArray(healthObj.vault_slots ?? healthObj.vault ?? studioState.vault_slots);
  for (const v of vaultEntries) {
    const rec = asRecord(v);
    const name = str(rec.provider ?? rec.name ?? "vault");
    const activeSlots = num(rec.active_slots ?? rec.healthy_slots ?? rec.active, 0);
    const totalSlots = num(rec.total_slots ?? rec.total, activeSlots);
    const cooldownSlots = num(rec.cooldown_slots ?? rec.cooldown, 0);
    items.push({
      id: `vault-${name}`,
      name: `Key Vault \xB7 ${name}`,
      kind: "vault",
      status: normalizeHealth(rec.status ?? (activeSlots > 0 ? "healthy" : totalSlots > 0 ? "degraded" : "unknown")),
      endpoint: optStr(rec.rotation ?? rec.policy),
      latencyMs: null,
      detail: `${activeSlots}/${totalSlots} active${cooldownSlots > 0 ? `, ${cooldownSlots} cooldown` : ""}`,
      activeSlots,
      totalSlots,
      cooldownSlots,
      checkedAt: Date.now()
    });
  }
  const providers = asArray(asRecord(providersRaw).providers);
  for (const p of providers.slice(0, 8)) {
    const rec = asRecord(p);
    const id = str(rec.id ?? rec.providerID);
    if (!id) continue;
    const keyCount = Array.isArray(rec.keys) ? rec.keys.length : num(rec.keyCount, 0);
    items.push({
      id: `provider-${id}`,
      name: str(rec.name ?? id),
      kind: "provider",
      status: normalizeHealth(rec.status ?? (rec.hasKey || keyCount > 0 ? "healthy" : "unknown")),
      endpoint: optStr(rec.baseURL ?? rec.base_url),
      latencyMs: optNum(rec.latencyMs),
      detail: keyCount > 0 ? `${keyCount} vault key${keyCount === 1 ? "" : "s"} \xB7 ${str(rec.rotation ?? "manual")}` : str(rec.scope ?? "configured"),
      activeSlots: keyCount || void 0,
      totalSlots: keyCount || void 0,
      checkedAt: Date.now()
    });
  }
  return items;
}
function normalizeTestChecks(studioStateRaw) {
  const studioState = asRecord(studioStateRaw);
  const rawChecks = asArray(studioState.test_health ?? studioState.tests ?? studioState.build_health);
  return rawChecks.map((item, idx) => {
    const r = asRecord(item);
    const rawStatus = str(r.status).toLowerCase();
    const status = rawStatus === "pass" || rawStatus === "passed" || rawStatus === "ok" || rawStatus === "green" ? "pass" : rawStatus === "fail" || rawStatus === "failed" || rawStatus === "error" ? "fail" : rawStatus === "running" ? "running" : "unknown";
    return {
      id: str(r.id ?? `check-${idx}`),
      label: str(r.label ?? r.name ?? "Verification Suite"),
      suite: str(r.suite ?? r.command ?? "suite"),
      status,
      passed: optNum(r.passed ?? r.pass_count),
      failed: optNum(r.failed ?? r.fail_count),
      durationMs: optNum(r.duration_ms ?? r.durationMs),
      updatedAt: normalizeEpochMs(r.updated_at ?? r.updatedAt),
      detail: str(r.detail ?? r.summary ?? "")
    };
  });
}
var KNOWN_BLOCK_KINDS = /* @__PURE__ */ new Set(["needs_input", "capability", "transient", "dependency"]);
function normalizeApprovals(approvalsRaw, studioStateRaw, tasks = [], fallbackBoardSlug) {
  const rawEnvelope = asRecord(approvalsRaw);
  const envelopeBoard = optStr(rawEnvelope.board ?? fallbackBoardSlug ?? null);
  const taskById = /* @__PURE__ */ new Map();
  for (const t of tasks) taskById.set(t.id, t);
  const list = asArray(
    rawEnvelope.approvals ?? rawEnvelope.pending ?? (Array.isArray(approvalsRaw) ? approvalsRaw : null) ?? asRecord(studioStateRaw).pending_approvals ?? asRecord(studioStateRaw).approvals
  );
  return list.map((item, idx) => {
    const r = asRecord(item);
    const rawScope = str(r.scope ?? r.kind ?? "model").toLowerCase();
    const scope = rawScope === "provider" || rawScope === "model" || rawScope === "budget" || rawScope === "plugin" ? rawScope : "model";
    const rawRisk = str(r.risk_level ?? r.riskLevel ?? r.risk ?? "medium").toLowerCase();
    const riskLevel = rawRisk === "high" || rawRisk === "low" ? rawRisk : "medium";
    const rawStatus = str(r.status ?? "pending").toLowerCase();
    const status = rawStatus === "approved" || rawStatus === "rejected" ? rawStatus : "pending";
    const taskId = optStr(r.task_id ?? r.taskId);
    const estimatedImpact = optStr(r.estimated_impact ?? r.estimatedImpact ?? r.cost_impact);
    const impactTokens = (estimatedImpact ?? "").split(/\s*\u00b7\s*|\s*[|,]\s*/).map((part) => part.trim().toLowerCase()).filter(Boolean);
    const explicitGateKind = str(r.gate_kind ?? r.gateKind ?? r.task_status ?? r.kanban_status).toLowerCase();
    const linkedTask = taskId ? taskById.get(taskId) : void 0;
    let kind = "gate";
    if (explicitGateKind === "review" || impactTokens.includes("kanban:review") || !explicitGateKind && linkedTask?.status === "review") {
      kind = "review";
    } else if (explicitGateKind === "blocked" || impactTokens.includes("kanban:blocked") || Boolean(r.block_kind ?? r.blockKind) || !explicitGateKind && linkedTask?.status === "blocked") {
      kind = "blocked";
    }
    const blockKind = optStr(r.block_kind ?? r.blockKind) ?? impactTokens.find((tok) => KNOWN_BLOCK_KINDS.has(tok)) ?? null;
    return {
      id: str(r.id ?? `approval-${idx}`),
      scope,
      kind,
      blockKind,
      boardSlug: optStr(r.board ?? r.board_slug ?? envelopeBoard),
      target: str(r.target ?? [r.provider, r.model].filter(Boolean).join("/") ?? "Unnamed target"),
      provider: optStr(r.provider),
      model: optStr(r.model),
      requestedBy: str(r.requested_by ?? r.requestedBy ?? r.profile ?? "agent"),
      taskId,
      reason: str(r.reason ?? r.description ?? "Pending operator sign-off"),
      riskLevel,
      estimatedImpact,
      status,
      createdAt: normalizeEpochMs(r.created_at ?? r.createdAt) ?? Date.now()
    };
  });
}
function buildApprovalCliCommands(item, fallbackBoardSlug) {
  const board = item.boardSlug || fallbackBoardSlug || null;
  const boardFlag = board && board !== "default" ? `--board ${board} ` : "";
  if (item.taskId) {
    return {
      inspect: `hermes kanban ${boardFlag}show ${item.taskId}`,
      unblock: item.kind === "blocked" ? `hermes kanban ${boardFlag}unblock ${item.taskId} --reason "Approved by operator"` : null
    };
  }
  return {
    inspect: `hermes kanban ${boardFlag}list`,
    unblock: null
  };
}
function computeReconnectDelayMs(attempt, options = {}) {
  const baseMs = Math.max(100, options.baseMs ?? 1e3);
  const maxMs = Math.max(baseMs, options.maxMs ?? 3e4);
  const safeAttempt = Math.max(1, Math.floor(attempt));
  const raw = Math.min(maxMs, baseMs * Math.pow(2, safeAttempt - 1));
  const jitterRatio = Math.max(0, Math.min(0.5, options.jitterRatio ?? 0));
  if (jitterRatio === 0) return Math.round(raw);
  const rng = options.random ?? Math.random;
  const spread = raw * jitterRatio;
  return Math.max(100, Math.round(raw + (rng() * 2 - 1) * spread));
}
function createTelemetryStream(options) {
  const nonHttpOrigin = !options.EventSourceCtor && typeof window !== "undefined" && Boolean(window.location?.protocol) && !/^https?:$/.test(window.location.protocol);
  const streamSuppressed = Boolean(options.disabled) || nonHttpOrigin;
  const EventSourceImpl = streamSuppressed ? void 0 : options.EventSourceCtor ?? (typeof EventSource !== "undefined" ? EventSource : void 0);
  const scheduleTimeout = options.setTimeoutFn ?? setTimeout;
  const cancelTimeout = options.clearTimeoutFn ?? clearTimeout;
  const now = options.nowFn ?? Date.now;
  let stopped = false;
  let es = null;
  let retryTimer = null;
  let status = {
    state: streamSuppressed ? "fallback" : EventSourceImpl ? "connecting" : "unsupported",
    attempt: 0,
    nextRetryAt: null,
    lastEventAt: null,
    lastError: streamSuppressed ? null : EventSourceImpl ? null : "EventSource unavailable in runtime"
  };
  const emit = (next) => {
    status = next;
    options.onStatus(next);
  };
  const clearRetry = () => {
    if (retryTimer !== null) {
      cancelTimeout(retryTimer);
      retryTimer = null;
    }
  };
  const closeSource = () => {
    if (es) {
      es.onopen = null;
      es.onmessage = null;
      es.onerror = null;
      try {
        es.close();
      } catch {
      }
      es = null;
    }
  };
  const scheduleReconnect = (reason) => {
    if (stopped) return;
    closeSource();
    clearRetry();
    const nextAttempt = status.attempt + 1;
    const delayMs = computeReconnectDelayMs(nextAttempt, {
      baseMs: options.baseDelayMs ?? 1e3,
      maxMs: options.maxDelayMs ?? 3e4,
      jitterRatio: options.jitterRatio ?? 0.15,
      random: options.randomFn
    });
    emit({
      state: "reconnecting",
      attempt: nextAttempt,
      nextRetryAt: now() + delayMs,
      lastEventAt: status.lastEventAt,
      lastError: reason
    });
    retryTimer = scheduleTimeout(() => {
      retryTimer = null;
      if (!stopped) connect();
    }, delayMs);
  };
  const handleIncoming = (eventType, ev) => {
    if (stopped) return;
    let parsed = ev?.data;
    if (typeof ev?.data === "string") {
      try {
        parsed = JSON.parse(ev.data);
      } catch {
        parsed = ev.data;
      }
    }
    emit({
      state: "connected",
      attempt: 0,
      nextRetryAt: null,
      lastEventAt: now(),
      lastError: null
    });
    options.onEvent(eventType, parsed);
  };
  const connect = () => {
    if (stopped) return;
    if (streamSuppressed) {
      emit({
        state: "fallback",
        attempt: 0,
        nextRetryAt: null,
        lastEventAt: status.lastEventAt,
        lastError: null
      });
      return;
    }
    if (!EventSourceImpl) {
      emit({
        state: "unsupported",
        attempt: 0,
        nextRetryAt: null,
        lastEventAt: status.lastEventAt,
        lastError: "EventSource unavailable in runtime"
      });
      return;
    }
    closeSource();
    clearRetry();
    emit({
      state: status.attempt > 0 ? "reconnecting" : "connecting",
      attempt: status.attempt,
      nextRetryAt: null,
      lastEventAt: status.lastEventAt,
      lastError: status.lastError
    });
    try {
      const url = `${TELEMETRY_BASE}/stream?window=${encodeURIComponent(options.window)}`;
      const source = new EventSourceImpl(url);
      es = source;
      source.onopen = () => {
        if (stopped || es !== source) return;
        emit({
          state: "connected",
          attempt: 0,
          nextRetryAt: null,
          lastEventAt: status.lastEventAt,
          lastError: null
        });
      };
      source.onmessage = (ev) => {
        if (es !== source) return;
        handleIncoming("message", ev);
      };
      source.addEventListener("telemetry.snapshot", (ev) => {
        if (es !== source) return;
        handleIncoming("telemetry.snapshot", ev);
      });
      source.addEventListener("telemetry.event", (ev) => {
        if (es !== source) return;
        handleIncoming("telemetry.event", ev);
      });
      source.addEventListener("budget.alert", (ev) => {
        if (es !== source) return;
        handleIncoming("budget.alert", ev);
      });
      source.onerror = () => {
        if (stopped || es !== source) return;
        scheduleReconnect("SSE stream interrupted");
      };
    } catch (err) {
      scheduleReconnect(err instanceof Error ? err.message : String(err));
    }
  };
  connect();
  return {
    stop() {
      stopped = true;
      clearRetry();
      closeSource();
    },
    reconnectNow() {
      if (stopped) return;
      clearRetry();
      status = { ...status, attempt: 0, nextRetryAt: null, lastError: null };
      connect();
    },
    getStatus() {
      return status;
    }
  };
}
function parseWorkerLogs(raw, defaultSource = "gateway") {
  const rec = asRecord(raw);
  const entries = Array.isArray(raw) ? raw : Array.isArray(rec.lines) ? rec.lines : Array.isArray(rec.logs) ? rec.logs : typeof rec.log === "string" ? rec.log.split(/\r?\n/) : typeof rec.content === "string" ? rec.content.split(/\r?\n/) : typeof raw === "string" ? raw.split(/\r?\n/) : [];
  const result = [];
  for (let i = 0; i < entries.length; i++) {
    const item = entries[i];
    if (typeof item === "string") {
      if (!item.trim()) continue;
      const upper = item.toUpperCase();
      const level = upper.includes("ERROR") || upper.includes("TRACEBACK") || upper.includes("FATAL") ? "ERROR" : upper.includes("WARN") ? "WARN" : upper.includes("DEBUG") ? "DEBUG" : "INFO";
      const tsMatch = item.match(/^(\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?)/);
      result.push({
        id: `${defaultSource}-${i}`,
        timestamp: tsMatch ? tsMatch[1] : null,
        level,
        source: defaultSource,
        message: tsMatch ? item.slice(tsMatch[0].length).trim() : item
      });
    } else if (item && typeof item === "object") {
      const o = asRecord(item);
      const lvlRaw = str(o.level ?? "INFO").toUpperCase();
      const level = lvlRaw.startsWith("ERR") ? "ERROR" : lvlRaw.startsWith("WARN") ? "WARN" : lvlRaw.startsWith("DEB") ? "DEBUG" : "INFO";
      result.push({
        id: str(o.id ?? `${defaultSource}-${i}`),
        timestamp: optStr(o.timestamp ?? o.time ?? o.ts),
        level,
        source: str(o.source ?? o.logger ?? o.profile ?? defaultSource),
        message: str(o.message ?? o.msg ?? o.line ?? JSON.stringify(o))
      });
    }
  }
  return result;
}
var CommandCenterClient = class {
  fetchJSON;
  constructor(fetchJSON) {
    this.fetchJSON = fetchJSON;
  }
  async loadSnapshot(options) {
    const { window: window2, boardSlug, localBudgetLimits } = options;
    const boardQuery = boardSlug ? `?board=${encodeURIComponent(boardSlug)}` : "";
    const winQuery = `?window=${encodeURIComponent(window2)}`;
    const days = window2 === "1h" || window2 === "24h" ? 1 : window2 === "7d" ? 7 : 30;
    const [
      boardRes,
      boardsRes,
      workersRes,
      profilesRes,
      telemetryOverviewRes,
      telemetryCostsRes,
      telemetryPerfRes,
      telemetryAttrModelRes,
      telemetryAttrProviderRes,
      telemetryAttrRoleRes,
      telemetryAttrTaskRes,
      telemetryAttrSessionRes,
      telemetryVaultRes,
      telemetryBridgesRes,
      studioStateRes,
      approvalsRes,
      bridgeRes,
      providersRes,
      fallbackUsageRes
    ] = await Promise.all([
      safeGet(this.fetchJSON, `${KANBAN_BASE}/board${boardQuery}`),
      safeGet(this.fetchJSON, `${KANBAN_BASE}/boards`),
      safeGet(this.fetchJSON, `${KANBAN_BASE}/workers/active${boardQuery}`),
      safeGet(this.fetchJSON, `${KANBAN_BASE}/profiles`),
      safeGet(this.fetchJSON, `${TELEMETRY_BASE}/overview${winQuery}`),
      safeGet(this.fetchJSON, `${TELEMETRY_BASE}/costs${winQuery}`),
      safeGet(this.fetchJSON, `${TELEMETRY_BASE}/performance${winQuery}`),
      safeGet(this.fetchJSON, `${TELEMETRY_BASE}/attribution${winQuery}&group_by=model`),
      safeGet(this.fetchJSON, `${TELEMETRY_BASE}/attribution${winQuery}&group_by=provider`),
      safeGet(this.fetchJSON, `${TELEMETRY_BASE}/attribution${winQuery}&group_by=role`),
      safeGet(this.fetchJSON, `${TELEMETRY_BASE}/attribution${winQuery}&group_by=task`),
      safeGet(this.fetchJSON, `${TELEMETRY_BASE}/attribution${winQuery}&group_by=session`),
      safeGet(this.fetchJSON, `${TELEMETRY_BASE}/vault`),
      safeGet(this.fetchJSON, `${TELEMETRY_BASE}/bridges?probe=false`),
      safeGet(this.fetchJSON, `${TELEMETRY_BASE}/studio-state${boardQuery}`),
      safeGet(this.fetchJSON, `${TELEMETRY_BASE}/approvals${boardQuery}`),
      safeGet(this.fetchJSON, MODEL_STUDIO_RPC, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ method: "bridgeHealth", input: {} })
      }),
      safeGet(this.fetchJSON, MODEL_STUDIO_RPC, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ method: "providersList", input: {} })
      }),
      safeGet(this.fetchJSON, `/api/analytics/usage?days=${days}`)
    ]);
    const warnings = [];
    if (!boardRes.ok) warnings.push(`Kanban board unavailable (${boardRes.error})`);
    if (!telemetryOverviewRes.ok && !telemetryCostsRes.ok) {
      warnings.push("studio-telemetry API not connected \u2014 displaying fallback/empty telemetry state");
    }
    const { tasks, boardSlug: resolvedBoard } = normalizeTasks(boardRes.ok ? boardRes.data : {});
    const availableBoards = asArray(boardsRes.ok ? asRecord(boardsRes.data).boards ?? boardsRes.data : []).map((b) => str(typeof b === "object" ? b?.slug ?? b?.name : b)).filter(Boolean);
    if (!availableBoards.includes(resolvedBoard)) availableBoards.unshift(resolvedBoard);
    const studioStateData = studioStateRes.ok ? studioStateRes.data : {};
    const roster = buildRoster(
      profilesRes.ok ? profilesRes.data : [],
      workersRes.ok ? workersRes.data : [],
      tasks,
      studioStateData
    );
    const { activities, commits } = buildActivitiesAndCommits(
      tasks,
      workersRes.ok ? workersRes.data : [],
      studioStateData
    );
    const extractItems = (res) => res.ok ? asArray(asRecord(res.data).items ?? res.data) : [];
    const mergedAttribution = {
      model: extractItems(telemetryAttrModelRes).length ? extractItems(telemetryAttrModelRes) : asArray(telemetryCostsRes.ok ? asRecord(telemetryCostsRes.data).by_model : []),
      provider: extractItems(telemetryAttrProviderRes).length ? extractItems(telemetryAttrProviderRes) : asArray(telemetryCostsRes.ok ? asRecord(telemetryCostsRes.data).by_provider : []),
      role: extractItems(telemetryAttrRoleRes),
      task: extractItems(telemetryAttrTaskRes),
      session: extractItems(telemetryAttrSessionRes),
      window: telemetryOverviewRes.ok ? [{ key: window2, label: window2, ...asRecord(telemetryOverviewRes.data) }] : []
    };
    const telemetry = normalizeTelemetryPayload(
      window2,
      telemetryOverviewRes.ok ? telemetryOverviewRes.data : null,
      telemetryCostsRes.ok ? telemetryCostsRes.data : null,
      mergedAttribution,
      telemetryPerfRes.ok ? telemetryPerfRes.data : null,
      fallbackUsageRes.ok ? fallbackUsageRes.data : null,
      localBudgetLimits
    );
    const mergedHealth = {
      ...telemetryPerfRes.ok ? asRecord(telemetryPerfRes.data) : {},
      ...telemetryBridgesRes.ok ? asRecord(telemetryBridgesRes.data) : {},
      ...telemetryVaultRes.ok ? { vault_slots: asArray(asRecord(telemetryVaultRes.data).providers ?? asRecord(telemetryVaultRes.data).vault_slots ?? telemetryVaultRes.data) } : {}
    };
    const serviceHealth = buildHealthMatrix(
      bridgeRes.ok ? bridgeRes.data : {},
      providersRes.ok ? providersRes.data : {},
      mergedHealth,
      studioStateData,
      telemetry.source === "studio-telemetry"
    );
    const testChecks = normalizeTestChecks(studioStateData);
    const approvals = normalizeApprovals(
      approvalsRes.ok ? approvalsRes.data : null,
      studioStateData,
      tasks,
      resolvedBoard
    );
    return {
      lastUpdatedAt: Date.now(),
      boardSlug: resolvedBoard,
      availableBoards,
      roster,
      activities,
      commits,
      tasks,
      testChecks,
      serviceHealth,
      telemetry,
      approvals,
      warnings
    };
  }
  async fetchLogs(options) {
    const lines = options.lines ?? 200;
    if (options.taskId) {
      const qs = new URLSearchParams({ tail: String(lines) });
      if (options.boardSlug) qs.set("board", options.boardSlug);
      const res2 = await safeGet(
        this.fetchJSON,
        `${KANBAN_BASE}/tasks/${encodeURIComponent(options.taskId)}/log?${qs.toString()}`
      );
      if (res2.ok) return parseWorkerLogs(res2.data, options.taskId);
    }
    const res = await safeGet(this.fetchJSON, `/api/logs?lines=${lines}`);
    if (res.ok) return parseWorkerLogs(res.data, "gateway");
    return [];
  }
  async updateTask(taskId, patch, boardSlug) {
    const q = boardSlug ? `?board=${encodeURIComponent(boardSlug)}` : "";
    await this.fetchJSON(`${KANBAN_BASE}/tasks/${encodeURIComponent(taskId)}${q}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(patch)
    });
  }
  async addTaskComment(taskId, body, boardSlug) {
    const q = boardSlug ? `?board=${encodeURIComponent(boardSlug)}` : "";
    await this.fetchJSON(`${KANBAN_BASE}/tasks/${encodeURIComponent(taskId)}/comments${q}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ body })
    });
  }
  async reclaimTask(taskId, boardSlug) {
    const q = boardSlug ? `?board=${encodeURIComponent(boardSlug)}` : "";
    await this.fetchJSON(`${KANBAN_BASE}/tasks/${encodeURIComponent(taskId)}/reclaim${q}`, {
      method: "POST"
    });
  }
  async terminateRun(runId, boardSlug) {
    const q = boardSlug ? `?board=${encodeURIComponent(boardSlug)}` : "";
    await this.fetchJSON(`${KANBAN_BASE}/runs/${runId}/terminate${q}`, {
      method: "POST"
    });
  }
  async triggerDispatch(boardSlug) {
    const q = boardSlug ? `?board=${encodeURIComponent(boardSlug)}` : "";
    return this.fetchJSON(`${KANBAN_BASE}/dispatch${q}`, { method: "POST" });
  }
  async rescanPlugins() {
    return this.fetchJSON("/api/dashboard/plugins/rescan");
  }
  async probeBridgeHealth() {
    return this.fetchJSON(MODEL_STUDIO_RPC, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ method: "bridgeHealth", input: {} })
    });
  }
  async refreshModelCatalog() {
    return this.fetchJSON(MODEL_STUDIO_RPC, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ method: "catalog", input: { refresh: true } })
    });
  }
  async updateBudgetLimits(softLimitUsd, hardLimitUsd) {
    const res = await safeGet(this.fetchJSON, `${TELEMETRY_BASE}/budgets`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        soft_daily_usd: softLimitUsd,
        hard_daily_usd: hardLimitUsd,
        soft_monthly_usd: softLimitUsd * 30,
        hard_monthly_usd: hardLimitUsd * 30
      })
    });
    return res.ok;
  }
  async decideApproval(id, decision, note) {
    const res = await safeGet(this.fetchJSON, `${TELEMETRY_BASE}/approvals/${encodeURIComponent(id)}/${decision}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ note: note ?? "" })
    });
    return res.ok;
  }
};

// src/components/icons.ts
var PATHS = {
  activity: ["M22 12h-4l-3 9L9 3l-3 9H2"],
  users: [
    "M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2",
    "M9 7a4 4 0 1 0 0-8 4 4 0 0 0 0 8z",
    "M22 21v-2a4 4 0 0 0-3-3.87",
    "M16 3.13a4 4 0 0 1 0 7.75"
  ],
  board: [
    "M3 3h18v18H3z",
    "M9 3v18",
    "M15 3v18"
  ],
  telemetry: [
    "M3 3v18h18",
    "M7 15l4-4 3 3 5-6"
  ],
  shield: [
    "M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z",
    "M12 8v4",
    "M12 16h.01"
  ],
  refresh: [
    "M21 12a9 9 0 1 1-2.64-6.36",
    "M21 3v6h-6"
  ],
  branch: [
    "M6 3v12",
    "M18 9a9 9 0 0 1-9 9",
    "M18 6a3 3 0 1 0 0-0.01",
    "M6 18a3 3 0 1 0 0-0.01"
  ],
  terminal: [
    "M4 17l6-6-6-6",
    "M12 19h8"
  ],
  download: [
    "M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4",
    "M7 10l5 5 5-5",
    "M12 15V3"
  ],
  check: ["M20 6L9 17l-5-5"],
  alert: [
    "M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z",
    "M12 9v4",
    "M12 17h.01"
  ],
  clock: [
    "M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20z",
    "M12 6v6l4 2"
  ],
  play: ["M5 3l14 9-14 9V3z"],
  pause: ["M6 4h4v16H6z", "M14 4h4v16h-4z"],
  copy: [
    "M9 9h10v12H9z",
    "M5 15H4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v1"
  ]
};
function Icon(props) {
  const size = props.size ?? 15;
  return h(
    "svg",
    {
      width: size,
      height: size,
      viewBox: "0 0 24 24",
      fill: "none",
      stroke: "currentColor",
      strokeWidth: 2,
      strokeLinecap: "round",
      strokeLinejoin: "round",
      "aria-hidden": "true",
      style: { flexShrink: 0 }
    },
    ...PATHS[props.name].map((d, idx) => h("path", { key: idx, d }))
  );
}

// src/components/ui.ts
function StatusPill(props) {
  return h(
    "span",
    {
      className: "scc-pill",
      "data-tone": props.tone ?? "neutral",
      title: props.title
    },
    props.label
  );
}
function MetricCard(props) {
  return h(
    "div",
    { className: "scc-kpi" },
    h(
      "div",
      { className: "scc-kpi-label" },
      h("span", null, props.label),
      props.badge ? h(StatusPill, { label: props.badge, tone: props.tone }) : null
    ),
    h("div", { className: "scc-kpi-value scc-mono" }, props.value),
    props.sub ? h("div", { className: "scc-kpi-sub" }, props.sub) : null
  );
}
function SectionCard(props) {
  return h(
    "section",
    { className: "scc-section" },
    h(
      "div",
      { className: "scc-section-header" },
      h("h3", { className: "scc-section-title" }, props.icon ?? null, props.title),
      props.right ? h("div", { className: "scc-row" }, props.right) : null
    ),
    h("div", { className: "scc-section-body" }, props.children)
  );
}
function EmptyState(props) {
  return h(
    "div",
    { className: "scc-empty" },
    h("div", { className: "scc-empty-title" }, props.title),
    h("div", { style: { fontSize: "12px" } }, props.description),
    props.action ? h("div", { style: { marginTop: "10px" } }, props.action) : null
  );
}
function SkeletonGrid(props) {
  const n = props.count ?? 4;
  return h(
    "div",
    { className: "scc-kpi-grid", "aria-busy": "true", "aria-label": "Loading studio data" },
    ...Array.from({ length: n }, (_, i) => h("div", { key: i, className: "scc-skeleton" }))
  );
}
function ProgressMeter(props) {
  const pct = Math.max(0, Math.min(100, Math.round(props.ratio * 100)));
  return h(
    "div",
    { className: "scc-progress-track", role: "progressbar", "aria-valuenow": pct, "aria-valuemin": 0, "aria-valuemax": 100 },
    h("div", {
      className: "scc-progress-fill",
      "data-tone": props.tone ?? "ok",
      style: { width: `${pct}%` }
    })
  );
}

// src/components/RosterView.ts
function statusTone(status) {
  if (status === "active") return "ok";
  if (status === "blocked") return "danger";
  if (status === "idle") return "info";
  return "neutral";
}
function RosterView(props) {
  const [statusFilter, setStatusFilter] = useState("all");
  const [profileQuery, setProfileQuery] = useState("");
  const [activityProfile, setActivityProfile] = useState("all");
  const counts = useMemo(() => {
    let active = 0;
    let blocked = 0;
    let idle = 0;
    for (const p of props.roster) {
      if (p.status === "active") active++;
      else if (p.status === "blocked") blocked++;
      else idle++;
    }
    return { total: props.roster.length, active, blocked, idle };
  }, [props.roster]);
  const filteredRoster = useMemo(() => {
    const q = profileQuery.trim().toLowerCase();
    return props.roster.filter((p) => {
      if (statusFilter !== "all" && p.status !== statusFilter) return false;
      if (!q) return true;
      return p.name.toLowerCase().includes(q) || p.roleLabel.toLowerCase().includes(q) || p.model.toLowerCase().includes(q) || p.provider.toLowerCase().includes(q) || (p.currentTaskTitle ?? "").toLowerCase().includes(q) || (p.branch ?? "").toLowerCase().includes(q);
    });
  }, [props.roster, statusFilter, profileQuery]);
  const filteredActivities = useMemo(() => {
    if (activityProfile === "all") return props.activities;
    return props.activities.filter((ev) => ev.profile === activityProfile);
  }, [props.activities, activityProfile]);
  return h(
    "div",
    { className: "scc-stack", "data-view": "roster" },
    h(
      "div",
      { className: "scc-kpi-grid" },
      h(MetricCard, {
        label: "Specialist Profiles",
        value: String(counts.total),
        sub: `${props.roster.filter((p) => p.isCoreStudio).length} core studio specialists`
      }),
      h(MetricCard, {
        label: "Active Workers",
        value: String(counts.active),
        badge: counts.active > 0 ? "Live" : "Standby",
        tone: counts.active > 0 ? "ok" : "neutral",
        sub: "Executing tasks with active heartbeats"
      }),
      h(MetricCard, {
        label: "Blocked Profiles",
        value: String(counts.blocked),
        badge: counts.blocked > 0 ? "Attention" : "Clear",
        tone: counts.blocked > 0 ? "danger" : "ok",
        sub: "Waiting on unblock or external gate"
      }),
      h(MetricCard, {
        label: "Recent Commits / Deliverables",
        value: String(props.commits.length),
        sub: `${props.activities.length} recent activity events`
      })
    ),
    h(
      SectionCard,
      {
        title: "Live Studio Specialist Roster",
        icon: h(Icon, { name: "users" }),
        right: h(
          "div",
          { className: "scc-row" },
          h(
            "div",
            { className: "scc-segmented", role: "group", "aria-label": "Filter specialists by status" },
            ...["all", "active", "blocked", "idle"].map(
              (st) => h(
                "button",
                {
                  key: st,
                  type: "button",
                  "aria-pressed": statusFilter === st,
                  onClick: () => setStatusFilter(st)
                },
                st[0].toUpperCase() + st.slice(1)
              )
            )
          ),
          h("input", {
            className: "scc-input",
            type: "search",
            placeholder: "Filter profile, model, branch\u2026",
            value: profileQuery,
            onInput: (e) => setProfileQuery(e.target.value),
            onChange: (e) => setProfileQuery(e.target.value)
          })
        )
      },
      filteredRoster.length === 0 ? h(EmptyState, {
        title: "No matching specialist profiles",
        description: "Adjust your status filter or search query to see other Hermes profiles."
      }) : h(
        "div",
        { className: "scc-roster-grid" },
        ...filteredRoster.map(
          (profile) => h(
            "article",
            {
              key: profile.name,
              className: "scc-profile-card",
              "data-status": profile.status,
              "data-profile": profile.name
            },
            h(
              "div",
              { className: "scc-between" },
              h(
                "div",
                { style: { minWidth: 0 } },
                h("div", { style: { fontWeight: 650, fontSize: "13.5px" }, className: "scc-mono" }, profile.name),
                h("div", { className: "scc-muted scc-truncate", style: { fontSize: "11.5px" } }, profile.roleLabel)
              ),
              h(StatusPill, {
                label: profile.status.toUpperCase(),
                tone: statusTone(profile.status)
              })
            ),
            h(
              "div",
              { className: "scc-meta-list" },
              h("span", { className: "scc-meta-key" }, "Provider"),
              h("span", { className: "scc-meta-val scc-mono", title: profile.provider }, profile.provider),
              h("span", { className: "scc-meta-key" }, "Model"),
              h("span", { className: "scc-meta-val scc-mono", title: profile.model }, profile.model),
              h("span", { className: "scc-meta-key" }, "Branch"),
              h("span", { className: "scc-meta-val scc-mono", title: profile.branch ?? void 0 }, profile.branch ?? "\u2014"),
              h("span", { className: "scc-meta-key" }, "Worktree"),
              h("span", { className: "scc-meta-val scc-mono", title: profile.worktree ?? void 0 }, shortPath(profile.worktree, 3)),
              h("span", { className: "scc-meta-key" }, "Task"),
              h(
                "span",
                { className: "scc-meta-val", title: profile.currentTaskTitle ?? void 0 },
                profile.currentTaskId ? `${profile.currentTaskId} \xB7 ${profile.currentTaskTitle ?? "Running"}` : "No active task"
              ),
              h("span", { className: "scc-meta-key" }, "Heartbeat"),
              h(
                "span",
                { className: "scc-meta-val scc-muted" },
                profile.lastHeartbeatAt ? `${formatRelativeTime(profile.lastHeartbeatAt)}${profile.startedAt ? ` \xB7 up ${formatDuration(profile.startedAt)}` : ""}` : profile.workerPid ? `PID ${profile.workerPid}` : "Idle"
              )
            ),
            profile.blockedReason ? h("div", { className: "scc-task-blocker" }, `Blocked: ${profile.blockedReason}`) : null,
            profile.currentTaskId ? h(
              "div",
              { className: "scc-row", style: { marginTop: "auto" } },
              h(
                "button",
                {
                  type: "button",
                  className: "scc-btn scc-btn-sm",
                  onClick: () => props.onInspectTask(profile.currentTaskId)
                },
                "View on Board"
              ),
              h(
                "button",
                {
                  type: "button",
                  className: "scc-btn scc-btn-sm",
                  onClick: () => props.onInspectLogs(profile.currentTaskId)
                },
                h(Icon, { name: "terminal", size: 13 }),
                "Tail Logs"
              )
            ) : null
          )
        )
      )
    ),
    h(
      "div",
      { className: "scc-two-col" },
      h(
        SectionCard,
        {
          title: "Live Activity Stream",
          icon: h(Icon, { name: "activity" }),
          right: h(
            "select",
            {
              className: "scc-select",
              "aria-label": "Filter activity by profile",
              value: activityProfile,
              onChange: (e) => setActivityProfile(e.target.value)
            },
            h("option", { value: "all" }, "All profiles"),
            ...props.roster.map((p) => h("option", { key: p.name, value: p.name }, p.name))
          )
        },
        filteredActivities.length === 0 ? h(EmptyState, {
          title: "No live activity events yet",
          description: "Worker heartbeats, claims, reviews, and completions will stream here in real time."
        }) : h(
          "div",
          { className: "scc-feed" },
          ...filteredActivities.map(
            (ev) => h(
              "div",
              { key: ev.id, className: "scc-feed-item" },
              h(
                "div",
                { className: "scc-between" },
                h(
                  "div",
                  { className: "scc-row" },
                  h(StatusPill, {
                    label: ev.kind,
                    tone: ev.severity === "error" ? "danger" : ev.severity === "warn" ? "warn" : ev.severity === "success" ? "ok" : "info"
                  }),
                  h("span", { className: "scc-mono", style: { fontWeight: 600, fontSize: "12px" } }, ev.profile),
                  ev.taskId ? h("span", { className: "scc-mono scc-muted", style: { fontSize: "11.5px" } }, ev.taskId) : null
                ),
                h("span", { className: "scc-faint", style: { fontSize: "11px" } }, formatRelativeTime(ev.timestamp))
              ),
              h("div", { style: { fontSize: "12px" } }, ev.message)
            )
          )
        )
      ),
      h(
        SectionCard,
        {
          title: "Recent Commits & Artifacts",
          icon: h(Icon, { name: "branch" })
        },
        props.commits.length === 0 ? h(EmptyState, {
          title: "No recent commits or artifacts reported",
          description: "Completed worktree handoffs, commit hashes, and deliverable artifacts appear here."
        }) : h(
          "div",
          { className: "scc-feed" },
          ...props.commits.map(
            (item) => h(
              "div",
              { key: item.id, className: "scc-feed-item" },
              h(
                "div",
                { className: "scc-between" },
                h(
                  "div",
                  { className: "scc-row" },
                  item.commit ? h(StatusPill, { label: item.commit.slice(0, 8), tone: "purple" }) : null,
                  h("span", { className: "scc-mono", style: { fontWeight: 600, fontSize: "12px" } }, item.profile),
                  item.taskId ? h("span", { className: "scc-mono scc-muted", style: { fontSize: "11.5px" } }, item.taskId) : null
                ),
                h("span", { className: "scc-faint", style: { fontSize: "11px" } }, formatRelativeTime(item.timestamp))
              ),
              h("div", { style: { fontSize: "12px" } }, item.summary),
              item.branch || item.changedFiles.length > 0 || item.artifacts.length > 0 ? h(
                "div",
                { className: "scc-row scc-muted", style: { fontSize: "11px" } },
                item.branch ? h("span", { className: "scc-mono" }, item.branch) : null,
                item.changedFiles.length > 0 ? h("span", null, `${item.changedFiles.length} changed files`) : null,
                item.artifacts.length > 0 ? h("span", null, `${item.artifacts.length} artifacts`) : null
              ) : null
            )
          )
        )
      )
    )
  );
}

// src/components/BoardView.ts
var COLUMNS = [
  { status: "todo", label: "Todo / Triage", tone: "neutral" },
  { status: "ready", label: "Ready", tone: "info" },
  { status: "running", label: "Running", tone: "ok" },
  { status: "review", label: "Review", tone: "purple" },
  { status: "blocked", label: "Blocked", tone: "danger" },
  { status: "done", label: "Done", tone: "ok" }
];
function healthTone(level) {
  if (level === "healthy") return "ok";
  if (level === "degraded") return "warn";
  if (level === "down") return "danger";
  return "neutral";
}
function BoardView(props) {
  const [assigneeFilter, setAssigneeFilter] = useState("all");
  const [selectedStatuses, setSelectedStatuses] = useState(props.initialStatuses ? [...props.initialStatuses] : []);
  const [search, setSearch] = useState("");
  const [unblockNote, setUnblockNote] = useState("");
  const assignees = useMemo(() => {
    return [...new Set(props.tasks.map((t) => t.assignee).filter(Boolean))].sort();
  }, [props.tasks]);
  const baseFilteredTasks = useMemo(() => {
    const q = search.trim().toLowerCase();
    return props.tasks.filter((t) => {
      if (assigneeFilter !== "all" && t.assignee !== assigneeFilter) return false;
      if (!q) return true;
      return t.id.toLowerCase().includes(q) || t.title.toLowerCase().includes(q) || t.assignee.toLowerCase().includes(q) || (t.blockedReason ?? "").toLowerCase().includes(q);
    });
  }, [props.tasks, assigneeFilter, search]);
  const statusCounts = useMemo(() => {
    const counts = {};
    for (const col of COLUMNS) counts[col.status] = 0;
    for (const task of baseFilteredTasks) {
      const bucket = task.status === "triage" ? "todo" : task.status;
      counts[bucket] = (counts[bucket] ?? 0) + 1;
    }
    return counts;
  }, [baseFilteredTasks]);
  const toggleStatusChip = (status) => {
    setSelectedStatuses(
      (prev) => prev.includes(status) ? prev.filter((s) => s !== status) : [...prev, status]
    );
  };
  const filteredTasks = useMemo(() => {
    if (selectedStatuses.length === 0) return baseFilteredTasks;
    const allowed = new Set(selectedStatuses);
    return baseFilteredTasks.filter((t) => {
      const bucket = t.status === "triage" ? "todo" : t.status;
      return allowed.has(bucket);
    });
  }, [baseFilteredTasks, selectedStatuses]);
  const visibleColumns = useMemo(() => {
    if (selectedStatuses.length === 0) return COLUMNS;
    const allowed = new Set(selectedStatuses);
    return COLUMNS.filter((col) => allowed.has(col.status));
  }, [selectedStatuses]);
  const hasActiveFilters = selectedStatuses.length > 0 || assigneeFilter !== "all" || search.trim().length > 0;
  const grouped = useMemo(() => {
    const map = {};
    for (const col of COLUMNS) map[col.status] = [];
    for (const task of filteredTasks) {
      const bucket = task.status === "triage" ? "todo" : task.status;
      if (!map[bucket]) map[bucket] = [];
      map[bucket].push(task);
    }
    for (const list of Object.values(map)) {
      list.sort((a, b) => b.priority - a.priority || a.id.localeCompare(b.id));
    }
    return map;
  }, [filteredTasks]);
  const selectedTask = useMemo(
    () => props.tasks.find((t) => t.id === props.selectedTaskId) ?? null,
    [props.tasks, props.selectedTaskId]
  );
  return h(
    "div",
    { className: "scc-stack", "data-view": "board" },
    h(
      SectionCard,
      {
        title: `Work & Roadmap Board \xB7 ${props.boardSlug}`,
        icon: h(Icon, { name: "board" }),
        right: h(
          "div",
          { className: "scc-row" },
          props.availableBoards.length > 1 ? h(
            "select",
            {
              className: "scc-select",
              "aria-label": "Select Kanban board",
              value: props.boardSlug,
              onChange: (e) => props.onSelectBoard(e.target.value)
            },
            ...props.availableBoards.map((slug) => h("option", { key: slug, value: slug }, slug))
          ) : null,
          h(
            "select",
            {
              className: "scc-select",
              "aria-label": "Filter tasks by assignee",
              value: assigneeFilter,
              onChange: (e) => setAssigneeFilter(e.target.value)
            },
            h("option", { value: "all" }, "All assignees"),
            ...assignees.map((name) => h("option", { key: name, value: name }, name))
          ),
          h("input", {
            className: "scc-input",
            type: "search",
            placeholder: "Search task ID, title, blocker\u2026",
            value: search,
            onInput: (e) => setSearch(e.target.value),
            onChange: (e) => setSearch(e.target.value)
          })
        )
      },
      props.tasks.length === 0 ? h(EmptyState, {
        title: "No Kanban tasks found",
        description: `Connect the Hermes Kanban dashboard API for board "${props.boardSlug}" to view and control sprint cards.`
      }) : h(
        "div",
        null,
        h(
          "div",
          { className: "scc-chip-bar", role: "group", "aria-label": "Filter tasks by status" },
          h(
            "button",
            {
              type: "button",
              className: "scc-chip",
              "data-status-chip": "all",
              "aria-pressed": selectedStatuses.length === 0,
              onClick: () => setSelectedStatuses([])
            },
            h("span", null, "All"),
            h("span", { className: "scc-chip-count" }, String(baseFilteredTasks.length))
          ),
          ...COLUMNS.map((col) => {
            const active = selectedStatuses.includes(col.status);
            return h(
              "button",
              {
                key: col.status,
                type: "button",
                className: "scc-chip",
                "data-status-chip": col.status,
                "data-tone": col.tone,
                "aria-pressed": active,
                onClick: () => toggleStatusChip(col.status)
              },
              h("span", null, col.label),
              h("span", { className: "scc-chip-count" }, String(statusCounts[col.status] ?? 0))
            );
          }),
          hasActiveFilters ? h(
            "button",
            {
              type: "button",
              className: "scc-btn scc-btn-sm",
              onClick: () => {
                setSelectedStatuses([]);
                setAssigneeFilter("all");
                setSearch("");
              }
            },
            "Clear filters"
          ) : null
        ),
        h(
          "div",
          { className: "scc-board-columns" },
          ...visibleColumns.map((col) => {
            const items = grouped[col.status] ?? [];
            return h(
              "div",
              { key: col.status, className: "scc-column", "data-column": col.status },
              h(
                "div",
                { className: "scc-column-head" },
                h("span", null, col.label),
                h(StatusPill, { label: String(items.length), tone: col.tone })
              ),
              items.length === 0 ? h("div", { className: "scc-faint", style: { fontSize: "11.5px", padding: "8px 2px" } }, "No tasks") : items.map(
                (task) => h(
                  "div",
                  {
                    key: task.id,
                    className: "scc-task-card",
                    "data-selected": props.selectedTaskId === task.id ? "true" : "false",
                    onClick: () => props.onSelectTask(props.selectedTaskId === task.id ? null : task.id)
                  },
                  h(
                    "div",
                    { className: "scc-between" },
                    h("span", { className: "scc-mono scc-muted", style: { fontSize: "11px" } }, task.id),
                    h(StatusPill, {
                      label: `P${task.priority}`,
                      tone: task.priority >= 90 ? "warn" : "neutral"
                    })
                  ),
                  h("div", { className: "scc-task-title" }, task.title),
                  h(
                    "div",
                    { className: "scc-row" },
                    h(StatusPill, { label: task.assignee, tone: "info" }),
                    task.modelOverride ? h(StatusPill, { label: task.modelOverride, tone: "purple" }) : null
                  ),
                  task.parents.length > 0 || task.children.length > 0 ? h(
                    "div",
                    { className: "scc-row scc-faint scc-mono", style: { fontSize: "10.5px" } },
                    task.parents.length > 0 ? h("span", null, `\u2191 ${task.parents.length} dep${task.unsatisfiedParents.length > 0 ? ` (${task.unsatisfiedParents.length} open)` : ""}`) : null,
                    task.children.length > 0 ? h("span", null, `\u2193 ${task.children.length} child`) : null
                  ) : null,
                  task.blockedReason ? h("div", { className: "scc-task-blocker" }, task.blockedReason) : null,
                  h(
                    "div",
                    {
                      className: "scc-row",
                      onClick: (e) => e.stopPropagation()
                    },
                    h(
                      "button",
                      {
                        type: "button",
                        className: "scc-btn scc-btn-sm",
                        title: "Increase priority by 10",
                        disabled: props.busyAction !== null,
                        onClick: () => void props.onReprioritize(task, task.priority + 10)
                      },
                      "+10"
                    ),
                    h(
                      "button",
                      {
                        type: "button",
                        className: "scc-btn scc-btn-sm",
                        title: "Decrease priority by 10",
                        disabled: props.busyAction !== null,
                        onClick: () => void props.onReprioritize(task, Math.max(0, task.priority - 10))
                      },
                      "-10"
                    ),
                    task.status === "blocked" ? h(
                      "button",
                      {
                        type: "button",
                        className: "scc-btn scc-btn-sm scc-btn-ok",
                        disabled: props.busyAction !== null,
                        onClick: () => void props.onUnblock(task, unblockNote)
                      },
                      "Unblock"
                    ) : null,
                    task.status === "running" ? h(
                      "button",
                      {
                        type: "button",
                        className: "scc-btn scc-btn-sm scc-btn-warn",
                        disabled: props.busyAction !== null,
                        onClick: () => void props.onPauseOrReclaim(task, "reclaim")
                      },
                      "Reclaim"
                    ) : task.status === "ready" ? h(
                      "button",
                      {
                        type: "button",
                        className: "scc-btn scc-btn-sm",
                        disabled: props.busyAction !== null,
                        onClick: () => void props.onPauseOrReclaim(task, "pause")
                      },
                      "Pause"
                    ) : null
                  )
                )
              )
            );
          })
        )
      )
    ),
    selectedTask ? h(
      SectionCard,
      {
        title: `Task Inspector \xB7 ${selectedTask.id}`,
        right: h(
          "div",
          { className: "scc-row" },
          h(
            "button",
            {
              type: "button",
              className: "scc-btn scc-btn-sm",
              onClick: () => props.onInspectLogs(selectedTask.id)
            },
            h(Icon, { name: "terminal", size: 13 }),
            "View Logs"
          ),
          h(
            "button",
            {
              type: "button",
              className: "scc-btn scc-btn-sm",
              onClick: () => props.onSelectTask(null)
            },
            "Close"
          )
        )
      },
      h(
        "div",
        { className: "scc-stack" },
        h(
          "div",
          { className: "scc-between" },
          h("strong", null, selectedTask.title),
          h(StatusPill, { label: selectedTask.status.toUpperCase(), tone: selectedTask.status === "blocked" ? "danger" : selectedTask.status === "running" ? "ok" : "info" })
        ),
        h(
          "div",
          { className: "scc-row scc-muted", style: { fontSize: "12px" } },
          h("span", null, `Assignee: ${selectedTask.assignee}`),
          h("span", null, `Priority: ${selectedTask.priority}`),
          selectedTask.branch ? h("span", { className: "scc-mono" }, `Branch: ${selectedTask.branch}`) : null,
          selectedTask.parents.length > 0 ? h("span", { className: "scc-mono" }, `Parents: ${selectedTask.parents.join(", ")}`) : null,
          selectedTask.children.length > 0 ? h("span", { className: "scc-mono" }, `Children: ${selectedTask.children.join(", ")}`) : null
        ),
        selectedTask.latestSummary ? h("div", { style: { fontSize: "12.5px" } }, selectedTask.latestSummary) : null,
        selectedTask.status === "blocked" ? h(
          "div",
          { className: "scc-row" },
          h("input", {
            className: "scc-input",
            style: { flex: "1 1 260px" },
            placeholder: "Optional unblock note for the specialist\u2026",
            value: unblockNote,
            onInput: (e) => setUnblockNote(e.target.value),
            onChange: (e) => setUnblockNote(e.target.value)
          }),
          h(
            "button",
            {
              type: "button",
              className: "scc-btn scc-btn-ok",
              disabled: props.busyAction !== null,
              onClick: async () => {
                await props.onUnblock(selectedTask, unblockNote);
                setUnblockNote("");
              }
            },
            "Post Note & Unblock"
          )
        ) : null
      )
    ) : null,
    h(
      "div",
      { className: "scc-two-col" },
      h(
        SectionCard,
        {
          title: "Test & Build Health",
          icon: h(Icon, { name: "check" })
        },
        props.testChecks.length === 0 ? h(EmptyState, {
          title: "No verification runs reported yet",
          description: "Suite results (Node GUI/Core/Release, Python unittest, TypeScript typecheck, bundle builds) appear when studio-telemetry or QA runs report them."
        }) : h(
          "div",
          { className: "scc-feed" },
          ...props.testChecks.map(
            (check) => h(
              "div",
              { key: check.id, className: "scc-feed-item" },
              h(
                "div",
                { className: "scc-between" },
                h("strong", { style: { fontSize: "12.5px" } }, check.label),
                h(StatusPill, {
                  label: check.status.toUpperCase(),
                  tone: check.status === "pass" ? "ok" : check.status === "fail" ? "danger" : check.status === "running" ? "info" : "neutral"
                })
              ),
              h(
                "div",
                { className: "scc-row scc-muted scc-mono", style: { fontSize: "11.5px" } },
                h("span", null, check.suite),
                check.passed != null ? h("span", null, `${check.passed} pass${check.failed ? ` / ${check.failed} fail` : ""}`) : null,
                check.durationMs != null ? h("span", null, formatLatencyMs(check.durationMs)) : null,
                check.updatedAt ? h("span", null, formatRelativeTime(check.updatedAt)) : null
              ),
              check.detail ? h("div", { className: "scc-muted", style: { fontSize: "11.5px" } }, check.detail) : null
            )
          )
        )
      ),
      h(
        SectionCard,
        {
          title: "Oracle Service & Loopback Bridge Health Matrix",
          icon: h(Icon, { name: "activity" }),
          right: h(
            "button",
            {
              type: "button",
              className: "scc-btn scc-btn-sm",
              disabled: props.busyAction !== null,
              onClick: () => void props.onProbeBridge()
            },
            h(Icon, { name: "refresh", size: 13 }),
            "Probe Health"
          )
        },
        props.serviceHealth.length === 0 ? h(EmptyState, {
          title: "No health probes available",
          description: "Run a health probe to inspect Oracle Service, Loopback Bridge, and Multi-Key Vault slots."
        }) : h(
          "div",
          { className: "scc-matrix-grid" },
          ...props.serviceHealth.map(
            (svc) => h(
              "div",
              { key: svc.id, className: "scc-health-tile" },
              h(
                "div",
                { className: "scc-between" },
                h("strong", { style: { fontSize: "12.5px" }, className: "scc-truncate" }, svc.name),
                h(StatusPill, { label: svc.status.toUpperCase(), tone: healthTone(svc.status) })
              ),
              svc.endpoint ? h("div", { className: "scc-mono scc-muted scc-truncate", style: { fontSize: "11px" }, title: svc.endpoint }, svc.endpoint) : null,
              h("div", { style: { fontSize: "11.5px" } }, svc.detail),
              h(
                "div",
                { className: "scc-between scc-faint scc-mono", style: { fontSize: "11px" } },
                h("span", null, svc.latencyMs != null ? formatLatencyMs(svc.latencyMs) : svc.kind),
                svc.checkedAt ? h("span", null, formatRelativeTime(svc.checkedAt)) : null
              )
            )
          )
        )
      )
    )
  );
}

// src/components/TelemetryView.ts
var WINDOWS = ["1h", "24h", "7d", "30d", "all"];
var DIMENSIONS = [
  { id: "model", label: "Model" },
  { id: "provider", label: "Provider" },
  { id: "session", label: "Session" },
  { id: "role", label: "Role / Profile" },
  { id: "task", label: "Kanban Task" },
  { id: "window", label: "Time Window" }
];
function downloadCsv(filename, csv) {
  if (typeof document === "undefined" || typeof Blob === "undefined" || typeof URL === "undefined") return;
  const blob = new Blob([csv], { type: "text/csv;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}
function TelemetryView(props) {
  const [dimension, setDimension] = useState("model");
  const [search, setSearch] = useState("");
  const [sortKey, setSortKey] = useState("actualUsd");
  const [sortDir, setSortDir] = useState("desc");
  const [editingBudget, setEditingBudget] = useState(false);
  const [softDraft, setSoftDraft] = useState(String(props.telemetry.budget.softLimitUsd));
  const [hardDraft, setHardDraft] = useState(String(props.telemetry.budget.hardLimitUsd));
  const { tokens, cost, budget, performance } = props.telemetry;
  const totalTokens = tokens.input + tokens.output + tokens.reasoning + tokens.cacheRead + tokens.cacheWrite;
  const segPct = (n) => totalTokens > 0 ? `${(n / totalTokens * 100).toFixed(2)}%` : "0%";
  const budgetTone = budget.severity === "hard" ? "danger" : budget.severity === "soft" ? "warn" : "ok";
  const budgetRatio = budget.hardLimitUsd > 0 ? budget.currentPeriodUsd / budget.hardLimitUsd : 0;
  const unfilteredRows = useMemo(
    () => props.telemetry.attribution[dimension] ?? [],
    [props.telemetry.attribution, dimension]
  );
  const rows = useMemo(() => {
    return sortAndFilterAttribution(unfilteredRows, search, sortKey, sortDir);
  }, [unfilteredRows, search, sortKey, sortDir]);
  const quickFilterChips = useMemo(() => {
    const seen = /* @__PURE__ */ new Set();
    for (const p of props.telemetry.attribution.provider ?? []) {
      if (p.label) seen.add(p.label);
    }
    for (const m of props.telemetry.attribution.model ?? []) {
      if (m.secondaryLabel) seen.add(m.secondaryLabel);
    }
    return [...seen].slice(0, 8);
  }, [props.telemetry.attribution]);
  const toggleSort = (key) => {
    if (sortKey === key) {
      setSortDir((prev) => prev === "desc" ? "asc" : "desc");
    } else {
      setSortKey(key);
      setSortDir(key === "label" ? "asc" : "desc");
    }
  };
  const sortIndicator = (key) => sortKey === key ? sortDir === "desc" ? " \u25BC" : " \u25B2" : "";
  const costDelta = cost.actualUsd - cost.estimatedUsd;
  const perf429Tone = performance.rateLimit429Count > 0 ? "warn" : "ok";
  const errTone = performance.errorRate > 0.05 ? "danger" : performance.errorCount > 0 ? "warn" : "ok";
  return h(
    "div",
    { className: "scc-stack", "data-view": "telemetry" },
    !props.telemetry.available ? h(
      "div",
      { className: "scc-banner", "data-tone": "info" },
      h(
        "div",
        { className: "scc-row" },
        h(Icon, { name: "telemetry" }),
        h(
          "span",
          null,
          props.loading ? "Connecting to studio-telemetry collector\u2026" : "studio-telemetry API is not currently reporting events \u2014 showing zero-baseline console ready for live ingestion."
        )
      ),
      h(StatusPill, { label: props.telemetry.source, tone: "info" })
    ) : null,
    /* Budget alert banner & editor */
    h(
      "div",
      { className: "scc-banner", "data-tone": budgetTone },
      h(
        "div",
        { style: { flex: "1 1 320px" } },
        h(
          "div",
          { className: "scc-between", style: { marginBottom: "6px" } },
          h(
            "div",
            { className: "scc-row" },
            h(Icon, { name: budget.severity === "ok" ? "check" : "alert" }),
            h(
              "strong",
              null,
              budget.severity === "hard" ? "Hard Budget Limit Reached" : budget.severity === "soft" ? "Soft Budget Warning" : "Budget Guard Healthy"
            ),
            h(StatusPill, {
              label: `${formatUsd(budget.currentPeriodUsd, 2)} / ${formatUsd(budget.hardLimitUsd, 2)}`,
              tone: budgetTone
            })
          ),
          h(
            "button",
            {
              type: "button",
              className: "scc-btn scc-btn-sm",
              onClick: () => {
                setSoftDraft(String(budget.softLimitUsd));
                setHardDraft(String(budget.hardLimitUsd));
                setEditingBudget((v) => !v);
              }
            },
            editingBudget ? "Cancel" : "Configure Limits"
          )
        ),
        h(ProgressMeter, { ratio: budgetRatio, tone: budgetTone }),
        budget.alerts.length > 0 ? h(
          "div",
          { style: { marginTop: "6px", fontSize: "12px" } },
          ...budget.alerts.map((a) => h("div", { key: a.id }, a.message))
        ) : h(
          "div",
          { className: "scc-muted", style: { marginTop: "5px", fontSize: "11.5px" } },
          `Soft alert at ${formatUsd(budget.softLimitUsd, 2)} \xB7 Hard stop alert at ${formatUsd(budget.hardLimitUsd, 2)} (${budget.periodLabel} window)`
        ),
        editingBudget ? h(
          "div",
          { className: "scc-row", style: { marginTop: "10px" } },
          h("label", { style: { fontSize: "11.5px" } }, "Soft USD:"),
          h("input", {
            className: "scc-input scc-mono",
            type: "number",
            min: 0,
            step: 1,
            style: { width: "90px" },
            value: softDraft,
            onInput: (e) => setSoftDraft(e.target.value),
            onChange: (e) => setSoftDraft(e.target.value)
          }),
          h("label", { style: { fontSize: "11.5px" } }, "Hard USD:"),
          h("input", {
            className: "scc-input scc-mono",
            type: "number",
            min: 0,
            step: 1,
            style: { width: "90px" },
            value: hardDraft,
            onInput: (e) => setHardDraft(e.target.value),
            onChange: (e) => setHardDraft(e.target.value)
          }),
          h(
            "button",
            {
              type: "button",
              className: "scc-btn scc-btn-sm scc-btn-primary",
              onClick: async () => {
                const soft = Math.max(0, Number(softDraft) || 0);
                const hard = Math.max(soft, Number(hardDraft) || soft);
                await props.onSaveBudget(soft, hard);
                setEditingBudget(false);
              }
            },
            "Save Limits"
          )
        ) : null
      )
    ),
    /* Cost & Burn Rate KPI Strip */
    h(
      "div",
      { className: "scc-kpi-grid" },
      h(MetricCard, {
        label: `Actual Spend (${props.window})`,
        value: formatUsd(cost.actualUsd),
        badge: costDelta === 0 ? "On est." : `${costDelta > 0 ? "+" : ""}${formatUsd(costDelta)}`,
        tone: Math.abs(costDelta) < 0.01 ? "ok" : costDelta > 0 ? "warn" : "ok",
        sub: `Estimated: ${formatUsd(cost.estimatedUsd)} \xB7 ${cost.requestCount.toLocaleString()} reqs`
      }),
      h(MetricCard, {
        label: "Cache Savings",
        value: formatUsd(cost.cacheSavingsUsd),
        badge: `${formatPercent(tokens.cacheHitRatio)} hit`,
        tone: tokens.cacheHitRatio >= 0.4 ? "ok" : tokens.cacheHitRatio > 0 ? "info" : "neutral",
        sub: `${formatTokens(tokens.cacheRead)} cached read \xB7 ${formatTokens(tokens.cacheWrite)} write`
      }),
      h(MetricCard, {
        label: "Burn Rate",
        value: `${formatUsd(cost.burnRatePerHour)}/hr`,
        badge: `${formatUsd(cost.burnRatePerDay, 2)}/day`,
        tone: "info",
        sub: `Computed over ${cost.windowHours}h active window`
      }),
      h(MetricCard, {
        label: "30-Day Forecast",
        value: formatUsd(cost.projected30dUsd, 2),
        badge: budget.hardLimitUsd > 0 && cost.projected30dUsd > budget.hardLimitUsd ? "Over cap" : "Projected",
        tone: budget.hardLimitUsd > 0 && cost.projected30dUsd > budget.hardLimitUsd ? "warn" : "purple",
        sub: `${formatTokens(totalTokens)} total tokens in window`
      })
    ),
    /* Token Breakdown + Performance & Health */
    h(
      "div",
      { className: "scc-two-col" },
      h(
        SectionCard,
        {
          title: "Token Breakdown & Cache Efficiency",
          icon: h(Icon, { name: "telemetry" }),
          right: h(
            "div",
            { className: "scc-segmented", role: "group", "aria-label": "Select telemetry window" },
            ...WINDOWS.map(
              (win) => h(
                "button",
                {
                  key: win,
                  type: "button",
                  "aria-pressed": props.window === win,
                  onClick: () => props.onWindowChange(win)
                },
                win
              )
            )
          )
        },
        h(
          "div",
          { className: "scc-stack" },
          h(
            "div",
            { className: "scc-stacked-bar", role: "img", "aria-label": "Token distribution bar" },
            h("div", { className: "scc-bar-seg scc-bar-input", style: { width: segPct(tokens.input) }, title: `Input: ${formatTokens(tokens.input)}` }),
            h("div", { className: "scc-bar-seg scc-bar-output", style: { width: segPct(tokens.output) }, title: `Output: ${formatTokens(tokens.output)}` }),
            h("div", { className: "scc-bar-seg scc-bar-reasoning", style: { width: segPct(tokens.reasoning) }, title: `Reasoning: ${formatTokens(tokens.reasoning)}` }),
            h("div", { className: "scc-bar-seg scc-bar-cache-read", style: { width: segPct(tokens.cacheRead) }, title: `Cache Read: ${formatTokens(tokens.cacheRead)}` }),
            h("div", { className: "scc-bar-seg scc-bar-cache-write", style: { width: segPct(tokens.cacheWrite) }, title: `Cache Write: ${formatTokens(tokens.cacheWrite)}` })
          ),
          h(
            "div",
            { className: "scc-matrix-grid" },
            ...[
              { label: "Input Tokens", val: formatTokens(tokens.input), dot: "scc-bar-input" },
              { label: "Output Tokens", val: formatTokens(tokens.output), dot: "scc-bar-output" },
              { label: "Reasoning / Thinking", val: formatTokens(tokens.reasoning), dot: "scc-bar-reasoning" },
              { label: "Cache Read", val: formatTokens(tokens.cacheRead), dot: "scc-bar-cache-read" },
              { label: "Cache Write", val: formatTokens(tokens.cacheWrite), dot: "scc-bar-cache-write" },
              { label: "Cache Hit Ratio", val: formatPercent(tokens.cacheHitRatio), dot: "" }
            ].map(
              (item) => h(
                "div",
                { key: item.label, className: "scc-health-tile" },
                h(
                  "div",
                  { className: "scc-row scc-muted", style: { fontSize: "11.5px" } },
                  item.dot ? h("span", {
                    className: item.dot,
                    style: { width: "8px", height: "8px", borderRadius: "2px", display: "inline-block" }
                  }) : null,
                  item.label
                ),
                h("div", { className: "scc-mono", style: { fontSize: "16px", fontWeight: 700 } }, item.val)
              )
            )
          )
        )
      ),
      h(
        SectionCard,
        {
          title: "Latency, Throughput & Rate-Limit Health",
          icon: h(Icon, { name: "clock" }),
          right: h(StatusPill, {
            label: `${performance.rateLimit429Count} \xD7 429`,
            tone: perf429Tone
          })
        },
        h(
          "div",
          { className: "scc-matrix-grid" },
          h(
            "div",
            { className: "scc-health-tile" },
            h("span", { className: "scc-muted", style: { fontSize: "11.5px" } }, "TTFT (First Token)"),
            h("strong", { className: "scc-mono", style: { fontSize: "17px" } }, formatLatencyMs(performance.ttftMs))
          ),
          h(
            "div",
            { className: "scc-health-tile" },
            h("span", { className: "scc-muted", style: { fontSize: "11.5px" } }, "p50 Latency"),
            h("strong", { className: "scc-mono", style: { fontSize: "17px" } }, formatLatencyMs(performance.p50LatencyMs))
          ),
          h(
            "div",
            { className: "scc-health-tile" },
            h("span", { className: "scc-muted", style: { fontSize: "11.5px" } }, "p95 Latency"),
            h("strong", { className: "scc-mono", style: { fontSize: "17px" } }, formatLatencyMs(performance.p95LatencyMs))
          ),
          h(
            "div",
            { className: "scc-health-tile" },
            h("span", { className: "scc-muted", style: { fontSize: "11.5px" } }, "Throughput"),
            h("strong", { className: "scc-mono", style: { fontSize: "17px" } }, formatTokPerSec(performance.tokensPerSecond))
          ),
          h(
            "div",
            { className: "scc-health-tile" },
            h("span", { className: "scc-muted", style: { fontSize: "11.5px" } }, "Errors / Rate"),
            h(
              "div",
              { className: "scc-between" },
              h("strong", { className: "scc-mono", style: { fontSize: "17px" } }, String(performance.errorCount)),
              h(StatusPill, { label: formatPercent(performance.errorRate), tone: errTone })
            )
          ),
          h(
            "div",
            { className: "scc-health-tile" },
            h("span", { className: "scc-muted", style: { fontSize: "11.5px" } }, "429 Rate Limits"),
            h(
              "div",
              { className: "scc-between" },
              h("strong", { className: "scc-mono", style: { fontSize: "17px" } }, String(performance.rateLimit429Count)),
              h(StatusPill, { label: performance.rateLimit429Count > 0 ? "Throttled" : "Clean", tone: perf429Tone })
            )
          )
        )
      )
    ),
    /* Granular Attribution Table */
    h(
      SectionCard,
      {
        title: "Granular Cost & Token Attribution",
        icon: h(Icon, { name: "telemetry" }),
        right: h(
          "div",
          { className: "scc-row" },
          h(
            "div",
            { className: "scc-segmented", role: "group", "aria-label": "Attribution dimension" },
            ...DIMENSIONS.map(
              (d) => h(
                "button",
                {
                  key: d.id,
                  type: "button",
                  "aria-pressed": dimension === d.id,
                  onClick: () => setDimension(d.id)
                },
                d.label
              )
            )
          ),
          h("input", {
            className: "scc-input",
            type: "search",
            "aria-label": "Filter by provider or model",
            placeholder: "Filter provider or model\u2026",
            value: search,
            onInput: (e) => setSearch(e.target.value),
            onChange: (e) => setSearch(e.target.value)
          }),
          search.trim() ? h(
            "button",
            {
              type: "button",
              className: "scc-btn scc-btn-sm",
              onClick: () => setSearch("")
            },
            "Clear"
          ) : null,
          unfilteredRows.length > 0 ? h(StatusPill, {
            label: search.trim() ? `${rows.length} / ${unfilteredRows.length}` : `${unfilteredRows.length} rows`,
            tone: search.trim() ? "info" : "neutral"
          }) : null,
          h(
            "button",
            {
              type: "button",
              className: "scc-btn scc-btn-sm",
              disabled: rows.length === 0,
              onClick: () => downloadCsv(`studio-attribution-${dimension}-${props.window}.csv`, attributionToCsv(rows))
            },
            h(Icon, { name: "download", size: 13 }),
            "CSV"
          )
        )
      },
      quickFilterChips.length > 0 ? h(
        "div",
        { className: "scc-chip-bar", role: "group", "aria-label": "Quick provider filters" },
        h("span", { className: "scc-muted", style: { fontSize: "11px" } }, "Quick filter:"),
        h(
          "button",
          {
            type: "button",
            className: "scc-chip",
            "aria-pressed": search.trim() === "",
            onClick: () => setSearch("")
          },
          "All"
        ),
        ...quickFilterChips.map((chip) => {
          const active = search.trim().toLowerCase() === chip.toLowerCase();
          return h(
            "button",
            {
              key: chip,
              type: "button",
              className: "scc-chip",
              "data-tone": "info",
              "aria-pressed": active,
              onClick: () => setSearch(active ? "" : chip)
            },
            chip
          );
        })
      ) : null,
      rows.length === 0 ? h(EmptyState, {
        title: unfilteredRows.length > 0 && search.trim() ? `No ${dimension} rows matching "${search.trim()}"` : `No ${dimension} attribution records in ${props.window} window`,
        description: unfilteredRows.length > 0 && search.trim() ? "Try a broader provider/model substring or clear the text filter." : "Once LLM requests flow through studio-telemetry, per-model, provider, session, role, task, and window rows populate here.",
        action: unfilteredRows.length > 0 && search.trim() ? h(
          "button",
          {
            type: "button",
            className: "scc-btn scc-btn-sm",
            onClick: () => setSearch("")
          },
          "Clear filter"
        ) : void 0
      }) : h(
        "div",
        { className: "scc-table-wrap" },
        h(
          "table",
          { className: "scc-table" },
          h(
            "thead",
            null,
            h(
              "tr",
              null,
              h("th", null, h("button", { type: "button", onClick: () => toggleSort("label") }, `Entity${sortIndicator("label")}`)),
              h("th", { className: "scc-num" }, h("button", { type: "button", onClick: () => toggleSort("requests") }, `Reqs${sortIndicator("requests")}`)),
              h("th", { className: "scc-num" }, h("button", { type: "button", onClick: () => toggleSort("inputTokens") }, `Input${sortIndicator("inputTokens")}`)),
              h("th", { className: "scc-num" }, h("button", { type: "button", onClick: () => toggleSort("outputTokens") }, `Output${sortIndicator("outputTokens")}`)),
              h("th", { className: "scc-num" }, h("button", { type: "button", onClick: () => toggleSort("reasoningTokens") }, `Reasoning${sortIndicator("reasoningTokens")}`)),
              h("th", { className: "scc-num" }, h("button", { type: "button", onClick: () => toggleSort("cacheHitRatio") }, `Cache Hit${sortIndicator("cacheHitRatio")}`)),
              h("th", { className: "scc-num" }, h("button", { type: "button", onClick: () => toggleSort("estimatedUsd") }, `Est. USD${sortIndicator("estimatedUsd")}`)),
              h("th", { className: "scc-num" }, h("button", { type: "button", onClick: () => toggleSort("actualUsd") }, `Actual USD${sortIndicator("actualUsd")}`)),
              h("th", { className: "scc-num" }, h("button", { type: "button", onClick: () => toggleSort("cacheSavingsUsd") }, `Saved${sortIndicator("cacheSavingsUsd")}`)),
              h("th", { className: "scc-num" }, h("button", { type: "button", onClick: () => toggleSort("avgLatencyMs") }, `Latency${sortIndicator("avgLatencyMs")}`))
            )
          ),
          h(
            "tbody",
            null,
            ...rows.map(
              (row) => h(
                "tr",
                { key: row.key },
                h(
                  "td",
                  null,
                  h("div", { className: "scc-mono", style: { fontWeight: 600 } }, row.label),
                  row.secondaryLabel ? h("div", { className: "scc-muted", style: { fontSize: "11px" } }, row.secondaryLabel) : null
                ),
                h("td", { className: "scc-num" }, row.requests.toLocaleString()),
                h("td", { className: "scc-num" }, formatTokens(row.inputTokens)),
                h("td", { className: "scc-num" }, formatTokens(row.outputTokens)),
                h("td", { className: "scc-num" }, formatTokens(row.reasoningTokens)),
                h("td", { className: "scc-num" }, formatPercent(row.cacheHitRatio)),
                h("td", { className: "scc-num" }, formatUsd(row.estimatedUsd)),
                h("td", { className: "scc-num", style: { fontWeight: 650 } }, formatUsd(row.actualUsd)),
                h("td", { className: "scc-num", style: { color: "var(--scc-ok)" } }, formatUsd(row.cacheSavingsUsd)),
                h("td", { className: "scc-num" }, formatLatencyMs(row.avgLatencyMs))
              )
            )
          )
        )
      )
    )
  );
}

// src/components/OperatorView.ts
function approvalKindTone(kind) {
  if (kind === "blocked") return "danger";
  if (kind === "review") return "purple";
  return "info";
}
function blockKindTone(blockKind) {
  const lower = blockKind.toLowerCase();
  if (lower === "capability") return "danger";
  if (lower === "needs_input") return "warn";
  return "info";
}
function OperatorView(props) {
  const [levelFilter, setLevelFilter] = useState("ALL");
  const [logQuery, setLogQuery] = useState("");
  const [autoScroll, setAutoScroll] = useState(true);
  const [approvalNote, setApprovalNote] = useState("");
  const [approvalKindFilter, setApprovalKindFilter] = useState("all");
  const [copiedKey, setCopiedKey] = useState(null);
  const [pendingConfirm, setPendingConfirm] = useState(null);
  const logViewportRef = useRef(null);
  const pendingApprovals = useMemo(
    () => props.approvals.filter((a) => a.status === "pending"),
    [props.approvals]
  );
  const reviewCount = useMemo(
    () => pendingApprovals.filter((a) => a.kind === "review").length,
    [pendingApprovals]
  );
  const blockedCount = useMemo(
    () => pendingApprovals.filter((a) => a.kind === "blocked").length,
    [pendingApprovals]
  );
  const gateCount = useMemo(
    () => pendingApprovals.filter((a) => a.kind === "gate").length,
    [pendingApprovals]
  );
  const filteredApprovals = useMemo(() => {
    if (approvalKindFilter === "all") return props.approvals;
    return props.approvals.filter((a) => a.kind === approvalKindFilter);
  }, [props.approvals, approvalKindFilter]);
  const runningTasks = useMemo(
    () => props.tasks.filter((t) => t.status === "running" && t.currentRunId != null),
    [props.tasks]
  );
  const copyCliCommand = (key, command, label) => {
    try {
      if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
        void navigator.clipboard.writeText(command);
      }
    } catch {
    }
    setCopiedKey(key);
    props.onCopyCommand?.(command, label);
    setTimeout(() => {
      setCopiedKey((prev) => prev === key ? null : prev);
    }, 1800);
  };
  const filteredLogs = useMemo(() => {
    const q = logQuery.trim().toLowerCase();
    return props.logs.filter((line) => {
      if (levelFilter !== "ALL" && line.level !== levelFilter) return false;
      if (!q) return true;
      return line.message.toLowerCase().includes(q) || line.source.toLowerCase().includes(q) || (line.timestamp ?? "").toLowerCase().includes(q);
    });
  }, [props.logs, levelFilter, logQuery]);
  useEffect(() => {
    if (!autoScroll || !logViewportRef.current) return;
    logViewportRef.current.scrollTop = logViewportRef.current.scrollHeight;
  }, [filteredLogs.length, autoScroll]);
  return h(
    "div",
    { className: "scc-stack", "data-view": "operator" },
    /* Prominent Pending Model/Provider Approval Gate Banner */
    h(
      "div",
      {
        className: "scc-banner",
        "data-tone": pendingApprovals.length > 0 ? "warn" : "ok",
        role: "region",
        "aria-label": "Pending Model and Provider Approval Gate"
      },
      h(
        "div",
        { className: "scc-row" },
        h(Icon, { name: pendingApprovals.length > 0 ? "shield" : "check" }),
        h(
          "div",
          null,
          h(
            "strong",
            null,
            pendingApprovals.length > 0 ? `${pendingApprovals.length} Pending Model / Provider Approval${pendingApprovals.length === 1 ? "" : "s"} Awaiting Sign-Off` : "Model & Provider Approval Gate Clear"
          ),
          h(
            "div",
            { className: "scc-muted", style: { fontSize: "11.5px" } },
            pendingApprovals.length > 0 ? "Review requested provider origins, model switches, or budget overrides below before authorizing." : "No pending custom providers, expensive model switches, or unapproved origins are waiting."
          )
        )
      ),
      h(
        "div",
        { className: "scc-row" },
        h(StatusPill, {
          label: `Review: ${reviewCount}`,
          tone: reviewCount > 0 ? "purple" : "neutral"
        }),
        h(StatusPill, {
          label: `Blocked: ${blockedCount}`,
          tone: blockedCount > 0 ? "danger" : "neutral"
        }),
        h(StatusPill, {
          label: pendingApprovals.length > 0 ? `${pendingApprovals.length} PENDING` : "CLEAR",
          tone: pendingApprovals.length > 0 ? "warn" : "ok"
        })
      )
    ),
    /* Confirmation bar for gated operator actions */
    pendingConfirm ? h(
      "div",
      { className: "scc-banner", "data-tone": pendingConfirm.type === "approve" ? "info" : "danger" },
      h(
        "div",
        { className: "scc-row" },
        h(Icon, { name: "alert" }),
        h("strong", null, `Confirm action: ${pendingConfirm.label}`)
      ),
      h(
        "div",
        { className: "scc-row" },
        h(
          "button",
          {
            type: "button",
            className: "scc-btn scc-btn-sm",
            onClick: () => setPendingConfirm(null)
          },
          "Cancel"
        ),
        h(
          "button",
          {
            type: "button",
            className: pendingConfirm.type === "approve" ? "scc-btn scc-btn-sm scc-btn-ok" : "scc-btn scc-btn-sm scc-btn-danger",
            disabled: props.busyAction !== null,
            onClick: async () => {
              const fn = pendingConfirm.run;
              setPendingConfirm(null);
              await fn();
            }
          },
          "Confirm"
        )
      )
    ) : null,
    /* Pending Approval Table */
    h(
      SectionCard,
      {
        title: "Pending Model & Provider Approval Gate",
        icon: h(Icon, { name: "shield" }),
        right: h(
          "div",
          { className: "scc-row" },
          props.approvals.length > 0 ? h(
            "div",
            { className: "scc-segmented", role: "group", "aria-label": "Filter approvals by kind" },
            ...[
              { id: "all", label: `All (${props.approvals.length})` },
              { id: "review", label: `Review (${reviewCount})` },
              { id: "blocked", label: `Blocked (${blockedCount})` },
              ...gateCount > 0 ? [{ id: "gate", label: `Gate (${gateCount})` }] : []
            ].map(
              (opt) => h(
                "button",
                {
                  key: opt.id,
                  type: "button",
                  "aria-pressed": approvalKindFilter === opt.id,
                  onClick: () => setApprovalKindFilter(opt.id)
                },
                opt.label
              )
            )
          ) : null,
          h("input", {
            className: "scc-input",
            style: { minWidth: "220px" },
            placeholder: "Optional operator audit note\u2026",
            value: approvalNote,
            onInput: (e) => setApprovalNote(e.target.value),
            onChange: (e) => setApprovalNote(e.target.value)
          })
        )
      },
      filteredApprovals.length === 0 ? h(EmptyState, {
        title: props.approvals.length === 0 ? "Approval queue is empty" : `No ${approvalKindFilter} approval items`,
        description: props.approvals.length === 0 ? "When a Kanban task awaits review/unblock or a specialist requests a provider origin, model promotion, or budget exception, it will appear here." : "Switch the kind filter above to inspect other pending items."
      }) : h(
        "div",
        { className: "scc-table-wrap" },
        h(
          "table",
          { className: "scc-table" },
          h(
            "thead",
            null,
            h(
              "tr",
              null,
              h("th", null, "Kind / Scope"),
              h("th", null, "Target"),
              h("th", null, "Requested By"),
              h("th", null, "Reason & CLI Commands"),
              h("th", null, "Risk"),
              h("th", null, "Status"),
              h("th", null, "Age"),
              h("th", null, "Decision")
            )
          ),
          h(
            "tbody",
            null,
            ...filteredApprovals.map((item) => {
              const cli = buildApprovalCliCommands(item, props.boardSlug);
              const inspectKey = `${item.id}:inspect`;
              const unblockKey = `${item.id}:unblock`;
              return h(
                "tr",
                { key: item.id, "data-approval-kind": item.kind },
                h(
                  "td",
                  null,
                  h(
                    "div",
                    { className: "scc-row", style: { gap: "4px" } },
                    h(StatusPill, {
                      label: item.kind.toUpperCase(),
                      tone: approvalKindTone(item.kind)
                    }),
                    h(StatusPill, { label: item.scope.toUpperCase(), tone: "neutral" }),
                    item.blockKind ? h(StatusPill, {
                      label: item.blockKind.replace(/_/g, " ").toUpperCase(),
                      tone: blockKindTone(item.blockKind)
                    }) : null
                  )
                ),
                h(
                  "td",
                  null,
                  h("div", { className: "scc-mono", style: { fontWeight: 600 } }, item.target),
                  item.taskId ? h("div", { className: "scc-muted scc-mono", style: { fontSize: "11px" } }, item.taskId) : null,
                  item.provider || item.model ? h(
                    "div",
                    { className: "scc-faint scc-mono", style: { fontSize: "10.5px" } },
                    [item.provider, item.model].filter(Boolean).join("/")
                  ) : null
                ),
                h("td", { className: "scc-mono" }, item.requestedBy),
                h(
                  "td",
                  null,
                  h("div", null, item.reason),
                  item.estimatedImpact ? h("div", { className: "scc-muted", style: { fontSize: "11px" } }, `Impact: ${item.estimatedImpact}`) : null,
                  h(
                    "div",
                    { className: "scc-cli-stack" },
                    h(
                      "div",
                      { className: "scc-cli-row" },
                      h("code", { className: "scc-cli-cmd", title: cli.inspect }, cli.inspect),
                      h(
                        "button",
                        {
                          type: "button",
                          className: "scc-btn scc-btn-sm",
                          "aria-label": `Copy inspect command for ${item.taskId ?? item.id}`,
                          onClick: () => copyCliCommand(inspectKey, cli.inspect, "Inspect CLI command")
                        },
                        h(Icon, { name: copiedKey === inspectKey ? "check" : "copy", size: 12 }),
                        copiedKey === inspectKey ? "Copied" : "Copy Inspect"
                      )
                    ),
                    cli.unblock ? h(
                      "div",
                      { className: "scc-cli-row" },
                      h("code", { className: "scc-cli-cmd", title: cli.unblock }, cli.unblock),
                      h(
                        "button",
                        {
                          type: "button",
                          className: "scc-btn scc-btn-sm scc-btn-ok",
                          "aria-label": `Copy unblock command for ${item.taskId ?? item.id}`,
                          onClick: () => copyCliCommand(unblockKey, cli.unblock, "Unblock CLI command")
                        },
                        h(Icon, { name: copiedKey === unblockKey ? "check" : "copy", size: 12 }),
                        copiedKey === unblockKey ? "Copied" : "Copy Unblock"
                      )
                    ) : null
                  )
                ),
                h(
                  "td",
                  null,
                  h(StatusPill, {
                    label: item.riskLevel.toUpperCase(),
                    tone: item.riskLevel === "high" ? "danger" : item.riskLevel === "medium" ? "warn" : "ok"
                  })
                ),
                h(
                  "td",
                  null,
                  h(StatusPill, {
                    label: item.status.toUpperCase(),
                    tone: item.status === "approved" ? "ok" : item.status === "rejected" ? "danger" : "warn"
                  })
                ),
                h("td", { className: "scc-muted" }, formatRelativeTime(item.createdAt)),
                h(
                  "td",
                  null,
                  item.status === "pending" ? h(
                    "div",
                    { className: "scc-row" },
                    h(
                      "button",
                      {
                        type: "button",
                        className: "scc-btn scc-btn-sm scc-btn-ok",
                        disabled: props.busyAction !== null,
                        onClick: () => setPendingConfirm({
                          type: "approve",
                          id: item.id,
                          label: `Approve ${item.scope} ${item.target}`,
                          run: () => props.onDecideApproval(item, "approve", approvalNote)
                        })
                      },
                      "Approve"
                    ),
                    h(
                      "button",
                      {
                        type: "button",
                        className: "scc-btn scc-btn-sm scc-btn-danger",
                        disabled: props.busyAction !== null,
                        onClick: () => setPendingConfirm({
                          type: "reject",
                          id: item.id,
                          label: `Reject ${item.scope} ${item.target}`,
                          run: () => props.onDecideApproval(item, "reject", approvalNote)
                        })
                      },
                      "Reject"
                    )
                  ) : h("span", { className: "scc-faint" }, "Decided")
                )
              );
            })
          )
        )
      )
    ),
    /* Filterable Live Worker Log Viewer */
    h(
      SectionCard,
      {
        title: "Filterable Live Worker Log Viewer",
        icon: h(Icon, { name: "terminal" }),
        right: h(
          "div",
          { className: "scc-row" },
          h(
            "select",
            {
              className: "scc-select",
              "aria-label": "Log source",
              value: props.selectedLogTaskId ?? "__gateway__",
              onChange: (e) => props.onSelectLogTask(e.target.value === "__gateway__" ? null : e.target.value)
            },
            h("option", { value: "__gateway__" }, "Gateway Logs (/api/logs)"),
            ...props.tasks.map(
              (t) => h("option", { key: t.id, value: t.id }, `${t.id} \xB7 ${t.assignee} (${t.status})`)
            )
          ),
          h(
            "div",
            { className: "scc-segmented", role: "group", "aria-label": "Log level filter" },
            ...["ALL", "ERROR", "WARN", "INFO", "DEBUG"].map(
              (lvl) => h(
                "button",
                {
                  key: lvl,
                  type: "button",
                  "aria-pressed": levelFilter === lvl,
                  onClick: () => setLevelFilter(lvl)
                },
                lvl
              )
            )
          ),
          h("input", {
            className: "scc-input",
            type: "search",
            placeholder: "Grep log lines\u2026",
            value: logQuery,
            onInput: (e) => setLogQuery(e.target.value),
            onChange: (e) => setLogQuery(e.target.value)
          }),
          h(
            "button",
            {
              type: "button",
              className: "scc-btn scc-btn-sm",
              onClick: () => setAutoScroll((v) => !v)
            },
            autoScroll ? "Auto-scroll: On" : "Auto-scroll: Off"
          ),
          h(
            "button",
            {
              type: "button",
              className: "scc-btn scc-btn-sm",
              disabled: props.logsLoading,
              onClick: () => void props.onRefreshLogs()
            },
            h(Icon, { name: "refresh", size: 13 }),
            props.logsLoading ? "Loading\u2026" : "Reload"
          )
        )
      },
      filteredLogs.length === 0 ? h(EmptyState, {
        title: props.logsLoading ? "Loading worker logs\u2026" : "No matching log lines",
        description: "Switch between Gateway logs and individual Kanban task logs, or broaden your level/keyword filter."
      }) : h(
        "div",
        { ref: logViewportRef, className: "scc-log-viewport", role: "log", "aria-live": "polite" },
        ...filteredLogs.map(
          (line) => h(
            "div",
            { key: line.id, className: "scc-log-line" },
            h("span", { className: "scc-faint scc-truncate" }, line.timestamp ?? "\u2014"),
            h("span", { className: `scc-log-level-${line.level}` }, line.level),
            h("span", { className: "scc-muted scc-truncate", title: line.source }, line.source),
            h("span", { style: { wordBreak: "break-word" } }, line.message)
          )
        )
      )
    ),
    /* Safe Operator Actions */
    h(
      SectionCard,
      {
        title: "Safe Operator Actions",
        icon: h(Icon, { name: "activity" })
      },
      h(
        "div",
        { className: "scc-stack" },
        h(
          "div",
          { className: "scc-row" },
          h(
            "button",
            {
              type: "button",
              className: "scc-btn",
              disabled: props.busyAction !== null,
              onClick: () => void props.onSafeAction("dispatch")
            },
            h(Icon, { name: "play", size: 13 }),
            "Trigger Kanban Dispatch"
          ),
          h(
            "button",
            {
              type: "button",
              className: "scc-btn",
              disabled: props.busyAction !== null,
              onClick: () => void props.onSafeAction("rescan")
            },
            h(Icon, { name: "refresh", size: 13 }),
            "Rescan Dashboard Plugins"
          ),
          h(
            "button",
            {
              type: "button",
              className: "scc-btn",
              disabled: props.busyAction !== null,
              onClick: () => void props.onSafeAction("probeBridge")
            },
            h(Icon, { name: "activity", size: 13 }),
            "Probe Oracle / Bridge Health"
          ),
          h(
            "button",
            {
              type: "button",
              className: "scc-btn",
              disabled: props.busyAction !== null,
              onClick: () => void props.onSafeAction("refreshCatalog")
            },
            h(Icon, { name: "refresh", size: 13 }),
            "Refresh Model Catalog"
          ),
          h(
            "button",
            {
              type: "button",
              className: "scc-btn",
              onClick: () => void props.onSafeAction("exportSnapshot")
            },
            h(Icon, { name: "download", size: 13 }),
            "Export Redacted Diagnostics JSON"
          )
        ),
        runningTasks.length > 0 ? h(
          "div",
          { className: "scc-row", style: { paddingTop: "6px", borderTop: "1px solid var(--scc-border)" } },
          h("span", { className: "scc-muted", style: { fontSize: "11.5px" } }, "Active runs (confirmation-gated):"),
          ...runningTasks.map(
            (task) => h(
              "button",
              {
                key: task.id,
                type: "button",
                className: "scc-btn scc-btn-sm scc-btn-danger",
                disabled: props.busyAction !== null,
                onClick: () => setPendingConfirm({
                  type: "terminate",
                  id: task.id,
                  label: `Terminate run #${task.currentRunId} on ${task.id} (${task.assignee})`,
                  run: () => props.onTerminateRun(task)
                })
              },
              `Stop ${task.id} (#${task.currentRunId})`
            )
          )
        ) : null
      )
    )
  );
}

// src/components/CommandCenterApp.ts
var THEME_STORAGE_KEY = "scc:theme-mode:v1";
var BUDGET_STORAGE_KEY = "scc:budget-limits:v1";
var POLL_INTERVAL_MS = 1e4;
var SSE_REFRESH_COOLDOWN_MS = 2500;
function deriveStreamState(paused, sseStatus, degradedFallback) {
  if (paused) return "paused";
  if (sseStatus?.state === "connected") return "sse";
  if (sseStatus?.state === "connecting") return "connecting";
  if (sseStatus?.state === "reconnecting") return "reconnecting";
  return degradedFallback ? "degraded" : "polling";
}
function readStoredTheme() {
  try {
    const v = typeof localStorage !== "undefined" ? localStorage.getItem(THEME_STORAGE_KEY) : null;
    if (v === "dark" || v === "light" || v === "auto") return v;
  } catch {
  }
  return "auto";
}
function readStoredBudget() {
  try {
    const raw = typeof localStorage !== "undefined" ? localStorage.getItem(BUDGET_STORAGE_KEY) : null;
    if (raw) {
      const parsed = JSON.parse(raw);
      if (typeof parsed?.softLimitUsd === "number" && typeof parsed?.hardLimitUsd === "number") {
        return { softLimitUsd: parsed.softLimitUsd, hardLimitUsd: parsed.hardLimitUsd };
      }
    }
  } catch {
  }
  return { softLimitUsd: 25, hardLimitUsd: 75 };
}
function createInitialSnapshot(window2) {
  const budgetLimits = readStoredBudget();
  return {
    loading: true,
    refreshing: false,
    streamState: "polling",
    sseStatus: {
      state: "fallback",
      attempt: 0,
      nextRetryAt: null,
      lastEventAt: null,
      lastError: null
    },
    lastUpdatedAt: null,
    boardSlug: "hermes-model-studio",
    availableBoards: ["hermes-model-studio"],
    roster: CORE_STUDIO_PROFILES.map((p) => ({
      name: p.name,
      roleLabel: p.roleLabel,
      status: "idle",
      provider: "default",
      model: "unassigned",
      branch: null,
      worktree: null,
      currentTaskId: null,
      currentTaskTitle: null,
      currentRunId: null,
      workerPid: null,
      startedAt: null,
      lastHeartbeatAt: null,
      blockedReason: null,
      skillCount: 0,
      isCoreStudio: true
    })),
    activities: [],
    commits: [],
    tasks: [],
    testChecks: [],
    serviceHealth: [],
    telemetry: {
      available: false,
      source: "empty",
      window: window2,
      tokens: computeTokenBreakdown({}),
      cost: buildEmptyCost(window2),
      budget: computeBudgetState(0, budgetLimits.softLimitUsd, budgetLimits.hardLimitUsd, [], window2),
      performance: {
        ttftMs: null,
        p50LatencyMs: null,
        p95LatencyMs: null,
        tokensPerSecond: null,
        errorCount: 0,
        errorRate: 0,
        rateLimit429Count: 0,
        totalRequests: 0
      },
      attribution: { model: [], provider: [], session: [], role: [], task: [], window: [] },
      updatedAt: null
    },
    approvals: [],
    warnings: []
  };
}
function CommandCenterApp(props) {
  const [activeTab, setActiveTab] = useState(props?.initialTab ?? "roster");
  const [theme, setTheme] = useState(readStoredTheme);
  const [telemetryWindow, setTelemetryWindow] = useState("24h");
  const [boardSlug, setBoardSlug] = useState("hermes-model-studio");
  const [budgetLimits, setBudgetLimits] = useState(readStoredBudget);
  const [paused, setPaused] = useState(
    Boolean(props?.disablePolling && (!props?.initialSnapshot || props.initialSnapshot.streamState === "paused"))
  );
  const [snapshot, setSnapshot] = useState(
    () => props?.initialSnapshot ?? createInitialSnapshot("24h")
  );
  const [selectedTaskId, setSelectedTaskId] = useState(null);
  const [selectedLogTaskId, setSelectedLogTaskId] = useState(null);
  const [logs, setLogs] = useState([]);
  const [logsLoading, setLogsLoading] = useState(false);
  const [busyAction, setBusyAction] = useState(null);
  const [toast, setToast] = useState(null);
  const toastTimer = useRef(null);
  const streamRef = useRef(null);
  const lastSseRefreshRef = useRef(0);
  const streamDisabled = Boolean(getRuntimeBridge().streamDisabled) || typeof window !== "undefined" && Boolean(window.location?.protocol) && !/^https?:$/.test(window.location.protocol);
  const client = useMemo(() => {
    const fetcher = props?.fetchJSON ?? getRuntimeBridge().fetchJSON;
    return new CommandCenterClient(fetcher);
  }, [props?.fetchJSON]);
  const showToast = useCallback((message, kind = "info") => {
    setToast({ message, kind });
    getRuntimeBridge().notify(message, kind);
    if (toastTimer.current) clearTimeout(toastTimer.current);
    toastTimer.current = setTimeout(() => setToast(null), 4e3);
  }, []);
  const refresh = useCallback(
    async (isManual = false) => {
      setSnapshot((prev) => ({ ...prev, refreshing: true }));
      try {
        const data = await client.loadSnapshot({
          window: telemetryWindow,
          boardSlug,
          localBudgetLimits: budgetLimits
        });
        setSnapshot((prev) => ({
          ...data,
          loading: false,
          refreshing: false,
          sseStatus: prev.sseStatus,
          streamState: deriveStreamState(
            paused,
            prev.sseStatus,
            data.warnings.length > 0 && data.tasks.length === 0
          )
        }));
        if (isManual) showToast("Studio telemetry and board refreshed", "success");
      } catch (err) {
        setSnapshot((prev) => ({ ...prev, loading: false, refreshing: false, streamState: "degraded" }));
        if (isManual) {
          showToast(`Refresh failed: ${err instanceof Error ? err.message : String(err)}`, "error");
        }
      }
    },
    [client, telemetryWindow, boardSlug, budgetLimits, paused, showToast]
  );
  const loadLogs = useCallback(async () => {
    setLogsLoading(true);
    try {
      const next = await client.fetchLogs({ taskId: selectedLogTaskId, lines: 250, boardSlug });
      setLogs(next);
    } finally {
      setLogsLoading(false);
    }
  }, [client, selectedLogTaskId, boardSlug]);
  useEffect(() => {
    if (props?.initialSnapshot && props?.disablePolling) return;
    void refresh(false);
  }, [refresh, props?.initialSnapshot, props?.disablePolling]);
  useEffect(() => {
    if (paused || props?.disablePolling) {
      streamRef.current?.stop();
      streamRef.current = null;
      if (paused) {
        setSnapshot((prev) => ({
          ...prev,
          streamState: "paused",
          sseStatus: {
            state: "paused",
            attempt: 0,
            nextRetryAt: null,
            lastEventAt: prev.sseStatus?.lastEventAt ?? null,
            lastError: null
          }
        }));
      }
      return;
    }
    const timer = setInterval(() => void refresh(false), POLL_INTERVAL_MS);
    if (streamDisabled) {
      streamRef.current?.stop();
      streamRef.current = null;
      const restFallbackStatus = {
        state: "fallback",
        attempt: 0,
        nextRetryAt: null,
        lastEventAt: null,
        lastError: null
      };
      setSnapshot((prev) => ({
        ...prev,
        sseStatus: restFallbackStatus,
        streamState: deriveStreamState(
          false,
          restFallbackStatus,
          prev.warnings.length > 0 && prev.tasks.length === 0
        )
      }));
      return () => {
        clearInterval(timer);
      };
    }
    const stream = createTelemetryStream({
      window: telemetryWindow,
      onStatus: (nextStatus) => {
        setSnapshot((prev) => ({
          ...prev,
          sseStatus: nextStatus,
          streamState: deriveStreamState(
            false,
            nextStatus,
            prev.warnings.length > 0 && prev.tasks.length === 0
          )
        }));
      },
      onEvent: (eventType) => {
        const now = Date.now();
        if (eventType !== "telemetry.snapshot" || now - lastSseRefreshRef.current >= SSE_REFRESH_COOLDOWN_MS) {
          lastSseRefreshRef.current = now;
          void refresh(false);
        }
      }
    });
    streamRef.current = stream;
    return () => {
      clearInterval(timer);
      stream.stop();
      if (streamRef.current === stream) streamRef.current = null;
    };
  }, [paused, props?.disablePolling, streamDisabled, telemetryWindow, refresh]);
  useEffect(() => {
    if (activeTab === "operator") {
      void loadLogs();
    }
  }, [activeTab, loadLogs]);
  const handleThemeChange = (next) => {
    setTheme(next);
    try {
      if (typeof localStorage !== "undefined") localStorage.setItem(THEME_STORAGE_KEY, next);
    } catch {
    }
  };
  const runAction = async (name, fn, successMessage) => {
    setBusyAction(name);
    try {
      await fn();
      showToast(successMessage, "success");
      await refresh(false);
    } catch (err) {
      showToast(`${name} failed: ${err instanceof Error ? err.message : String(err)}`, "error");
    } finally {
      setBusyAction(null);
    }
  };
  const handleReprioritize = (task, nextPriority) => runAction("reprioritize", () => client.updateTask(task.id, { priority: nextPriority }, boardSlug), `Priority for ${task.id} set to P${nextPriority}`);
  const handleUnblock = (task, note) => runAction(
    "unblock",
    async () => {
      if (note.trim()) await client.addTaskComment(task.id, note.trim(), boardSlug);
      await client.updateTask(task.id, { status: "ready" }, boardSlug);
    },
    `Unblocked ${task.id} \u2192 ready`
  );
  const handlePauseOrReclaim = (task, mode) => runAction(
    mode,
    () => mode === "reclaim" ? client.reclaimTask(task.id, boardSlug) : client.updateTask(task.id, { status: "todo" }, boardSlug),
    mode === "reclaim" ? `Reclaimed ${task.id}` : `Paused ${task.id} \u2192 todo`
  );
  const handleSaveBudget = async (softLimitUsd, hardLimitUsd) => {
    setBudgetLimits({ softLimitUsd, hardLimitUsd });
    try {
      if (typeof localStorage !== "undefined") {
        localStorage.setItem(BUDGET_STORAGE_KEY, JSON.stringify({ softLimitUsd, hardLimitUsd }));
      }
    } catch {
    }
    const persistedRemote = await client.updateBudgetLimits(softLimitUsd, hardLimitUsd);
    showToast(
      persistedRemote ? `Budget limits saved ($${softLimitUsd} soft / $${hardLimitUsd} hard)` : `Budget limits saved locally ($${softLimitUsd} soft / $${hardLimitUsd} hard)`,
      "success"
    );
    await refresh(false);
  };
  const handleDecideApproval = async (item, decision, note) => {
    setBusyAction(`approval:${item.id}`);
    try {
      const remoteOk = await client.decideApproval(item.id, decision, note);
      setSnapshot((prev) => ({
        ...prev,
        approvals: prev.approvals.map(
          (a) => a.id === item.id ? { ...a, status: decision === "approve" ? "approved" : "rejected" } : a
        )
      }));
      showToast(
        `${decision === "approve" ? "Approved" : "Rejected"} ${item.target}${remoteOk ? "" : " (local state updated)"}`,
        "success"
      );
    } finally {
      setBusyAction(null);
    }
  };
  const handleSafeAction = async (action) => {
    if (action === "exportSnapshot") {
      if (typeof document !== "undefined" && typeof Blob !== "undefined" && typeof URL !== "undefined") {
        const redacted = {
          exportedAt: (/* @__PURE__ */ new Date()).toISOString(),
          boardSlug: snapshot.boardSlug,
          rosterCount: snapshot.roster.length,
          taskCount: snapshot.tasks.length,
          serviceHealth: snapshot.serviceHealth,
          telemetry: {
            window: snapshot.telemetry.window,
            source: snapshot.telemetry.source,
            tokens: snapshot.telemetry.tokens,
            cost: snapshot.telemetry.cost,
            performance: snapshot.telemetry.performance
          },
          pendingApprovals: snapshot.approvals.filter((a2) => a2.status === "pending").length
        };
        const blob = new Blob([JSON.stringify(redacted, null, 2)], { type: "application/json" });
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url;
        a.download = `studio-command-center-diagnostics-${Date.now()}.json`;
        document.body.appendChild(a);
        a.click();
        a.remove();
        URL.revokeObjectURL(url);
      }
      showToast("Exported redacted diagnostics snapshot", "success");
      return;
    }
    if (action === "dispatch") {
      await runAction("dispatch", async () => {
        await client.triggerDispatch(boardSlug);
      }, "Triggered Kanban dispatcher tick");
    } else if (action === "rescan") {
      await runAction("rescan", async () => {
        await client.rescanPlugins();
      }, "Rescanned dashboard plugins");
    } else if (action === "probeBridge") {
      await runAction("probeBridge", async () => {
        await client.probeBridgeHealth();
      }, "Oracle / Loopback bridge health probed");
    } else if (action === "refreshCatalog") {
      await runAction("refreshCatalog", async () => {
        await client.refreshModelCatalog();
      }, "Model Studio catalog refreshed");
    }
  };
  const handleTerminateRun = (task) => runAction(
    "terminate",
    async () => {
      if (task.currentRunId != null) await client.terminateRun(task.currentRunId, boardSlug);
    },
    `Terminated run #${task.currentRunId} for ${task.id}`
  );
  const pendingApprovalCount = snapshot.approvals.filter((a) => a.status === "pending").length;
  const activeWorkersCount = snapshot.roster.filter((p) => p.status === "active").length;
  const openTasksCount = snapshot.tasks.filter((t) => t.status !== "done").length;
  const effectiveStreamState = paused ? "paused" : snapshot.streamState;
  const sseAttempt = snapshot.sseStatus?.attempt ?? 0;
  const streamLabel = effectiveStreamState === "paused" ? "Paused" : effectiveStreamState === "sse" ? "SSE Live" : effectiveStreamState === "connecting" ? "SSE Connecting\u2026" : effectiveStreamState === "reconnecting" ? sseAttempt > 0 ? `SSE Reconnecting (#${sseAttempt})` : "SSE Reconnecting\u2026" : effectiveStreamState === "degraded" ? "Degraded" : streamDisabled ? "Desktop REST" : "Live 10s";
  const retryEtaSec = !streamDisabled && effectiveStreamState === "reconnecting" && snapshot.sseStatus?.nextRetryAt ? Math.max(1, Math.ceil((snapshot.sseStatus.nextRetryAt - Date.now()) / 1e3)) : null;
  const streamTooltipParts = [];
  if (streamDisabled) {
    streamTooltipParts.push("Desktop REST polling (10s interval)");
  } else {
    if (snapshot.sseStatus?.lastError) streamTooltipParts.push(snapshot.sseStatus.lastError);
    if (retryEtaSec != null) streamTooltipParts.push(`Next SSE retry in ~${retryEtaSec}s`);
  }
  if (snapshot.lastUpdatedAt) streamTooltipParts.push(`Updated ${formatRelativeTime(snapshot.lastUpdatedAt)}`);
  streamTooltipParts.push(
    paused ? "Click to resume live updates" : streamDisabled ? "Click to refresh now" : "Click to reconnect SSE stream now"
  );
  const streamTooltip = streamTooltipParts.join(" \xB7 ");
  const handleLiveBadgeClick = () => {
    if (paused) {
      setPaused(false);
      return;
    }
    if (!streamDisabled && streamRef.current) {
      streamRef.current.reconnectNow();
      showToast("Reconnecting SSE telemetry stream\u2026", "info");
    } else {
      void refresh(true);
    }
  };
  return h(
    "div",
    {
      className: "scc-root",
      "data-scc-theme": theme,
      "data-active-tab": activeTab
    },
    /* Top Command Header */
    h(
      "header",
      { className: "scc-header" },
      h(
        "div",
        { className: "scc-brand" },
        h("div", { className: "scc-brand-mark" }, h(Icon, { name: "activity", size: 18 })),
        h(
          "div",
          { style: { minWidth: 0 } },
          h("h1", { className: "scc-title" }, "Hermes Studio Command Center"),
          h(
            "p",
            { className: "scc-subtitle" },
            `Real-time specialist roster, Kanban & Oracle bridge health, cost telemetry, and operator gates`
          )
        )
      ),
      h(
        "div",
        { className: "scc-header-controls" },
        pendingApprovalCount > 0 ? h(
          "button",
          {
            type: "button",
            className: "scc-btn scc-btn-warn",
            onClick: () => setActiveTab("operator")
          },
          h(Icon, { name: "shield", size: 14 }),
          `${pendingApprovalCount} Pending Approval${pendingApprovalCount === 1 ? "" : "s"}`
        ) : null,
        h(
          "button",
          {
            type: "button",
            className: "scc-live-badge scc-live-badge-btn",
            "data-sse-state": effectiveStreamState,
            title: streamTooltip,
            "aria-label": `${streamLabel} \u2014 ${paused ? "resume updates" : streamDisabled ? "refresh now" : "reconnect SSE"}`,
            onClick: handleLiveBadgeClick
          },
          h("span", { className: "scc-pulse-dot", "data-state": effectiveStreamState }),
          h("span", null, streamLabel),
          retryEtaSec != null ? h("span", { className: "scc-faint" }, `\xB7 ${retryEtaSec}s`) : snapshot.lastUpdatedAt ? h("span", { className: "scc-faint" }, `\xB7 ${formatRelativeTime(snapshot.lastUpdatedAt)}`) : null
        ),
        h(
          "div",
          { className: "scc-segmented", role: "group", "aria-label": "Theme mode" },
          ...["auto", "dark", "light"].map(
            (mode) => h(
              "button",
              {
                key: mode,
                type: "button",
                "aria-pressed": theme === mode,
                onClick: () => handleThemeChange(mode)
              },
              mode[0].toUpperCase() + mode.slice(1)
            )
          )
        ),
        h(
          "button",
          {
            type: "button",
            className: "scc-btn",
            onClick: () => setPaused((v) => !v)
          },
          h(Icon, { name: paused ? "play" : "pause", size: 13 }),
          paused ? "Resume" : "Pause"
        ),
        h(
          "button",
          {
            type: "button",
            className: "scc-btn scc-btn-primary",
            disabled: snapshot.refreshing,
            onClick: () => void refresh(true)
          },
          h(Icon, { name: "refresh", size: 13 }),
          snapshot.refreshing ? "Syncing\u2026" : "Refresh"
        )
      )
    ),
    /* 4-View Navigation Bar */
    h(
      "nav",
      { className: "scc-nav", "aria-label": "Command Center Views" },
      h(
        "div",
        { className: "scc-tabs", role: "tablist" },
        ...[
          { id: "roster", label: "Live Studio Roster", icon: "users", count: activeWorkersCount, alert: false },
          { id: "board", label: "Work & Roadmap Board", icon: "board", count: openTasksCount, alert: false },
          { id: "telemetry", label: "Cost & Telemetry", icon: "telemetry", count: snapshot.telemetry.budget.severity === "ok" ? null : snapshot.telemetry.budget.alerts.length, alert: snapshot.telemetry.budget.severity !== "ok" },
          { id: "operator", label: "Operator Action Center", icon: "shield", count: pendingApprovalCount, alert: pendingApprovalCount > 0 }
        ].map(
          (tab) => h(
            "button",
            {
              key: tab.id,
              type: "button",
              role: "tab",
              className: "scc-tab",
              "aria-selected": activeTab === tab.id ? "true" : "false",
              onClick: () => setActiveTab(tab.id)
            },
            h(Icon, { name: tab.icon, size: 14 }),
            h("span", null, tab.label),
            tab.count != null ? h("span", { className: "scc-tab-count", "data-alert": tab.alert ? "true" : "false" }, String(tab.count)) : null
          )
        )
      ),
      snapshot.warnings.length > 0 ? h(StatusPill, { label: snapshot.warnings[0], tone: "warn" }) : null
    ),
    /* Main Active View */
    snapshot.loading ? h(SkeletonGrid, { count: 4 }) : activeTab === "roster" ? h(RosterView, {
      roster: snapshot.roster,
      activities: snapshot.activities,
      commits: snapshot.commits,
      onInspectTask: (taskId) => {
        setSelectedTaskId(taskId);
        setActiveTab("board");
      },
      onInspectLogs: (taskId) => {
        setSelectedLogTaskId(taskId);
        setActiveTab("operator");
      }
    }) : activeTab === "board" ? h(BoardView, {
      boardSlug: snapshot.boardSlug,
      availableBoards: snapshot.availableBoards,
      tasks: snapshot.tasks,
      testChecks: snapshot.testChecks,
      serviceHealth: snapshot.serviceHealth,
      selectedTaskId,
      busyAction,
      onSelectBoard: (slug) => setBoardSlug(slug),
      onSelectTask: (id) => setSelectedTaskId(id),
      onReprioritize: handleReprioritize,
      onUnblock: handleUnblock,
      onPauseOrReclaim: handlePauseOrReclaim,
      onInspectLogs: (taskId) => {
        setSelectedLogTaskId(taskId);
        setActiveTab("operator");
      },
      onProbeBridge: () => handleSafeAction("probeBridge")
    }) : activeTab === "telemetry" ? h(TelemetryView, {
      telemetry: snapshot.telemetry,
      window: telemetryWindow,
      loading: snapshot.refreshing,
      onWindowChange: (next) => setTelemetryWindow(next),
      onSaveBudget: handleSaveBudget
    }) : h(OperatorView, {
      boardSlug: snapshot.boardSlug,
      approvals: snapshot.approvals,
      tasks: snapshot.tasks,
      selectedLogTaskId,
      logs,
      logsLoading,
      busyAction,
      onSelectLogTask: (taskId) => setSelectedLogTaskId(taskId),
      onRefreshLogs: loadLogs,
      onDecideApproval: handleDecideApproval,
      onCopyCommand: (_command, label) => showToast(`Copied ${label}`, "success"),
      onSafeAction: handleSafeAction,
      onTerminateRun: handleTerminateRun
    }),
    toast ? h(
      "div",
      { className: "scc-toast", "data-kind": toast.kind, role: "status" },
      toast.message
    ) : null
  );
}

// raw-css:src/styles/command-center.css
var command_center_default = '/* Studio Command Center \u2014 Dark/Light Theme-Aware Mission Control Stylesheet */\n\n.scc-root {\n  color-scheme: light dark;\n  --scc-bg: var(--background-base, var(--ui-bg-base, light-dark(#f8fafc, #0b1116)));\n  --scc-surface: var(--color-card, var(--ui-bg-elevated, light-dark(#ffffff, #111921)));\n  --scc-surface-2: var(--color-secondary, var(--ui-bg-editor, light-dark(#f1f5f9, #16202a)));\n  --scc-surface-hover: light-dark(rgba(15, 23, 42, 0.05), rgba(255, 255, 255, 0.06));\n  --scc-border: var(--color-border, var(--ui-stroke-tertiary, light-dark(rgba(15, 23, 42, 0.12), rgba(226, 232, 240, 0.12))));\n  --scc-border-strong: var(--ui-stroke-secondary, light-dark(rgba(15, 23, 42, 0.24), rgba(226, 232, 240, 0.22)));\n  --scc-text: var(--color-foreground, var(--ui-text-primary, light-dark(#0f172a, #e2e8f0)));\n  --scc-muted: var(--color-muted-foreground, var(--ui-text-tertiary, light-dark(#475569, #94a3b8)));\n  --scc-faint: var(--ui-text-quaternary, light-dark(#64748b, #64748b));\n  --scc-accent: light-dark(#0f766e, #2dd4bf);\n  --scc-accent-soft: light-dark(rgba(15, 118, 110, 0.12), rgba(45, 212, 191, 0.14));\n  --scc-accent-bd: light-dark(rgba(15, 118, 110, 0.28), rgba(45, 212, 191, 0.34));\n  --scc-ok: light-dark(#15803d, #4ade80);\n  --scc-ok-bg: light-dark(rgba(21, 128, 61, 0.1), rgba(74, 222, 128, 0.14));\n  --scc-ok-bd: light-dark(rgba(21, 128, 61, 0.26), rgba(74, 222, 128, 0.32));\n  --scc-warn: light-dark(#b45309, #fbbf24);\n  --scc-warn-bg: light-dark(rgba(180, 83, 9, 0.12), rgba(251, 191, 36, 0.15));\n  --scc-warn-bd: light-dark(rgba(180, 83, 9, 0.3), rgba(251, 191, 36, 0.35));\n  --scc-danger: light-dark(#b91c1c, #f87171);\n  --scc-danger-bg: light-dark(rgba(185, 28, 28, 0.11), rgba(248, 113, 113, 0.15));\n  --scc-danger-bd: light-dark(rgba(185, 28, 28, 0.28), rgba(248, 113, 113, 0.35));\n  --scc-info: light-dark(#1d4ed8, #60a5fa);\n  --scc-info-bg: light-dark(rgba(29, 78, 216, 0.1), rgba(96, 165, 250, 0.15));\n  --scc-info-bd: light-dark(rgba(29, 78, 216, 0.26), rgba(96, 165, 250, 0.34));\n  --scc-purple: light-dark(#6d28d9, #c084fc);\n  --scc-purple-bg: light-dark(rgba(109, 40, 217, 0.1), rgba(192, 132, 252, 0.14));\n  --scc-font-sans: var(--theme-font-sans, ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif);\n  --scc-font-mono: var(--theme-font-mono, ui-monospace, "SF Mono", Menlo, Consolas, monospace);\n  --scc-radius: var(--theme-radius, 10px);\n\n  box-sizing: border-box;\n  min-height: 100%;\n  padding: 18px 20px 28px;\n  background: var(--scc-bg);\n  color: var(--scc-text);\n  font-family: var(--scc-font-sans);\n  font-size: 13px;\n  line-height: 1.45;\n  font-variant-numeric: tabular-nums;\n}\n\n.scc-root[data-scc-theme="dark"] {\n  color-scheme: dark;\n  --scc-bg: #0b1116;\n  --scc-surface: #111921;\n  --scc-surface-2: #16202a;\n  --scc-border: rgba(226, 232, 240, 0.12);\n  --scc-border-strong: rgba(226, 232, 240, 0.24);\n  --scc-text: #e2e8f0;\n  --scc-muted: #94a3b8;\n  --scc-faint: #64748b;\n}\n\n.scc-root[data-scc-theme="light"] {\n  color-scheme: light;\n  --scc-bg: #f8fafc;\n  --scc-surface: #ffffff;\n  --scc-surface-2: #f1f5f9;\n  --scc-border: rgba(15, 23, 42, 0.12);\n  --scc-border-strong: rgba(15, 23, 42, 0.24);\n  --scc-text: #0f172a;\n  --scc-muted: #475569;\n  --scc-faint: #64748b;\n}\n\n.scc-root *, .scc-root *::before, .scc-root *::after {\n  box-sizing: border-box;\n}\n\n.scc-mono { font-family: var(--scc-font-mono); }\n.scc-muted { color: var(--scc-muted); }\n.scc-faint { color: var(--scc-faint); }\n.scc-truncate { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }\n\n/* Shell header */\n.scc-header {\n  display: flex;\n  flex-wrap: wrap;\n  align-items: center;\n  justify-content: space-between;\n  gap: 12px;\n  padding: 14px 16px;\n  border: 1px solid var(--scc-border);\n  border-radius: var(--scc-radius);\n  background: var(--scc-surface);\n  margin-bottom: 14px;\n}\n\n.scc-brand { display: flex; align-items: center; gap: 12px; min-width: 0; }\n.scc-brand-mark {\n  width: 34px;\n  height: 34px;\n  border-radius: 9px;\n  display: grid;\n  place-items: center;\n  background: var(--scc-accent-soft);\n  border: 1px solid var(--scc-accent-bd);\n  color: var(--scc-accent);\n  flex-shrink: 0;\n}\n.scc-title { margin: 0; font-size: 16px; font-weight: 650; letter-spacing: -0.01em; }\n.scc-subtitle { margin: 2px 0 0; font-size: 12px; color: var(--scc-muted); }\n\n.scc-header-controls {\n  display: flex;\n  flex-wrap: wrap;\n  align-items: center;\n  gap: 8px;\n}\n\n.scc-live-badge {\n  display: inline-flex;\n  align-items: center;\n  gap: 6px;\n  padding: 4px 10px;\n  border-radius: 999px;\n  font-size: 11.5px;\n  font-weight: 500;\n  border: 1px solid var(--scc-border);\n  background: var(--scc-surface-2);\n}\n\n.scc-pulse-dot {\n  width: 7px;\n  height: 7px;\n  border-radius: 999px;\n  background: var(--scc-ok);\n  box-shadow: 0 0 0 0 rgba(74, 222, 128, 0.55);\n  animation: scc-pulse 2s infinite;\n}\n.scc-pulse-dot[data-state="connecting"] { background: var(--scc-info); }\n.scc-pulse-dot[data-state="reconnecting"] { background: var(--scc-warn); animation: scc-pulse-warn 1.4s infinite; }\n.scc-pulse-dot[data-state="degraded"] { background: var(--scc-danger); animation: none; }\n.scc-pulse-dot[data-state="paused"] { background: var(--scc-faint); animation: none; }\n@keyframes scc-pulse {\n  0% { box-shadow: 0 0 0 0 rgba(74, 222, 128, 0.5); }\n  70% { box-shadow: 0 0 0 6px rgba(74, 222, 128, 0); }\n  100% { box-shadow: 0 0 0 0 rgba(74, 222, 128, 0); }\n}\n@keyframes scc-pulse-warn {\n  0% { box-shadow: 0 0 0 0 rgba(251, 191, 36, 0.55); }\n  70% { box-shadow: 0 0 0 6px rgba(251, 191, 36, 0); }\n  100% { box-shadow: 0 0 0 0 rgba(251, 191, 36, 0); }\n}\n\n/* Navigation Tabs */\n.scc-nav {\n  display: flex;\n  flex-wrap: wrap;\n  align-items: center;\n  justify-content: space-between;\n  gap: 10px;\n  margin-bottom: 16px;\n}\n.scc-tabs {\n  display: inline-flex;\n  flex-wrap: wrap;\n  gap: 4px;\n  padding: 4px;\n  border-radius: var(--scc-radius);\n  border: 1px solid var(--scc-border);\n  background: var(--scc-surface);\n}\n.scc-tab {\n  display: inline-flex;\n  align-items: center;\n  gap: 7px;\n  padding: 7px 12px;\n  border: 1px solid transparent;\n  border-radius: calc(var(--scc-radius) - 3px);\n  background: transparent;\n  color: var(--scc-muted);\n  font-family: inherit;\n  font-size: 12.5px;\n  font-weight: 550;\n  cursor: pointer;\n  transition: background-color 120ms ease, color 120ms ease, border-color 120ms ease;\n}\n.scc-tab:hover { background: var(--scc-surface-hover); color: var(--scc-text); }\n.scc-tab[aria-selected="true"] {\n  background: var(--scc-accent-soft);\n  border-color: var(--scc-accent-bd);\n  color: var(--scc-accent);\n}\n.scc-tab-count {\n  padding: 1px 6px;\n  border-radius: 999px;\n  font-size: 11px;\n  font-weight: 600;\n  background: var(--scc-surface-2);\n  color: var(--scc-text);\n}\n.scc-tab-count[data-alert="true"] {\n  background: var(--scc-danger-bg);\n  color: var(--scc-danger);\n  border: 1px solid var(--scc-danger-bd);\n}\n\n/* Controls */\n.scc-btn {\n  display: inline-flex;\n  align-items: center;\n  justify-content: center;\n  gap: 6px;\n  min-height: 29px;\n  padding: 0 10px;\n  border: 1px solid var(--scc-border);\n  border-radius: 7px;\n  background: var(--scc-surface-2);\n  color: var(--scc-text);\n  font-family: inherit;\n  font-size: 12px;\n  font-weight: 550;\n  cursor: pointer;\n  white-space: nowrap;\n  transition: background-color 110ms ease, border-color 110ms ease, opacity 110ms ease;\n}\n.scc-btn:hover:not(:disabled) { border-color: var(--scc-border-strong); background: var(--scc-surface-hover); }\n.scc-btn:disabled { opacity: 0.48; cursor: not-allowed; }\n.scc-btn-sm { min-height: 24px; padding: 0 8px; font-size: 11.5px; }\n.scc-btn-primary {\n  background: var(--scc-accent);\n  border-color: var(--scc-accent);\n  color: #041c1c;\n}\n.scc-btn-primary:hover:not(:disabled) { opacity: 0.9; background: var(--scc-accent); }\n.scc-btn-ok {\n  background: var(--scc-ok-bg);\n  border-color: var(--scc-ok-bd);\n  color: var(--scc-ok);\n}\n.scc-btn-warn {\n  background: var(--scc-warn-bg);\n  border-color: var(--scc-warn-bd);\n  color: var(--scc-warn);\n}\n.scc-btn-danger {\n  background: var(--scc-danger-bg);\n  border-color: var(--scc-danger-bd);\n  color: var(--scc-danger);\n}\n\n.scc-input, .scc-select {\n  min-height: 29px;\n  padding: 4px 10px;\n  border: 1px solid var(--scc-border);\n  border-radius: 7px;\n  background: var(--scc-surface);\n  color: var(--scc-text);\n  font-family: inherit;\n  font-size: 12px;\n  min-width: 0;\n}\n.scc-input:focus, .scc-select:focus {\n  outline: 2px solid var(--scc-accent);\n  outline-offset: 1px;\n}\n\n.scc-segmented {\n  display: inline-flex;\n  border: 1px solid var(--scc-border);\n  border-radius: 7px;\n  overflow: hidden;\n  background: var(--scc-surface);\n}\n.scc-segmented button {\n  border: 0;\n  border-right: 1px solid var(--scc-border);\n  background: transparent;\n  color: var(--scc-muted);\n  padding: 4px 9px;\n  font-size: 11.5px;\n  font-weight: 550;\n  font-family: inherit;\n  cursor: pointer;\n}\n.scc-segmented button:last-child { border-right: 0; }\n.scc-segmented button[aria-pressed="true"] {\n  background: var(--scc-accent-soft);\n  color: var(--scc-accent);\n}\n\n/* Pills & Badges */\n.scc-pill {\n  display: inline-flex;\n  align-items: center;\n  gap: 5px;\n  padding: 2px 8px;\n  border-radius: 999px;\n  font-size: 11px;\n  font-weight: 600;\n  border: 1px solid var(--scc-border);\n  background: var(--scc-surface-2);\n  color: var(--scc-muted);\n  white-space: nowrap;\n}\n.scc-pill[data-tone="ok"] { background: var(--scc-ok-bg); border-color: var(--scc-ok-bd); color: var(--scc-ok); }\n.scc-pill[data-tone="warn"] { background: var(--scc-warn-bg); border-color: var(--scc-warn-bd); color: var(--scc-warn); }\n.scc-pill[data-tone="danger"] { background: var(--scc-danger-bg); border-color: var(--scc-danger-bd); color: var(--scc-danger); }\n.scc-pill[data-tone="info"] { background: var(--scc-info-bg); border-color: var(--scc-info-bd); color: var(--scc-info); }\n.scc-pill[data-tone="purple"] { background: var(--scc-purple-bg); border-color: var(--scc-purple); color: var(--scc-purple); }\n\n/* Banners */\n.scc-banner {\n  display: flex;\n  flex-wrap: wrap;\n  align-items: center;\n  justify-content: space-between;\n  gap: 10px;\n  padding: 11px 14px;\n  border-radius: var(--scc-radius);\n  border: 1px solid var(--scc-border);\n  background: var(--scc-surface);\n  margin-bottom: 14px;\n}\n.scc-banner[data-tone="warn"] { background: var(--scc-warn-bg); border-color: var(--scc-warn-bd); }\n.scc-banner[data-tone="danger"] { background: var(--scc-danger-bg); border-color: var(--scc-danger-bd); }\n.scc-banner[data-tone="ok"] { background: var(--scc-ok-bg); border-color: var(--scc-ok-bd); }\n.scc-banner[data-tone="info"] { background: var(--scc-info-bg); border-color: var(--scc-info-bd); }\n\n/* Cards & Grids */\n.scc-section {\n  border: 1px solid var(--scc-border);\n  border-radius: var(--scc-radius);\n  background: var(--scc-surface);\n  overflow: hidden;\n}\n.scc-section-header {\n  display: flex;\n  flex-wrap: wrap;\n  align-items: center;\n  justify-content: space-between;\n  gap: 8px;\n  padding: 12px 14px;\n  border-bottom: 1px solid var(--scc-border);\n}\n.scc-section-title { margin: 0; font-size: 13.5px; font-weight: 650; display: inline-flex; align-items: center; gap: 7px; }\n.scc-section-body { padding: 14px; }\n\n.scc-kpi-grid {\n  display: grid;\n  grid-template-columns: repeat(auto-fit, minmax(195px, 1fr));\n  gap: 12px;\n  margin-bottom: 16px;\n}\n.scc-kpi {\n  padding: 13px 14px;\n  border: 1px solid var(--scc-border);\n  border-radius: var(--scc-radius);\n  background: var(--scc-surface);\n}\n.scc-kpi-label { font-size: 11.5px; color: var(--scc-muted); font-weight: 550; display: flex; justify-content: space-between; gap: 6px; }\n.scc-kpi-value { margin-top: 6px; font-size: 21px; font-weight: 700; letter-spacing: -0.02em; }\n.scc-kpi-sub { margin-top: 4px; font-size: 11.5px; color: var(--scc-muted); }\n\n.scc-two-col {\n  display: grid;\n  grid-template-columns: repeat(auto-fit, minmax(360px, 1fr));\n  gap: 14px;\n}\n\n.scc-stack { display: flex; flex-direction: column; gap: 14px; }\n.scc-row { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }\n.scc-between { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px; }\n\n/* Roster grid */\n.scc-roster-grid {\n  display: grid;\n  grid-template-columns: repeat(auto-fill, minmax(290px, 1fr));\n  gap: 12px;\n}\n.scc-profile-card {\n  padding: 14px;\n  border: 1px solid var(--scc-border);\n  border-radius: var(--scc-radius);\n  background: var(--scc-surface);\n  display: flex;\n  flex-direction: column;\n  gap: 10px;\n  transition: border-color 120ms ease;\n}\n.scc-profile-card:hover { border-color: var(--scc-border-strong); }\n.scc-profile-card[data-status="active"] { border-left: 3px solid var(--scc-ok); }\n.scc-profile-card[data-status="blocked"] { border-left: 3px solid var(--scc-danger); }\n.scc-profile-card[data-status="idle"] { border-left: 3px solid var(--scc-border-strong); }\n.scc-meta-list {\n  display: grid;\n  grid-template-columns: 76px minmax(0, 1fr);\n  gap: 4px 8px;\n  font-size: 12px;\n}\n.scc-meta-key { color: var(--scc-muted); }\n.scc-meta-val { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }\n\n/* Activity & commits */\n.scc-feed { display: flex; flex-direction: column; gap: 8px; max-height: 360px; overflow: auto; }\n.scc-feed-item {\n  padding: 9px 11px;\n  border-radius: 8px;\n  border: 1px solid var(--scc-border);\n  background: var(--scc-surface-2);\n  display: flex;\n  flex-direction: column;\n  gap: 4px;\n}\n\n/* Kanban Board */\n.scc-board-columns {\n  display: grid;\n  grid-template-columns: repeat(auto-fit, minmax(230px, 1fr));\n  gap: 10px;\n  align-items: start;\n}\n.scc-column {\n  border: 1px solid var(--scc-border);\n  border-radius: var(--scc-radius);\n  background: var(--scc-surface-2);\n  padding: 10px;\n  min-height: 150px;\n}\n.scc-column-head {\n  display: flex;\n  align-items: center;\n  justify-content: space-between;\n  margin-bottom: 8px;\n  padding-bottom: 6px;\n  border-bottom: 1px solid var(--scc-border);\n  font-size: 12px;\n  font-weight: 650;\n  text-transform: uppercase;\n  letter-spacing: 0.04em;\n}\n.scc-task-card {\n  padding: 10px;\n  border: 1px solid var(--scc-border);\n  border-radius: 8px;\n  background: var(--scc-surface);\n  margin-bottom: 8px;\n  display: flex;\n  flex-direction: column;\n  gap: 7px;\n  cursor: pointer;\n}\n.scc-task-card:last-child { margin-bottom: 0; }\n.scc-task-card[data-selected="true"] { border-color: var(--scc-accent); box-shadow: 0 0 0 1px var(--scc-accent); }\n.scc-task-title { font-size: 12.5px; font-weight: 600; line-height: 1.35; }\n.scc-task-blocker {\n  padding: 6px 8px;\n  border-radius: 6px;\n  background: var(--scc-danger-bg);\n  border: 1px solid var(--scc-danger-bd);\n  color: var(--scc-danger);\n  font-size: 11.5px;\n}\n\n/* Health Matrix */\n.scc-matrix-grid {\n  display: grid;\n  grid-template-columns: repeat(auto-fill, minmax(220px, 1fr));\n  gap: 10px;\n}\n.scc-health-tile {\n  padding: 11px 12px;\n  border: 1px solid var(--scc-border);\n  border-radius: 8px;\n  background: var(--scc-surface-2);\n  display: flex;\n  flex-direction: column;\n  gap: 5px;\n}\n\n/* Token Bar */\n.scc-stacked-bar {\n  display: flex;\n  width: 100%;\n  height: 12px;\n  border-radius: 999px;\n  overflow: hidden;\n  background: var(--scc-surface-2);\n  border: 1px solid var(--scc-border);\n}\n.scc-bar-seg { height: 100%; transition: width 220ms ease; }\n.scc-bar-input { background: var(--series-input-token, #38bdf8); }\n.scc-bar-output { background: var(--series-output-token, #34d399); }\n.scc-bar-reasoning { background: #a78bfa; }\n.scc-bar-cache-read { background: #fbbf24; }\n.scc-bar-cache-write { background: #fb7185; }\n\n.scc-progress-track {\n  height: 8px;\n  border-radius: 999px;\n  background: var(--scc-surface-2);\n  overflow: hidden;\n  border: 1px solid var(--scc-border);\n}\n.scc-progress-fill { height: 100%; background: var(--scc-ok); transition: width 220ms ease; }\n.scc-progress-fill[data-tone="warn"] { background: var(--scc-warn); }\n.scc-progress-fill[data-tone="danger"] { background: var(--scc-danger); }\n\n/* Tables */\n.scc-table-wrap { overflow-x: auto; }\n.scc-table {\n  width: 100%;\n  border-collapse: collapse;\n  font-size: 12px;\n}\n.scc-table th, .scc-table td {\n  padding: 8px 10px;\n  border-bottom: 1px solid var(--scc-border);\n  text-align: left;\n  vertical-align: middle;\n}\n.scc-table th {\n  font-size: 11px;\n  text-transform: uppercase;\n  letter-spacing: 0.04em;\n  color: var(--scc-muted);\n  font-weight: 650;\n  background: var(--scc-surface-2);\n  white-space: nowrap;\n}\n.scc-table th button {\n  all: unset;\n  cursor: pointer;\n  display: inline-flex;\n  align-items: center;\n  gap: 4px;\n}\n.scc-table tbody tr:hover { background: var(--scc-surface-hover); }\n.scc-num { text-align: right !important; font-family: var(--scc-font-mono); }\n\n/* Log Viewer */\n.scc-log-viewport {\n  font-family: var(--scc-font-mono);\n  font-size: 11.5px;\n  line-height: 1.5;\n  background: light-dark(#0f172a, #070b0f);\n  color: #e2e8f0;\n  border-radius: 8px;\n  border: 1px solid var(--scc-border);\n  padding: 10px 12px;\n  max-height: 380px;\n  overflow: auto;\n}\n.scc-log-line { display: grid; grid-template-columns: 145px 52px 110px minmax(0, 1fr); gap: 8px; padding: 2px 0; border-bottom: 1px solid rgba(148, 163, 184, 0.08); }\n.scc-log-level-ERROR { color: #f87171; font-weight: 700; }\n.scc-log-level-WARN { color: #fbbf24; font-weight: 600; }\n.scc-log-level-INFO { color: #38bdf8; }\n.scc-log-level-DEBUG { color: #94a3b8; }\n\n/* Empty & Skeleton */\n.scc-empty {\n  padding: 26px 18px;\n  text-align: center;\n  color: var(--scc-muted);\n  border: 1px dashed var(--scc-border-strong);\n  border-radius: 8px;\n}\n.scc-empty-title { font-size: 13px; font-weight: 600; color: var(--scc-text); margin-bottom: 4px; }\n.scc-skeleton {\n  height: 78px;\n  border-radius: var(--scc-radius);\n  background: linear-gradient(90deg, var(--scc-surface) 25%, var(--scc-surface-2) 50%, var(--scc-surface) 75%);\n  background-size: 200% 100%;\n  animation: scc-shimmer 1.4s infinite;\n}\n@keyframes scc-shimmer { 0% { background-position: 200% 0; } 100% { background-position: -200% 0; } }\n\n/* Toast */\n.scc-toast {\n  position: fixed;\n  right: 20px;\n  bottom: 20px;\n  z-index: 60;\n  padding: 10px 14px;\n  border-radius: 9px;\n  border: 1px solid var(--scc-border-strong);\n  background: var(--scc-surface);\n  color: var(--scc-text);\n  box-shadow: 0 12px 32px rgba(0, 0, 0, 0.32);\n  font-size: 12.5px;\n  font-weight: 550;\n  display: inline-flex;\n  align-items: center;\n  gap: 8px;\n}\n.scc-toast[data-kind="error"] { border-color: var(--scc-danger-bd); color: var(--scc-danger); }\n.scc-toast[data-kind="success"] { border-color: var(--scc-ok-bd); color: var(--scc-ok); }\n\n/* Slot banner */\n.scc-slot-banner {\n  display: flex;\n  align-items: center;\n  justify-content: space-between;\n  gap: 10px;\n  padding: 7px 14px;\n  background: var(--scc-warn-bg, rgba(251, 191, 36, 0.14));\n  border-bottom: 1px solid var(--scc-warn-bd, rgba(251, 191, 36, 0.35));\n  color: var(--scc-warn, #fbbf24);\n  font-size: 12px;\n  font-weight: 600;\n}\n\n/* Filter chips */\n.scc-chip-bar {\n  display: flex;\n  flex-wrap: wrap;\n  align-items: center;\n  gap: 6px;\n  margin-bottom: 12px;\n}\n.scc-chip {\n  display: inline-flex;\n  align-items: center;\n  gap: 5px;\n  min-height: 25px;\n  padding: 2px 9px;\n  border-radius: 999px;\n  border: 1px solid var(--scc-border);\n  background: var(--scc-surface-2);\n  color: var(--scc-muted);\n  font-family: inherit;\n  font-size: 11.5px;\n  font-weight: 550;\n  cursor: pointer;\n  white-space: nowrap;\n  transition: background-color 110ms ease, border-color 110ms ease, color 110ms ease;\n}\n.scc-chip:hover { border-color: var(--scc-border-strong); color: var(--scc-text); }\n.scc-chip[aria-pressed="true"] {\n  background: var(--scc-accent-soft);\n  border-color: var(--scc-accent-bd);\n  color: var(--scc-accent);\n}\n.scc-chip[data-tone="ok"][aria-pressed="true"] { background: var(--scc-ok-bg); border-color: var(--scc-ok-bd); color: var(--scc-ok); }\n.scc-chip[data-tone="warn"][aria-pressed="true"] { background: var(--scc-warn-bg); border-color: var(--scc-warn-bd); color: var(--scc-warn); }\n.scc-chip[data-tone="danger"][aria-pressed="true"] { background: var(--scc-danger-bg); border-color: var(--scc-danger-bd); color: var(--scc-danger); }\n.scc-chip[data-tone="info"][aria-pressed="true"] { background: var(--scc-info-bg); border-color: var(--scc-info-bd); color: var(--scc-info); }\n.scc-chip[data-tone="purple"][aria-pressed="true"] { background: var(--scc-purple-bg); border-color: var(--scc-purple); color: var(--scc-purple); }\n.scc-chip-count {\n  font-family: var(--scc-font-mono);\n  font-size: 10.5px;\n  opacity: 0.85;\n}\n\n/* Copyable CLI command snippets */\n.scc-cli-stack {\n  display: flex;\n  flex-direction: column;\n  gap: 4px;\n  margin-top: 6px;\n}\n.scc-cli-row {\n  display: flex;\n  align-items: center;\n  gap: 6px;\n  flex-wrap: wrap;\n}\n.scc-cli-cmd {\n  font-family: var(--scc-font-mono);\n  font-size: 11px;\n  padding: 2px 7px;\n  border-radius: 5px;\n  border: 1px solid var(--scc-border);\n  background: var(--scc-surface-2);\n  color: var(--scc-text);\n  max-width: 360px;\n  overflow-x: auto;\n  white-space: nowrap;\n}\n.scc-live-badge-btn {\n  cursor: pointer;\n  font-family: inherit;\n  color: inherit;\n}\n.scc-live-badge-btn:hover { border-color: var(--scc-border-strong); }\n';

// src/desktop-entry.ts
var ROUTE_PATH = "/studio-command-center";
var STYLE_ELEMENT_ID = "scc-desktop-styles";
function ensureStylesInjected() {
  if (typeof document === "undefined" || !document.head) return () => {
  };
  let el = document.getElementById(STYLE_ELEMENT_ID);
  if (!el) {
    el = document.createElement("style");
    el.id = STYLE_ELEMENT_ID;
    el.textContent = command_center_default;
    document.head.appendChild(el);
  }
  return () => {
    const existing = document.getElementById(STYLE_ELEMENT_ID);
    if (existing) existing.remove();
  };
}
function DesktopCommandCenterPage() {
  return React.createElement(
    "div",
    { style: { height: "100%", minHeight: 0, overflow: "auto" } },
    React.createElement(CommandCenterApp, null)
  );
}
var plugin = {
  id: "studio-command-center",
  name: "Studio Command Center",
  description: "Live specialist roster, interactive Kanban & Oracle bridge health board, cost & telemetry console, and operator action center.",
  register(ctx) {
    const desktopFetchJSON = createDesktopFetchJSON(
      typeof ctx.rest === "function" ? ctx.rest.bind(ctx) : void 0
    );
    setRuntimeBridge({
      createElement: (type, props, ...children) => React.createElement(type, props, ...children),
      Fragment: React.Fragment,
      useState: React.useState,
      useEffect: React.useEffect,
      useMemo: React.useMemo,
      useCallback: React.useCallback,
      useRef: React.useRef,
      fetchJSON: desktopFetchJSON,
      streamDisabled: true,
      notify: (message, kind) => {
        host.notify?.({ kind, message });
      },
      openPath: (path) => host.navigate?.(path)
    });
    const removeStyles = ensureStylesInjected();
    const disposers = [
      ctx.register({
        id: "page",
        area: ROUTES_AREA,
        data: { path: ROUTE_PATH },
        render: () => React.createElement(DesktopCommandCenterPage, null)
      }),
      ctx.register({
        id: "nav",
        area: SIDEBAR_NAV_AREA,
        data: { path: ROUTE_PATH, label: "Command Center", codicon: "pulse" }
      }),
      ctx.register({
        id: "open-command-center",
        area: PALETTE_AREA,
        data: {
          id: "studio-command-center.open",
          label: "Open Studio Command Center",
          keywords: ["studio", "command", "telemetry", "kanban", "roster", "approvals"],
          run: () => host.navigate?.(ROUTE_PATH)
        }
      })
    ];
    ctx.onDispose(() => {
      for (const dispose of disposers) dispose();
      removeStyles();
    });
  }
};
var desktop_entry_default = plugin;
export {
  createDesktopFetchJSON,
  desktop_entry_default as default,
  mapApiUrlToPluginRestPath
};
