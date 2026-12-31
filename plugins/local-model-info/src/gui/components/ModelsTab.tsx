import { ErrorBoundary, For, Show, createEffect, createMemo, createSignal, onCleanup, onMount } from "solid-js";
import type { Context, MountedSession, SessionScreen } from "@opencode/plugin/gui";
import { DEFAULT_BENCHMARK, capabilities, collectUnmatchedGroups, formatBenchmarkLabel, groupModelsByCanonical, metrics, modelRef, toCSV } from "../../shared/explorer.js";
import type { EnrichedModel, ExplorerFilters, TaskPreset } from "../../shared/types.js";
import { isConfirmedFreeModel, verificationVerdict } from "../../shared/verification.js";
import { selectModelInComposer } from "../services/selection.js";
import { formatCount, formatPrice, type StudioClientState } from "../services/studioStore.js";
import { CompareModal } from "./CompareModal.js";
import { ModelInspector } from "./ModelInspector.js";
import { StudioBoundary } from "./StudioBoundary.js";
import { VerificationBadge } from "./VerificationBadge.js";

const ROW_HEIGHT = 46;
const OVERSCAN = 12;

const benchmarkDownloads = [
  { name: "Open LLM Leaderboard", url: "https://huggingface.co/datasets/open-llm-leaderboard/contents/resolve/refs%2Fconvert%2Fparquet/default/train/0000.parquet" },
  { name: "LiveBench", url: "https://livebench.ai/data/20261216/table.csv" },
];

function QuickTestResult(props: { result: NonNullable<StudioClientState["quickTestResults"][string]> }) {
  const summary = () => {
    const { status, tokensPerSecond, httpStatus } = props.result;
    if (status === "running") return "…";
    if (status === "error") return httpStatus ? `✕ ${httpStatus}` : "✕ Fail";
    if (tokensPerSecond == null) return "✓ OK";
    const rate = tokensPerSecond >= 1000 ? `${Math.round(tokensPerSecond / 1000)}k` : Math.round(tokensPerSecond);
    return `✓ ${rate} t/s`;
  };
  const detail = () => {
    const { status, text, checkedAt, unsaved } = props.result;
    const label = status === "success" ? "Passed" : status === "error" ? "Failed" : "Running";
    return [label, text, checkedAt && `Last checked: ${new Date(checkedAt).toLocaleString()}`, unsaved && "Not saved"].filter(Boolean).join(" · ");
  };
  return <span class="ms-quick-test-result" data-status={props.result.status} title={detail()}>
    <span aria-hidden="true">{summary()}{props.result.unsaved ? "*" : ""}</span>
    <span class="ms-sr-only">{detail()}</span>
  </span>;
}

function formatCompactContext(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return "—";
  if (value >= 1_000_000) {
    const m = value / 1_000_000;
    return `${Number.isInteger(m) ? m : Number(m.toFixed(2))}M`;
  }
  if (value >= 1_000) {
    const k = value / 1_000;
    return `${Number.isInteger(k) ? k : Math.round(k)}k`;
  }
  return value.toLocaleString();
}

export function ModelsTab(props: {
  readonly ctx: Context;
  readonly session: MountedSession;
  readonly screen: SessionScreen;
  readonly store: StudioClientState;
  readonly onUsed: () => void;
  /** Temporarily hide this surface while Hermes renders a host confirmation. */
  readonly onBeforeSelect?: () => void;
  readonly onSelectFailed?: () => void;
}) {
  const [railOpen, setRailOpen] = createSignal(false);
  let layoutEl: HTMLDivElement | undefined;
  const [selectedRef, setSelectedRef] = createSignal<string | null>(null);
  const [focusedIndex, setFocusedIndex] = createSignal(0);
  const [compareOpen, setCompareOpen] = createSignal(false);
  const [unmatchedOpen, setUnmatchedOpen] = createSignal(false);
  const [unmatchedQuery, setUnmatchedQuery] = createSignal("");
  const [unmatchedTargetKey, setUnmatchedTargetKey] = createSignal<string | null>(null);
  const [unmatchedAaQuery, setUnmatchedAaQuery] = createSignal("");
  const [unmatchedAaId, setUnmatchedAaId] = createSignal("");
  const [unmatchedSaving, setUnmatchedSaving] = createSignal(false);
  const [expandedGroupKey, setExpandedGroupKey] = createSignal<string | null>(null);
  const [scrollTop, setScrollTop] = createSignal(0);
  const [viewportHeight, setViewportHeight] = createSignal(560);
  const [sortStatusText, setSortStatusText] = createSignal("");
  const [benchmarkBusy, setBenchmarkBusy] = createSignal(false);
  const [benchmarkNotice, setBenchmarkNotice] = createSignal("");
  const hiddenRefs = createMemo(() => new Set(props.store.settings().hiddenModelRefs ?? []));

  let tableWrapEl: HTMLDivElement | undefined;
  let searchEl: HTMLInputElement | undefined;

  // Measure the Studio pane, not the host window. A docked pane can be much
  // narrower. Only change the rail on mode transitions, never on every resize.
  onMount(() => {
    if (!layoutEl || !tableWrapEl || typeof ResizeObserver === "undefined") return;
    let docked: boolean | undefined;
    const observer = new ResizeObserver((entries) => {
      for (const entry of entries) {
        if (entry.target === layoutEl && entry.contentRect.width > 0) {
          // Match studio.css: 244px rail + 740px table + scrollbar allowance.
          const next = entry.contentRect.width >= 1004;
          if (next !== docked) {
            docked = next;
            setRailOpen(next);
          }
        } else if (entry.target === tableWrapEl && entry.contentRect.height > 0) {
          setViewportHeight(entry.contentRect.height);
        }
      }
    });
    observer.observe(layoutEl);
    observer.observe(tableWrapEl);
    onCleanup(() => observer.disconnect());
  });

  const filters = () => props.store.filters();
  const workload = () => props.store.workload();
  const models = () => props.store.filteredModels();
  const currency = () => filters().currency || "USD";
  const benchmark = () => filters().benchmark || DEFAULT_BENCHMARK;
  const groupedMode = () => Boolean(filters().groupByModel);
  // The host controls whether a requested output limit is supported.
  const quickTestAvailable = () => typeof props.session.server.client?.rpc === "function";

  const benchmarkLabel = () => formatBenchmarkLabel(benchmark());
  const external = () => benchmark().startsWith("external:");
  function selectBenchmark(key: string) {
    patchFilter({ benchmark: key, sort: "score", sortDirection: "desc", version: undefined, matched: undefined, taskPreset: undefined });
  }

  async function changeBenchmarks(file?: File) {
    setBenchmarkBusy(true);
    setBenchmarkNotice("");
    try {
      if (file) await props.store.importBenchmarks(file);
      else await props.store.clearBenchmarks();
    } catch (error) {
      const reason = error instanceof Error && error.message && error.message.length <= 180 && !/[\r\n]/u.test(error.message) ? error.message : "";
      setBenchmarkNotice(reason || (file ? "Could not import the file. Check its format and score columns." : "Could not clear benchmarks."));
    } finally {
      setBenchmarkBusy(false);
    }
  }

  async function copyDownload(source: typeof benchmarkDownloads[number]) {
    try {
      const copied: unknown = await props.ctx.system.copy(source.url);
      setBenchmarkNotice(copied === false ? "Copy failed." : `${source.name} link copied.`);
    } catch {
      setBenchmarkNotice("Copy failed.");
    }
  }

  const canonicalGroups = createMemo(() =>
    groupedMode()
      ? groupModelsByCanonical(models(), { ...workload(), currency: currency() }, benchmark(), props.store.verifications)
      : [],
  );
  const groupByRepRef = createMemo(() => {
    const map = new Map<string, ReturnType<typeof canonicalGroups>[number]>();
    for (const g of canonicalGroups()) map.set(modelRef(g.representative), g);
    return map;
  });
  const displayModels = createMemo<EnrichedModel[]>(() =>
    groupedMode() ? canonicalGroups().map((g) => g.representative) : models(),
  );

  const unmatchedGroups = createMemo(() => collectUnmatchedGroups(props.store.rankedModels()));
  const filteredUnmatchedGroups = createMemo(() => {
    const q = unmatchedQuery().trim().toLowerCase();
    const list = unmatchedGroups();
    if (!q) return list.slice(0, 60);
    return list.filter((g) => g.displayId.toLowerCase().includes(q) || g.key.includes(q)).slice(0, 60);
  });
  const aaPickOptions = createMemo(() => {
    const byId = new Map<string, { id: string; name: string; slug: string; count: number }>();
    for (const rec of props.store.analysis()?.models ?? []) {
      const existing = byId.get(rec.id);
      if (existing) existing.count++;
      else byId.set(rec.id, { id: rec.id, name: rec.name, slug: rec.slug, count: 1 });
    }
    const q = unmatchedAaQuery().trim().toLowerCase();
    return [...byId.values()]
      .filter((o) => o.count === 1 && (!q || `${o.name} ${o.slug} ${o.id}`.toLowerCase().includes(q)))
      .sort((a, b) => a.name.localeCompare(b.name))
      .slice(0, 80);
  });

  const paretoPoints = createMemo(() => {
    if (!filters().paretoOnly) return [];
    const wl = { ...workload(), currency: currency() };
    const bm = benchmark();
    return displayModels()
      .map((m) => {
        const mv = metrics(m, wl, bm);
        return mv.taskCost != null && mv.score != null ? { model: m, cost: mv.taskCost, score: mv.score } : null;
      })
      .filter((p): p is { model: EnrichedModel; cost: number; score: number } => p !== null)
      .sort((a, b) => a.cost - b.cost || b.score - a.score);
  });

  async function handleBulkPinAA(group: ReturnType<typeof unmatchedGroups>[number]) {
    const aaId = unmatchedAaId();
    if (!aaId || !group.models.length) return;
    setUnmatchedSaving(true);
    try {
      const batch = group.models.slice(0, 100).map((m) => ({ providerID: m.providerID, modelID: m.id, id: aaId }));
      await props.store.updateSettings({ aaMatchBatch: batch });
      props.ctx.toast.show({
        variant: "success",
        title: "Bulk AA match pinned",
        description: `Pinned ${batch.length} route(s) of ${group.displayId} to ${aaId}.`,
      });
      setUnmatchedTargetKey(null);
      setUnmatchedAaId("");
      setUnmatchedAaQuery("");
    } catch (err: any) {
      props.ctx.toast.show({ variant: "error", title: "Bulk pin failed", description: err?.message || "Could not pin AA matches." });
    } finally {
      setUnmatchedSaving(false);
    }
  }

  const selectedModel = createMemo(() => {
    const ref = selectedRef();
    if (!ref) return null;
    return models().find((m) => modelRef(m) === ref) ?? props.store.rankedModels().find((m) => modelRef(m) === ref) ?? null;
  });

  // A hidden selection must not reopen its inspector when hidden rows return.
  createEffect(() => {
    if (selectedRef() && !selectedModel()) setSelectedRef(null);
  });

  const comparedModels = createMemo(() => {
    const refs = new Set(props.store.compared());
    return props.store.rankedModels().filter((m) => refs.has(modelRef(m)));
  });

  const providerOptions = createMemo(() => {
    const map = new Map<string, { id: string; name: string; count: number }>();
    for (const m of props.store.visibleModels()) {
      const existing = map.get(m.providerID);
      if (existing) existing.count++;
      else map.set(m.providerID, { id: m.providerID, name: m.provider || m.providerID, count: 1 });
    }
    return [...map.values()].sort((a, b) => a.name.localeCompare(b.name));
  });

  const benchmarkOptions = createMemo(() => {
    const set = new Set<string>([DEFAULT_BENCHMARK]);
    for (const aa of props.store.analysis()?.models ?? []) {
      for (const [key, val] of Object.entries(aa.evaluations ?? {})) {
        if (typeof val === "number" && Number.isFinite(val)) set.add(key);
      }
    }
    return [...set].map((id) => ({
      id,
      label: formatBenchmarkLabel(id),
    }));
  });

  const versionOptions = createMemo(() => {
    const set = new Set<string>();
    for (const aa of props.store.analysis()?.models ?? []) {
      if (aa.version) set.add(aa.version);
    }
    return [...set].sort();
  });

  const currencyOptions = createMemo(() => {
    const set = new Set<string>(["USD"]);
    for (const m of props.store.visibleModels()) {
      if (m.price.currency) set.add(m.price.currency);
    }
    return [...set].sort();
  });

  // Verification badges render on first paint here; load records when this tab mounts
  // (previously eager in the store). Subsequent updates arrive via push events.
  onMount(() => {
    void props.store.loadVerifications();
    void props.store.loadQuickTests();
  });

  // Reset scroll ONLY when search/filter/sort criteria change — NEVER when verifications or metadata arrive.
  createEffect(() => {
    void filters();
    void workload();
    void props.store.showHiddenModels();
    if (tableWrapEl) {
      tableWrapEl.scrollTop = 0;
      setScrollTop(0);
    }
    setFocusedIndex(0);
  });

  const visibleSlice = createMemo(() => {
    const list = displayModels();
    const start = Math.max(0, Math.floor(scrollTop() / ROW_HEIGHT) - OVERSCAN);
    const visibleCount = Math.ceil(viewportHeight() / ROW_HEIGHT) + OVERSCAN * 2;
    const end = Math.min(list.length, start + visibleCount);
    return {
      start,
      end,
      items: list.slice(start, end),
      topPad: start * ROW_HEIGHT,
      bottomPad: Math.max(0, (list.length - end) * ROW_HEIGHT),
    };
  });

  function patchFilter(patch: Partial<ExplorerFilters>) {
    props.store.setFilters((prev) => ({ ...prev, ...patch }));
  }

  const [applyingRef, setApplyingRef] = createSignal<string | null>(null);

  async function useRowModel(target: EnrichedModel) {
    const ref = modelRef(target);
    if (applyingRef() || target.missingFromProvider) return;
    setApplyingRef(ref);
    try {
      await selectModelInComposer({
        ctx: props.ctx,
        session: props.session,
        screen: props.screen,
        model: target,
        store: props.store,
        beforeSelect: props.onBeforeSelect ?? props.onUsed,
        onSelectFailed: props.onSelectFailed,
        onSelected: props.onUsed,
      });
    } finally {
      setApplyingRef(null);
    }
  }

  const codingBenchmark = createMemo(() =>
    benchmarkOptions().find((b) => /coding/i.test(b.id))?.id ??
    benchmarkOptions().find((b) => /engineering/i.test(b.id))?.id ??
    null,
  );
  const mathBenchmark = createMemo(() =>
    benchmarkOptions().find((b) => /math/i.test(b.id))?.id ?? null,
  );

  function applySmartPreset(preset: TaskPreset) {
    props.store.setFilters((prev) => ({
      ...prev,
      currency: currency(),
      benchmark: DEFAULT_BENCHMARK,
      taskPreset: prev.taskPreset === preset ? undefined : preset,
      sort: prev.taskPreset === preset ? "score" : "smartScore",
      sortDirection: "desc",
    }));
  }

  function applyPreset(preset: "all" | "free" | "verified" | "mismatch" | "intel" | "value" | "coding" | "math" | "fast" | "context") {
    const base: ExplorerFilters = { currency: currency(), benchmark: benchmark() };
    if (preset === "all") props.store.setFilters({ ...base, sort: "name" });
    else if (preset === "free") props.store.setFilters({ ...base, freeOnly: true, sort: "score" });
    else if (preset === "verified") props.store.setFilters({ ...base, verification: "verified", sort: "score" });
    else if (preset === "mismatch") props.store.setFilters({ ...base, verification: "mismatch", sort: "name" });
    else if (preset === "intel") props.store.setFilters({ ...base, benchmark: DEFAULT_BENCHMARK, sort: "score", matched: "scored" });
    else if (preset === "value") props.store.setFilters({ ...base, sort: "costPerPoint", sortDirection: "asc", matched: "scored" });
    else if (preset === "coding" && codingBenchmark()) props.store.setFilters({ ...base, benchmark: codingBenchmark()!, sort: "score", matched: "scored" });
    else if (preset === "math" && mathBenchmark()) props.store.setFilters({ ...base, benchmark: mathBenchmark()!, sort: "score", matched: "scored" });
    else if (preset === "fast") props.store.setFilters({ ...base, sort: "speed", matched: "yes" });
    else if (preset === "context") props.store.setFilters({ ...base, sort: "context", minContext: 128000 });
  }

  function toggleSort(column: string, defaultDesc = false) {
    const f = filters();
    const nextDir: "asc" | "desc" =
      f.sort === column
        ? f.sortDirection === "asc"
          ? "desc"
          : "asc"
        : defaultDesc
          ? "desc"
          : "asc";
    patchFilter({ sort: column, sortDirection: nextDir });
    setSortStatusText(`Sorted by ${column}, ${nextDir === "asc" ? "ascending" : "descending"}, ${models().length} models`);
  }

  function ariaSortFor(column: string): "ascending" | "descending" | undefined {
    const f = filters();
    if (f.sort !== column) return undefined;
    const desc =
      f.sortDirection
        ? f.sortDirection === "desc"
        : ["speed", "context", "release"].includes(column) || (column === "score" && f.scoreOrder !== "low");
    return desc ? "descending" : "ascending";
  }

  function exportCSV() {
    const csv = toCSV(models(), { ...workload(), currency: currency() }, benchmark());
    const url = URL.createObjectURL(new Blob([csv], { type: "text/csv;charset=utf-8" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = "models-and-benchmarks.csv";
    document.body.append(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
  }

  function handleTableKeyDown(e: KeyboardEvent) {
    const target = e.target as HTMLElement | null;
    if (target?.closest("button, input, select, textarea, summary")) return;
    const list = displayModels();
    if (!list.length) return;

    if (e.key === "/") {
      e.preventDefault();
      searchEl?.focus();
      return;
    }
    if (e.key === "ArrowDown") {
      e.preventDefault();
      const next = Math.min(list.length - 1, focusedIndex() + 1);
      setFocusedIndex(next);
      setSelectedRef(modelRef(list[next]));
      if (tableWrapEl) {
        const y = next * ROW_HEIGHT;
        if (y + ROW_HEIGHT > tableWrapEl.scrollTop + tableWrapEl.clientHeight) {
          tableWrapEl.scrollTop = y + ROW_HEIGHT - tableWrapEl.clientHeight;
        }
      }
      return;
    }
    if (e.key === "ArrowUp") {
      e.preventDefault();
      const prev = Math.max(0, focusedIndex() - 1);
      setFocusedIndex(prev);
      setSelectedRef(modelRef(list[prev]));
      if (tableWrapEl && prev * ROW_HEIGHT < tableWrapEl.scrollTop) {
        tableWrapEl.scrollTop = prev * ROW_HEIGHT;
      }
      return;
    }
    const activeRow = list[focusedIndex()];
    if (!activeRow) return;
    if (e.key === "Enter" && e.shiftKey) {
      if (activeRow.missingFromProvider) return;
      e.preventDefault();
      void selectModelInComposer({
        ctx: props.ctx,
        session: props.session,
        screen: props.screen,
        model: activeRow,
        beforeSelect: props.onBeforeSelect ?? props.onUsed,
        onSelectFailed: props.onSelectFailed,
        onSelected: props.onUsed,
      });
    } else if (e.key === "Enter") {
      e.preventDefault();
      setSelectedRef(modelRef(activeRow));
    } else if (e.key === "f") {
      e.preventDefault();
      props.store.toggleFavorite(modelRef(activeRow));
    } else if (e.key === "c") {
      e.preventDefault();
      props.store.toggleCompare(modelRef(activeRow));
    } else if (e.key === "v" && !activeRow.missingFromProvider) {
      e.preventDefault();
      void props.store.verifyModel(activeRow, "manual").catch(() => {});
    }
  }

  const activeComposerModel = () => props.screen.composer.model();
  const mismatchCount = createMemo(() =>
    Object.values(props.store.verifications).filter((r) => verificationVerdict(r).kind === "mismatch").length,
  );
  const aaMatchedCount = createMemo(() => props.store.rankedModels().filter((m) => m.analysis).length);
  const scoredCount = createMemo(() => props.store.rankedModels().filter((m) =>
    metrics(m, undefined, benchmark()).score != null,
  ).length);

  // Debounce the search box (150ms) so typing doesn't refilter on every keystroke.
  const [searchInput, setSearchInput] = createSignal(filters().query ?? "");
  let searchTimer: ReturnType<typeof setTimeout> | undefined;
  let pendingSearch: string | undefined;
  createEffect(() => {
    // External resets (clear button / presets) sync in; skip while a debounce is pending.
    if (pendingSearch === undefined) setSearchInput(filters().query ?? "");
  });
  onCleanup(() => {
    if (searchTimer) clearTimeout(searchTimer);
  });
  function onSearchInput(value: string) {
    setSearchInput(value);
    pendingSearch = value;
    if (searchTimer) clearTimeout(searchTimer);
    searchTimer = setTimeout(() => {
      pendingSearch = undefined;
      patchFilter({ query: value });
    }, 150);
  }

  // Coalesce scroll bursts to one DOM read/write per frame.
  let scrollRaf: number | undefined;
  function onScroll(e: Event & { readonly currentTarget: HTMLDivElement }) {
    const target = e.currentTarget;
    const apply = () => {
      scrollRaf = undefined;
      setScrollTop(target.scrollTop);
      setViewportHeight(target.clientHeight || 560);
    };
    if (scrollRaf != null) return;
    if (typeof requestAnimationFrame === "function") scrollRaf = requestAnimationFrame(apply);
    else apply();
  }
  onCleanup(() => {
    if (scrollRaf != null && typeof cancelAnimationFrame === "function") cancelAnimationFrame(scrollRaf);
  });

  return (
    <div ref={layoutEl} class="ms-models-layout" onKeyDown={handleTableKeyDown}>
      {/* Left Filter Rail */}
      <aside class="ms-filter-rail" data-collapsed={!railOpen()} aria-label="Model filters">
        <div class="ms-filter-group">
          <div class="ms-filter-heading">
            <span>Quick Views</span>
            <button
              type="button"
              class="ms-btn ms-btn-ghost ms-btn-icon ms-filter-close"
              aria-label="Close filters"
              onClick={() => setRailOpen(false)}
            >
              ✕
            </button>
            <button type="button" class="ms-btn ms-btn-ghost ms-btn-sm" onClick={() => props.store.resetFilters()}>
              Reset
            </button>
          </div>
          <div class="ms-chip-wrap">
            <button
              type="button"
              class="ms-chip-btn"
              aria-pressed={!filters().freeOnly && !filters().verification && !filters().matched && !filters().minContext}
              onClick={() => applyPreset("all")}
            >
              All
            </button>
            <button
              type="button"
              class="ms-chip-btn"
              aria-pressed={Boolean(filters().freeOnly)}
              onClick={() => applyPreset("free")}
            >
              Free
            </button>
            <button
              type="button"
              class="ms-chip-btn"
              aria-pressed={filters().verification === "verified"}
              onClick={() => applyPreset("verified")}
            >
              ✓ Verified
            </button>
            <button
              type="button"
              class="ms-chip-btn"
              aria-pressed={filters().verification === "mismatch"}
              onClick={() => applyPreset("mismatch")}
            >
              ⚠ Suspect{mismatchCount() ? ` (${mismatchCount()})` : ""}
            </button>
            <button
              type="button"
              class="ms-chip-btn"
              aria-pressed={filters().sort === "score" && (filters().matched === "yes" || filters().matched === "scored") && benchmark() === DEFAULT_BENCHMARK}
              onClick={() => applyPreset("intel")}
            >
              Top AA
            </button>
            <button
              type="button"
              class="ms-chip-btn"
              aria-pressed={filters().sort === "costPerPoint" && filters().matched === "scored"}
              onClick={() => applyPreset("value")}
            >
              Best Value
            </button>
            <Show when={codingBenchmark()}>
              <button
                type="button"
                class="ms-chip-btn"
                aria-pressed={filters().sort === "score" && benchmark() === codingBenchmark()}
                onClick={() => applyPreset("coding")}
              >
                Top Coding
              </button>
            </Show>
            <Show when={mathBenchmark()}>
              <button
                type="button"
                class="ms-chip-btn"
                aria-pressed={filters().sort === "score" && benchmark() === mathBenchmark()}
                onClick={() => applyPreset("math")}
              >
                Top Math
              </button>
            </Show>
            <button
              type="button"
              class="ms-chip-btn"
              aria-pressed={filters().sort === "speed" && filters().matched === "yes"}
              onClick={() => applyPreset("fast")}
            >
              Fastest
            </button>
            <button
              type="button"
              class="ms-chip-btn"
              aria-pressed={Number(filters().minContext) >= 128000}
              onClick={() => applyPreset("context")}
            >
              128k+
            </button>
            <button
              type="button"
              class="ms-chip-btn"
              aria-pressed={Boolean(filters().paretoOnly)}
              title="Only models on the price-vs-score Pareto frontier"
              onClick={() => patchFilter({ paretoOnly: !filters().paretoOnly, sort: !filters().paretoOnly ? "score" : filters().sort })}
            >
              ✦ Pareto
            </button>
          </div>
          <label class="ms-visibility-toggle">
            <input type="checkbox" checked={props.store.showHiddenModels()} onChange={(e) => props.store.setShowHiddenModels(e.currentTarget.checked)} />
            Show hidden models ({props.store.hiddenModelCount().toLocaleString()})
          </label>
          <div style={{ "margin-top": "8px", "font-size": "10.5px", color: "var(--ms-muted)", "font-weight": 600 }}>
            Smart Rank (composite)
          </div>
          <div class="ms-chip-wrap" style={{ "margin-top": "4px" }}>
            {(
              [
                ["coding", "Coding"],
                ["reasoning", "Reasoning"],
                ["fast", "Fast"],
                ["budget", "Budget"],
              ] as const
            ).map(([presetId, label]) => (
              <button
                type="button"
                class="ms-chip-btn"
                aria-pressed={filters().taskPreset === presetId}
                onClick={() => applySmartPreset(presetId)}
              >
                ⚡ {label}
              </button>
            ))}
          </div>
        </div>

        <div class="ms-filter-group">
          <div class="ms-filter-heading">Scope &amp; Verification</div>
          <label class="ms-field-label">
            <span>Provider</span>
            <select
              class="ms-select"
              aria-label="Provider filter"
              value={filters().provider ?? ""}
              onChange={(e) => patchFilter({ provider: e.currentTarget.value })}
            >
              <option value="">All providers ({providerOptions().length})</option>
              <For each={providerOptions()}>
                {(p) => (
                  <option value={p.id}>
                    {p.name} ({p.count})
                  </option>
                )}
              </For>
            </select>
          </label>
          <label class="ms-field-label">
            <span>Verification status</span>
            <select
              class="ms-select"
              aria-label="Verification status filter"
              value={filters().verification ?? ""}
              onChange={(e) => patchFilter({ verification: e.currentTarget.value as ExplorerFilters["verification"] })}
            >
              <option value="">All models</option>
              <option value="verified">✓ Verified match</option>
              <option value="mismatch">⚠ Suspected mismatch</option>
              <option value="unverified">Unchecked</option>
              <option value="not_model">✗ No reference match</option>
              <option value="failed">Check failed</option>
            </select>
          </label>
          <div class="ms-chip-wrap">
            <button
              type="button"
              class="ms-chip-btn"
              aria-pressed={Boolean(filters().favorites)}
              onClick={() => patchFilter({ favorites: !filters().favorites })}
            >
              ★ Favorites ({props.store.favorites().length})
            </button>
            <button
              type="button"
              class="ms-chip-btn"
              aria-pressed={Boolean(filters().freeOnly)}
              onClick={() => patchFilter({ freeOnly: !filters().freeOnly })}
            >
              Free tier
            </button>
            <button
              type="button"
              class="ms-chip-btn"
              aria-pressed={Boolean(filters().apiPrices)}
              onClick={() => patchFilter({ apiPrices: !filters().apiPrices })}
            >
              API priced
            </button>
          </div>
        </div>

        <div class="ms-filter-group">
          <div class="ms-filter-heading">Capabilities</div>
          <div class="ms-chip-wrap">
            {(
              [
                ["tools", "Tools"],
                ["image", "Vision"],
                ["reasoning", "Reasoning"],
                ["open", "Open weights"],
              ] as const
            ).map(([key, label]) => (
              <button
                type="button"
                class="ms-chip-btn"
                aria-pressed={Boolean(filters()[key])}
                onClick={() => patchFilter({ [key]: !filters()[key] })}
              >
                {label}
              </button>
            ))}
          </div>
        </div>

        <div class="ms-filter-group">
          <div class="ms-filter-heading">Price &amp; Context</div>
          <div class="ms-field-row">
            <label class="ms-field-label">
              <span>Max in $/1M</span>
              <input
                type="number"
                inputmode="decimal"
                min="0"
                step="any"
                class="ms-input"
                placeholder="Any"
                value={filters().maxInput ?? ""}
                onInput={(e) => patchFilter({ maxInput: e.currentTarget.value })}
              />
            </label>
            <label class="ms-field-label">
              <span>Max out $/1M</span>
              <input
                type="number"
                inputmode="decimal"
                min="0"
                step="any"
                class="ms-input"
                placeholder="Any"
                value={filters().maxOutput ?? ""}
                onInput={(e) => patchFilter({ maxOutput: e.currentTarget.value })}
              />
            </label>
          </div>
          <div class="ms-field-row">
            <label class="ms-field-label">
              <span>Min context</span>
              <input
                type="number"
                inputmode="decimal"
                min="0"
                step="1000"
                class="ms-input"
                placeholder="e.g. 128000"
                value={filters().minContext ?? ""}
                onInput={(e) => patchFilter({ minContext: e.currentTarget.value })}
              />
            </label>
            <label class="ms-field-label">
              <span>Currency</span>
              <select
                class="ms-select"
                aria-label="Currency"
                value={currency()}
                onChange={(e) => patchFilter({ currency: e.currentTarget.value })}
              >
                <For each={currencyOptions()}>{(c) => <option value={c}>{c}</option>}</For>
              </select>
            </label>
          </div>
        </div>

        <div class="ms-filter-group">
          <div class="ms-filter-heading">Benchmarks</div>
          <label class="ms-field-label">
            <span>Benchmark</span>
            <select
              class="ms-select"
              aria-label="Benchmark index"
              value={benchmark()}
              onChange={(e) => selectBenchmark(e.currentTarget.value)}
            >
              <Show when={props.store.externalIndexes().length}>
                <optgroup label="Imported scores">
                  <For each={props.store.externalIndexes()}>{(b) => <option value={b.key} selected={benchmark() === b.key}>{b.label} ({b.count.toLocaleString()})</option>}</For>
                </optgroup>
              </Show>
              <optgroup label="Artificial Analysis">
                <For each={benchmarkOptions()}>{(b) => <option value={b.id} selected={benchmark() === b.id}>{b.label}</option>}</For>
              </optgroup>
            </select>
          </label>
          <details class="ms-import-benchmarks">
            <summary>Import benchmark scores</summary>
            <p>Choose one dataset at a time. Imports replace the previous file and are saved on this device when possible.</p>
            <p>Use CSV or JSON with a model or fullname field and numeric columns such as Average. You can also import the archived Hugging Face Open LLM Leaderboard snapshot (4,576 rows, Parquet) or LiveBench CSV (CC BY 4.0).</p>
            <For each={benchmarkDownloads}>{(source) => (
              <button type="button" class="ms-btn ms-btn-sm" title={source.url} onClick={() => void copyDownload(source)}>Copy {source.name} link</button>
            )}</For>
            <label class="ms-field-label">
              Import CSV, JSON or Parquet
              <input type="file" accept=".csv,.json,.parquet,text/csv,application/json" disabled={benchmarkBusy()}
                onChange={(e) => {
                  const file = e.currentTarget.files?.[0];
                  e.currentTarget.value = "";
                  if (file) void changeBenchmarks(file);
                }} />
            </label>
            <Show when={props.store.externalIndexes().length}>
              <button type="button" class="ms-btn ms-btn-sm" disabled={benchmarkBusy()} onClick={() => void changeBenchmarks()}>Clear imported scores</button>
            </Show>
          </details>
          <div role="status" class="ms-benchmark-status">
            {benchmarkBusy() ? "Updating scores…" : props.store.benchmarkStatus()}
            <Show when={benchmarkNotice()}><div>{benchmarkNotice()}</div></Show>
          </div>
          <div class="ms-field-row">
            <label class="ms-field-label">
              <span>AA version</span>
              <select
                class="ms-select"
                aria-label="AA index version"
                disabled={external()}
                value={filters().version ?? ""}
                onChange={(e) => patchFilter({ version: e.currentTarget.value })}
              >
                <option value="">All</option>
                <For each={versionOptions()}>{(v) => <option value={v}>v{v}</option>}</For>
              </select>
            </label>
            <label class="ms-field-label">
              <span>Coverage</span>
              <select
                class="ms-select"
                aria-label={external() ? "Imported benchmark coverage" : "AA coverage"}
                value={filters().matched ?? ""}
                onChange={(e) => patchFilter({ matched: e.currentTarget.value as ExplorerFilters["matched"] })}
              >
                <option value="">All</option>
                <option value="yes">{external() ? "In imported dataset" : "AA matched"}</option>
                <option value="scored">Has score</option>
                <option value="unscored">No score</option>
                <option value="no">{external() ? "Not in imported dataset" : "AA unmatched"}</option>
              </select>
            </label>
          </div>
          <div class="ms-field-row">
            <label class="ms-field-label">
              <span>Min score</span>
              <input
                type="number"
                inputmode="decimal"
                step="any"
                class="ms-input"
                placeholder="Any"
                value={filters().minScore ?? ""}
                onInput={(e) => patchFilter({ minScore: e.currentTarget.value })}
              />
            </label>
            <label class="ms-field-label">
              <span>Min AA tok/s</span>
              <input
                type="number"
                inputmode="decimal"
                min="0"
                step="any"
                class="ms-input"
                placeholder="Any"
                value={filters().minSpeed ?? ""}
                onInput={(e) => patchFilter({ minSpeed: e.currentTarget.value })}
              />
            </label>
          </div>
        </div>

        <details>
          <summary style={{ cursor: "pointer", "font-size": "11.5px", "font-weight": 600, color: "var(--ms-muted)" }}>
            Workload Cost Estimator
          </summary>
          <div style={{ display: "flex", "flex-direction": "column", gap: "8px", "margin-top": "8px" }}>
            <div class="ms-field-row">
              <label class="ms-field-label">
                <span>Input tok</span>
                <input
                  type="number"
                inputmode="decimal"
                  min="0"
                  class="ms-input"
                  value={workload().input ?? 1000}
                  onInput={(e) =>
                    props.store.setWorkload((w) => ({ ...w, input: e.currentTarget.value === "" ? 0 : Number(e.currentTarget.value) }))
                  }
                />
              </label>
              <label class="ms-field-label">
                <span>Output tok</span>
                <input
                  type="number"
                inputmode="decimal"
                  min="0"
                  class="ms-input"
                  value={workload().output ?? 500}
                  onInput={(e) =>
                    props.store.setWorkload((w) => ({ ...w, output: e.currentTarget.value === "" ? 0 : Number(e.currentTarget.value) }))
                  }
                />
              </label>
            </div>
            <label class="ms-field-label">
              <span>Tasks count</span>
              <input
                type="number"
                inputmode="decimal"
                min="1"
                class="ms-input"
                value={workload().tasks ?? 1}
                onInput={(e) =>
                  props.store.setWorkload((w) => ({ ...w, tasks: e.currentTarget.value === "" ? 1 : Number(e.currentTarget.value) }))
                }
              />
            </label>
          </div>
        </details>
      </aside>

      {/* Center Results Table */}
      <div class="ms-results-col">
        <div class="ms-toolbar">
          <button
            type="button"
            class="ms-btn ms-btn-sm"
            aria-pressed={railOpen()}
            onClick={() => setRailOpen((v) => !v)}
          >
            {railOpen() ? "Hide filters" : "Show filters"}
          </button>

          <div class="ms-search-wrap">
            <input
              ref={searchEl}
              type="search"
              enterkeyhint="search"
              class="ms-input"
              aria-label="Search models and providers"
              placeholder="Search model, provider, ID or creator… (/)"
              value={searchInput()}
              onInput={(e) => onSearchInput(e.currentTarget.value)}
            />
            <Show when={filters().query}>
              <button
                type="button"
                class="ms-search-clear"
                aria-label="Clear search"
                onClick={() => patchFilter({ query: "" })}
              >
                ✕
              </button>
            </Show>
          </div>

          <select
            class="ms-select"
            aria-label="Sort models"
            value={filters().sort ?? "name"}
            onChange={(e) => patchFilter({ sort: e.currentTarget.value, sortDirection: undefined })}
          >
            <option value="name">Sort: Name</option>
            <option value="provider">Sort: Provider</option>
            <option value="input">Sort: Input price ↑</option>
            <option value="output">Sort: Output price ↑</option>
            <option value="context">Sort: Context ↓</option>
            <option value="score">Sort: {benchmarkLabel()} ↓</option>
            <option value="speed">Sort: AA Speed ↓</option>
            <option value="latency">Sort: AA Latency ↑</option>
            <option value="taskCost">Sort: Est. task cost ↑</option>
            <option value="costPerPoint">Sort: Cost / Index pt ↑</option>
            <option value="smartScore">Sort: Smart Rank ↓</option>
          </select>

          <button
            type="button"
            class="ms-btn ms-btn-sm"
            aria-pressed={groupedMode()}
            title="Collapse duplicate models across providers into one best-route row"
            onClick={() => patchFilter({ groupByModel: !groupedMode() })}
          >
            {groupedMode() ? "Grouped" : "Group"}
          </button>

          <Show when={(props.store.analysis()?.models?.length ?? 0) > 0 && unmatchedGroups().length > 0}>
            <button
              type="button"
              class="ms-btn ms-btn-sm"
              title="Bulk-pin unmatched models across all providers"
              onClick={() => setUnmatchedOpen(true)}
            >
              Unmatched AA ({unmatchedGroups().length})
            </button>
          </Show>

          <button type="button" class="ms-btn ms-btn-sm" onClick={exportCSV}>
            Export CSV
          </button>
        </div>

        <Show when={filters().paretoOnly && paretoPoints().length > 1}>
          <div class="ms-status-strip" style={{ "flex-direction": "column", "align-items": "stretch", gap: "4px" }}>
            <div style={{ display: "flex", "justify-content": "space-between", "font-size": "11px" }}>
              <strong>✦ Pareto Frontier ({paretoPoints().length} non-dominated models — Cost vs {benchmarkLabel()})</strong>
              <span style={{ color: "var(--ms-muted)" }}>Click a point to inspect</span>
            </div>
            {(() => {
              const pts = paretoPoints();
              const maxCost = Math.max(...pts.map((p) => p.cost), 1e-6);
              const scores = pts.map((p) => p.score);
              const minScore = Math.min(...scores);
              const maxScore = Math.max(...scores, minScore + 1);
              const w = 520;
              const h = 76;
              const pad = 12;
              const coords = pts.map((p) => ({
                ...p,
                x: pad + (Math.log1p(p.cost * 1_000_000) / Math.log1p(maxCost * 1_000_000)) * (w - pad * 2),
                y: h - pad - ((p.score - minScore) / (maxScore - minScore)) * (h - pad * 2),
              }));
              const line = coords.map((c) => `${c.x.toFixed(1)},${c.y.toFixed(1)}`).join(" ");
              return (
                <svg viewBox={`0 0 ${w} ${h}`} style={{ width: "100%", height: "76px", display: "block" }} role="img" aria-label="Pareto frontier chart">
                  <polyline fill="none" stroke="var(--ms-accent, #3b82f6)" stroke-width="1.5" points={line} />
                  <For each={coords}>
                    {(c) => (
                      <circle
                        cx={c.x}
                        cy={c.y}
                        r="4"
                        fill="var(--ms-success-fg, #22c55e)"
                        style={{ cursor: "pointer" }}
                        onClick={() => setSelectedRef(modelRef(c.model))}
                      >
                        <title>{`${c.model.name} (${c.model.providerID}) · Score ${c.score} · Est. ${formatPrice(c.cost, currency())}`}</title>
                      </circle>
                    )}
                  </For>
                </svg>
              );
            })()}
          </div>
        </Show>

        <div class="ms-status-strip" style={{ "flex-wrap": props.store.catalogError() ? "wrap" : "nowrap" }}>
          <span>
            Showing <strong>{displayModels().length.toLocaleString()}</strong>
            {groupedMode() ? ` unique (${models().length.toLocaleString()} routes)` : ""} of{" "}
            {props.store.visibleModels().length.toLocaleString()} models ·{" "}
            {aaMatchedCount().toLocaleString()} AA matched ·{" "}
            {scoredCount().toLocaleString()} with {benchmarkLabel()} score
          </span>
          <Show when={props.store.catalogError()} fallback={<span>{props.store.catalogStatus()}</span>}>
            <span style={{ display: "flex", "align-items": "center", "flex-wrap": "wrap", gap: "8px", "white-space": "normal" }}>
              <strong role="alert" style={{ color: "var(--ms-danger-fg)" }}>{props.store.catalogError()}</strong>
              <button type="button" class="ms-btn ms-btn-sm" disabled={props.store.catalogLoading()}
                onKeyDown={(e) => e.stopPropagation()} onClick={() => void props.store.loadCatalog(false, false, true)}>
                Retry
              </button>
            </span>
          </Show>
          <span role="status" class="ms-sr-only">
            {sortStatusText()}
          </span>
        </div>

        <div
          ref={tableWrapEl}
          class="ms-table-wrap"
          tabindex="0"
          role="region"
          aria-labelledby="ms-models-caption"
          onScroll={onScroll}
        >
          <table class="ms-table ms-model-table" aria-rowcount={displayModels().length}>
            <caption id="ms-models-caption" class="ms-sr-only">
              Models catalog with pricing, context limits, {benchmarkLabel()} scores, and Dubias verification
            </caption>
            <colgroup>
              <col />
              <col class="ms-price-col" />
              <col class="ms-price-col" />
              <col class="ms-context-col" />
              <col class="ms-intelligence-col" />
              <col class="ms-actions-col" />
            </colgroup>
            <thead>
              <tr>
                <th scope="col" aria-sort={ariaSortFor("name")}>
                  <button
                    type="button"
                    class="ms-sort-btn"
                    aria-description="Sortable"
                    onClick={() => toggleSort("name", false)}
                  >
                    <span>Model</span>
                    <svg class="ms-sort-icon" width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">
                      <path fill="currentColor" d="M6 3L2.5 7.5h7L6 3z" />
                    </svg>
                  </button>
                </th>
                <th scope="col" data-num="true" aria-sort={ariaSortFor("input")}>
                  <button
                    type="button"
                    class="ms-sort-btn"
                    aria-description="Sortable"
                    onClick={() => toggleSort("input", false)}
                  >
                    <span>Input</span>
                    <svg class="ms-sort-icon" width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">
                      <path fill="currentColor" d="M6 3L2.5 7.5h7L6 3z" />
                    </svg>
                  </button>
                </th>
                <th scope="col" data-num="true" aria-sort={ariaSortFor("output")}>
                  <button
                    type="button"
                    class="ms-sort-btn"
                    aria-description="Sortable"
                    onClick={() => toggleSort("output", false)}
                  >
                    <span>Output</span>
                    <svg class="ms-sort-icon" width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">
                      <path fill="currentColor" d="M6 3L2.5 7.5h7L6 3z" />
                    </svg>
                  </button>
                </th>
                <th scope="col" data-num="true" aria-sort={ariaSortFor("context")}>
                  <button
                    type="button"
                    class="ms-sort-btn"
                    aria-description="Sortable"
                    onClick={() => toggleSort("context", true)}
                  >
                    <span>Context</span>
                    <svg class="ms-sort-icon" width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">
                      <path fill="currentColor" d="M6 3L2.5 7.5h7L6 3z" />
                    </svg>
                  </button>
                </th>
                <th scope="col" aria-sort={ariaSortFor("score")}>
                  <button
                    type="button"
                    class="ms-sort-btn"
                    aria-description="Sortable"
                    onClick={() => toggleSort("score", true)}
                  >
                    <span class="ms-score-heading" title={benchmarkLabel()}>{benchmark() === DEFAULT_BENCHMARK ? "Intelligence" : benchmarkLabel()}</span>
                    <svg class="ms-sort-icon" width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">
                      <path fill="currentColor" d="M6 3L2.5 7.5h7L6 3z" />
                    </svg>
                  </button>
                </th>
                <th scope="col" style={{ "text-align": "right" }}>
                  Actions
                </th>
              </tr>
            </thead>
            <tbody>
              <Show
                when={displayModels().length > 0}
                fallback={
                  <tr>
                    <td colSpan={6} style={{ padding: "36px 16px", "text-align": "center", color: "var(--ms-muted)" }}>
                      {props.store.catalogLoading() ? "Loading models…" : props.store.catalogError() ? null : "No models match the active filters."}
                    </td>
                  </tr>
                }
              >
                <Show when={visibleSlice().topPad > 0}>
                  <tr aria-hidden="true" style={{ height: `${visibleSlice().topPad}px` }}>
                    <td colSpan={6} style={{ padding: 0, border: "none" }} />
                  </tr>
                </Show>

                <For each={visibleSlice().items}>
                  {(model, localIdx) => {
                    const rowRef = modelRef(model);
                    const rowIndex = () => visibleSlice().start + localIdx();
                    const isSelected = () => selectedRef() === rowRef;
                    const isActive = () =>
                      activeComposerModel()?.providerID === model.providerID &&
                      activeComposerModel()?.modelID === model.id;
                    const isFav = () => props.store.favorites().includes(rowRef);
                    const isCmp = () => props.store.compared().includes(rowRef);
                    const verification = () => props.store.verifications[rowRef];
                    const checkProg = () => props.store.activeChecks[rowRef];
                    const caps = capabilities(model);
                    const score = () => metrics(model, undefined, benchmark()).score;
                    const result = () => props.store.quickTestResults[rowRef];
                    const group = () => (groupedMode() ? groupByRepRef().get(rowRef) : undefined);
                    const isExpanded = () => Boolean(group() && expandedGroupKey() === group()!.key);
                    const initials = model.provider
                      .split(/\s+/)
                      .filter(Boolean)
                      .slice(0, 2)
                      .map((w) => w[0])
                      .join("")
                      .toUpperCase() || "?";

                    return (
                      <>
                      <tr
                        class="ms-row"
                        aria-rowindex={rowIndex() + 1}
                        data-selected={isSelected()}
                        data-active-model={isActive()}
                        onClick={() => {
                          setFocusedIndex(rowIndex());
                          setSelectedRef(rowRef);
                        }}
                      >
                        <td>
                          <div class="ms-model-cell">
                            <span class="ms-avatar" aria-hidden="true">
                              {initials}
                            </span>
                            <div class="ms-model-meta">
                              <div class="ms-model-line1">
                                <span class="ms-model-name" title={`${model.name} · ${model.provider}`}>
                                  {model.name}
                                </span>
                                <Show when={isConfirmedFreeModel(model)}>
                                  <span class="ms-badge ms-badge-success">Free</span>
                                </Show>
                                <Show when={model.isParetoOptimal}>
                                  <span class="ms-badge ms-badge-info" title="Pareto-optimal price vs benchmark score">✦</span>
                                </Show>
                                <Show when={(group()?.routes.length ?? 0) > 1}>
                                  <button
                                    type="button"
                                    class="ms-badge ms-badge-info"
                                    style={{ border: "none", cursor: "pointer" }}
                                    title={`Show all ${group()!.routes.length} provider routes`}
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      setExpandedGroupKey((cur) => (cur === group()!.key ? null : group()!.key));
                                    }}
                                  >
                                    +{group()!.routes.length - 1} routes
                                  </button>
                                </Show>
                                <ErrorBoundary fallback={<span class="ms-badge" title="Verification unavailable">—</span>}>
                                  <VerificationBadge record={verification()} progress={checkProg()} compact />
                                </ErrorBoundary>
                              </div>
                              <div class="ms-model-line2">
                                <Show when={model.missingFromProvider || hiddenRefs().has(rowRef)}>
                                  <span class="ms-hidden-model">{model.missingFromProvider ? "No longer listed" : "Hidden"}</span>
                                </Show>
                                <span class="ms-model-slug" title={`${model.providerID}/${model.id}`}>
                                  {model.providerID}/{model.id}
                                </span>
                                <span class="ms-cap-dots">
                                  <Show when={caps.tools}>
                                    <span class="ms-cap-tag">Tools</span>
                                  </Show>
                                  <Show when={caps.image}>
                                    <span class="ms-cap-tag">Vision</span>
                                  </Show>
                                  <Show when={caps.reasoning}>
                                    <span class="ms-cap-tag">Reason</span>
                                  </Show>
                                </span>
                              </div>
                            </div>
                          </div>
                        </td>
                        <td data-num="true">{formatPrice(model.price.input, model.price.currency)}</td>
                        <td data-num="true">{formatPrice(model.price.output, model.price.currency)}</td>
                        <td data-num="true" title={model.limit.context != null ? `${formatCount(model.limit.context)} tokens` : undefined}>
                          {formatCompactContext(model.limit.context)}
                        </td>
                        <td>
                          <Show
                            when={score() != null || (!external() && model.analysis)}
                            fallback={<span style={{ color: "var(--ms-faint)" }}>—</span>}
                          >
                            <div class="ms-score-line">
                              <Show when={filters().taskPreset && model.smartScore != null}>
                                <span class="ms-badge ms-badge-info" title={`Smart Rank (${filters().taskPreset}): ${model.smartScore}/100`}>
                                  ⚡{model.smartScore}
                                </span>
                              </Show>
                              <Show when={model.ratingTier}>
                                <span
                                  class={`ms-badge ${model.ratingTier === "S" || model.ratingTier === "A" ? "ms-badge-success" : "ms-badge-info"}`}
                                  title={model.rank != null ? `Rank #${model.rank}/${model.rankTotal}${model.percentile != null ? ` (P${model.percentile})` : ""}` : undefined}
                                >
                                  {model.ratingTier}
                                </span>
                              </Show>
                              <span style={{ "font-weight": 600 }}>
                                {formatCount(score())}
                              </span>
                            </div>
                            <div class="ms-score-line">
                              <Show when={model.rank != null}>
                                <span style={{ "font-size": "10.5px", color: "var(--ms-faint)" }}>
                                  #{model.rank}
                                </span>
                              </Show>
                              <Show when={!external() && model.analysis?.speed != null}>
                                <span style={{ "font-size": "11px", color: "var(--ms-muted)" }}>
                                  {formatCount(model.analysis!.speed)} t/s
                                </span>
                              </Show>
                            </div>
                          </Show>
                        </td>
                        <td style={{ "text-align": "right" }} onClick={(e) => e.stopPropagation()}>
                          <div class="ms-row-actions">
                            <Show when={quickTestAvailable() && !model.missingFromProvider}>
                              <button
                                type="button"
                                class="ms-btn ms-btn-ghost ms-btn-sm"
                                aria-label={`Quick test ${model.name}`}
                                title="Ask this model for a short reply. Provider usage may apply."
                                disabled={result()?.status === "running"}
                                onClick={() => void props.store.runQuickTest(model)}
                              >
                                {result()?.status === "running" ? "…" : "Test"}
                              </button>
                            </Show>
                            <span role="status" class="ms-test-status">
                              <Show when={result()}>{(r) => <QuickTestResult result={r()} />}</Show>
                            </span>
                            <button
                              type="button"
                              class="ms-btn ms-btn-ghost ms-btn-sm"
                              title={isFav() ? "Remove favorite" : "Favorite model"}
                              aria-label={isFav() ? `Unfavorite ${model.name}` : `Favorite ${model.name}`}
                              aria-pressed={isFav()}
                              onClick={() => props.store.toggleFavorite(rowRef)}
                            >
                              {isFav() ? "★" : "☆"}
                            </button>
                            <button
                              type="button"
                              class="ms-btn ms-btn-ghost ms-btn-sm"
                              title={isCmp() ? "Remove from comparison" : "Add to comparison"}
                              aria-label={isCmp() ? `Remove ${model.name} from compare` : `Compare ${model.name}`}
                              aria-pressed={isCmp()}
                              onClick={() => {
                                const res = props.store.toggleCompare(rowRef);
                                if (!res.ok) {
                                  props.ctx.toast.show({ variant: "error", title: "Compare full", description: res.reason });
                                }
                              }}
                            >
                              {isCmp() ? "✓" : "⇄"}
                            </button>
                            <button
                              type="button"
                              class="ms-btn ms-btn-sm ms-btn-primary"
                              disabled={Boolean(model.missingFromProvider) || applyingRef() !== null}
                              aria-label={applyingRef() === rowRef ? "Applying…" : undefined}
                              onClick={() => void useRowModel(model)}
                            >
                              {applyingRef() === rowRef ? "…" : "Use"}
                            </button>
                          </div>
                        </td>
                      </tr>
                      <Show when={isExpanded() && group()}>
                        <tr style={{ background: "var(--ms-bg-layer)" }}>
                          <td colSpan={6} style={{ padding: "8px 14px" }}>
                            <div style={{ display: "flex", "flex-direction": "column", gap: "4px" }}>
                              <div style={{ "font-size": "11px", "font-weight": 600, color: "var(--ms-muted)" }}>
                                All routes for {model.name} ({group()!.routes.length})
                              </div>
                              <For each={group()!.routes}>
                                {(route) => (
                                  <div style={{ display: "flex", "align-items": "center", "justify-content": "space-between", gap: "8px", "font-size": "11.5px", padding: "3px 6px", "border-radius": "4px", border: "1px solid var(--ms-border)" }}>
                                    <span style={{ "font-family": "var(--ms-font-mono)" }}>
                                      <strong>{route.providerID}</strong>/{route.id}{route.missingFromProvider ? " · No longer listed" : hiddenRefs().has(modelRef(route)) ? " · Hidden" : ""}
                                    </span>
                                    <span style={{ color: "var(--ms-muted)" }}>
                                      In {formatPrice(route.price.input, route.price.currency)} · Out {formatPrice(route.price.output, route.price.currency)}
                                    </span>
                                    <div style={{ display: "flex", gap: "4px" }}>
                                      <button type="button" class="ms-btn ms-btn-ghost ms-btn-sm" onClick={() => setSelectedRef(modelRef(route))}>
                                        Inspect
                                      </button>
                                      <button
                                        type="button"
                                        class="ms-btn ms-btn-primary ms-btn-sm"
                                        disabled={Boolean(route.missingFromProvider) || applyingRef() !== null}
                                        onClick={() => void useRowModel(route)}
                                      >
                                        {applyingRef() === modelRef(route) ? "Applying…" : "Use"}
                                      </button>
                                    </div>
                                  </div>
                                )}
                              </For>
                            </div>
                          </td>
                        </tr>
                      </Show>
                      </>
                    );
                  }}
                </For>

                <Show when={visibleSlice().bottomPad > 0}>
                  <tr aria-hidden="true" style={{ height: `${visibleSlice().bottomPad}px` }}>
                    <td colSpan={6} style={{ padding: 0, border: "none" }} />
                  </tr>
                </Show>
              </Show>
            </tbody>
          </table>
        </div>

        {/* Sticky Compare Tray */}
        <Show when={comparedModels().length > 0}>
          <div class="ms-compare-tray">
            <div class="ms-compare-chips">
              <span style={{ "font-size": "12px", "font-weight": 600 }}>
                Compare ({comparedModels().length}/4):
              </span>
              <For each={comparedModels()}>
                {(m) => (
                  <span class="ms-badge">
                    {m.name}
                    <button
                      type="button"
                      class="ms-compare-remove"
                      style={{ border: "none", background: "transparent", color: "inherit", cursor: "pointer", padding: "0 2px" }}
                      aria-label={`Remove ${m.name}`}
                      onClick={() => props.store.toggleCompare(modelRef(m))}
                    >
                      ✕
                    </button>
                  </span>
                )}
              </For>
            </div>
            <div style={{ display: "flex", gap: "8px" }}>
              <button type="button" class="ms-btn ms-btn-sm" onClick={() => props.store.clearCompare()}>
                Clear
              </button>
              <button type="button" class="ms-btn ms-btn-sm ms-btn-primary" onClick={() => setCompareOpen(true)}>
                Compare ({comparedModels().length})
              </button>
            </div>
          </div>
        </Show>
      </div>

      {/* Right Slide-over Model Inspector */}
      <Show when={selectedModel()}>
        {(model) => (
          <StudioBoundary area="Inspector" copy={(text) => props.ctx.system.copy(text)} onClose={() => setSelectedRef(null)}>
            <ModelInspector
              ctx={props.ctx}
              session={props.session}
              screen={props.screen}
              store={props.store}
              model={model()}
              onClose={() => setSelectedRef(null)}
              onUsed={props.onUsed}
              onBeforeSelect={props.onBeforeSelect}
              onSelectFailed={props.onSelectFailed}
            />
          </StudioBoundary>
        )}
      </Show>

      {/* Compare Modal Overlay */}
      <Show when={compareOpen()}>
        <StudioBoundary area="Model comparison" copy={(text) => props.ctx.system.copy(text)} onClose={() => setCompareOpen(false)}>
          <CompareModal
            session={props.session}
            store={props.store}
            models={comparedModels()}
            onClose={() => setCompareOpen(false)}
          />
        </StudioBoundary>
      </Show>

      {/* Bulk AA Unmatched Queue Modal */}
      <Show when={unmatchedOpen()}>
        <div class="ms-submodal-backdrop" onClick={(e) => e.target === e.currentTarget && setUnmatchedOpen(false)}>
          <div class="ms-submodal" role="region" aria-label="Unmatched AA Queue" style={{ "max-width": "720px" }}>
            <div class="ms-header">
              <div style={{ "font-weight": 600 }}>Unmatched AA Queue ({unmatchedGroups().length} model groups)</div>
              <button type="button" class="ms-btn ms-btn-sm ms-btn-primary" onClick={() => setUnmatchedOpen(false)}>
                Done
              </button>
            </div>
            <div style={{ padding: "12px", display: "flex", "flex-direction": "column", gap: "8px", "max-height": "70vh", overflow: "auto" }}>
              <input
                type="search"
                class="ms-input"
                placeholder="Filter unmatched model IDs…"
                value={unmatchedQuery()}
                onInput={(e) => setUnmatchedQuery(e.currentTarget.value)}
              />
              <For each={filteredUnmatchedGroups()}>
                {(g) => {
                  const isOpen = () => unmatchedTargetKey() === g.key;
                  return (
                    <div class="ms-card" style={{ padding: "8px 10px" }}>
                      <div style={{ display: "flex", "align-items": "center", "justify-content": "space-between", gap: "8px" }}>
                        <div>
                          <strong style={{ "font-family": "var(--ms-font-mono)", "font-size": "12px" }}>{g.displayId}</strong>
                          <span class="ms-badge ms-badge-info" style={{ "margin-left": "6px" }}>
                            {g.models.length} route{g.models.length === 1 ? "" : "s"} · {g.providerCount} provider{g.providerCount === 1 ? "" : "s"}
                          </span>
                        </div>
                        <button
                          type="button"
                          class="ms-btn ms-btn-sm"
                          onClick={() => {
                            if (isOpen()) setUnmatchedTargetKey(null);
                            else {
                              setUnmatchedTargetKey(g.key);
                              setUnmatchedAaQuery(g.displayId.split(/[-_]/).slice(0, 2).join(" "));
                              setUnmatchedAaId("");
                            }
                          }}
                        >
                          {isOpen() ? "Cancel" : "Pin AA…"}
                        </button>
                      </div>
                      <Show when={isOpen()}>
                        <div style={{ display: "flex", "flex-direction": "column", gap: "6px", "margin-top": "8px" }}>
                          <input
                            type="search"
                            class="ms-input"
                            placeholder="Search Artificial Analysis model…"
                            value={unmatchedAaQuery()}
                            onInput={(e) => setUnmatchedAaQuery(e.currentTarget.value)}
                          />
                          <select
                            class="ms-select"
                            value={unmatchedAaId()}
                            onChange={(e) => setUnmatchedAaId(e.currentTarget.value)}
                          >
                            <option value="">Select AA benchmark entry…</option>
                            <For each={aaPickOptions()}>
                              {(opt) => <option value={opt.id}>{opt.name} ({opt.slug})</option>}
                            </For>
                          </select>
                          <div style={{ display: "flex", "justify-content": "flex-end" }}>
                            <button
                              type="button"
                              class="ms-btn ms-btn-sm ms-btn-primary"
                              disabled={unmatchedSaving() || !unmatchedAaId()}
                              onClick={() => void handleBulkPinAA(g)}
                            >
                              {unmatchedSaving() ? "Pinning…" : `Pin for all ${Math.min(g.models.length, 100)} route(s)`}
                            </button>
                          </div>
                        </div>
                      </Show>
                    </div>
                  );
                }}
              </For>
            </div>
          </div>
        </div>
      </Show>
    </div>
  );
}
