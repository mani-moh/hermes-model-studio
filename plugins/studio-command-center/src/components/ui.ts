import { h } from "../sdk-bridge.ts";

export type Tone = "neutral" | "ok" | "warn" | "danger" | "info" | "purple";

export function StatusPill(props: { label: string; tone?: Tone; title?: string }) {
  return h(
    "span",
    {
      className: "scc-pill",
      "data-tone": props.tone ?? "neutral",
      title: props.title,
    },
    props.label,
  );
}

export function MetricCard(props: {
  label: string;
  value: string;
  sub?: string;
  badge?: string;
  tone?: Tone;
}) {
  return h(
    "div",
    { className: "scc-kpi" },
    h(
      "div",
      { className: "scc-kpi-label" },
      h("span", null, props.label),
      props.badge ? h(StatusPill, { label: props.badge, tone: props.tone }) : null,
    ),
    h("div", { className: "scc-kpi-value scc-mono" }, props.value),
    props.sub ? h("div", { className: "scc-kpi-sub" }, props.sub) : null,
  );
}

export function SectionCard(props: {
  title: string;
  icon?: unknown;
  right?: unknown;
  children?: unknown;
}) {
  return h(
    "section",
    { className: "scc-section" },
    h(
      "div",
      { className: "scc-section-header" },
      h("h3", { className: "scc-section-title" }, props.icon ?? null, props.title),
      props.right ? h("div", { className: "scc-row" }, props.right) : null,
    ),
    h("div", { className: "scc-section-body" }, props.children),
  );
}

export function EmptyState(props: { title: string; description: string; action?: unknown }) {
  return h(
    "div",
    { className: "scc-empty" },
    h("div", { className: "scc-empty-title" }, props.title),
    h("div", { style: { fontSize: "12px" } }, props.description),
    props.action ? h("div", { style: { marginTop: "10px" } }, props.action) : null,
  );
}

export function SkeletonGrid(props: { count?: number }) {
  const n = props.count ?? 4;
  return h(
    "div",
    { className: "scc-kpi-grid", "aria-busy": "true", "aria-label": "Loading studio data" },
    ...Array.from({ length: n }, (_, i) => h("div", { key: i, className: "scc-skeleton" })),
  );
}

export function ProgressMeter(props: { ratio: number; tone?: "ok" | "warn" | "danger" }) {
  const pct = Math.max(0, Math.min(100, Math.round(props.ratio * 100)));
  return h(
    "div",
    { className: "scc-progress-track", role: "progressbar", "aria-valuenow": pct, "aria-valuemin": 0, "aria-valuemax": 100 },
    h("div", {
      className: "scc-progress-fill",
      "data-tone": props.tone ?? "ok",
      style: { width: `${pct}%` },
    }),
  );
}
