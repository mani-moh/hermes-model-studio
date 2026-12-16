export type CommandCenterTab = "roster" | "board" | "telemetry" | "operator";
export type ThemeMode = "auto" | "dark" | "light";
export type TelemetryWindow = "1h" | "24h" | "7d" | "30d" | "all";
export type AttributionDimension = "model" | "provider" | "session" | "role" | "task" | "window";
export type SpecialistStatus = "active" | "blocked" | "idle" | "offline";
export type TaskStatus = "triage" | "todo" | "ready" | "running" | "review" | "blocked" | "done";
export type HealthLevel = "healthy" | "degraded" | "down" | "unknown";

export const CORE_STUDIO_PROFILES = [
  { name: "studio-systems", roleLabel: "Systems & Telemetry Backend" },
  { name: "studio-frontend", roleLabel: "Frontend & UX Craft" },
  { name: "studio-qa", roleLabel: "QA & Release Verification" },
  { name: "studio-tooling", roleLabel: "Tooling & Integration" },
  { name: "studio-ops", roleLabel: "Studio Ops & Infrastructure" },
] as const;

export interface SpecialistProfile {
  readonly name: string;
  readonly roleLabel: string;
  readonly status: SpecialistStatus;
  readonly provider: string;
  readonly model: string;
  readonly branch: string | null;
  readonly worktree: string | null;
  readonly currentTaskId: string | null;
  readonly currentTaskTitle: string | null;
  readonly currentRunId: number | null;
  readonly workerPid: number | null;
  readonly startedAt: number | null;
  readonly lastHeartbeatAt: number | null;
  readonly blockedReason: string | null;
  readonly skillCount: number;
  readonly isCoreStudio: boolean;
}

export interface ActivityEvent {
  readonly id: string;
  readonly timestamp: number;
  readonly kind: string;
  readonly profile: string;
  readonly taskId: string | null;
  readonly message: string;
  readonly severity: "info" | "success" | "warn" | "error";
}

export interface CommitArtifactItem {
  readonly id: string;
  readonly commit: string | null;
  readonly branch: string | null;
  readonly profile: string;
  readonly taskId: string | null;
  readonly summary: string;
  readonly changedFiles: readonly string[];
  readonly artifacts: readonly string[];
  readonly timestamp: number;
}

export interface KanbanTaskItem {
  readonly id: string;
  readonly title: string;
  readonly status: TaskStatus;
  readonly assignee: string;
  readonly priority: number;
  readonly branch: string | null;
  readonly worktree: string | null;
  readonly modelOverride: string | null;
  readonly providerOverride: string | null;
  readonly parents: readonly string[];
  readonly unsatisfiedParents: readonly string[];
  readonly children: readonly string[];
  readonly blockedReason: string | null;
  readonly latestSummary: string | null;
  readonly currentRunId: number | null;
  readonly createdAt: number | null;
  readonly startedAt: number | null;
  readonly updatedAt: number | null;
}

export interface TestBuildCheck {
  readonly id: string;
  readonly label: string;
  readonly suite: string;
  readonly status: "pass" | "fail" | "running" | "unknown";
  readonly passed: number | null;
  readonly failed: number | null;
  readonly durationMs: number | null;
  readonly updatedAt: number | null;
  readonly detail: string;
}

export interface ServiceHealthItem {
  readonly id: string;
  readonly name: string;
  readonly kind: "oracle" | "bridge" | "vault" | "provider" | "telemetry";
  readonly status: HealthLevel;
  readonly endpoint: string | null;
  readonly latencyMs: number | null;
  readonly detail: string;
  readonly activeSlots?: number;
  readonly totalSlots?: number;
  readonly cooldownSlots?: number;
  readonly errorCount?: number;
  readonly checkedAt: number | null;
}

export interface TokenBreakdown {
  readonly input: number;
  readonly output: number;
  readonly reasoning: number;
  readonly cacheRead: number;
  readonly cacheWrite: number;
  readonly cacheHitRatio: number;
}

export interface CostAnalytics {
  readonly estimatedUsd: number;
  readonly actualUsd: number;
  readonly cacheSavingsUsd: number;
  readonly burnRatePerHour: number;
  readonly burnRatePerDay: number;
  readonly projected30dUsd: number;
  readonly requestCount: number;
  readonly windowHours: number;
}

export interface BudgetAlertState {
  readonly softLimitUsd: number;
  readonly hardLimitUsd: number;
  readonly currentPeriodUsd: number;
  readonly periodLabel: string;
  readonly severity: "ok" | "soft" | "hard";
  readonly alerts: readonly {
    readonly id: string;
    readonly severity: "warn" | "critical";
    readonly message: string;
    readonly triggeredAt: number;
  }[];
}

export interface AttributionRow {
  readonly key: string;
  readonly label: string;
  readonly secondaryLabel: string | null;
  readonly requests: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly reasoningTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
  readonly cacheHitRatio: number;
  readonly estimatedUsd: number;
  readonly actualUsd: number;
  readonly cacheSavingsUsd: number;
  readonly avgLatencyMs: number | null;
  readonly errorCount: number;
  readonly rateLimit429Count: number;
}

export interface PerformanceHealth {
  readonly ttftMs: number | null;
  readonly p50LatencyMs: number | null;
  readonly p95LatencyMs: number | null;
  readonly tokensPerSecond: number | null;
  readonly errorCount: number;
  readonly errorRate: number;
  readonly rateLimit429Count: number;
  readonly totalRequests: number;
}

export interface TelemetrySnapshot {
  readonly available: boolean;
  readonly source: "studio-telemetry" | "hermes-analytics" | "empty";
  readonly window: TelemetryWindow;
  readonly tokens: TokenBreakdown;
  readonly cost: CostAnalytics;
  readonly budget: BudgetAlertState;
  readonly performance: PerformanceHealth;
  readonly attribution: Record<AttributionDimension, readonly AttributionRow[]>;
  readonly updatedAt: number | null;
}

export type ApprovalGateKind = "review" | "blocked" | "gate";

export interface ApprovalGateItem {
  readonly id: string;
  readonly scope: "provider" | "model" | "budget" | "plugin";
  readonly kind: ApprovalGateKind;
  readonly blockKind: string | null;
  readonly boardSlug: string | null;
  readonly target: string;
  readonly provider: string | null;
  readonly model: string | null;
  readonly requestedBy: string;
  readonly taskId: string | null;
  readonly reason: string;
  readonly riskLevel: "low" | "medium" | "high";
  readonly estimatedImpact: string | null;
  readonly status: "pending" | "approved" | "rejected";
  readonly createdAt: number;
}

export type SseConnectionState =
  | "connected"
  | "connecting"
  | "reconnecting"
  | "fallback"
  | "paused"
  | "unsupported";

export interface SseStatus {
  readonly state: SseConnectionState;
  readonly attempt: number;
  readonly nextRetryAt: number | null;
  readonly lastEventAt: number | null;
  readonly lastError: string | null;
}

export interface WorkerLogLine {
  readonly id: string;
  readonly timestamp: string | null;
  readonly level: "ERROR" | "WARN" | "INFO" | "DEBUG";
  readonly source: string;
  readonly message: string;
}

export interface CommandCenterSnapshot {
  readonly loading: boolean;
  readonly refreshing: boolean;
  readonly streamState: "sse" | "connecting" | "reconnecting" | "polling" | "degraded" | "paused";
  readonly sseStatus?: SseStatus;
  readonly lastUpdatedAt: number | null;
  readonly boardSlug: string;
  readonly availableBoards: readonly string[];
  readonly roster: readonly SpecialistProfile[];
  readonly activities: readonly ActivityEvent[];
  readonly commits: readonly CommitArtifactItem[];
  readonly tasks: readonly KanbanTaskItem[];
  readonly testChecks: readonly TestBuildCheck[];
  readonly serviceHealth: readonly ServiceHealthItem[];
  readonly telemetry: TelemetrySnapshot;
  readonly approvals: readonly ApprovalGateItem[];
  readonly warnings: readonly string[];
}
