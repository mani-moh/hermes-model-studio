import { h, useMemo, useState } from "../sdk-bridge.ts";
import type { AttributionDimension, TelemetrySnapshot, TelemetryWindow } from "../types.ts";
import {
  formatLatencyMs,
  formatPercent,
  formatTokPerSec,
  formatTokens,
  formatUsd,
} from "../lib/format.ts";
import {
  attributionToCsv,
  sortAndFilterAttribution,
  type AttributionSortKey,
} from "../lib/telemetry-math.ts";
import { Icon } from "./icons.ts";
import { EmptyState, MetricCard, ProgressMeter, SectionCard, StatusPill, type Tone } from "./ui.ts";

const WINDOWS: ReadonlyArray<TelemetryWindow> = ["1h", "24h", "7d", "30d", "all"];
const DIMENSIONS: ReadonlyArray<{ id: AttributionDimension; label: string }> = [
  { id: "model", label: "Model" },
  { id: "provider", label: "Provider" },
  { id: "session", label: "Session" },
  { id: "role", label: "Role / Profile" },
  { id: "task", label: "Kanban Task" },
  { id: "window", label: "Time Window" },
];

function downloadCsv(filename: string, csv: string) {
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

export function TelemetryView(props: {
  telemetry: TelemetrySnapshot;
  window: TelemetryWindow;
  loading: boolean;
  onWindowChange: (next: TelemetryWindow) => void;
  onSaveBudget: (softLimitUsd: number, hardLimitUsd: number) => Promise<void>;
}) {
  const [dimension, setDimension] = useState<AttributionDimension>("model");
  const [search, setSearch] = useState("");
  const [sortKey, setSortKey] = useState<AttributionSortKey>("actualUsd");
  const [sortDir, setSortDir] = useState<"asc" | "desc">("desc");
  const [editingBudget, setEditingBudget] = useState(false);
  const [softDraft, setSoftDraft] = useState(String(props.telemetry.budget.softLimitUsd));
  const [hardDraft, setHardDraft] = useState(String(props.telemetry.budget.hardLimitUsd));

  const { tokens, cost, budget, performance } = props.telemetry;

  const totalTokens = tokens.input + tokens.output + tokens.reasoning + tokens.cacheRead + tokens.cacheWrite;
  const segPct = (n: number) => (totalTokens > 0 ? `${((n / totalTokens) * 100).toFixed(2)}%` : "0%");

  const budgetTone: "ok" | "warn" | "danger" =
    budget.severity === "hard" ? "danger" : budget.severity === "soft" ? "warn" : "ok";
  const budgetRatio = budget.hardLimitUsd > 0 ? budget.currentPeriodUsd / budget.hardLimitUsd : 0;

  const unfilteredRows = useMemo(
    () => props.telemetry.attribution[dimension] ?? [],
    [props.telemetry.attribution, dimension],
  );
  const rows = useMemo(() => {
    return sortAndFilterAttribution(unfilteredRows, search, sortKey, sortDir);
  }, [unfilteredRows, search, sortKey, sortDir]);
  const quickFilterChips = useMemo(() => {
    const seen = new Set<string>();
    for (const p of props.telemetry.attribution.provider ?? []) {
      if (p.label) seen.add(p.label);
    }
    for (const m of props.telemetry.attribution.model ?? []) {
      if (m.secondaryLabel) seen.add(m.secondaryLabel);
    }
    return [...seen].slice(0, 8);
  }, [props.telemetry.attribution]);

  const toggleSort = (key: AttributionSortKey) => {
    if (sortKey === key) {
      setSortDir((prev) => (prev === "desc" ? "asc" : "desc"));
    } else {
      setSortKey(key);
      setSortDir(key === "label" ? "asc" : "desc");
    }
  };

  const sortIndicator = (key: AttributionSortKey) =>
    sortKey === key ? (sortDir === "desc" ? " ▼" : " ▲") : "";

  const costDelta = cost.actualUsd - cost.estimatedUsd;
  const perf429Tone: Tone = performance.rateLimit429Count > 0 ? "warn" : "ok";
  const errTone: Tone = performance.errorRate > 0.05 ? "danger" : performance.errorCount > 0 ? "warn" : "ok";

  return h(
    "div",
    { className: "scc-stack", "data-view": "telemetry" },

    !props.telemetry.available
      ? h(
          "div",
          { className: "scc-banner", "data-tone": "info" },
          h(
            "div",
            { className: "scc-row" },
            h(Icon, { name: "telemetry" }),
            h(
              "span",
              null,
              props.loading
                ? "Connecting to studio-telemetry collector…"
                : "studio-telemetry API is not currently reporting events — showing zero-baseline console ready for live ingestion.",
            ),
          ),
          h(StatusPill, { label: props.telemetry.source, tone: "info" }),
        )
      : null,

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
              budget.severity === "hard"
                ? "Hard Budget Limit Reached"
                : budget.severity === "soft"
                  ? "Soft Budget Warning"
                  : "Budget Guard Healthy",
            ),
            h(StatusPill, {
              label: `${formatUsd(budget.currentPeriodUsd, 2)} / ${formatUsd(budget.hardLimitUsd, 2)}`,
              tone: budgetTone,
            }),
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
              },
            },
            editingBudget ? "Cancel" : "Configure Limits",
          ),
        ),
        h(ProgressMeter, { ratio: budgetRatio, tone: budgetTone }),
        budget.alerts.length > 0
          ? h(
              "div",
              { style: { marginTop: "6px", fontSize: "12px" } },
              ...budget.alerts.map((a) => h("div", { key: a.id }, a.message)),
            )
          : h(
              "div",
              { className: "scc-muted", style: { marginTop: "5px", fontSize: "11.5px" } },
              `Soft alert at ${formatUsd(budget.softLimitUsd, 2)} · Hard stop alert at ${formatUsd(budget.hardLimitUsd, 2)} (${budget.periodLabel} window)`,
            ),
        editingBudget
          ? h(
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
                onInput: (e: any) => setSoftDraft(e.target.value),
                onChange: (e: any) => setSoftDraft(e.target.value),
              }),
              h("label", { style: { fontSize: "11.5px" } }, "Hard USD:"),
              h("input", {
                className: "scc-input scc-mono",
                type: "number",
                min: 0,
                step: 1,
                style: { width: "90px" },
                value: hardDraft,
                onInput: (e: any) => setHardDraft(e.target.value),
                onChange: (e: any) => setHardDraft(e.target.value),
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
                  },
                },
                "Save Limits",
              ),
            )
          : null,
      ),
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
        sub: `Estimated: ${formatUsd(cost.estimatedUsd)} · ${cost.requestCount.toLocaleString()} reqs`,
      }),
      h(MetricCard, {
        label: "Cache Savings",
        value: formatUsd(cost.cacheSavingsUsd),
        badge: `${formatPercent(tokens.cacheHitRatio)} hit`,
        tone: tokens.cacheHitRatio >= 0.4 ? "ok" : tokens.cacheHitRatio > 0 ? "info" : "neutral",
        sub: `${formatTokens(tokens.cacheRead)} cached read · ${formatTokens(tokens.cacheWrite)} write`,
      }),
      h(MetricCard, {
        label: "Burn Rate",
        value: `${formatUsd(cost.burnRatePerHour)}/hr`,
        badge: `${formatUsd(cost.burnRatePerDay, 2)}/day`,
        tone: "info",
        sub: `Computed over ${cost.windowHours}h active window`,
      }),
      h(MetricCard, {
        label: "30-Day Forecast",
        value: formatUsd(cost.projected30dUsd, 2),
        badge: budget.hardLimitUsd > 0 && cost.projected30dUsd > budget.hardLimitUsd ? "Over cap" : "Projected",
        tone: budget.hardLimitUsd > 0 && cost.projected30dUsd > budget.hardLimitUsd ? "warn" : "purple",
        sub: `${formatTokens(totalTokens)} total tokens in window`,
      }),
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
            ...WINDOWS.map((win) =>
              h(
                "button",
                {
                  key: win,
                  type: "button",
                  "aria-pressed": props.window === win,
                  onClick: () => props.onWindowChange(win),
                },
                win,
              ),
            ),
          ),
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
            h("div", { className: "scc-bar-seg scc-bar-cache-write", style: { width: segPct(tokens.cacheWrite) }, title: `Cache Write: ${formatTokens(tokens.cacheWrite)}` }),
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
              { label: "Cache Hit Ratio", val: formatPercent(tokens.cacheHitRatio), dot: "" },
            ].map((item) =>
              h(
                "div",
                { key: item.label, className: "scc-health-tile" },
                h(
                  "div",
                  { className: "scc-row scc-muted", style: { fontSize: "11.5px" } },
                  item.dot
                    ? h("span", {
                        className: item.dot,
                        style: { width: "8px", height: "8px", borderRadius: "2px", display: "inline-block" },
                      })
                    : null,
                  item.label,
                ),
                h("div", { className: "scc-mono", style: { fontSize: "16px", fontWeight: 700 } }, item.val),
              ),
            ),
          ),
        ),
      ),

      h(
        SectionCard,
        {
          title: "Latency, Throughput & Rate-Limit Health",
          icon: h(Icon, { name: "clock" }),
          right: h(StatusPill, {
            label: `${performance.rateLimit429Count} × 429`,
            tone: perf429Tone,
          }),
        },
        h(
          "div",
          { className: "scc-matrix-grid" },
          h(
            "div",
            { className: "scc-health-tile" },
            h("span", { className: "scc-muted", style: { fontSize: "11.5px" } }, "TTFT (First Token)"),
            h("strong", { className: "scc-mono", style: { fontSize: "17px" } }, formatLatencyMs(performance.ttftMs)),
          ),
          h(
            "div",
            { className: "scc-health-tile" },
            h("span", { className: "scc-muted", style: { fontSize: "11.5px" } }, "p50 Latency"),
            h("strong", { className: "scc-mono", style: { fontSize: "17px" } }, formatLatencyMs(performance.p50LatencyMs)),
          ),
          h(
            "div",
            { className: "scc-health-tile" },
            h("span", { className: "scc-muted", style: { fontSize: "11.5px" } }, "p95 Latency"),
            h("strong", { className: "scc-mono", style: { fontSize: "17px" } }, formatLatencyMs(performance.p95LatencyMs)),
          ),
          h(
            "div",
            { className: "scc-health-tile" },
            h("span", { className: "scc-muted", style: { fontSize: "11.5px" } }, "Throughput"),
            h("strong", { className: "scc-mono", style: { fontSize: "17px" } }, formatTokPerSec(performance.tokensPerSecond)),
          ),
          h(
            "div",
            { className: "scc-health-tile" },
            h("span", { className: "scc-muted", style: { fontSize: "11.5px" } }, "Errors / Rate"),
            h(
              "div",
              { className: "scc-between" },
              h("strong", { className: "scc-mono", style: { fontSize: "17px" } }, String(performance.errorCount)),
              h(StatusPill, { label: formatPercent(performance.errorRate), tone: errTone }),
            ),
          ),
          h(
            "div",
            { className: "scc-health-tile" },
            h("span", { className: "scc-muted", style: { fontSize: "11.5px" } }, "429 Rate Limits"),
            h(
              "div",
              { className: "scc-between" },
              h("strong", { className: "scc-mono", style: { fontSize: "17px" } }, String(performance.rateLimit429Count)),
              h(StatusPill, { label: performance.rateLimit429Count > 0 ? "Throttled" : "Clean", tone: perf429Tone }),
            ),
          ),
        ),
      ),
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
            ...DIMENSIONS.map((d) =>
              h(
                "button",
                {
                  key: d.id,
                  type: "button",
                  "aria-pressed": dimension === d.id,
                  onClick: () => setDimension(d.id),
                },
                d.label,
              ),
            ),
          ),
          h("input", {
            className: "scc-input",
            type: "search",
            "aria-label": "Filter by provider or model",
            placeholder: "Filter provider or model…",
            value: search,
            onInput: (e: any) => setSearch(e.target.value),
            onChange: (e: any) => setSearch(e.target.value),
          }),
          search.trim()
            ? h(
                "button",
                {
                  type: "button",
                  className: "scc-btn scc-btn-sm",
                  onClick: () => setSearch(""),
                },
                "Clear",
              )
            : null,
          unfilteredRows.length > 0
            ? h(StatusPill, {
                label: search.trim() ? `${rows.length} / ${unfilteredRows.length}` : `${unfilteredRows.length} rows`,
                tone: search.trim() ? "info" : "neutral",
              })
            : null,
          h(
            "button",
            {
              type: "button",
              className: "scc-btn scc-btn-sm",
              disabled: rows.length === 0,
              onClick: () => downloadCsv(`studio-attribution-${dimension}-${props.window}.csv`, attributionToCsv(rows)),
            },
            h(Icon, { name: "download", size: 13 }),
            "CSV",
          ),
        ),
      },
      quickFilterChips.length > 0
        ? h(
            "div",
            { className: "scc-chip-bar", role: "group", "aria-label": "Quick provider filters" },
            h("span", { className: "scc-muted", style: { fontSize: "11px" } }, "Quick filter:"),
            h(
              "button",
              {
                type: "button",
                className: "scc-chip",
                "aria-pressed": search.trim() === "",
                onClick: () => setSearch(""),
              },
              "All",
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
                  onClick: () => setSearch(active ? "" : chip),
                },
                chip,
              );
            }),
          )
        : null,
      rows.length === 0
        ? h(EmptyState, {
            title:
              unfilteredRows.length > 0 && search.trim()
                ? `No ${dimension} rows matching "${search.trim()}"`
                : `No ${dimension} attribution records in ${props.window} window`,
            description:
              unfilteredRows.length > 0 && search.trim()
                ? "Try a broader provider/model substring or clear the text filter."
                : "Once LLM requests flow through studio-telemetry, per-model, provider, session, role, task, and window rows populate here.",
            action:
              unfilteredRows.length > 0 && search.trim()
                ? h(
                    "button",
                    {
                      type: "button",
                      className: "scc-btn scc-btn-sm",
                      onClick: () => setSearch(""),
                    },
                    "Clear filter",
                  )
                : undefined,
          })
        : h(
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
                  h("th", { className: "scc-num" }, h("button", { type: "button", onClick: () => toggleSort("avgLatencyMs") }, `Latency${sortIndicator("avgLatencyMs")}`)),
                ),
              ),
              h(
                "tbody",
                null,
                ...rows.map((row) =>
                  h(
                    "tr",
                    { key: row.key },
                    h(
                      "td",
                      null,
                      h("div", { className: "scc-mono", style: { fontWeight: 600 } }, row.label),
                      row.secondaryLabel ? h("div", { className: "scc-muted", style: { fontSize: "11px" } }, row.secondaryLabel) : null,
                    ),
                    h("td", { className: "scc-num" }, row.requests.toLocaleString()),
                    h("td", { className: "scc-num" }, formatTokens(row.inputTokens)),
                    h("td", { className: "scc-num" }, formatTokens(row.outputTokens)),
                    h("td", { className: "scc-num" }, formatTokens(row.reasoningTokens)),
                    h("td", { className: "scc-num" }, formatPercent(row.cacheHitRatio)),
                    h("td", { className: "scc-num" }, formatUsd(row.estimatedUsd)),
                    h("td", { className: "scc-num", style: { fontWeight: 650 } }, formatUsd(row.actualUsd)),
                    h("td", { className: "scc-num", style: { color: "var(--scc-ok)" } }, formatUsd(row.cacheSavingsUsd)),
                    h("td", { className: "scc-num" }, formatLatencyMs(row.avgLatencyMs)),
                  ),
                ),
              ),
            ),
          ),
    ),
  );
}
