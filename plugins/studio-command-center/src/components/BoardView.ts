import { h, useMemo, useState } from "../sdk-bridge.ts";
import type { HealthLevel, KanbanTaskItem, ServiceHealthItem, TaskStatus, TestBuildCheck } from "../types.ts";
import { formatLatencyMs, formatRelativeTime } from "../lib/format.ts";
import { Icon } from "./icons.ts";
import { EmptyState, SectionCard, StatusPill, type Tone } from "./ui.ts";

const COLUMNS: ReadonlyArray<{ status: TaskStatus; label: string; tone: Tone }> = [
  { status: "todo", label: "Todo / Triage", tone: "neutral" },
  { status: "ready", label: "Ready", tone: "info" },
  { status: "running", label: "Running", tone: "ok" },
  { status: "review", label: "Review", tone: "purple" },
  { status: "blocked", label: "Blocked", tone: "danger" },
  { status: "done", label: "Done", tone: "ok" },
];

function healthTone(level: HealthLevel): Tone {
  if (level === "healthy") return "ok";
  if (level === "degraded") return "warn";
  if (level === "down") return "danger";
  return "neutral";
}

export function BoardView(props: {
  boardSlug: string;
  availableBoards: readonly string[];
  tasks: readonly KanbanTaskItem[];
  testChecks: readonly TestBuildCheck[];
  serviceHealth: readonly ServiceHealthItem[];
  selectedTaskId: string | null;
  initialStatuses?: readonly TaskStatus[];
  busyAction: string | null;
  onSelectBoard: (slug: string) => void;
  onSelectTask: (taskId: string | null) => void;
  onReprioritize: (task: KanbanTaskItem, nextPriority: number) => Promise<void>;
  onUnblock: (task: KanbanTaskItem, note: string) => Promise<void>;
  onPauseOrReclaim: (task: KanbanTaskItem, mode: "pause" | "reclaim") => Promise<void>;
  onInspectLogs: (taskId: string) => void;
  onProbeBridge: () => Promise<void>;
}) {
  const [assigneeFilter, setAssigneeFilter] = useState("all");
  const [selectedStatuses, setSelectedStatuses] = useState<TaskStatus[]>(props.initialStatuses ? [...props.initialStatuses] : []);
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
      return (
        t.id.toLowerCase().includes(q) ||
        t.title.toLowerCase().includes(q) ||
        t.assignee.toLowerCase().includes(q) ||
        (t.blockedReason ?? "").toLowerCase().includes(q)
      );
    });
  }, [props.tasks, assigneeFilter, search]);

  const statusCounts = useMemo(() => {
    const counts: Record<string, number> = {};
    for (const col of COLUMNS) counts[col.status] = 0;
    for (const task of baseFilteredTasks) {
      const bucket = task.status === "triage" ? "todo" : task.status;
      counts[bucket] = (counts[bucket] ?? 0) + 1;
    }
    return counts;
  }, [baseFilteredTasks]);

  const toggleStatusChip = (status: TaskStatus) => {
    setSelectedStatuses((prev) =>
      prev.includes(status) ? prev.filter((s) => s !== status) : [...prev, status],
    );
  };

  const filteredTasks = useMemo(() => {
    if (selectedStatuses.length === 0) return baseFilteredTasks;
    const allowed = new Set<TaskStatus>(selectedStatuses);
    return baseFilteredTasks.filter((t) => {
      const bucket: TaskStatus = t.status === "triage" ? "todo" : t.status;
      return allowed.has(bucket);
    });
  }, [baseFilteredTasks, selectedStatuses]);

  const visibleColumns = useMemo(() => {
    if (selectedStatuses.length === 0) return COLUMNS;
    const allowed = new Set<TaskStatus>(selectedStatuses);
    return COLUMNS.filter((col) => allowed.has(col.status));
  }, [selectedStatuses]);

  const hasActiveFilters = selectedStatuses.length > 0 || assigneeFilter !== "all" || search.trim().length > 0;

  const grouped = useMemo(() => {
    const map: Record<string, KanbanTaskItem[]> = {};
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
    [props.tasks, props.selectedTaskId],
  );

  return h(
    "div",
    { className: "scc-stack", "data-view": "board" },
    h(
      SectionCard,
      {
        title: `Work & Roadmap Board · ${props.boardSlug}`,
        icon: h(Icon, { name: "board" }),
        right: h(
          "div",
          { className: "scc-row" },
          props.availableBoards.length > 1
            ? h(
                "select",
                {
                  className: "scc-select",
                  "aria-label": "Select Kanban board",
                  value: props.boardSlug,
                  onChange: (e: any) => props.onSelectBoard(e.target.value),
                },
                ...props.availableBoards.map((slug) => h("option", { key: slug, value: slug }, slug)),
              )
            : null,
          h(
            "select",
            {
              className: "scc-select",
              "aria-label": "Filter tasks by assignee",
              value: assigneeFilter,
              onChange: (e: any) => setAssigneeFilter(e.target.value),
            },
            h("option", { value: "all" }, "All assignees"),
            ...assignees.map((name) => h("option", { key: name, value: name }, name)),
          ),
          h("input", {
            className: "scc-input",
            type: "search",
            placeholder: "Search task ID, title, blocker…",
            value: search,
            onInput: (e: any) => setSearch(e.target.value),
            onChange: (e: any) => setSearch(e.target.value),
          }),
        ),
      },
      props.tasks.length === 0
        ? h(EmptyState, {
            title: "No Kanban tasks found",
            description: `Connect the Hermes Kanban dashboard API for board "${props.boardSlug}" to view and control sprint cards.`,
          })
        : h(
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
                  onClick: () => setSelectedStatuses([]),
                },
                h("span", null, "All"),
                h("span", { className: "scc-chip-count" }, String(baseFilteredTasks.length)),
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
                    onClick: () => toggleStatusChip(col.status),
                  },
                  h("span", null, col.label),
                  h("span", { className: "scc-chip-count" }, String(statusCounts[col.status] ?? 0)),
                );
              }),
              hasActiveFilters
                ? h(
                    "button",
                    {
                      type: "button",
                      className: "scc-btn scc-btn-sm",
                      onClick: () => {
                        setSelectedStatuses([]);
                        setAssigneeFilter("all");
                        setSearch("");
                      },
                    },
                    "Clear filters",
                  )
                : null,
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
                  h(StatusPill, { label: String(items.length), tone: col.tone }),
                ),
                items.length === 0
                  ? h("div", { className: "scc-faint", style: { fontSize: "11.5px", padding: "8px 2px" } }, "No tasks")
                  : items.map((task) =>
                      h(
                        "div",
                        {
                          key: task.id,
                          className: "scc-task-card",
                          "data-selected": props.selectedTaskId === task.id ? "true" : "false",
                          onClick: () => props.onSelectTask(props.selectedTaskId === task.id ? null : task.id),
                        },
                        h(
                          "div",
                          { className: "scc-between" },
                          h("span", { className: "scc-mono scc-muted", style: { fontSize: "11px" } }, task.id),
                          h(StatusPill, {
                            label: `P${task.priority}`,
                            tone: task.priority >= 90 ? "warn" : "neutral",
                          }),
                        ),
                        h("div", { className: "scc-task-title" }, task.title),
                        h(
                          "div",
                          { className: "scc-row" },
                          h(StatusPill, { label: task.assignee, tone: "info" }),
                          task.modelOverride
                            ? h(StatusPill, { label: task.modelOverride, tone: "purple" })
                            : null,
                        ),
                        task.parents.length > 0 || task.children.length > 0
                          ? h(
                              "div",
                              { className: "scc-row scc-faint scc-mono", style: { fontSize: "10.5px" } },
                              task.parents.length > 0
                                ? h("span", null, `↑ ${task.parents.length} dep${task.unsatisfiedParents.length > 0 ? ` (${task.unsatisfiedParents.length} open)` : ""}`)
                                : null,
                              task.children.length > 0
                                ? h("span", null, `↓ ${task.children.length} child`)
                                : null,
                            )
                          : null,
                        task.blockedReason
                          ? h("div", { className: "scc-task-blocker" }, task.blockedReason)
                          : null,
                        h(
                          "div",
                          {
                            className: "scc-row",
                            onClick: (e: any) => e.stopPropagation(),
                          },
                          h(
                            "button",
                            {
                              type: "button",
                              className: "scc-btn scc-btn-sm",
                              title: "Increase priority by 10",
                              disabled: props.busyAction !== null,
                              onClick: () => void props.onReprioritize(task, task.priority + 10),
                            },
                            "+10",
                          ),
                          h(
                            "button",
                            {
                              type: "button",
                              className: "scc-btn scc-btn-sm",
                              title: "Decrease priority by 10",
                              disabled: props.busyAction !== null,
                              onClick: () => void props.onReprioritize(task, Math.max(0, task.priority - 10)),
                            },
                            "-10",
                          ),
                          task.status === "blocked"
                            ? h(
                                "button",
                                {
                                  type: "button",
                                  className: "scc-btn scc-btn-sm scc-btn-ok",
                                  disabled: props.busyAction !== null,
                                  onClick: () => void props.onUnblock(task, unblockNote),
                                },
                                "Unblock",
                              )
                            : null,
                          task.status === "running"
                            ? h(
                                "button",
                                {
                                  type: "button",
                                  className: "scc-btn scc-btn-sm scc-btn-warn",
                                  disabled: props.busyAction !== null,
                                  onClick: () => void props.onPauseOrReclaim(task, "reclaim"),
                                },
                                "Reclaim",
                              )
                            : task.status === "ready"
                              ? h(
                                  "button",
                                  {
                                    type: "button",
                                    className: "scc-btn scc-btn-sm",
                                    disabled: props.busyAction !== null,
                                    onClick: () => void props.onPauseOrReclaim(task, "pause"),
                                  },
                                  "Pause",
                                )
                              : null,
                        ),
                      ),
                    ),
              );
            }),
            ),
          ),
    ),

    selectedTask
      ? h(
          SectionCard,
          {
            title: `Task Inspector · ${selectedTask.id}`,
            right: h(
              "div",
              { className: "scc-row" },
              h(
                "button",
                {
                  type: "button",
                  className: "scc-btn scc-btn-sm",
                  onClick: () => props.onInspectLogs(selectedTask.id),
                },
                h(Icon, { name: "terminal", size: 13 }),
                "View Logs",
              ),
              h(
                "button",
                {
                  type: "button",
                  className: "scc-btn scc-btn-sm",
                  onClick: () => props.onSelectTask(null),
                },
                "Close",
              ),
            ),
          },
          h(
            "div",
            { className: "scc-stack" },
            h(
              "div",
              { className: "scc-between" },
              h("strong", null, selectedTask.title),
              h(StatusPill, { label: selectedTask.status.toUpperCase(), tone: selectedTask.status === "blocked" ? "danger" : selectedTask.status === "running" ? "ok" : "info" }),
            ),
            h(
              "div",
              { className: "scc-row scc-muted", style: { fontSize: "12px" } },
              h("span", null, `Assignee: ${selectedTask.assignee}`),
              h("span", null, `Priority: ${selectedTask.priority}`),
              selectedTask.branch ? h("span", { className: "scc-mono" }, `Branch: ${selectedTask.branch}`) : null,
              selectedTask.parents.length > 0
                ? h("span", { className: "scc-mono" }, `Parents: ${selectedTask.parents.join(", ")}`)
                : null,
              selectedTask.children.length > 0
                ? h("span", { className: "scc-mono" }, `Children: ${selectedTask.children.join(", ")}`)
                : null,
            ),
            selectedTask.latestSummary
              ? h("div", { style: { fontSize: "12.5px" } }, selectedTask.latestSummary)
              : null,
            selectedTask.status === "blocked"
              ? h(
                  "div",
                  { className: "scc-row" },
                  h("input", {
                    className: "scc-input",
                    style: { flex: "1 1 260px" },
                    placeholder: "Optional unblock note for the specialist…",
                    value: unblockNote,
                    onInput: (e: any) => setUnblockNote(e.target.value),
                    onChange: (e: any) => setUnblockNote(e.target.value),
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
                      },
                    },
                    "Post Note & Unblock",
                  ),
                )
              : null,
          ),
        )
      : null,

    h(
      "div",
      { className: "scc-two-col" },
      h(
        SectionCard,
        {
          title: "Test & Build Health",
          icon: h(Icon, { name: "check" }),
        },
        props.testChecks.length === 0
          ? h(EmptyState, {
              title: "No verification runs reported yet",
              description: "Suite results (Node GUI/Core/Release, Python unittest, TypeScript typecheck, bundle builds) appear when studio-telemetry or QA runs report them.",
            })
          : h(
              "div",
              { className: "scc-feed" },
              ...props.testChecks.map((check) =>
                h(
                  "div",
                  { key: check.id, className: "scc-feed-item" },
                  h(
                    "div",
                    { className: "scc-between" },
                    h("strong", { style: { fontSize: "12.5px" } }, check.label),
                    h(StatusPill, {
                      label: check.status.toUpperCase(),
                      tone: check.status === "pass" ? "ok" : check.status === "fail" ? "danger" : check.status === "running" ? "info" : "neutral",
                    }),
                  ),
                  h(
                    "div",
                    { className: "scc-row scc-muted scc-mono", style: { fontSize: "11.5px" } },
                    h("span", null, check.suite),
                    check.passed != null ? h("span", null, `${check.passed} pass${check.failed ? ` / ${check.failed} fail` : ""}`) : null,
                    check.durationMs != null ? h("span", null, formatLatencyMs(check.durationMs)) : null,
                    check.updatedAt ? h("span", null, formatRelativeTime(check.updatedAt)) : null,
                  ),
                  check.detail ? h("div", { className: "scc-muted", style: { fontSize: "11.5px" } }, check.detail) : null,
                ),
              ),
            ),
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
              onClick: () => void props.onProbeBridge(),
            },
            h(Icon, { name: "refresh", size: 13 }),
            "Probe Health",
          ),
        },
        props.serviceHealth.length === 0
          ? h(EmptyState, {
              title: "No health probes available",
              description: "Run a health probe to inspect Oracle Service, Loopback Bridge, and Multi-Key Vault slots.",
            })
          : h(
              "div",
              { className: "scc-matrix-grid" },
              ...props.serviceHealth.map((svc) =>
                h(
                  "div",
                  { key: svc.id, className: "scc-health-tile" },
                  h(
                    "div",
                    { className: "scc-between" },
                    h("strong", { style: { fontSize: "12.5px" }, className: "scc-truncate" }, svc.name),
                    h(StatusPill, { label: svc.status.toUpperCase(), tone: healthTone(svc.status) }),
                  ),
                  svc.endpoint
                    ? h("div", { className: "scc-mono scc-muted scc-truncate", style: { fontSize: "11px" }, title: svc.endpoint }, svc.endpoint)
                    : null,
                  h("div", { style: { fontSize: "11.5px" } }, svc.detail),
                  h(
                    "div",
                    { className: "scc-between scc-faint scc-mono", style: { fontSize: "11px" } },
                    h("span", null, svc.latencyMs != null ? formatLatencyMs(svc.latencyMs) : svc.kind),
                    svc.checkedAt ? h("span", null, formatRelativeTime(svc.checkedAt)) : null,
                  ),
                ),
              ),
            ),
      ),
    ),
  );
}
