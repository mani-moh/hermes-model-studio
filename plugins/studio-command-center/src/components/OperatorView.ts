import { h, useEffect, useMemo, useRef, useState } from "../sdk-bridge.ts";
import type { ApprovalGateItem, KanbanTaskItem, WorkerLogLine } from "../types.ts";
import { formatRelativeTime } from "../lib/format.ts";
import { Icon } from "./icons.ts";
import { EmptyState, SectionCard, StatusPill } from "./ui.ts";

export function OperatorView(props: {
  approvals: readonly ApprovalGateItem[];
  tasks: readonly KanbanTaskItem[];
  selectedLogTaskId: string | null;
  logs: readonly WorkerLogLine[];
  logsLoading: boolean;
  busyAction: string | null;
  onSelectLogTask: (taskId: string | null) => void;
  onRefreshLogs: () => Promise<void>;
  onDecideApproval: (item: ApprovalGateItem, decision: "approve" | "reject", note: string) => Promise<void>;
  onSafeAction: (action: "dispatch" | "rescan" | "probeBridge" | "refreshCatalog" | "exportSnapshot") => Promise<void>;
  onTerminateRun: (task: KanbanTaskItem) => Promise<void>;
}) {
  const [levelFilter, setLevelFilter] = useState<"ALL" | WorkerLogLine["level"]>("ALL");
  const [logQuery, setLogQuery] = useState("");
  const [autoScroll, setAutoScroll] = useState(true);
  const [approvalNote, setApprovalNote] = useState("");
  const [pendingConfirm, setPendingConfirm] = useState<{
    type: "approve" | "reject" | "terminate";
    id: string;
    label: string;
    run: () => Promise<void>;
  } | null>(null);
  const logViewportRef = useRef<HTMLDivElement | null>(null);

  const pendingApprovals = useMemo(
    () => props.approvals.filter((a) => a.status === "pending"),
    [props.approvals],
  );
  const runningTasks = useMemo(
    () => props.tasks.filter((t) => t.status === "running" && t.currentRunId != null),
    [props.tasks],
  );

  const filteredLogs = useMemo(() => {
    const q = logQuery.trim().toLowerCase();
    return props.logs.filter((line) => {
      if (levelFilter !== "ALL" && line.level !== levelFilter) return false;
      if (!q) return true;
      return (
        line.message.toLowerCase().includes(q) ||
        line.source.toLowerCase().includes(q) ||
        (line.timestamp ?? "").toLowerCase().includes(q)
      );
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
        "aria-label": "Pending Model and Provider Approval Gate",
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
            pendingApprovals.length > 0
              ? `${pendingApprovals.length} Pending Model / Provider Approval${pendingApprovals.length === 1 ? "" : "s"} Awaiting Sign-Off`
              : "Model & Provider Approval Gate Clear",
          ),
          h(
            "div",
            { className: "scc-muted", style: { fontSize: "11.5px" } },
            pendingApprovals.length > 0
              ? "Review requested provider origins, model switches, or budget overrides below before authorizing."
              : "No pending custom providers, expensive model switches, or unapproved origins are waiting.",
          ),
        ),
      ),
      h(StatusPill, {
        label: pendingApprovals.length > 0 ? `${pendingApprovals.length} PENDING` : "CLEAR",
        tone: pendingApprovals.length > 0 ? "warn" : "ok",
      }),
    ),

    /* Confirmation bar for gated operator actions */
    pendingConfirm
      ? h(
          "div",
          { className: "scc-banner", "data-tone": pendingConfirm.type === "approve" ? "info" : "danger" },
          h(
            "div",
            { className: "scc-row" },
            h(Icon, { name: "alert" }),
            h("strong", null, `Confirm action: ${pendingConfirm.label}`),
          ),
          h(
            "div",
            { className: "scc-row" },
            h(
              "button",
              {
                type: "button",
                className: "scc-btn scc-btn-sm",
                onClick: () => setPendingConfirm(null),
              },
              "Cancel",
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
                },
              },
              "Confirm",
            ),
          ),
        )
      : null,

    /* Pending Approval Table */
    h(
      SectionCard,
      {
        title: "Pending Model & Provider Approval Gate",
        icon: h(Icon, { name: "shield" }),
        right: h("input", {
          className: "scc-input",
          style: { minWidth: "220px" },
          placeholder: "Optional operator audit note…",
          value: approvalNote,
          onInput: (e: any) => setApprovalNote(e.target.value),
          onChange: (e: any) => setApprovalNote(e.target.value),
        }),
      },
      props.approvals.length === 0
        ? h(EmptyState, {
            title: "Approval queue is empty",
            description: "When an agent or specialist requests a new provider origin, model promotion, or budget exception, it will pause here for operator approval.",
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
                  h("th", null, "Scope"),
                  h("th", null, "Target"),
                  h("th", null, "Requested By"),
                  h("th", null, "Reason & Impact"),
                  h("th", null, "Risk"),
                  h("th", null, "Status"),
                  h("th", null, "Age"),
                  h("th", null, "Decision"),
                ),
              ),
              h(
                "tbody",
                null,
                ...props.approvals.map((item) =>
                  h(
                    "tr",
                    { key: item.id },
                    h("td", null, h(StatusPill, { label: item.scope.toUpperCase(), tone: "purple" })),
                    h(
                      "td",
                      null,
                      h("div", { className: "scc-mono", style: { fontWeight: 600 } }, item.target),
                      item.taskId ? h("div", { className: "scc-muted scc-mono", style: { fontSize: "11px" } }, item.taskId) : null,
                    ),
                    h("td", { className: "scc-mono" }, item.requestedBy),
                    h(
                      "td",
                      null,
                      h("div", null, item.reason),
                      item.estimatedImpact
                        ? h("div", { className: "scc-muted", style: { fontSize: "11px" } }, `Impact: ${item.estimatedImpact}`)
                        : null,
                    ),
                    h(
                      "td",
                      null,
                      h(StatusPill, {
                        label: item.riskLevel.toUpperCase(),
                        tone: item.riskLevel === "high" ? "danger" : item.riskLevel === "medium" ? "warn" : "ok",
                      }),
                    ),
                    h(
                      "td",
                      null,
                      h(StatusPill, {
                        label: item.status.toUpperCase(),
                        tone: item.status === "approved" ? "ok" : item.status === "rejected" ? "danger" : "warn",
                      }),
                    ),
                    h("td", { className: "scc-muted" }, formatRelativeTime(item.createdAt)),
                    h(
                      "td",
                      null,
                      item.status === "pending"
                        ? h(
                            "div",
                            { className: "scc-row" },
                            h(
                              "button",
                              {
                                type: "button",
                                className: "scc-btn scc-btn-sm scc-btn-ok",
                                disabled: props.busyAction !== null,
                                onClick: () =>
                                  setPendingConfirm({
                                    type: "approve",
                                    id: item.id,
                                    label: `Approve ${item.scope} ${item.target}`,
                                    run: () => props.onDecideApproval(item, "approve", approvalNote),
                                  }),
                              },
                              "Approve",
                            ),
                            h(
                              "button",
                              {
                                type: "button",
                                className: "scc-btn scc-btn-sm scc-btn-danger",
                                disabled: props.busyAction !== null,
                                onClick: () =>
                                  setPendingConfirm({
                                    type: "reject",
                                    id: item.id,
                                    label: `Reject ${item.scope} ${item.target}`,
                                    run: () => props.onDecideApproval(item, "reject", approvalNote),
                                  }),
                              },
                              "Reject",
                            ),
                          )
                        : h("span", { className: "scc-faint" }, "Decided"),
                    ),
                  ),
                ),
              ),
            ),
          ),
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
              onChange: (e: any) => props.onSelectLogTask(e.target.value === "__gateway__" ? null : e.target.value),
            },
            h("option", { value: "__gateway__" }, "Gateway Logs (/api/logs)"),
            ...props.tasks.map((t) =>
              h("option", { key: t.id, value: t.id }, `${t.id} · ${t.assignee} (${t.status})`),
            ),
          ),
          h(
            "div",
            { className: "scc-segmented", role: "group", "aria-label": "Log level filter" },
            ...(["ALL", "ERROR", "WARN", "INFO", "DEBUG"] as const).map((lvl) =>
              h(
                "button",
                {
                  key: lvl,
                  type: "button",
                  "aria-pressed": levelFilter === lvl,
                  onClick: () => setLevelFilter(lvl),
                },
                lvl,
              ),
            ),
          ),
          h("input", {
            className: "scc-input",
            type: "search",
            placeholder: "Grep log lines…",
            value: logQuery,
            onInput: (e: any) => setLogQuery(e.target.value),
            onChange: (e: any) => setLogQuery(e.target.value),
          }),
          h(
            "button",
            {
              type: "button",
              className: "scc-btn scc-btn-sm",
              onClick: () => setAutoScroll((v) => !v),
            },
            autoScroll ? "Auto-scroll: On" : "Auto-scroll: Off",
          ),
          h(
            "button",
            {
              type: "button",
              className: "scc-btn scc-btn-sm",
              disabled: props.logsLoading,
              onClick: () => void props.onRefreshLogs(),
            },
            h(Icon, { name: "refresh", size: 13 }),
            props.logsLoading ? "Loading…" : "Reload",
          ),
        ),
      },
      filteredLogs.length === 0
        ? h(EmptyState, {
            title: props.logsLoading ? "Loading worker logs…" : "No matching log lines",
            description: "Switch between Gateway logs and individual Kanban task logs, or broaden your level/keyword filter.",
          })
        : h(
            "div",
            { ref: logViewportRef, className: "scc-log-viewport", role: "log", "aria-live": "polite" },
            ...filteredLogs.map((line) =>
              h(
                "div",
                { key: line.id, className: "scc-log-line" },
                h("span", { className: "scc-faint scc-truncate" }, line.timestamp ?? "—"),
                h("span", { className: `scc-log-level-${line.level}` }, line.level),
                h("span", { className: "scc-muted scc-truncate", title: line.source }, line.source),
                h("span", { style: { wordBreak: "break-word" } }, line.message),
              ),
            ),
          ),
    ),

    /* Safe Operator Actions */
    h(
      SectionCard,
      {
        title: "Safe Operator Actions",
        icon: h(Icon, { name: "activity" }),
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
              onClick: () => void props.onSafeAction("dispatch"),
            },
            h(Icon, { name: "play", size: 13 }),
            "Trigger Kanban Dispatch",
          ),
          h(
            "button",
            {
              type: "button",
              className: "scc-btn",
              disabled: props.busyAction !== null,
              onClick: () => void props.onSafeAction("rescan"),
            },
            h(Icon, { name: "refresh", size: 13 }),
            "Rescan Dashboard Plugins",
          ),
          h(
            "button",
            {
              type: "button",
              className: "scc-btn",
              disabled: props.busyAction !== null,
              onClick: () => void props.onSafeAction("probeBridge"),
            },
            h(Icon, { name: "activity", size: 13 }),
            "Probe Oracle / Bridge Health",
          ),
          h(
            "button",
            {
              type: "button",
              className: "scc-btn",
              disabled: props.busyAction !== null,
              onClick: () => void props.onSafeAction("refreshCatalog"),
            },
            h(Icon, { name: "refresh", size: 13 }),
            "Refresh Model Catalog",
          ),
          h(
            "button",
            {
              type: "button",
              className: "scc-btn",
              onClick: () => void props.onSafeAction("exportSnapshot"),
            },
            h(Icon, { name: "download", size: 13 }),
            "Export Redacted Diagnostics JSON",
          ),
        ),
        runningTasks.length > 0
          ? h(
              "div",
              { className: "scc-row", style: { paddingTop: "6px", borderTop: "1px solid var(--scc-border)" } },
              h("span", { className: "scc-muted", style: { fontSize: "11.5px" } }, "Active runs (confirmation-gated):"),
              ...runningTasks.map((task) =>
                h(
                  "button",
                  {
                    key: task.id,
                    type: "button",
                    className: "scc-btn scc-btn-sm scc-btn-danger",
                    disabled: props.busyAction !== null,
                    onClick: () =>
                      setPendingConfirm({
                        type: "terminate",
                        id: task.id,
                        label: `Terminate run #${task.currentRunId} on ${task.id} (${task.assignee})`,
                        run: () => props.onTerminateRun(task),
                      }),
                  },
                  `Stop ${task.id} (#${task.currentRunId})`,
                ),
              ),
            )
          : null,
      ),
    ),
  );
}
