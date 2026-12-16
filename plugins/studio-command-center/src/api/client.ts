import {
  CORE_STUDIO_PROFILES,
  type ActivityEvent,
  type ApprovalGateItem,
  type ApprovalGateKind,
  type AttributionDimension,
  type AttributionRow,
  type BudgetAlertState,
  type CommandCenterSnapshot,
  type CommitArtifactItem,
  type HealthLevel,
  type KanbanTaskItem,
  type PerformanceHealth,
  type ServiceHealthItem,
  type SpecialistProfile,
  type SpecialistStatus,
  type SseStatus,
  type TaskStatus,
  type TelemetrySnapshot,
  type TelemetryWindow,
  type TestBuildCheck,
  type WorkerLogLine,
} from "../types.ts";
import { normalizeEpochMs } from "../lib/format.ts";
import {
  WINDOW_HOURS,
  buildEmptyCost,
  computeBudgetState,
  computeBurnRates,
  computeCacheHitRatio,
  computeTokenBreakdown,
} from "../lib/telemetry-math.ts";

export type FetchJSONFn = <T = unknown>(url: string, init?: RequestInit) => Promise<T>;

const TELEMETRY_BASE = "/api/plugins/studio-telemetry";
const KANBAN_BASE = "/api/plugins/kanban";
const MODEL_STUDIO_RPC = "/api/plugins/model-studio/rpc";

const TASK_STATUSES = new Set<TaskStatus>(["triage", "todo", "ready", "running", "review", "blocked", "done"]);

function asRecord(value: unknown): Record<string, any> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, any>) : {};
}

function asArray(value: unknown): any[] {
  return Array.isArray(value) ? value : [];
}

function num(value: unknown, fallback = 0): number {
  const n = typeof value === "number" ? value : typeof value === "string" ? Number(value) : NaN;
  return Number.isFinite(n) ? n : fallback;
}

function optNum(value: unknown): number | null {
  const n = typeof value === "number" ? value : typeof value === "string" && value.trim() ? Number(value) : NaN;
  return Number.isFinite(n) ? n : null;
}

function str(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : value == null ? fallback : String(value);
}

function optStr(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function normalizeHealth(value: unknown): HealthLevel {
  const raw = str(value).toLowerCase();
  if (raw === "healthy" || raw === "ok" || raw === "up" || raw === "online" || raw === "ready") return "healthy";
  if (raw === "degraded" || raw === "warn" || raw === "warning" || raw === "slow" || raw === "cooldown") return "degraded";
  if (raw === "down" || raw === "error" || raw === "offline" || raw === "unhealthy" || raw === "failed") return "down";
  return "unknown";
}

function normalizeTaskStatus(value: unknown): TaskStatus {
  const raw = str(value).toLowerCase() as TaskStatus;
  return TASK_STATUSES.has(raw) ? raw : "todo";
}

async function safeGet<T>(fetchJSON: FetchJSONFn, url: string, init?: RequestInit): Promise<{ ok: true; data: T } | { ok: false; error: string }> {
  try {
    const data = await fetchJSON<T>(url, init);
    return { ok: true, data };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

function normalizeAttributionRow(raw: any, index: number): AttributionRow {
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
  const cacheHitRatio =
    optNum(r.cacheHitRatio ?? r.cache_hit_ratio ?? tok.cache_hit_ratio) ?? computeCacheHitRatio(inputTokens, cacheReadTokens);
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
    rateLimit429Count: Math.max(0, num(r.rateLimit429Count ?? r.rate_limit_429_count ?? perf.rate_limit_429_count ?? perf.rate_limit_count ?? r.rate_limits_429 ?? r.count_429, 0)),
  };
}

export function normalizeTelemetryPayload(
  window: TelemetryWindow,
  summaryRaw: unknown,
  costRaw: unknown,
  attributionRaw: unknown,
  healthRaw: unknown,
  fallbackAnalyticsRaw: unknown,
  localBudgetLimits?: { softLimitUsd: number; hardLimitUsd: number },
): TelemetrySnapshot {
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
  const hasTelemetry =
    Object.keys(summary).length > 0 ||
    Object.keys(costBlock).length > 0 ||
    hasAttributionRows;

  const fallback = asRecord(fallbackAnalyticsRaw);
  const hasFallback = !hasTelemetry && Object.keys(fallback).length > 0;

  const tokens = computeTokenBreakdown({
    input: num(tokenBlock.input ?? tokenBlock.input_tokens ?? fallback.input_tokens ?? fallback.total_input_tokens, 0),
    output: num(tokenBlock.output ?? tokenBlock.output_tokens ?? fallback.output_tokens ?? fallback.total_output_tokens, 0),
    reasoning: num(tokenBlock.reasoning ?? tokenBlock.reasoning_tokens ?? tokenBlock.thinking_tokens, 0),
    cacheRead: num(tokenBlock.cacheRead ?? tokenBlock.cache_read ?? tokenBlock.cache_read_tokens, 0),
    cacheWrite: num(tokenBlock.cacheWrite ?? tokenBlock.cache_write ?? tokenBlock.cache_write_tokens, 0),
    cacheHitRatio: optNum(tokenBlock.cacheHitRatio ?? tokenBlock.cache_hit_ratio) ?? undefined,
  });

  const windowHours = num(costBlock.windowHours ?? costBlock.window_hours, WINDOW_HOURS[window]);
  const estimatedUsd = Math.max(
    0,
    num(costBlock.estimatedUsd ?? costBlock.estimated_usd ?? summary.estimated_usd ?? fallback.estimated_cost_usd ?? fallback.total_cost_usd, 0),
  );
  const actualUsd = Math.max(
    0,
    num(costBlock.actualUsd ?? costBlock.actual_usd ?? costBlock.effective_usd ?? summary.actual_usd ?? estimatedUsd, 0),
  );
  const cacheSavingsUsd = Math.max(
    0,
    num(costBlock.cacheSavingsUsd ?? costBlock.cache_savings_usd ?? summary.cache_savings_usd, 0),
  );
  const derivedBurn = computeBurnRates(actualUsd || estimatedUsd, windowHours);
  const cost = hasTelemetry || hasFallback
    ? {
        estimatedUsd,
        actualUsd,
        cacheSavingsUsd,
        burnRatePerHour: num(burnBlock.usd_per_hour ?? burnBlock.burn_rate_per_hour ?? costBlock.burnRatePerHour ?? costBlock.burn_rate_per_hour ?? costBlock.usd_per_hour, derivedBurn.burnRatePerHour),
        burnRatePerDay: num(burnBlock.usd_per_day ?? burnBlock.burn_rate_per_day ?? costBlock.burnRatePerDay ?? costBlock.burn_rate_per_day ?? costBlock.usd_per_day, derivedBurn.burnRatePerDay),
        projected30dUsd: num(burnBlock.projected_30d_usd ?? burnBlock.forecast_30d_usd ?? costBlock.projected30dUsd ?? costBlock.projected_30d_usd ?? costBlock.forecast_30d_usd, derivedBurn.projected30dUsd),
        requestCount: Math.max(0, num(perfBlock.requests ?? perfBlock.total_requests ?? costBlock.requestCount ?? costBlock.request_count ?? summary.request_count ?? summary.requests ?? fallback.total_requests, 0)),
        windowHours,
      }
    : buildEmptyCost(window);

  const softLimitUsd = num(budgetThresholds.softLimitUsd ?? budgetThresholds.soft_limit_usd ?? budgetThresholds.soft_daily_usd, localBudgetLimits?.softLimitUsd ?? 25);
  const hardLimitUsd = num(budgetThresholds.hardLimitUsd ?? budgetThresholds.hard_limit_usd ?? budgetThresholds.hard_daily_usd, localBudgetLimits?.hardLimitUsd ?? 75);
  const rawAlerts = asArray(budgetBlock.alerts ?? budgetBlock.active_alerts).map((a, idx) => {
    const rec = asRecord(a);
    const sev = str(rec.severity ?? rec.level).toLowerCase() === "critical" || str(rec.severity ?? rec.level).toLowerCase() === "hard" ? "critical" : "warn";
    return {
      id: str(rec.id ?? `alert-${idx}`),
      severity: sev as "warn" | "critical",
      message: str(rec.message ?? rec.detail ?? "Budget threshold triggered"),
      triggeredAt: normalizeEpochMs(rec.triggeredAt ?? rec.triggered_at ?? rec.created_at) ?? Date.now(),
    };
  });
  const budget: BudgetAlertState = computeBudgetState(
    num(budgetBlock.currentPeriodUsd ?? budgetBlock.current_period_usd ?? budgetBlock.daily_spend_usd, actualUsd || estimatedUsd),
    softLimitUsd,
    hardLimitUsd,
    rawAlerts,
    str(budgetBlock.periodLabel ?? budgetBlock.period_label ?? window),
  );

  const totalRequests = Math.max(
    cost.requestCount,
    num(perfBlock.totalRequests ?? perfBlock.total_requests ?? perfBlock.requests, 0),
  );
  const errorCount = Math.max(0, num(perfBlock.errorCount ?? perfBlock.error_count ?? perfBlock.errors, 0));
  const performance: PerformanceHealth = {
    ttftMs: optNum(perfBlock.ttftMs ?? perfBlock.ttft_ms ?? perfBlock.p50_ttft_ms ?? perfBlock.avg_ttft_ms),
    p50LatencyMs: optNum(perfBlock.p50LatencyMs ?? perfBlock.p50_latency_ms ?? perfBlock.p50_ms),
    p95LatencyMs: optNum(perfBlock.p95LatencyMs ?? perfBlock.p95_latency_ms ?? perfBlock.p95_ms),
    tokensPerSecond: optNum(perfBlock.tokensPerSecond ?? perfBlock.tokens_per_second ?? perfBlock.avg_tokens_per_sec ?? perfBlock.tok_s ?? perfBlock.tps),
    errorCount,
    errorRate: optNum(perfBlock.errorRate ?? perfBlock.error_rate) ?? (totalRequests > 0 ? errorCount / totalRequests : 0),
    rateLimit429Count: Math.max(0, num(perfBlock.rateLimit429Count ?? perfBlock.rate_limit_429_count ?? perfBlock.rate_limit_count ?? perfBlock.rate_limits_429 ?? perfBlock.count_429, 0)),
    totalRequests,
  };

  const attrSource = asRecord(attributionRaw ?? summary.attribution);
  const emptyAttr: Record<AttributionDimension, AttributionRow[]> = {
    model: [],
    provider: [],
    session: [],
    role: [],
    task: [],
    window: [],
  };
  const dimensions: AttributionDimension[] = ["model", "provider", "session", "role", "task", "window"];
  for (const dim of dimensions) {
    const plural = dim === "window" ? "windows" : `${dim}s`;
    const list = asArray(attrSource[dim] ?? attrSource[plural] ?? attrSource[`by_${dim}`]);
    emptyAttr[dim] = list.map((item, i) => normalizeAttributionRow(item, i));
  }
  if (emptyAttr.model.length === 0 && Array.isArray(fallback.models)) {
    emptyAttr.model = fallback.models.map((item: any, i: number) => normalizeAttributionRow(item, i));
  }

  return {
    available: hasTelemetry || hasFallback,
    source: hasTelemetry ? "studio-telemetry" : hasFallback ? "hermes-analytics" : "empty",
    window,
    tokens,
    cost,
    budget,
    performance,
    attribution: emptyAttr,
    updatedAt: normalizeEpochMs(summary.updated_at ?? summary.updatedAt ?? costBlock.updated_at) ?? (hasTelemetry || hasFallback ? Date.now() : null),
  };
}

function normalizeTasks(boardRaw: unknown): { tasks: KanbanTaskItem[]; boardSlug: string } {
  const board = asRecord(boardRaw);
  const boardSlug = str(board.board ?? board.slug ?? "hermes-model-studio");
  const rawTasks = Array.isArray(board.tasks)
    ? board.tasks
    : board.columns && typeof board.columns === "object"
      ? Object.values(board.columns).flatMap((col) => (Array.isArray(col) ? col : []))
      : [];
  const tasks: KanbanTaskItem[] = rawTasks.map((entry: any) => {
    const t = asRecord(entry);
    const parents = asArray(t.parents ?? t.parent_ids).map((p) => str(typeof p === "object" ? p?.id : p)).filter(Boolean);
    const unsatisfiedParents = asArray(t.unsatisfied_parents ?? t.unsatisfiedParents)
      .map((p) => str(typeof p === "object" ? p?.id : p))
      .filter(Boolean);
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
      updatedAt: normalizeEpochMs(t.updated_at ?? t.updatedAt ?? t.completed_at ?? t.started_at ?? t.created_at),
    };
  });
  return { tasks, boardSlug };
}

function buildRoster(
  profilesRaw: unknown,
  workersRaw: unknown,
  tasks: readonly KanbanTaskItem[],
  studioStateRaw: unknown,
): SpecialistProfile[] {
  const studioState = asRecord(studioStateRaw);
  const stateRoster = asArray(studioState.roster ?? studioState.profiles);
  const kanbanProfiles = asArray(asRecord(profilesRaw).profiles ?? profilesRaw);
  const activeWorkers = asArray(asRecord(workersRaw).workers ?? workersRaw);

  const workerByProfile = new Map<string, Record<string, any>>();
  for (const w of activeWorkers) {
    const rec = asRecord(w);
    const prof = str(rec.profile ?? rec.task_assignee);
    if (prof) workerByProfile.set(prof, rec);
  }

  const profileMeta = new Map<string, Record<string, any>>();
  for (const p of [...kanbanProfiles, ...stateRoster]) {
    const rec = asRecord(p);
    const name = str(rec.name ?? rec.profile);
    if (!name) continue;
    profileMeta.set(name, { ...(profileMeta.get(name) ?? {}), ...rec });
  }

  const coreNames = new Set<string>(CORE_STUDIO_PROFILES.map((p) => p.name));
  const orderedNames: string[] = [
    ...CORE_STUDIO_PROFILES.map((p) => p.name),
    ...[...profileMeta.keys()].filter((name) => !coreNames.has(name)).sort(),
  ];

  return orderedNames.map((name) => {
    const coreInfo = CORE_STUDIO_PROFILES.find((p) => p.name === name);
    const meta = profileMeta.get(name) ?? {};
    const worker = workerByProfile.get(name);
    const runningTask = tasks.find((t) => t.assignee === name && t.status === "running") ?? null;
    const blockedTask = tasks.find((t) => t.assignee === name && t.status === "blocked") ?? null;
    const activeTask = runningTask ?? blockedTask ?? tasks.find((t) => t.assignee === name && (t.status === "review" || t.status === "ready")) ?? null;

    let status: SpecialistStatus = "idle";
    const rawStatus = str(meta.status).toLowerCase();
    if (worker || runningTask || rawStatus === "active" || rawStatus === "running") {
      status = "active";
    } else if (blockedTask || rawStatus === "blocked") {
      status = "blocked";
    } else if (rawStatus === "offline" || (!meta.name && !activeTask && !worker)) {
      status = meta.name ? "idle" : "idle";
    }

    const provider =
      optStr(activeTask?.providerOverride) ??
      optStr(meta.provider) ??
      "default";
    const model =
      optStr(activeTask?.modelOverride) ??
      optStr(meta.model) ??
      "unassigned";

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
      isCoreStudio: Boolean(coreInfo),
    };
  });
}

function buildActivitiesAndCommits(
  tasks: readonly KanbanTaskItem[],
  workersRaw: unknown,
  studioStateRaw: unknown,
): { activities: ActivityEvent[]; commits: CommitArtifactItem[] } {
  const studioState = asRecord(studioStateRaw);
  const activities: ActivityEvent[] = asArray(studioState.activities ?? studioState.events).map((ev, idx) => {
    const r = asRecord(ev);
    const kind = str(r.kind ?? r.type ?? "event");
    const sevRaw = str(r.severity).toLowerCase();
    const severity =
      sevRaw === "error" || kind.includes("fail") || kind.includes("error")
        ? "error"
        : sevRaw === "warn" || kind.includes("block")
          ? "warn"
          : sevRaw === "success" || kind.includes("complete") || kind.includes("done")
            ? "success"
            : "info";
    return {
      id: str(r.id ?? `ev-${idx}`),
      timestamp: normalizeEpochMs(r.timestamp ?? r.created_at) ?? Date.now(),
      kind,
      profile: str(r.profile ?? r.assignee ?? "system"),
      taskId: optStr(r.task_id ?? r.taskId),
      message: str(r.message ?? r.summary ?? kind),
      severity,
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
        severity: "info",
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
          message: task.status === "blocked" && task.blockedReason
            ? `Blocked: ${task.blockedReason}`
            : `${task.title} (${task.status})`,
          severity: task.status === "blocked" ? "warn" : task.status === "done" ? "success" : "info",
        });
      }
    }
  }
  activities.sort((a, b) => b.timestamp - a.timestamp);

  const commits: CommitArtifactItem[] = asArray(studioState.commits ?? studioState.recent_commits ?? studioState.artifacts).map((c, idx) => {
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
      timestamp: normalizeEpochMs(r.timestamp ?? r.created_at) ?? Date.now(),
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
          timestamp: task.updatedAt ?? Date.now(),
        });
      }
    }
  }
  commits.sort((a, b) => b.timestamp - a.timestamp);

  return { activities: activities.slice(0, 60), commits: commits.slice(0, 20) };
}

function buildHealthMatrix(
  bridgeRaw: unknown,
  providersRaw: unknown,
  telemetryHealthRaw: unknown,
  studioStateRaw: unknown,
  telemetryAvailable: boolean,
): ServiceHealthItem[] {
  const items: ServiceHealthItem[] = [];
  const studioState = asRecord(studioStateRaw);
  const healthObj = asRecord(telemetryHealthRaw);
  const bridge = asRecord(bridgeRaw);

  const oracleState = asRecord(studioState.oracle ?? healthObj.oracle);
  items.push({
    id: "oracle-service",
    name: "Oracle Service",
    kind: "oracle",
    status: Object.keys(oracleState).length
      ? normalizeHealth(oracleState.status ?? (oracleState.ok ? "healthy" : "degraded"))
      : bridge.ok === true
        ? "healthy"
        : "unknown",
    endpoint: optStr(oracleState.endpoint ?? oracleState.url ?? bridge.oracleUrl ?? bridge.oracle_url),
    latencyMs: optNum(oracleState.latency_ms ?? oracleState.latencyMs ?? bridge.latencyMs),
    detail: str(oracleState.detail ?? oracleState.message ?? (bridge.ok ? "Connected via Model Studio RPC" : "Awaiting Oracle health probe")),
    checkedAt: normalizeEpochMs(oracleState.checked_at ?? bridge.checkedAt) ?? Date.now(),
  });

  const bridgeState = asRecord(studioState.bridge ?? healthObj.bridge ?? bridge);
  items.push({
    id: "loopback-bridge",
    name: "Loopback Bridge",
    kind: "bridge",
    status: Object.keys(bridgeState).length
      ? normalizeHealth(bridgeState.status ?? (bridgeState.ok || bridgeState.listening || bridgeState.healthy ? "healthy" : "degraded"))
      : "unknown",
    endpoint: optStr(bridgeState.endpoint ?? bridgeState.url ?? bridgeState.bind ?? (bridgeState.port ? `127.0.0.1:${bridgeState.port}` : null)),
    latencyMs: optNum(bridgeState.latency_ms ?? bridgeState.latencyMs),
    detail: str(bridgeState.detail ?? bridgeState.error ?? (bridgeState.ok || bridgeState.listening ? "Loopback bridge responding" : "Bridge telemetry not reported")),
    errorCount: optNum(bridgeState.error_count ?? bridgeState.errors) ?? undefined,
    checkedAt: normalizeEpochMs(bridgeState.checked_at ?? bridgeState.checkedAt) ?? Date.now(),
  });

  items.push({
    id: "studio-telemetry",
    name: "Studio Telemetry Collector",
    kind: "telemetry",
    status: telemetryAvailable ? "healthy" : "degraded",
    endpoint: TELEMETRY_BASE,
    latencyMs: optNum(healthObj.collector_latency_ms ?? healthObj.p50_latency_ms),
    detail: telemetryAvailable ? "SQLite WAL telemetry collector online" : "studio-telemetry plugin endpoint unreachable (fallback mode)",
    checkedAt: Date.now(),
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
      name: `Key Vault · ${name}`,
      kind: "vault",
      status: normalizeHealth(rec.status ?? (activeSlots > 0 ? "healthy" : totalSlots > 0 ? "degraded" : "unknown")),
      endpoint: optStr(rec.rotation ?? rec.policy),
      latencyMs: null,
      detail: `${activeSlots}/${totalSlots} active${cooldownSlots > 0 ? `, ${cooldownSlots} cooldown` : ""}`,
      activeSlots,
      totalSlots,
      cooldownSlots,
      checkedAt: Date.now(),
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
      detail: keyCount > 0 ? `${keyCount} vault key${keyCount === 1 ? "" : "s"} · ${str(rec.rotation ?? "manual")}` : str(rec.scope ?? "configured"),
      activeSlots: keyCount || undefined,
      totalSlots: keyCount || undefined,
      checkedAt: Date.now(),
    });
  }

  return items;
}

function normalizeTestChecks(studioStateRaw: unknown): TestBuildCheck[] {
  const studioState = asRecord(studioStateRaw);
  const rawChecks = asArray(studioState.test_health ?? studioState.tests ?? studioState.build_health);
  return rawChecks.map((item, idx) => {
    const r = asRecord(item);
    const rawStatus = str(r.status).toLowerCase();
    const status: TestBuildCheck["status"] =
      rawStatus === "pass" || rawStatus === "passed" || rawStatus === "ok" || rawStatus === "green"
        ? "pass"
        : rawStatus === "fail" || rawStatus === "failed" || rawStatus === "error"
          ? "fail"
          : rawStatus === "running"
            ? "running"
            : "unknown";
    return {
      id: str(r.id ?? `check-${idx}`),
      label: str(r.label ?? r.name ?? "Verification Suite"),
      suite: str(r.suite ?? r.command ?? "suite"),
      status,
      passed: optNum(r.passed ?? r.pass_count),
      failed: optNum(r.failed ?? r.fail_count),
      durationMs: optNum(r.duration_ms ?? r.durationMs),
      updatedAt: normalizeEpochMs(r.updated_at ?? r.updatedAt),
      detail: str(r.detail ?? r.summary ?? ""),
    };
  });
}

const KNOWN_BLOCK_KINDS = new Set(["needs_input", "capability", "transient", "dependency"]);

export function normalizeApprovals(
  approvalsRaw: unknown,
  studioStateRaw: unknown,
  tasks: readonly KanbanTaskItem[] = [],
  fallbackBoardSlug?: string,
): ApprovalGateItem[] {
  const rawEnvelope = asRecord(approvalsRaw);
  const envelopeBoard = optStr(rawEnvelope.board ?? fallbackBoardSlug ?? null);
  const taskById = new Map<string, KanbanTaskItem>();
  for (const t of tasks) taskById.set(t.id, t);

  const list = asArray(
    rawEnvelope.approvals ??
      rawEnvelope.pending ??
      (Array.isArray(approvalsRaw) ? approvalsRaw : null) ??
      asRecord(studioStateRaw).pending_approvals ??
      asRecord(studioStateRaw).approvals,
  );
  return list.map((item, idx) => {
    const r = asRecord(item);
    const rawScope = str(r.scope ?? r.kind ?? "model").toLowerCase();
    const scope: ApprovalGateItem["scope"] =
      rawScope === "provider" || rawScope === "model" || rawScope === "budget" || rawScope === "plugin"
        ? rawScope
        : "model";
    const rawRisk = str(r.risk_level ?? r.riskLevel ?? r.risk ?? "medium").toLowerCase();
    const riskLevel: ApprovalGateItem["riskLevel"] =
      rawRisk === "high" || rawRisk === "low" ? rawRisk : "medium";
    const rawStatus = str(r.status ?? "pending").toLowerCase();
    const status: ApprovalGateItem["status"] =
      rawStatus === "approved" || rawStatus === "rejected" ? rawStatus : "pending";
    const taskId = optStr(r.task_id ?? r.taskId);
    const estimatedImpact = optStr(r.estimated_impact ?? r.estimatedImpact ?? r.cost_impact);
    const impactTokens = (estimatedImpact ?? "")
      .split(/\s*\u00b7\s*|\s*[|,]\s*/)
      .map((part) => part.trim().toLowerCase())
      .filter(Boolean);

    const explicitGateKind = str(r.gate_kind ?? r.gateKind ?? r.task_status ?? r.kanban_status).toLowerCase();
    const linkedTask = taskId ? taskById.get(taskId) : undefined;
    let kind: ApprovalGateKind = "gate";
    if (
      explicitGateKind === "review" ||
      impactTokens.includes("kanban:review") ||
      (!explicitGateKind && linkedTask?.status === "review")
    ) {
      kind = "review";
    } else if (
      explicitGateKind === "blocked" ||
      impactTokens.includes("kanban:blocked") ||
      Boolean(r.block_kind ?? r.blockKind) ||
      (!explicitGateKind && linkedTask?.status === "blocked")
    ) {
      kind = "blocked";
    }

    const blockKind =
      optStr(r.block_kind ?? r.blockKind) ??
      impactTokens.find((tok) => KNOWN_BLOCK_KINDS.has(tok)) ??
      null;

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
      createdAt: normalizeEpochMs(r.created_at ?? r.createdAt) ?? Date.now(),
    };
  });
}

export function buildApprovalCliCommands(
  item: Pick<ApprovalGateItem, "taskId" | "kind" | "boardSlug">,
  fallbackBoardSlug?: string,
): { readonly inspect: string; readonly unblock: string | null } {
  const board = item.boardSlug || fallbackBoardSlug || null;
  const boardFlag = board && board !== "default" ? `--board ${board} ` : "";
  if (item.taskId) {
    return {
      inspect: `hermes kanban ${boardFlag}show ${item.taskId}`,
      unblock:
        item.kind === "blocked"
          ? `hermes kanban ${boardFlag}unblock ${item.taskId} --reason "Approved by operator"`
          : null,
    };
  }
  return {
    inspect: `hermes kanban ${boardFlag}list`,
    unblock: null,
  };
}

export interface ReconnectDelayOptions {
  readonly baseMs?: number;
  readonly maxMs?: number;
  readonly jitterRatio?: number;
  readonly random?: () => number;
}

export function computeReconnectDelayMs(
  attempt: number,
  options: ReconnectDelayOptions = {},
): number {
  const baseMs = Math.max(100, options.baseMs ?? 1000);
  const maxMs = Math.max(baseMs, options.maxMs ?? 30_000);
  const safeAttempt = Math.max(1, Math.floor(attempt));
  const raw = Math.min(maxMs, baseMs * Math.pow(2, safeAttempt - 1));
  const jitterRatio = Math.max(0, Math.min(0.5, options.jitterRatio ?? 0));
  if (jitterRatio === 0) return Math.round(raw);
  const rng = options.random ?? Math.random;
  const spread = raw * jitterRatio;
  return Math.max(100, Math.round(raw + (rng() * 2 - 1) * spread));
}

export interface EventSourceLike {
  onopen: ((ev?: any) => void) | null;
  onmessage: ((ev?: any) => void) | null;
  onerror: ((ev?: any) => void) | null;
  addEventListener(type: string, listener: (ev?: any) => void): void;
  close(): void;
}

export interface TelemetryStreamOptions {
  readonly window: TelemetryWindow;
  readonly onEvent: (eventType: string, data: unknown) => void;
  readonly onStatus: (status: SseStatus) => void;
  readonly disabled?: boolean;
  readonly baseDelayMs?: number;
  readonly maxDelayMs?: number;
  readonly jitterRatio?: number;
  readonly EventSourceCtor?: new (url: string) => EventSourceLike;
  readonly setTimeoutFn?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  readonly clearTimeoutFn?: (id: ReturnType<typeof setTimeout>) => void;
  readonly nowFn?: () => number;
  readonly randomFn?: () => number;
}

export interface TelemetryStreamHandle {
  stop(): void;
  reconnectNow(): void;
  getStatus(): SseStatus;
}

export function createTelemetryStream(options: TelemetryStreamOptions): TelemetryStreamHandle {
  const nonHttpOrigin =
    !options.EventSourceCtor &&
    typeof window !== "undefined" &&
    Boolean(window.location?.protocol) &&
    !/^https?:$/.test(window.location.protocol);
  const streamSuppressed = Boolean(options.disabled) || nonHttpOrigin;
  const EventSourceImpl = streamSuppressed
    ? undefined
    : options.EventSourceCtor ?? (typeof EventSource !== "undefined" ? (EventSource as unknown as new (url: string) => EventSourceLike) : undefined);
  const scheduleTimeout = options.setTimeoutFn ?? setTimeout;
  const cancelTimeout = options.clearTimeoutFn ?? clearTimeout;
  const now = options.nowFn ?? Date.now;

  let stopped = false;
  let es: EventSourceLike | null = null;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let status: SseStatus = {
    state: streamSuppressed ? "fallback" : EventSourceImpl ? "connecting" : "unsupported",
    attempt: 0,
    nextRetryAt: null,
    lastEventAt: null,
    lastError: streamSuppressed ? null : EventSourceImpl ? null : "EventSource unavailable in runtime",
  };

  const emit = (next: SseStatus) => {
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
        // ignore close errors
      }
      es = null;
    }
  };

  const scheduleReconnect = (reason: string) => {
    if (stopped) return;
    closeSource();
    clearRetry();
    const nextAttempt = status.attempt + 1;
    const delayMs = computeReconnectDelayMs(nextAttempt, {
      baseMs: options.baseDelayMs ?? 1000,
      maxMs: options.maxDelayMs ?? 30_000,
      jitterRatio: options.jitterRatio ?? 0.15,
      random: options.randomFn,
    });
    emit({
      state: "reconnecting",
      attempt: nextAttempt,
      nextRetryAt: now() + delayMs,
      lastEventAt: status.lastEventAt,
      lastError: reason,
    });
    retryTimer = scheduleTimeout(() => {
      retryTimer = null;
      if (!stopped) connect();
    }, delayMs);
  };

  const handleIncoming = (eventType: string, ev?: any) => {
    if (stopped) return;
    let parsed: unknown = ev?.data;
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
      lastError: null,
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
        lastError: null,
      });
      return;
    }
    if (!EventSourceImpl) {
      emit({
        state: "unsupported",
        attempt: 0,
        nextRetryAt: null,
        lastEventAt: status.lastEventAt,
        lastError: "EventSource unavailable in runtime",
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
      lastError: status.lastError,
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
          lastError: null,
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
    },
  };
}

export function parseWorkerLogs(raw: unknown, defaultSource = "gateway"): WorkerLogLine[] {
  const rec = asRecord(raw);
  const entries = Array.isArray(raw)
    ? raw
    : Array.isArray(rec.lines)
      ? rec.lines
      : Array.isArray(rec.logs)
        ? rec.logs
        : typeof rec.log === "string"
          ? rec.log.split(/\r?\n/)
          : typeof rec.content === "string"
            ? rec.content.split(/\r?\n/)
            : typeof raw === "string"
              ? raw.split(/\r?\n/)
              : [];
  const result: WorkerLogLine[] = [];
  for (let i = 0; i < entries.length; i++) {
    const item = entries[i];
    if (typeof item === "string") {
      if (!item.trim()) continue;
      const upper = item.toUpperCase();
      const level: WorkerLogLine["level"] =
        upper.includes("ERROR") || upper.includes("TRACEBACK") || upper.includes("FATAL")
          ? "ERROR"
          : upper.includes("WARN")
            ? "WARN"
            : upper.includes("DEBUG")
              ? "DEBUG"
              : "INFO";
      const tsMatch = item.match(/^(\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?)/);
      result.push({
        id: `${defaultSource}-${i}`,
        timestamp: tsMatch ? tsMatch[1] : null,
        level,
        source: defaultSource,
        message: tsMatch ? item.slice(tsMatch[0].length).trim() : item,
      });
    } else if (item && typeof item === "object") {
      const o = asRecord(item);
      const lvlRaw = str(o.level ?? "INFO").toUpperCase();
      const level: WorkerLogLine["level"] =
        lvlRaw.startsWith("ERR") ? "ERROR" : lvlRaw.startsWith("WARN") ? "WARN" : lvlRaw.startsWith("DEB") ? "DEBUG" : "INFO";
      result.push({
        id: str(o.id ?? `${defaultSource}-${i}`),
        timestamp: optStr(o.timestamp ?? o.time ?? o.ts),
        level,
        source: str(o.source ?? o.logger ?? o.profile ?? defaultSource),
        message: str(o.message ?? o.msg ?? o.line ?? JSON.stringify(o)),
      });
    }
  }
  return result;
}

export class CommandCenterClient {
  private readonly fetchJSON: FetchJSONFn;

  constructor(fetchJSON: FetchJSONFn) {
    this.fetchJSON = fetchJSON;
  }

  async loadSnapshot(options: {
    window: TelemetryWindow;
    boardSlug?: string;
    localBudgetLimits?: { softLimitUsd: number; hardLimitUsd: number };
  }): Promise<Omit<CommandCenterSnapshot, "loading" | "refreshing" | "streamState">> {
    const { window, boardSlug, localBudgetLimits } = options;
    const boardQuery = boardSlug ? `?board=${encodeURIComponent(boardSlug)}` : "";
    const winQuery = `?window=${encodeURIComponent(window)}`;
    const days = window === "1h" || window === "24h" ? 1 : window === "7d" ? 7 : 30;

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
      fallbackUsageRes,
    ] = await Promise.all([
      safeGet<any>(this.fetchJSON, `${KANBAN_BASE}/board${boardQuery}`),
      safeGet<any>(this.fetchJSON, `${KANBAN_BASE}/boards`),
      safeGet<any>(this.fetchJSON, `${KANBAN_BASE}/workers/active${boardQuery}`),
      safeGet<any>(this.fetchJSON, `${KANBAN_BASE}/profiles`),
      safeGet<any>(this.fetchJSON, `${TELEMETRY_BASE}/overview${winQuery}`),
      safeGet<any>(this.fetchJSON, `${TELEMETRY_BASE}/costs${winQuery}`),
      safeGet<any>(this.fetchJSON, `${TELEMETRY_BASE}/performance${winQuery}`),
      safeGet<any>(this.fetchJSON, `${TELEMETRY_BASE}/attribution${winQuery}&group_by=model`),
      safeGet<any>(this.fetchJSON, `${TELEMETRY_BASE}/attribution${winQuery}&group_by=provider`),
      safeGet<any>(this.fetchJSON, `${TELEMETRY_BASE}/attribution${winQuery}&group_by=role`),
      safeGet<any>(this.fetchJSON, `${TELEMETRY_BASE}/attribution${winQuery}&group_by=task`),
      safeGet<any>(this.fetchJSON, `${TELEMETRY_BASE}/attribution${winQuery}&group_by=session`),
      safeGet<any>(this.fetchJSON, `${TELEMETRY_BASE}/vault`),
      safeGet<any>(this.fetchJSON, `${TELEMETRY_BASE}/bridges?probe=false`),
      safeGet<any>(this.fetchJSON, `${TELEMETRY_BASE}/studio-state${boardQuery}`),
      safeGet<any>(this.fetchJSON, `${TELEMETRY_BASE}/approvals${boardQuery}`),
      safeGet<any>(this.fetchJSON, MODEL_STUDIO_RPC, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ method: "bridgeHealth", input: {} }),
      }),
      safeGet<any>(this.fetchJSON, MODEL_STUDIO_RPC, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ method: "providersList", input: {} }),
      }),
      safeGet<any>(this.fetchJSON, `/api/analytics/usage?days=${days}`),
    ]);

    const warnings: string[] = [];
    if (!boardRes.ok) warnings.push(`Kanban board unavailable (${boardRes.error})`);
    if (!telemetryOverviewRes.ok && !telemetryCostsRes.ok) {
      warnings.push("studio-telemetry API not connected — displaying fallback/empty telemetry state");
    }

    const { tasks, boardSlug: resolvedBoard } = normalizeTasks(boardRes.ok ? boardRes.data : {});
    const availableBoards = asArray(boardsRes.ok ? asRecord(boardsRes.data).boards ?? boardsRes.data : [])
      .map((b) => str(typeof b === "object" ? b?.slug ?? b?.name : b))
      .filter(Boolean);
    if (!availableBoards.includes(resolvedBoard)) availableBoards.unshift(resolvedBoard);

    const studioStateData = studioStateRes.ok ? studioStateRes.data : {};
    const roster = buildRoster(
      profilesRes.ok ? profilesRes.data : [],
      workersRes.ok ? workersRes.data : [],
      tasks,
      studioStateData,
    );
    const { activities, commits } = buildActivitiesAndCommits(
      tasks,
      workersRes.ok ? workersRes.data : [],
      studioStateData,
    );

    const extractItems = (res: { ok: true; data: any } | { ok: false; error: string }) =>
      res.ok ? asArray(asRecord(res.data).items ?? res.data) : [];
    const mergedAttribution = {
      model: extractItems(telemetryAttrModelRes).length
        ? extractItems(telemetryAttrModelRes)
        : asArray(telemetryCostsRes.ok ? asRecord(telemetryCostsRes.data).by_model : []),
      provider: extractItems(telemetryAttrProviderRes).length
        ? extractItems(telemetryAttrProviderRes)
        : asArray(telemetryCostsRes.ok ? asRecord(telemetryCostsRes.data).by_provider : []),
      role: extractItems(telemetryAttrRoleRes),
      task: extractItems(telemetryAttrTaskRes),
      session: extractItems(telemetryAttrSessionRes),
      window: telemetryOverviewRes.ok ? [{ key: window, label: window, ...asRecord(telemetryOverviewRes.data) }] : [],
    };

    const telemetry = normalizeTelemetryPayload(
      window,
      telemetryOverviewRes.ok ? telemetryOverviewRes.data : null,
      telemetryCostsRes.ok ? telemetryCostsRes.data : null,
      mergedAttribution,
      telemetryPerfRes.ok ? telemetryPerfRes.data : null,
      fallbackUsageRes.ok ? fallbackUsageRes.data : null,
      localBudgetLimits,
    );

    const mergedHealth = {
      ...(telemetryPerfRes.ok ? asRecord(telemetryPerfRes.data) : {}),
      ...(telemetryBridgesRes.ok ? asRecord(telemetryBridgesRes.data) : {}),
      ...(telemetryVaultRes.ok ? { vault_slots: asArray(asRecord(telemetryVaultRes.data).providers ?? asRecord(telemetryVaultRes.data).vault_slots ?? telemetryVaultRes.data) } : {}),
    };

    const serviceHealth = buildHealthMatrix(
      bridgeRes.ok ? bridgeRes.data : {},
      providersRes.ok ? providersRes.data : {},
      mergedHealth,
      studioStateData,
      telemetry.source === "studio-telemetry",
    );

    const testChecks = normalizeTestChecks(studioStateData);
    const approvals = normalizeApprovals(
      approvalsRes.ok ? approvalsRes.data : null,
      studioStateData,
      tasks,
      resolvedBoard,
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
      warnings,
    };
  }

  async fetchLogs(options: { taskId?: string | null; lines?: number; boardSlug?: string }): Promise<WorkerLogLine[]> {
    const lines = options.lines ?? 200;
    if (options.taskId) {
      const qs = new URLSearchParams({ tail: String(lines) });
      if (options.boardSlug) qs.set("board", options.boardSlug);
      const res = await safeGet<any>(
        this.fetchJSON,
        `${KANBAN_BASE}/tasks/${encodeURIComponent(options.taskId)}/log?${qs.toString()}`,
      );
      if (res.ok) return parseWorkerLogs(res.data, options.taskId);
    }
    const res = await safeGet<any>(this.fetchJSON, `/api/logs?lines=${lines}`);
    if (res.ok) return parseWorkerLogs(res.data, "gateway");
    return [];
  }

  async updateTask(
    taskId: string,
    patch: { status?: TaskStatus; priority?: number; assignee?: string },
    boardSlug?: string,
  ): Promise<void> {
    const q = boardSlug ? `?board=${encodeURIComponent(boardSlug)}` : "";
    await this.fetchJSON(`${KANBAN_BASE}/tasks/${encodeURIComponent(taskId)}${q}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(patch),
    });
  }

  async addTaskComment(taskId: string, body: string, boardSlug?: string): Promise<void> {
    const q = boardSlug ? `?board=${encodeURIComponent(boardSlug)}` : "";
    await this.fetchJSON(`${KANBAN_BASE}/tasks/${encodeURIComponent(taskId)}/comments${q}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ body }),
    });
  }

  async reclaimTask(taskId: string, boardSlug?: string): Promise<void> {
    const q = boardSlug ? `?board=${encodeURIComponent(boardSlug)}` : "";
    await this.fetchJSON(`${KANBAN_BASE}/tasks/${encodeURIComponent(taskId)}/reclaim${q}`, {
      method: "POST",
    });
  }

  async terminateRun(runId: number, boardSlug?: string): Promise<void> {
    const q = boardSlug ? `?board=${encodeURIComponent(boardSlug)}` : "";
    await this.fetchJSON(`${KANBAN_BASE}/runs/${runId}/terminate${q}`, {
      method: "POST",
    });
  }

  async triggerDispatch(boardSlug?: string): Promise<unknown> {
    const q = boardSlug ? `?board=${encodeURIComponent(boardSlug)}` : "";
    return this.fetchJSON(`${KANBAN_BASE}/dispatch${q}`, { method: "POST" });
  }

  async rescanPlugins(): Promise<unknown> {
    return this.fetchJSON("/api/dashboard/plugins/rescan");
  }

  async probeBridgeHealth(): Promise<unknown> {
    return this.fetchJSON(MODEL_STUDIO_RPC, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ method: "bridgeHealth", input: {} }),
    });
  }

  async refreshModelCatalog(): Promise<unknown> {
    return this.fetchJSON(MODEL_STUDIO_RPC, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ method: "catalog", input: { refresh: true } }),
    });
  }

  async updateBudgetLimits(softLimitUsd: number, hardLimitUsd: number): Promise<boolean> {
    const res = await safeGet(this.fetchJSON, `${TELEMETRY_BASE}/budgets`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        soft_daily_usd: softLimitUsd,
        hard_daily_usd: hardLimitUsd,
        soft_monthly_usd: softLimitUsd * 30,
        hard_monthly_usd: hardLimitUsd * 30,
      }),
    });
    return res.ok;
  }

  async decideApproval(id: string, decision: "approve" | "reject", note?: string): Promise<boolean> {
    const res = await safeGet(this.fetchJSON, `${TELEMETRY_BASE}/approvals/${encodeURIComponent(id)}/${decision}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ note: note ?? "" }),
    });
    return res.ok;
  }
}
