import { h, useMemo, useState } from "../sdk-bridge.ts";
import type { ActivityEvent, CommitArtifactItem, SpecialistProfile, SpecialistStatus } from "../types.ts";
import { formatDuration, formatRelativeTime, shortPath } from "../lib/format.ts";
import { Icon } from "./icons.ts";
import { EmptyState, MetricCard, SectionCard, StatusPill, type Tone } from "./ui.ts";

function statusTone(status: SpecialistStatus): Tone {
  if (status === "active") return "ok";
  if (status === "blocked") return "danger";
  if (status === "idle") return "info";
  return "neutral";
}

export function RosterView(props: {
  roster: readonly SpecialistProfile[];
  activities: readonly ActivityEvent[];
  commits: readonly CommitArtifactItem[];
  onInspectTask: (taskId: string) => void;
  onInspectLogs: (taskId: string) => void;
}) {
  const [statusFilter, setStatusFilter] = useState<"all" | SpecialistStatus>("all");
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
      return (
        p.name.toLowerCase().includes(q) ||
        p.roleLabel.toLowerCase().includes(q) ||
        p.model.toLowerCase().includes(q) ||
        p.provider.toLowerCase().includes(q) ||
        (p.currentTaskTitle ?? "").toLowerCase().includes(q) ||
        (p.branch ?? "").toLowerCase().includes(q)
      );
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
        sub: `${props.roster.filter((p) => p.isCoreStudio).length} core studio specialists`,
      }),
      h(MetricCard, {
        label: "Active Workers",
        value: String(counts.active),
        badge: counts.active > 0 ? "Live" : "Standby",
        tone: counts.active > 0 ? "ok" : "neutral",
        sub: "Executing tasks with active heartbeats",
      }),
      h(MetricCard, {
        label: "Blocked Profiles",
        value: String(counts.blocked),
        badge: counts.blocked > 0 ? "Attention" : "Clear",
        tone: counts.blocked > 0 ? "danger" : "ok",
        sub: "Waiting on unblock or external gate",
      }),
      h(MetricCard, {
        label: "Recent Commits / Deliverables",
        value: String(props.commits.length),
        sub: `${props.activities.length} recent activity events`,
      }),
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
            ...(["all", "active", "blocked", "idle"] as const).map((st) =>
              h(
                "button",
                {
                  key: st,
                  type: "button",
                  "aria-pressed": statusFilter === st,
                  onClick: () => setStatusFilter(st),
                },
                st[0].toUpperCase() + st.slice(1),
              ),
            ),
          ),
          h("input", {
            className: "scc-input",
            type: "search",
            placeholder: "Filter profile, model, branch…",
            value: profileQuery,
            onInput: (e: any) => setProfileQuery(e.target.value),
            onChange: (e: any) => setProfileQuery(e.target.value),
          }),
        ),
      },
      filteredRoster.length === 0
        ? h(EmptyState, {
            title: "No matching specialist profiles",
            description: "Adjust your status filter or search query to see other Hermes profiles.",
          })
        : h(
            "div",
            { className: "scc-roster-grid" },
            ...filteredRoster.map((profile) =>
              h(
                "article",
                {
                  key: profile.name,
                  className: "scc-profile-card",
                  "data-status": profile.status,
                  "data-profile": profile.name,
                },
                h(
                  "div",
                  { className: "scc-between" },
                  h(
                    "div",
                    { style: { minWidth: 0 } },
                    h("div", { style: { fontWeight: 650, fontSize: "13.5px" }, className: "scc-mono" }, profile.name),
                    h("div", { className: "scc-muted scc-truncate", style: { fontSize: "11.5px" } }, profile.roleLabel),
                  ),
                  h(StatusPill, {
                    label: profile.status.toUpperCase(),
                    tone: statusTone(profile.status),
                  }),
                ),
                h(
                  "div",
                  { className: "scc-meta-list" },
                  h("span", { className: "scc-meta-key" }, "Provider"),
                  h("span", { className: "scc-meta-val scc-mono", title: profile.provider }, profile.provider),
                  h("span", { className: "scc-meta-key" }, "Model"),
                  h("span", { className: "scc-meta-val scc-mono", title: profile.model }, profile.model),
                  h("span", { className: "scc-meta-key" }, "Branch"),
                  h("span", { className: "scc-meta-val scc-mono", title: profile.branch ?? undefined }, profile.branch ?? "—"),
                  h("span", { className: "scc-meta-key" }, "Worktree"),
                  h("span", { className: "scc-meta-val scc-mono", title: profile.worktree ?? undefined }, shortPath(profile.worktree, 3)),
                  h("span", { className: "scc-meta-key" }, "Task"),
                  h(
                    "span",
                    { className: "scc-meta-val", title: profile.currentTaskTitle ?? undefined },
                    profile.currentTaskId
                      ? `${profile.currentTaskId} · ${profile.currentTaskTitle ?? "Running"}`
                      : "No active task",
                  ),
                  h("span", { className: "scc-meta-key" }, "Heartbeat"),
                  h(
                    "span",
                    { className: "scc-meta-val scc-muted" },
                    profile.lastHeartbeatAt
                      ? `${formatRelativeTime(profile.lastHeartbeatAt)}${profile.startedAt ? ` · up ${formatDuration(profile.startedAt)}` : ""}`
                      : profile.workerPid
                        ? `PID ${profile.workerPid}`
                        : "Idle",
                  ),
                ),
                profile.blockedReason
                  ? h("div", { className: "scc-task-blocker" }, `Blocked: ${profile.blockedReason}`)
                  : null,
                profile.currentTaskId
                  ? h(
                      "div",
                      { className: "scc-row", style: { marginTop: "auto" } },
                      h(
                        "button",
                        {
                          type: "button",
                          className: "scc-btn scc-btn-sm",
                          onClick: () => props.onInspectTask(profile.currentTaskId!),
                        },
                        "View on Board",
                      ),
                      h(
                        "button",
                        {
                          type: "button",
                          className: "scc-btn scc-btn-sm",
                          onClick: () => props.onInspectLogs(profile.currentTaskId!),
                        },
                        h(Icon, { name: "terminal", size: 13 }),
                        "Tail Logs",
                      ),
                    )
                  : null,
              ),
            ),
          ),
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
              onChange: (e: any) => setActivityProfile(e.target.value),
            },
            h("option", { value: "all" }, "All profiles"),
            ...props.roster.map((p) => h("option", { key: p.name, value: p.name }, p.name)),
          ),
        },
        filteredActivities.length === 0
          ? h(EmptyState, {
              title: "No live activity events yet",
              description: "Worker heartbeats, claims, reviews, and completions will stream here in real time.",
            })
          : h(
              "div",
              { className: "scc-feed" },
              ...filteredActivities.map((ev) =>
                h(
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
                        tone: ev.severity === "error" ? "danger" : ev.severity === "warn" ? "warn" : ev.severity === "success" ? "ok" : "info",
                      }),
                      h("span", { className: "scc-mono", style: { fontWeight: 600, fontSize: "12px" } }, ev.profile),
                      ev.taskId ? h("span", { className: "scc-mono scc-muted", style: { fontSize: "11.5px" } }, ev.taskId) : null,
                    ),
                    h("span", { className: "scc-faint", style: { fontSize: "11px" } }, formatRelativeTime(ev.timestamp)),
                  ),
                  h("div", { style: { fontSize: "12px" } }, ev.message),
                ),
              ),
            ),
      ),

      h(
        SectionCard,
        {
          title: "Recent Commits & Artifacts",
          icon: h(Icon, { name: "branch" }),
        },
        props.commits.length === 0
          ? h(EmptyState, {
              title: "No recent commits or artifacts reported",
              description: "Completed worktree handoffs, commit hashes, and deliverable artifacts appear here.",
            })
          : h(
              "div",
              { className: "scc-feed" },
              ...props.commits.map((item) =>
                h(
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
                      item.taskId ? h("span", { className: "scc-mono scc-muted", style: { fontSize: "11.5px" } }, item.taskId) : null,
                    ),
                    h("span", { className: "scc-faint", style: { fontSize: "11px" } }, formatRelativeTime(item.timestamp)),
                  ),
                  h("div", { style: { fontSize: "12px" } }, item.summary),
                  item.branch || item.changedFiles.length > 0 || item.artifacts.length > 0
                    ? h(
                        "div",
                        { className: "scc-row scc-muted", style: { fontSize: "11px" } },
                        item.branch ? h("span", { className: "scc-mono" }, item.branch) : null,
                        item.changedFiles.length > 0 ? h("span", null, `${item.changedFiles.length} changed files`) : null,
                        item.artifacts.length > 0 ? h("span", null, `${item.artifacts.length} artifacts`) : null,
                      )
                    : null,
                ),
              ),
            ),
      ),
    ),
  );
}
