import { getRuntimeBridge, h, setRuntimeBridge, useCallback, useEffect, useMemo, useRef, useState } from "../sdk-bridge.ts";
export { setRuntimeBridge };
import { CommandCenterClient, type FetchJSONFn } from "../api/client.ts";
import { formatRelativeTime } from "../lib/format.ts";
import { buildEmptyCost, computeBudgetState, computeTokenBreakdown } from "../lib/telemetry-math.ts";
import {
  CORE_STUDIO_PROFILES,
  type ApprovalGateItem,
  type CommandCenterSnapshot,
  type CommandCenterTab,
  type KanbanTaskItem,
  type TelemetryWindow,
  type ThemeMode,
  type WorkerLogLine,
} from "../types.ts";
import { Icon } from "./icons.ts";
import { RosterView } from "./RosterView.ts";
import { BoardView } from "./BoardView.ts";
import { TelemetryView } from "./TelemetryView.ts";
import { OperatorView } from "./OperatorView.ts";
import { SkeletonGrid, StatusPill } from "./ui.ts";

const THEME_STORAGE_KEY = "scc:theme-mode:v1";
const BUDGET_STORAGE_KEY = "scc:budget-limits:v1";
const POLL_INTERVAL_MS = 10_000;

function readStoredTheme(): ThemeMode {
  try {
    const v = typeof localStorage !== "undefined" ? localStorage.getItem(THEME_STORAGE_KEY) : null;
    if (v === "dark" || v === "light" || v === "auto") return v;
  } catch {
    // ignore storage errors
  }
  return "auto";
}

function readStoredBudget(): { softLimitUsd: number; hardLimitUsd: number } {
  try {
    const raw = typeof localStorage !== "undefined" ? localStorage.getItem(BUDGET_STORAGE_KEY) : null;
    if (raw) {
      const parsed = JSON.parse(raw);
      if (typeof parsed?.softLimitUsd === "number" && typeof parsed?.hardLimitUsd === "number") {
        return { softLimitUsd: parsed.softLimitUsd, hardLimitUsd: parsed.hardLimitUsd };
      }
    }
  } catch {
    // ignore storage errors
  }
  return { softLimitUsd: 25, hardLimitUsd: 75 };
}

export function createInitialSnapshot(window: TelemetryWindow): CommandCenterSnapshot {
  const budgetLimits = readStoredBudget();
  return {
    loading: true,
    refreshing: false,
    streamState: "polling",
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
      isCoreStudio: true,
    })),
    activities: [],
    commits: [],
    tasks: [],
    testChecks: [],
    serviceHealth: [],
    telemetry: {
      available: false,
      source: "empty",
      window,
      tokens: computeTokenBreakdown({}),
      cost: buildEmptyCost(window),
      budget: computeBudgetState(0, budgetLimits.softLimitUsd, budgetLimits.hardLimitUsd, [], window),
      performance: {
        ttftMs: null,
        p50LatencyMs: null,
        p95LatencyMs: null,
        tokensPerSecond: null,
        errorCount: 0,
        errorRate: 0,
        rateLimit429Count: 0,
        totalRequests: 0,
      },
      attribution: { model: [], provider: [], session: [], role: [], task: [], window: [] },
      updatedAt: null,
    },
    approvals: [],
    warnings: [],
  };
}

export function CommandCenterApp(props?: {
  initialTab?: CommandCenterTab;
  initialSnapshot?: CommandCenterSnapshot;
  fetchJSON?: FetchJSONFn;
  disablePolling?: boolean;
}) {
  const [activeTab, setActiveTab] = useState<CommandCenterTab>(props?.initialTab ?? "roster");
  const [theme, setTheme] = useState<ThemeMode>(readStoredTheme);
  const [telemetryWindow, setTelemetryWindow] = useState<TelemetryWindow>("24h");
  const [boardSlug, setBoardSlug] = useState("hermes-model-studio");
  const [budgetLimits, setBudgetLimits] = useState(readStoredBudget);
  const [paused, setPaused] = useState(Boolean(props?.disablePolling));
  const [snapshot, setSnapshot] = useState<CommandCenterSnapshot>(() =>
    props?.initialSnapshot ?? createInitialSnapshot("24h"),
  );
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null);
  const [selectedLogTaskId, setSelectedLogTaskId] = useState<string | null>(null);
  const [logs, setLogs] = useState<WorkerLogLine[]>([]);
  const [logsLoading, setLogsLoading] = useState(false);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [toast, setToast] = useState<{ message: string; kind: "success" | "error" | "info" } | null>(null);
  const toastTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const client = useMemo(() => {
    const fetcher = props?.fetchJSON ?? getRuntimeBridge().fetchJSON;
    return new CommandCenterClient(fetcher);
  }, [props?.fetchJSON]);

  const showToast = useCallback((message: string, kind: "success" | "error" | "info" = "info") => {
    setToast({ message, kind });
    getRuntimeBridge().notify(message, kind);
    if (toastTimer.current) clearTimeout(toastTimer.current);
    toastTimer.current = setTimeout(() => setToast(null), 4000);
  }, []);

  const refresh = useCallback(
    async (isManual = false) => {
      setSnapshot((prev) => ({ ...prev, refreshing: true }));
      try {
        const data = await client.loadSnapshot({
          window: telemetryWindow,
          boardSlug,
          localBudgetLimits: budgetLimits,
        });
        setSnapshot((prev) => ({
          ...data,
          loading: false,
          refreshing: false,
          streamState: paused
            ? "paused"
            : prev.streamState === "sse"
              ? "sse"
              : data.warnings.length > 0 && data.tasks.length === 0
                ? "degraded"
                : "polling",
        }));
        if (isManual) showToast("Studio telemetry and board refreshed", "success");
      } catch (err) {
        setSnapshot((prev) => ({ ...prev, loading: false, refreshing: false, streamState: "degraded" }));
        if (isManual) {
          showToast(`Refresh failed: ${err instanceof Error ? err.message : String(err)}`, "error");
        }
      }
    },
    [client, telemetryWindow, boardSlug, budgetLimits, paused, showToast],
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

  /* Initial fetch + polling + optional SSE live push */
  useEffect(() => {
    if (props?.initialSnapshot && props?.disablePolling) return;
    void refresh(false);
  }, [refresh, props?.initialSnapshot, props?.disablePolling]);

  useEffect(() => {
    if (paused || props?.disablePolling) return;
    const timer = setInterval(() => void refresh(false), POLL_INTERVAL_MS);
    let es: EventSource | null = null;
    if (typeof EventSource !== "undefined") {
      try {
        es = new EventSource(`/api/plugins/studio-telemetry/stream?window=${encodeURIComponent(telemetryWindow)}`);
        es.onopen = () => setSnapshot((prev) => ({ ...prev, streamState: "sse" }));
        es.onmessage = () => void refresh(false);
        es.addEventListener("telemetry.snapshot", () => void refresh(false));
        es.onerror = () => {
          es?.close();
          es = null;
          setSnapshot((prev) => (prev.streamState === "sse" ? { ...prev, streamState: "polling" } : prev));
        };
      } catch {
        // Graceful fallback to interval polling
      }
    }
    return () => {
      clearInterval(timer);
      es?.close();
    };
  }, [paused, props?.disablePolling, refresh]);

  useEffect(() => {
    if (activeTab === "operator") {
      void loadLogs();
    }
  }, [activeTab, loadLogs]);

  const handleThemeChange = (next: ThemeMode) => {
    setTheme(next);
    try {
      if (typeof localStorage !== "undefined") localStorage.setItem(THEME_STORAGE_KEY, next);
    } catch {
      // ignore
    }
  };

  const runAction = async (name: string, fn: () => Promise<void>, successMessage: string) => {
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

  const handleReprioritize = (task: KanbanTaskItem, nextPriority: number) =>
    runAction("reprioritize", () => client.updateTask(task.id, { priority: nextPriority }, boardSlug), `Priority for ${task.id} set to P${nextPriority}`);

  const handleUnblock = (task: KanbanTaskItem, note: string) =>
    runAction(
      "unblock",
      async () => {
        if (note.trim()) await client.addTaskComment(task.id, note.trim(), boardSlug);
        await client.updateTask(task.id, { status: "ready" }, boardSlug);
      },
      `Unblocked ${task.id} → ready`,
    );

  const handlePauseOrReclaim = (task: KanbanTaskItem, mode: "pause" | "reclaim") =>
    runAction(
      mode,
      () => (mode === "reclaim" ? client.reclaimTask(task.id, boardSlug) : client.updateTask(task.id, { status: "todo" }, boardSlug)),
      mode === "reclaim" ? `Reclaimed ${task.id}` : `Paused ${task.id} → todo`,
    );

  const handleSaveBudget = async (softLimitUsd: number, hardLimitUsd: number) => {
    setBudgetLimits({ softLimitUsd, hardLimitUsd });
    try {
      if (typeof localStorage !== "undefined") {
        localStorage.setItem(BUDGET_STORAGE_KEY, JSON.stringify({ softLimitUsd, hardLimitUsd }));
      }
    } catch {
      // ignore
    }
    const persistedRemote = await client.updateBudgetLimits(softLimitUsd, hardLimitUsd);
    showToast(
      persistedRemote
        ? `Budget limits saved ($${softLimitUsd} soft / $${hardLimitUsd} hard)`
        : `Budget limits saved locally ($${softLimitUsd} soft / $${hardLimitUsd} hard)`,
      "success",
    );
    await refresh(false);
  };

  const handleDecideApproval = async (item: ApprovalGateItem, decision: "approve" | "reject", note: string) => {
    setBusyAction(`approval:${item.id}`);
    try {
      const remoteOk = await client.decideApproval(item.id, decision, note);
      setSnapshot((prev) => ({
        ...prev,
        approvals: prev.approvals.map((a) =>
          a.id === item.id ? { ...a, status: decision === "approve" ? "approved" : "rejected" } : a,
        ),
      }));
      showToast(
        `${decision === "approve" ? "Approved" : "Rejected"} ${item.target}${remoteOk ? "" : " (local state updated)"}`,
        "success",
      );
    } finally {
      setBusyAction(null);
    }
  };

  const handleSafeAction = async (action: "dispatch" | "rescan" | "probeBridge" | "refreshCatalog" | "exportSnapshot") => {
    if (action === "exportSnapshot") {
      if (typeof document !== "undefined" && typeof Blob !== "undefined" && typeof URL !== "undefined") {
        const redacted = {
          exportedAt: new Date().toISOString(),
          boardSlug: snapshot.boardSlug,
          rosterCount: snapshot.roster.length,
          taskCount: snapshot.tasks.length,
          serviceHealth: snapshot.serviceHealth,
          telemetry: {
            window: snapshot.telemetry.window,
            source: snapshot.telemetry.source,
            tokens: snapshot.telemetry.tokens,
            cost: snapshot.telemetry.cost,
            performance: snapshot.telemetry.performance,
          },
          pendingApprovals: snapshot.approvals.filter((a) => a.status === "pending").length,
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
      await runAction("dispatch", async () => { await client.triggerDispatch(boardSlug); }, "Triggered Kanban dispatcher tick");
    } else if (action === "rescan") {
      await runAction("rescan", async () => { await client.rescanPlugins(); }, "Rescanned dashboard plugins");
    } else if (action === "probeBridge") {
      await runAction("probeBridge", async () => { await client.probeBridgeHealth(); }, "Oracle / Loopback bridge health probed");
    } else if (action === "refreshCatalog") {
      await runAction("refreshCatalog", async () => { await client.refreshModelCatalog(); }, "Model Studio catalog refreshed");
    }
  };

  const handleTerminateRun = (task: KanbanTaskItem) =>
    runAction(
      "terminate",
      async () => {
        if (task.currentRunId != null) await client.terminateRun(task.currentRunId, boardSlug);
      },
      `Terminated run #${task.currentRunId} for ${task.id}`,
    );

  const pendingApprovalCount = snapshot.approvals.filter((a) => a.status === "pending").length;
  const activeWorkersCount = snapshot.roster.filter((p) => p.status === "active").length;
  const openTasksCount = snapshot.tasks.filter((t) => t.status !== "done").length;

  const streamLabel =
    paused
      ? "Paused"
      : snapshot.streamState === "sse"
        ? "SSE Live"
        : snapshot.streamState === "degraded"
          ? "Degraded"
          : "Live 10s";

  return h(
    "div",
    {
      className: "scc-root",
      "data-scc-theme": theme,
      "data-active-tab": activeTab,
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
            `Real-time specialist roster, Kanban & Oracle bridge health, cost telemetry, and operator gates`,
          ),
        ),
      ),
      h(
        "div",
        { className: "scc-header-controls" },
        pendingApprovalCount > 0
          ? h(
              "button",
              {
                type: "button",
                className: "scc-btn scc-btn-warn",
                onClick: () => setActiveTab("operator"),
              },
              h(Icon, { name: "shield", size: 14 }),
              `${pendingApprovalCount} Pending Approval${pendingApprovalCount === 1 ? "" : "s"}`,
            )
          : null,
        h(
          "span",
          { className: "scc-live-badge", title: snapshot.lastUpdatedAt ? `Updated ${formatRelativeTime(snapshot.lastUpdatedAt)}` : "Connecting" },
          h("span", { className: "scc-pulse-dot", "data-state": paused ? "paused" : snapshot.streamState }),
          h("span", null, streamLabel),
          snapshot.lastUpdatedAt
            ? h("span", { className: "scc-faint" }, `· ${formatRelativeTime(snapshot.lastUpdatedAt)}`)
            : null,
        ),
        h(
          "div",
          { className: "scc-segmented", role: "group", "aria-label": "Theme mode" },
          ...(["auto", "dark", "light"] as const).map((mode) =>
            h(
              "button",
              {
                key: mode,
                type: "button",
                "aria-pressed": theme === mode,
                onClick: () => handleThemeChange(mode),
              },
              mode[0].toUpperCase() + mode.slice(1),
            ),
          ),
        ),
        h(
          "button",
          {
            type: "button",
            className: "scc-btn",
            onClick: () => setPaused((v) => !v),
          },
          h(Icon, { name: paused ? "play" : "pause", size: 13 }),
          paused ? "Resume" : "Pause",
        ),
        h(
          "button",
          {
            type: "button",
            className: "scc-btn scc-btn-primary",
            disabled: snapshot.refreshing,
            onClick: () => void refresh(true),
          },
          h(Icon, { name: "refresh", size: 13 }),
          snapshot.refreshing ? "Syncing…" : "Refresh",
        ),
      ),
    ),

    /* 4-View Navigation Bar */
    h(
      "nav",
      { className: "scc-nav", "aria-label": "Command Center Views" },
      h(
        "div",
        { className: "scc-tabs", role: "tablist" },
        ...[
          { id: "roster" as const, label: "Live Studio Roster", icon: "users" as const, count: activeWorkersCount, alert: false },
          { id: "board" as const, label: "Work & Roadmap Board", icon: "board" as const, count: openTasksCount, alert: false },
          { id: "telemetry" as const, label: "Cost & Telemetry", icon: "telemetry" as const, count: snapshot.telemetry.budget.severity === "ok" ? null : snapshot.telemetry.budget.alerts.length, alert: snapshot.telemetry.budget.severity !== "ok" },
          { id: "operator" as const, label: "Operator Action Center", icon: "shield" as const, count: pendingApprovalCount, alert: pendingApprovalCount > 0 },
        ].map((tab) =>
          h(
            "button",
            {
              key: tab.id,
              type: "button",
              role: "tab",
              className: "scc-tab",
              "aria-selected": activeTab === tab.id ? "true" : "false",
              onClick: () => setActiveTab(tab.id),
            },
            h(Icon, { name: tab.icon, size: 14 }),
            h("span", null, tab.label),
            tab.count != null
              ? h("span", { className: "scc-tab-count", "data-alert": tab.alert ? "true" : "false" }, String(tab.count))
              : null,
          ),
        ),
      ),
      snapshot.warnings.length > 0
        ? h(StatusPill, { label: snapshot.warnings[0], tone: "warn" })
        : null,
    ),

    /* Main Active View */
    snapshot.loading
      ? h(SkeletonGrid, { count: 4 })
      : activeTab === "roster"
        ? h(RosterView, {
            roster: snapshot.roster,
            activities: snapshot.activities,
            commits: snapshot.commits,
            onInspectTask: (taskId: string) => {
              setSelectedTaskId(taskId);
              setActiveTab("board");
            },
            onInspectLogs: (taskId: string) => {
              setSelectedLogTaskId(taskId);
              setActiveTab("operator");
            },
          })
        : activeTab === "board"
          ? h(BoardView, {
              boardSlug: snapshot.boardSlug,
              availableBoards: snapshot.availableBoards,
              tasks: snapshot.tasks,
              testChecks: snapshot.testChecks,
              serviceHealth: snapshot.serviceHealth,
              selectedTaskId,
              busyAction,
              onSelectBoard: (slug: string) => setBoardSlug(slug),
              onSelectTask: (id: string | null) => setSelectedTaskId(id),
              onReprioritize: handleReprioritize,
              onUnblock: handleUnblock,
              onPauseOrReclaim: handlePauseOrReclaim,
              onInspectLogs: (taskId: string) => {
                setSelectedLogTaskId(taskId);
                setActiveTab("operator");
              },
              onProbeBridge: () => handleSafeAction("probeBridge"),
            })
          : activeTab === "telemetry"
            ? h(TelemetryView, {
                telemetry: snapshot.telemetry,
                window: telemetryWindow,
                loading: snapshot.refreshing,
                onWindowChange: (next: TelemetryWindow) => setTelemetryWindow(next),
                onSaveBudget: handleSaveBudget,
              })
            : h(OperatorView, {
                approvals: snapshot.approvals,
                tasks: snapshot.tasks,
                selectedLogTaskId,
                logs,
                logsLoading,
                busyAction,
                onSelectLogTask: (taskId: string | null) => setSelectedLogTaskId(taskId),
                onRefreshLogs: loadLogs,
                onDecideApproval: handleDecideApproval,
                onSafeAction: handleSafeAction,
                onTerminateRun: handleTerminateRun,
              }),

    toast
      ? h(
          "div",
          { className: "scc-toast", "data-kind": toast.kind, role: "status" },
          toast.message,
        )
      : null,
  );
}
