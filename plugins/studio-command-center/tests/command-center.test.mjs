import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const pluginRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function loadEsbuild() {
  const searchRoots = [
    path.join(pluginRoot, "node_modules"),
    path.resolve(pluginRoot, "../local-model-info/node_modules"),
    ...(process.env.NODE_PATH ? process.env.NODE_PATH.split(path.delimiter).filter(Boolean) : []),
  ];
  const worktreesDir = path.resolve(pluginRoot, "../../..");
  if (path.basename(worktreesDir) === ".worktrees") {
    const repoRoot = path.dirname(worktreesDir);
    searchRoots.push(
      path.join(repoRoot, "plugins/studio-command-center/node_modules"),
      path.join(repoRoot, "plugins/local-model-info/node_modules"),
    );
  }
  for (const nodeModules of searchRoots) {
    const pkg = path.join(nodeModules, "esbuild/package.json");
    if (!fs.existsSync(pkg)) continue;
    try {
      return createRequire(pkg)("esbuild");
    } catch {
      // continue
    }
  }
  throw new Error("esbuild not available");
}

async function bundleToCjs(entryRelPath) {
  const esbuild = loadEsbuild();
  const result = await esbuild.build({
    absWorkingDir: pluginRoot,
    entryPoints: [entryRelPath],
    bundle: true,
    write: false,
    format: "cjs",
    platform: "node",
    target: "es2022",
  });
  const code = result.outputFiles[0].text;
  const mod = { exports: {} };
  const fn = new Function("require", "module", "exports", code);
  fn(createRequire(import.meta.url), mod, mod.exports);
  return mod.exports;
}

function createMockReact() {
  const states = [];
  let cursor = 0;
  return {
    resetCursor() {
      cursor = 0;
    },
    createElement(type, props, ...children) {
      return { type, props: props ?? {}, children: children.flat() };
    },
    Fragment: "Fragment",
    hooks: {
      useState(initial) {
        const idx = cursor++;
        if (!(idx in states)) {
          states[idx] = typeof initial === "function" ? initial() : initial;
        }
        return [
          states[idx],
          (next) => {
            states[idx] = typeof next === "function" ? next(states[idx]) : next;
          },
        ];
      },
      useEffect() {},
      useMemo(factory) {
        return factory();
      },
      useCallback(fn) {
        return fn;
      },
      useRef(initial) {
        return { current: initial };
      },
    },
  };
}

function renderTreeText(node) {
  if (node == null || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(renderTreeText).join(" ");
  if (typeof node.type === "function") {
    return renderTreeText(node.type({ ...node.props, children: node.children }));
  }
  return (node.children ?? []).map(renderTreeText).join(" ");
}

test("telemetry math computes cache hit ratio, burn rates, budget alerts, sorting, and CSV accurately", async () => {
  const math = await bundleToCjs("src/lib/telemetry-math.ts");
  const fmt = await bundleToCjs("src/lib/format.ts");

  assert.equal(math.computeCacheHitRatio(200, 800), 0.8);
  assert.equal(math.computeCacheHitRatio(0, 0), 0);

  const burn = math.computeBurnRates(12, 24);
  assert.equal(burn.burnRatePerHour, 0.5);
  assert.equal(burn.burnRatePerDay, 12);
  assert.equal(burn.projected30dUsd, 360);

  const okBudget = math.computeBudgetState(10, 25, 75, [], "24h");
  assert.equal(okBudget.severity, "ok");
  assert.equal(okBudget.alerts.length, 0);

  const softBudget = math.computeBudgetState(30, 25, 75, [], "24h");
  assert.equal(softBudget.severity, "soft");
  assert.equal(softBudget.alerts.length, 1);
  assert.equal(softBudget.alerts[0].severity, "warn");

  const hardBudget = math.computeBudgetState(80, 25, 75, [], "24h");
  assert.equal(hardBudget.severity, "hard");
  assert.equal(hardBudget.alerts[0].severity, "critical");

  const rows = [
    { key: "a", label: "claude-sonnet", secondaryLabel: "anthropic", requests: 5, inputTokens: 1000, outputTokens: 200, reasoningTokens: 50, cacheReadTokens: 400, cacheWriteTokens: 100, cacheHitRatio: 0.2857, estimatedUsd: 0.5, actualUsd: 0.45, cacheSavingsUsd: 0.12, avgLatencyMs: 900, errorCount: 0, rateLimit429Count: 0 },
    { key: "b", label: "gemini-4-neon", secondaryLabel: "antigravity", requests: 12, inputTokens: 5000, outputTokens: 800, reasoningTokens: 300, cacheReadTokens: 3000, cacheWriteTokens: 200, cacheHitRatio: 0.375, estimatedUsd: 1.8, actualUsd: 1.75, cacheSavingsUsd: 0.65, avgLatencyMs: 650, errorCount: 1, rateLimit429Count: 2 },
  ];
  const sorted = math.sortAndFilterAttribution(rows, "", "actualUsd", "desc");
  assert.equal(sorted[0].key, "b");
  const filtered = math.sortAndFilterAttribution(rows, "claude", "label", "asc");
  assert.equal(filtered.length, 1);
  assert.equal(filtered[0].key, "a");

  const csv = math.attributionToCsv(sorted);
  assert.match(csv, /^Key,Label,Requests,/);
  assert.match(csv, /gemini-4-neon/);

  assert.equal(fmt.formatUsd(0), "$0.00");
  assert.equal(fmt.formatTokens(1_500_000), "1.50M");
  assert.equal(fmt.formatPercent(0.752), "75.2%");
  assert.equal(fmt.formatLatencyMs(1420), "1.42s");
});

test("CommandCenterClient normalizes studio-telemetry, kanban, and model-studio APIs and degrades gracefully when endpoints fail", async () => {
  const clientMod = await bundleToCjs("src/api/client.ts");

  // 1. Full rich payload
  const richClient = new clientMod.CommandCenterClient(async (url) => {
    if (url.startsWith("/api/plugins/kanban/board")) {
      return {
        board: "hermes-model-studio",
        tasks: [
          { id: "t_1", title: "Build dashboard", status: "running", assignee: "studio-frontend", priority: 95, branch_name: "feat/dashboard", workspace_path: "/repo/.worktrees/t_1", model_override: "gemini-4-neon-high", provider_override: "antigravity-oauth", parents: [], children: ["t_2"], current_run_id: 4 },
          { id: "t_2", title: "QA gate", status: "blocked", assignee: "studio-qa", priority: 80, parents: ["t_1"], unsatisfied_parents: ["t_1"], blocked_reason: "Awaiting PR approval" },
        ],
      };
    }
    if (url.startsWith("/api/plugins/kanban/boards")) return { boards: [{ slug: "hermes-model-studio" }] };
    if (url.startsWith("/api/plugins/kanban/workers/active")) {
      return { workers: [{ run_id: 4, task_id: "t_1", task_title: "Build dashboard", profile: "studio-frontend", worker_pid: 4242, started_at: 1797385500, last_heartbeat_at: 1797385600 }] };
    }
    if (url.startsWith("/api/plugins/kanban/profiles")) {
      return { profiles: [{ name: "studio-systems", model: "gemini-4-neon-high", provider: "antigravity-oauth", skill_count: 5 }] };
    }
    if (url.startsWith("/api/plugins/studio-telemetry/overview")) {
      return {
        tokens: { input_tokens: 10000, output_tokens: 2500, reasoning_tokens: 1200, cache_read_tokens: 30000, cache_write_tokens: 4000 },
        costs: { estimated_usd: 1.5, actual_usd: 1.42, cache_savings_usd: 0.88 },
        burn_rate: { usd_per_hour: 0.06, usd_per_day: 1.44, projected_30d_usd: 43.2 },
        budgets: { thresholds: { soft_daily_usd: 25, hard_daily_usd: 75 }, daily_spend_usd: 1.42, alerts: [] },
        performance: { requests: 42, ttft_ms: 340, p50_latency_ms: 1120, p95_latency_ms: 2840, avg_tokens_per_sec: 74.5, error_count: 1, rate_limit_count: 2 },
      };
    }
    if (url.startsWith("/api/plugins/studio-telemetry/costs")) {
      return {
        costs: { estimated_usd: 1.5, actual_usd: 1.42, cache_savings_usd: 0.88 },
        burn_rate: { usd_per_hour: 0.06, usd_per_day: 1.44, projected_30d_usd: 43.2 },
        budgets: { thresholds: { soft_daily_usd: 25, hard_daily_usd: 75 }, daily_spend_usd: 1.42, alerts: [] },
      };
    }
    if (url.startsWith("/api/plugins/studio-telemetry/attribution")) {
      if (url.includes("group_by=model")) {
        return { items: [{ key: "antigravity/gemini-4-neon-high", label: "gemini-4-neon-high", provider: "antigravity", tokens: { input_tokens: 10000, output_tokens: 2500, reasoning_tokens: 1200, cache_read_tokens: 30000 }, costs: { estimated_usd: 1.5, actual_usd: 1.42, cache_savings_usd: 0.88 }, performance: { requests: 42, p50_latency_ms: 1120 } }] };
      }
      return { items: [] };
    }
    if (url.startsWith("/api/plugins/studio-telemetry/performance")) {
      return { performance: { requests: 42, p50_ttft_ms: 340, p50_latency_ms: 1120, p95_latency_ms: 2840, avg_tokens_per_sec: 74.5, error_count: 1, rate_limit_count: 2 } };
    }
    if (url.startsWith("/api/plugins/studio-telemetry/vault")) {
      return { providers: [{ provider: "openrouter", active_slots: 3, total_slots: 3, cooldown_slots: 0, rotation: "failover" }] };
    }
    if (url.startsWith("/api/plugins/studio-telemetry/approvals")) {
      return { approvals: [{ id: "appr-1", scope: "provider", target: "https://api.custom.local/v1", requested_by: "studio-tooling", reason: "New custom provider origin", risk_level: "high", status: "pending" }] };
    }
    if (url === "/api/plugins/model-studio/rpc") {
      return { ok: true, listening: true, port: 8787, latencyMs: 12 };
    }
    throw new Error("404");
  });

  const snap = await richClient.loadSnapshot({ window: "24h", boardSlug: "hermes-model-studio" });
  assert.equal(snap.boardSlug, "hermes-model-studio");
  assert.equal(snap.tasks.length, 2);
  assert.equal(snap.roster.length, 5, "All 5 core studio profiles must always appear in roster");
  const fe = snap.roster.find((p) => p.name === "studio-frontend");
  assert.equal(fe.status, "active");
  assert.equal(fe.currentTaskId, "t_1");
  const qa = snap.roster.find((p) => p.name === "studio-qa");
  assert.equal(qa.status, "blocked");
  assert.equal(snap.telemetry.available, true);
  assert.equal(snap.telemetry.source, "studio-telemetry");
  assert.equal(snap.telemetry.tokens.cacheHitRatio, 0.75);
  assert.equal(snap.telemetry.performance.ttftMs, 340);
  assert.equal(snap.telemetry.performance.rateLimit429Count, 2);
  assert.equal(snap.telemetry.attribution.model.length, 1);
  assert.equal(snap.approvals.length, 1);
  assert.equal(snap.approvals[0].status, "pending");
  assert.ok(snap.serviceHealth.some((s) => s.id === "oracle-service" && s.status === "healthy"));
  assert.ok(snap.serviceHealth.some((s) => s.id === "loopback-bridge" && s.status === "healthy"));
  assert.ok(snap.serviceHealth.some((s) => s.id === "vault-openrouter" && s.activeSlots === 3));

  // 2. Total outage fallback must never throw and must emit clean empty state
  const offlineClient = new clientMod.CommandCenterClient(async () => {
    throw new Error("503 Service Unavailable");
  });
  const emptySnap = await offlineClient.loadSnapshot({ window: "24h" });
  assert.equal(emptySnap.roster.length, 5);
  assert.equal(emptySnap.tasks.length, 0);
  assert.equal(emptySnap.telemetry.available, false);
  assert.equal(emptySnap.telemetry.source, "empty");
  assert.ok(emptySnap.warnings.length > 0);
});

test("built dashboard bundle registers with Hermes Dashboard SDK and renders all 4 views without errors", async () => {
  const bundlePath = path.join(pluginRoot, "dashboard/dist/index.js");
  const cssPath = path.join(pluginRoot, "dashboard/dist/style.css");
  const manifestPath = path.join(pluginRoot, "dashboard/manifest.json");
  assert.ok(fs.existsSync(bundlePath), "dashboard/dist/index.js must exist after build");
  assert.ok(fs.existsSync(cssPath), "dashboard/dist/style.css must exist after build");
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  assert.equal(manifest.name, "studio-command-center");
  assert.equal(manifest.entry, "dist/index.js");
  assert.equal(manifest.css, "dist/style.css");

  const react = createMockReact();
  const registered = new Map();
  const slots = new Map();
  const sandbox = vm.createContext({
    window: {
      __HERMES_PLUGIN_SDK__: {
        sdkVersion: "1.1.0",
        React: { createElement: react.createElement, Fragment: react.Fragment },
        hooks: react.hooks,
        fetchJSON: async () => ({}),
        components: {},
        utils: {},
      },
      __HERMES_PLUGINS__: {
        register: (name, component) => registered.set(name, component),
        registerSlot: (plugin, slot, component) => slots.set(`${plugin}:${slot}`, component),
      },
    },
    console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
  });

  vm.runInContext(fs.readFileSync(bundlePath, "utf8"), sandbox, { filename: "dashboard/dist/index.js" });
  assert.ok(registered.has("studio-command-center"), "Dashboard bundle must register studio-command-center tab");
  assert.ok(slots.has("studio-command-center:header-banner"), "Dashboard bundle must register header-banner slot");

  // Exercise rendering the actual registered Dashboard page component in the VM
  const pageFn = registered.get("studio-command-center");
  react.resetCursor();
  const pageText = renderTreeText(pageFn());
  assert.match(pageText, /Hermes Studio Command Center/);

  // Exercise rendering all 4 views via CommandCenterApp directly with hydrated snapshot
  const appMod = await bundleToCjs("src/components/CommandCenterApp.ts");
  const baseSnap = { ...appMod.createInitialSnapshot("24h"), loading: false };

  for (const [tab, expectedText] of [
    ["roster", "Live Studio Specialist Roster"],
    ["board", "Oracle Service & Loopback Bridge Health Matrix"],
    ["telemetry", "Token Breakdown & Cache Efficiency"],
    ["operator", "Pending Model & Provider Approval Gate"],
  ]) {
    const localReact = createMockReact();
    appMod.setRuntimeBridge({
      createElement: localReact.createElement,
      Fragment: localReact.Fragment,
      ...localReact.hooks,
      fetchJSON: async () => ({}),
      notify: () => {},
    });
    const tree = appMod.CommandCenterApp({ initialTab: tab, initialSnapshot: baseSnap, disablePolling: true });
    const text = renderTreeText(tree);
    assert.match(text, new RegExp(expectedText), `Tab ${tab} must render expected section header`);
  }
});

test("built desktop plugin bundle exports valid HermesPlugin and registers route, sidebar nav, and palette command", async () => {
  const desktopBundlePath = path.join(pluginRoot, "desktop/plugin.js");
  assert.ok(fs.existsSync(desktopBundlePath), "desktop/plugin.js must exist after build");
  const source = fs.readFileSync(desktopBundlePath, "utf8");
  assert.match(source, /@hermes\/plugin-sdk/, "Desktop bundle must import @hermes/plugin-sdk externally");
  assert.match(source, /studio-command-center/);
  assert.match(source, /ROUTES_AREA/);
  assert.match(source, /SIDEBAR_NAV_AREA/);
  assert.match(source, /PALETTE_AREA/);
});

test("built artifacts contain no absolute /home/ or .worktrees/ filesystem paths", () => {
  const artifacts = [
    "desktop/plugin.js",
    "dashboard/dist/index.js",
    "dashboard/dist/style.css",
  ];
  for (const relPath of artifacts) {
    const fullPath = path.join(pluginRoot, relPath);
    assert.ok(fs.existsSync(fullPath), `${relPath} must exist after build`);
    const content = fs.readFileSync(fullPath, "utf8");
    assert.doesNotMatch(content, /\/home\//, `${relPath} must not leak /home/ paths`);
    assert.doesNotMatch(content, /\.worktrees\//, `${relPath} must not leak .worktrees/ paths`);
    assert.doesNotMatch(content, /raw-css:\//, `${relPath} must not emit absolute raw-css module paths`);
  }
});

async function bundleVirtualCjs(contents) {
  const esbuild = loadEsbuild();
  const result = await esbuild.build({
    absWorkingDir: pluginRoot,
    stdin: { contents, resolveDir: pluginRoot, loader: "ts" },
    bundle: true,
    write: false,
    format: "cjs",
    platform: "node",
    target: "es2022",
  });
  const code = result.outputFiles[0].text;
  const mod = { exports: {} };
  const fn = new Function("require", "module", "exports", code);
  fn(createRequire(import.meta.url), mod, mod.exports);
  return mod.exports;
}

test("live approvals render read-only operator guidance without decision controls", async () => {
  const bundle = await bundleVirtualCjs(`
    export { normalizeApprovals, buildApprovalCliCommands } from "./src/api/client.ts";
    export { setRuntimeBridge } from "./src/sdk-bridge.ts";
    export { OperatorView } from "./src/components/OperatorView.ts";
  `);

  const rawPayload = {
    board: "model-studio",
    pending_count: 2,
    total_count: 2,
    approvals: [
      {
        id: "kanban:t_rev1",
        scope: "model",
        target: "Review Qwen4 routing PR",
        provider: "custom",
        model: "colab-qwen4",
        requested_by: "studio-frontend",
        task_id: "t_rev1",
        reason: "Awaiting operator review of ProvidersTab badge diff",
        risk_level: "medium",
        estimated_impact: "kanban:review · p=90 · feat/providers-badge",
        status: "pending",
        created_at: 1797385500,
      },
      {
        id: "kanban:t_blk1",
        scope: "provider",
        target: "Approve Colab bridge origin",
        requested_by: "studio-systems",
        task_id: "t_blk1",
        reason: "Needs human confirmation for loopback port 8788",
        risk_level: "high",
        estimated_impact: "kanban:blocked · needs_input · p=80",
        status: "pending",
        created_at: 1797385600,
      },
    ],
  };

  const approvals = bundle.normalizeApprovals(rawPayload, {}, [], "model-studio");
  assert.equal(approvals.length, 2);
  assert.equal(approvals[0].kind, "review");
  assert.equal(approvals[0].blockKind, null);
  assert.equal(approvals[0].boardSlug, "model-studio");
  assert.equal(approvals[1].kind, "blocked");
  assert.equal(approvals[1].blockKind, "needs_input");

  const reviewCli = bundle.buildApprovalCliCommands(approvals[0], "model-studio");
  assert.equal(reviewCli.inspect, "hermes kanban --board model-studio show t_rev1");
  assert.equal(reviewCli.unblock, null);

  const blockedCli = bundle.buildApprovalCliCommands(approvals[1], "model-studio");
  assert.equal(blockedCli.inspect, "hermes kanban --board model-studio show t_blk1");
  assert.equal(blockedCli.unblock, null);

  const defaultCli = bundle.buildApprovalCliCommands({ taskId: "t_def1", kind: "blocked", boardSlug: "default" });
  assert.equal(defaultCli.inspect, "hermes kanban show t_def1");
  assert.equal(defaultCli.unblock, null);

  const react = createMockReact();
  bundle.setRuntimeBridge({
    createElement: react.createElement,
    Fragment: react.Fragment,
    ...react.hooks,
    fetchJSON: async () => ({}),
    notify: () => {},
  });
  const tree = bundle.OperatorView({
    boardSlug: "model-studio",
    approvals,
    tasks: [],
    selectedLogTaskId: null,
    logs: [],
    logsLoading: false,
    busyAction: null,
    onSelectLogTask: () => {},
    onRefreshLogs: async () => {},
    onDecideApproval: async () => {},
    onSafeAction: async () => {},
    onTerminateRun: async () => {},
  });
  const text = renderTreeText(tree);
  assert.match(text, /Review: 1/);
  assert.match(text, /Blocked: 1/);
  assert.match(text, /REVIEW/);
  assert.match(text, /BLOCKED/);
  assert.match(text, /NEEDS INPUT/);
  assert.match(text, /hermes kanban --board model-studio show t_rev1/);
  assert.match(text, /hermes kanban --board model-studio show t_blk1/);
  assert.match(text, /Use Kanban CLI/);
  const buttons = (node) => !node || typeof node !== "object" ? [] : [
    ...(node.type === "button" ? [renderTreeText(node).trim()] : []),
    ...(node.children ?? []).flatMap(buttons),
  ];
  assert.equal(buttons(tree).some((label) => /^(Approve|Reject|Copy Unblock)$/.test(label)), false);
  assert.match(text, /Copy Inspect/);
});

test("approval inspect commands fail closed for unsafe task IDs and board slugs", async () => {
  const { buildApprovalCliCommands } = await bundleToCjs("src/api/client.ts");
  for (const taskId of [null, "", "--help", "t_x; touch bad", "t_x\nwhoami", "$(whoami)", "t_" + "x".repeat(100)]) {
    assert.equal(buildApprovalCliCommands({ taskId, boardSlug: "model-studio" }).inspect, null);
  }
  for (const boardSlug of ["--help", "x;whoami", "$(whoami)", "x y", "x\nwhoami", "x".repeat(100)]) {
    assert.equal(buildApprovalCliCommands({ taskId: "t_12345678", boardSlug }).inspect, null);
  }
  assert.equal(buildApprovalCliCommands({ taskId: "t_12345678", boardSlug: "default" }).inspect,
    "hermes kanban show t_12345678");
});

test("SSE stream applies exponential backoff reconnect, resets on open, and reflects status in CommandCenterApp", async () => {
  const clientMod = await bundleToCjs("src/api/client.ts");
  const appMod = await bundleToCjs("src/components/CommandCenterApp.ts");

  assert.equal(clientMod.computeReconnectDelayMs(1, { baseMs: 1000, maxMs: 30000, jitterRatio: 0 }), 1000);
  assert.equal(clientMod.computeReconnectDelayMs(2, { baseMs: 1000, maxMs: 30000, jitterRatio: 0 }), 2000);
  assert.equal(clientMod.computeReconnectDelayMs(3, { baseMs: 1000, maxMs: 30000, jitterRatio: 0 }), 4000);
  assert.equal(clientMod.computeReconnectDelayMs(10, { baseMs: 1000, maxMs: 30000, jitterRatio: 0 }), 30000);

  const instances = [];
  class FakeEventSource {
    constructor(url) {
      this.url = url;
      this.closed = false;
      this.listeners = new Map();
      this.onopen = null;
      this.onmessage = null;
      this.onerror = null;
      instances.push(this);
    }
    addEventListener(type, fn) {
      this.listeners.set(type, fn);
    }
    close() {
      this.closed = true;
    }
  }

  const scheduled = [];
  let timerSeq = 1;
  let fakeNow = 10_000;
  const statuses = [];
  const events = [];
  const handle = clientMod.createTelemetryStream({
    window: "24h",
    EventSourceCtor: FakeEventSource,
    baseDelayMs: 1000,
    maxDelayMs: 8000,
    jitterRatio: 0,
    nowFn: () => fakeNow,
    setTimeoutFn: (fn, ms) => {
      const id = timerSeq++;
      scheduled.push({ id, fn, ms, cancelled: false });
      return id;
    },
    clearTimeoutFn: (id) => {
      const entry = scheduled.find((s) => s.id === id);
      if (entry) entry.cancelled = true;
    },
    onStatus: (s) => statuses.push(s),
    onEvent: (type, data) => events.push({ type, data }),
  });

  assert.equal(instances.length, 1);
  assert.match(instances[0].url, /\/api\/plugins\/studio-telemetry\/stream\?window=24h/);
  assert.equal(statuses.at(-1).state, "connecting");

  instances[0].onopen?.();
  assert.equal(statuses.at(-1).state, "connected");
  assert.equal(statuses.at(-1).attempt, 0);

  instances[0].listeners.get("telemetry.snapshot")?.({ data: JSON.stringify({ ok: true }) });
  assert.equal(events.length, 1);
  assert.equal(events[0].type, "telemetry.snapshot");

  // First disconnect -> 1s backoff
  instances[0].onerror?.();
  assert.equal(instances[0].closed, true);
  assert.equal(statuses.at(-1).state, "reconnecting");
  assert.equal(statuses.at(-1).attempt, 1);
  assert.equal(scheduled.length, 1);
  assert.equal(scheduled[0].ms, 1000);
  assert.equal(statuses.at(-1).nextRetryAt, 11_000);

  // Trigger retry 1 -> fails again -> 2s backoff
  fakeNow = 11_000;
  scheduled[0].fn();
  assert.equal(instances.length, 2);
  instances[1].onerror?.();
  assert.equal(statuses.at(-1).attempt, 2);
  assert.equal(scheduled[1].ms, 2000);

  // Manual reconnectNow cancels pending timer and reconnects immediately
  handle.reconnectNow();
  assert.equal(scheduled[1].cancelled, true);
  assert.equal(instances.length, 3);
  instances[2].onopen?.();
  assert.equal(statuses.at(-1).state, "connected");
  assert.equal(statuses.at(-1).attempt, 0);

  handle.stop();
  assert.equal(instances[2].closed, true);

  // Verify CommandCenterApp live SSE badge renders reconnecting state
  const react = createMockReact();
  appMod.setRuntimeBridge({
    createElement: react.createElement,
    Fragment: react.Fragment,
    ...react.hooks,
    fetchJSON: async () => ({}),
    notify: () => {},
  });
  const baseSnap = {
    loading: false,
    refreshing: false,
    streamState: "reconnecting",
    sseStatus: { state: "reconnecting", attempt: 2, nextRetryAt: Date.now() + 4000, lastEventAt: null, lastError: "SSE stream interrupted" },
    lastUpdatedAt: Date.now(),
    boardSlug: "default",
    availableBoards: ["default"],
    roster: [],
    activities: [],
    commits: [],
    tasks: [],
    testChecks: [],
    serviceHealth: [],
    telemetry: {
      window: "24h", available: false, source: "empty",
      tokens: { inputTokens: 0, outputTokens: 0, reasoningTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 0, cacheHitRatio: 0 },
      cost: { estimatedUsd: 0, actualUsd: 0, cacheSavingsUsd: 0, burnRatePerHour: 0, burnRatePerDay: 0, projected30dUsd: 0, windowHours: 24 },
      budget: { softLimitUsd: 25, hardLimitUsd: 75, currentSpendUsd: 0, softRatio: 0, hardRatio: 0, severity: "ok", alerts: [] },
      performance: { requests: 0, ttftMs: null, p50LatencyMs: null, p95LatencyMs: null, tokensPerSec: null, errorCount: 0, rateLimit429Count: 0 },
      attribution: { model: [], provider: [], session: [], role: [], task: [], window: [] },
    },
    approvals: [],
    warnings: [],
  };
  const tree = appMod.CommandCenterApp({ initialTab: "roster", initialSnapshot: baseSnap, disablePolling: true });
  const text = renderTreeText(tree);
  assert.match(text, /SSE Reconnecting \(#2\)/);
});

function findNode(node, predicate) {
  if (node == null || typeof node !== "object") return null;
  if (Array.isArray(node)) {
    for (const item of node) {
      const hit = findNode(item, predicate);
      if (hit) return hit;
    }
    return null;
  }
  if (typeof node.type === "function") {
    return findNode(node.type({ ...node.props, children: node.children }), predicate);
  }
  if (predicate(node)) return node;
  return findNode(node.children ?? [], predicate);
}

test("TelemetryView filters rows by provider/model text and BoardView filters columns by status chips", async () => {
  const bundle = await bundleVirtualCjs(`
    export { setRuntimeBridge } from "./src/sdk-bridge.ts";
    export { TelemetryView } from "./src/components/TelemetryView.ts";
    export { BoardView } from "./src/components/BoardView.ts";
  `);

  const react = createMockReact();
  bundle.setRuntimeBridge({
    createElement: react.createElement,
    Fragment: react.Fragment,
    ...react.hooks,
    fetchJSON: async () => ({}),
    notify: () => {},
  });

  const telemetrySnap = {
    window: "24h",
    available: true,
    source: "studio-telemetry",
    tokens: { input: 2000, output: 500, reasoning: 0, cacheRead: 1000, cacheWrite: 0, total: 3500, cacheHitRatio: 0.333 },
    cost: { estimatedUsd: 1.2, actualUsd: 1.1, cacheSavingsUsd: 0.2, burnRatePerHour: 0.05, burnRatePerDay: 1.1, projected30dUsd: 33, requestCount: 10, windowHours: 24 },
    budget: { softLimitUsd: 25, hardLimitUsd: 75, currentPeriodUsd: 1.1, periodLabel: "24h", severity: "ok", alerts: [] },
    performance: { requests: 10, ttftMs: 250, p50LatencyMs: 800, p95LatencyMs: 1400, tokensPerSec: 65, errorCount: 0, rateLimit429Count: 0 },
    attribution: {
      model: [
        { key: "openrouter/claude-sonnet-4", label: "claude-sonnet-4", secondaryLabel: "openrouter", requests: 6, inputTokens: 1200, outputTokens: 300, reasoningTokens: 0, cacheReadTokens: 600, cacheWriteTokens: 0, cacheHitRatio: 0.33, estimatedUsd: 0.9, actualUsd: 0.85, cacheSavingsUsd: 0.15, avgLatencyMs: 820, errorCount: 0, rateLimit429Count: 0 },
        { key: "antigravity/gemini-4-neon", label: "gemini-4-neon", secondaryLabel: "antigravity", requests: 4, inputTokens: 800, outputTokens: 200, reasoningTokens: 0, cacheReadTokens: 400, cacheWriteTokens: 0, cacheHitRatio: 0.33, estimatedUsd: 0.3, actualUsd: 0.25, cacheSavingsUsd: 0.05, avgLatencyMs: 760, errorCount: 0, rateLimit429Count: 0 },
      ],
      provider: [
        { key: "openrouter", label: "openrouter", requests: 6, inputTokens: 1200, outputTokens: 300, reasoningTokens: 0, cacheReadTokens: 600, cacheWriteTokens: 0, cacheHitRatio: 0.33, estimatedUsd: 0.9, actualUsd: 0.85, cacheSavingsUsd: 0.15, avgLatencyMs: 820, errorCount: 0, rateLimit429Count: 0 },
        { key: "antigravity", label: "antigravity", requests: 4, inputTokens: 800, outputTokens: 200, reasoningTokens: 0, cacheReadTokens: 400, cacheWriteTokens: 0, cacheHitRatio: 0.33, estimatedUsd: 0.3, actualUsd: 0.25, cacheSavingsUsd: 0.05, avgLatencyMs: 760, errorCount: 0, rateLimit429Count: 0 },
      ],
      session: [], role: [], task: [], window: [],
    },
  };

  const telemetryProps = {
    telemetry: telemetrySnap,
    window: "24h",
    loading: false,
    onWindowChange: () => {},
    onSaveBudget: async () => {},
  };
  react.resetCursor();
  const initialTree = bundle.TelemetryView(telemetryProps);
  const initialText = renderTreeText(initialTree);
  assert.match(initialText, /claude-sonnet-4/);
  assert.match(initialText, /gemini-4-neon/);
  assert.match(initialText, /Quick filter:/);

  // Type a provider/model filter into the search input and re-render
  const searchInput = findNode(initialTree, (n) => n.type === "input" && n.props?.type === "search");
  assert.ok(searchInput, "TelemetryView must render provider/model search input");
  searchInput.props.onInput({ target: { value: "openrouter" } });

  react.resetCursor();
  const filteredTelemetryTree = bundle.TelemetryView(telemetryProps);
  const telemetryText = renderTreeText(filteredTelemetryTree);
  assert.match(telemetryText, /claude-sonnet-4/);
  assert.match(telemetryText, /1 \/ 2/);
  assert.doesNotMatch(telemetryText, /gemini-4-neon/);

  // BoardView status filter chips
  const boardReact = createMockReact();
  bundle.setRuntimeBridge({
    createElement: boardReact.createElement,
    Fragment: boardReact.Fragment,
    ...boardReact.hooks,
    fetchJSON: async () => ({}),
    notify: () => {},
  });
  const tasks = [
    { id: "t_run1", title: "Active worker task", status: "running", assignee: "studio-frontend", priority: 90, parents: [], children: [], unsatisfiedParents: [] },
    { id: "t_blk1", title: "Blocked approval task", status: "blocked", assignee: "studio-qa", priority: 80, blockedReason: "Needs review", parents: [], children: [], unsatisfiedParents: [] },
    { id: "t_done1", title: "Finished task", status: "done", assignee: "studio-systems", priority: 70, parents: [], children: [], unsatisfiedParents: [] },
  ];
  const boardProps = {
    boardSlug: "model-studio",
    availableBoards: ["model-studio"],
    tasks,
    testChecks: [],
    serviceHealth: [],
    selectedTaskId: null,
    busyAction: null,
    onSelectBoard: () => {},
    onSelectTask: () => {},
    onReprioritize: async () => {},
    onUnblock: async () => {},
    onPauseOrReclaim: async () => {},
    onInspectLogs: () => {},
    onProbeBridge: async () => {},
  };
  boardReact.resetCursor();
  const fullBoardTree = bundle.BoardView(boardProps);
  const blockedChip = findNode(fullBoardTree, (n) => n.type === "button" && n.props?.["data-status-chip"] === "blocked");
  assert.ok(blockedChip, "BoardView must render blocked status filter chip");
  blockedChip.props.onClick();

  boardReact.resetCursor();
  const boardTree = bundle.BoardView(boardProps);
  const boardText = renderTreeText(boardTree);
  assert.match(boardText, /Blocked approval task/);
  assert.doesNotMatch(boardText, /Active worker task/);
  assert.doesNotMatch(boardText, /Finished task/);
  assert.match(boardText, /Clear filters/);
});

test("mapApiUrlToPluginRestPath maps allowlisted API prefixes and rejects unknown or partial-boundary paths", async () => {
  const bridge = await bundleToCjs("src/sdk-bridge.ts");

  assert.equal(
    bridge.mapApiUrlToPluginRestPath("/api/plugins/studio-telemetry/overview?window=24h"),
    "/proxy/telemetry/overview?window=24h",
  );
  assert.equal(
    bridge.mapApiUrlToPluginRestPath("/api/plugins/studio-telemetry/approvals/appr-1/approve"),
    "/proxy/telemetry/approvals/appr-1/approve",
  );
  assert.equal(
    bridge.mapApiUrlToPluginRestPath("/api/plugins/kanban/board?board=hermes-model-studio"),
    "/proxy/kanban/board?board=hermes-model-studio",
  );
  assert.equal(
    bridge.mapApiUrlToPluginRestPath("/api/plugins/kanban/tasks/t_1/comments?board=default"),
    "/proxy/kanban/tasks/t_1/comments?board=default",
  );
  assert.equal(
    bridge.mapApiUrlToPluginRestPath("/api/plugins/model-studio/rpc"),
    "/proxy/model-studio/rpc",
  );
  assert.equal(
    bridge.mapApiUrlToPluginRestPath("/api/plugins/model-studio/rpc?debug=1"),
    "/proxy/model-studio/rpc?debug=1",
  );
  assert.equal(
    bridge.mapApiUrlToPluginRestPath("/api/analytics/usage?days=7"),
    "/proxy/analytics/usage?days=7",
  );
  assert.equal(
    bridge.mapApiUrlToPluginRestPath("/api/analytics/usage"),
    "/proxy/analytics/usage",
  );
  assert.equal(
    bridge.mapApiUrlToPluginRestPath("/api/logs?lines=250"),
    "/proxy/logs?lines=250",
  );
  assert.equal(
    bridge.mapApiUrlToPluginRestPath("/api/logs"),
    "/proxy/logs",
  );
  assert.equal(
    bridge.mapApiUrlToPluginRestPath("/api/dashboard/plugins/rescan"),
    "/proxy/plugins/rescan",
  );
  assert.equal(
    bridge.mapApiUrlToPluginRestPath("/api/dashboard/plugins/rescan?force=1"),
    "/proxy/plugins/rescan?force=1",
  );

  // Negative / boundary cases
  assert.equal(bridge.mapApiUrlToPluginRestPath("/api/plugins/studio-telemetry/"), null);
  assert.equal(bridge.mapApiUrlToPluginRestPath("/api/plugins/studio-telemetry-other/overview"), null);
  assert.equal(bridge.mapApiUrlToPluginRestPath("/api/plugins/kanban-other/board"), null);
  assert.equal(bridge.mapApiUrlToPluginRestPath("/api/plugins/model-studio/rpc2"), null);
  assert.equal(bridge.mapApiUrlToPluginRestPath("/api/analytics/usage2"), null);
  assert.equal(bridge.mapApiUrlToPluginRestPath("/api/logs2"), null);
  assert.equal(bridge.mapApiUrlToPluginRestPath("/api/dashboard/plugins/rescanning"), null);
  assert.equal(bridge.mapApiUrlToPluginRestPath("/api/unknown/route"), null);
  assert.equal(bridge.mapApiUrlToPluginRestPath("https://example.com/api/logs"), null);
});

test("createDesktopFetchJSON delegates to ctx.rest with parsed JSON bodies and blocks fetch on non-HTTP origins", async () => {
  const bridge = await bundleToCjs("src/sdk-bridge.ts");

  const restCalls = [];
  let fetchCalls = 0;
  const stubFetch = async (url, init) => {
    fetchCalls += 1;
    return {
      ok: true,
      status: 200,
      statusText: "OK",
      json: async () => ({ viaFetch: true, url, method: init?.method ?? "GET" }),
      text: async () => "",
    };
  };

  const fetcher = bridge.createDesktopFetchJSON(
    async (mappedPath, opts) => {
      restCalls.push({ mappedPath, opts });
      return { ok: true, mappedPath, opts };
    },
    { fetchImpl: stubFetch, getProtocol: () => "file:" },
  );

  // GET omits body
  const boardRes = await fetcher("/api/plugins/kanban/board?board=hermes-model-studio");
  assert.equal(boardRes.ok, true);
  assert.equal(restCalls.length, 1);
  assert.equal(restCalls[0].mappedPath, "/proxy/kanban/board?board=hermes-model-studio");
  assert.deepEqual(restCalls[0].opts, { method: "GET" });
  assert.equal(Object.hasOwn(restCalls[0].opts, "body"), false);

  // POST parses JSON string body back to JS object for ctx.rest
  await fetcher("/api/plugins/model-studio/rpc", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ method: "bridgeHealth", input: { probe: true } }),
  });
  assert.equal(restCalls[1].mappedPath, "/proxy/model-studio/rpc");
  assert.deepEqual(restCalls[1].opts, {
    method: "POST",
    body: { method: "bridgeHealth", input: { probe: true } },
  });

  // PATCH & PUT parse JSON bodies cleanly
  await fetcher("/api/plugins/kanban/tasks/t_1?board=default", {
    method: "PATCH",
    body: JSON.stringify({ priority: 95 }),
  });
  assert.deepEqual(restCalls[2], {
    mappedPath: "/proxy/kanban/tasks/t_1?board=default",
    opts: { method: "PATCH", body: { priority: 95 } },
  });

  await fetcher("/api/plugins/studio-telemetry/budgets", {
    method: "PUT",
    body: JSON.stringify({ soft_daily_usd: 20, hard_daily_usd: 60 }),
  });
  assert.deepEqual(restCalls[3], {
    mappedPath: "/proxy/telemetry/budgets",
    opts: { method: "PUT", body: { soft_daily_usd: 20, hard_daily_usd: 60 } },
  });

  // Unmapped route fails closed without falling back to fetch
  await assert.rejects(() => fetcher("/api/not-allowlisted"), /Unsupported Desktop REST route/);
  assert.equal(fetchCalls, 0);

  // Without ctx.rest on file:// origin -> fails closed and never invokes fetch
  const fileOriginNoRest = bridge.createDesktopFetchJSON(undefined, {
    fetchImpl: stubFetch,
    getProtocol: () => "file:",
  });
  await assert.rejects(() => fileOriginNoRest("/api/logs?lines=10"), /non-HTTP origin/);
  assert.equal(fetchCalls, 0);

  // Without ctx.rest on https:// origin -> cleanly falls back to fetch
  const httpsFallback = bridge.createDesktopFetchJSON(undefined, {
    fetchImpl: stubFetch,
    getProtocol: () => "https:",
  });
  const fbRes = await httpsFallback("/api/logs?lines=10");
  assert.equal(fbRes.viaFetch, true);
  assert.equal(fbRes.url, "/api/logs?lines=10");
  assert.equal(fetchCalls, 1);

  // Desktop bundle must never reference window.hermesDesktop
  const desktopSource = fs.readFileSync(path.join(pluginRoot, "desktop/plugin.js"), "utf8");
  assert.doesNotMatch(desktopSource, /hermesDesktop/);
});

test("desktop-entry register(ctx) wires ctx.rest proxy and suppresses SSE on file:// origin", async () => {
  const esbuild = loadEsbuild();
  const result = await esbuild.build({
    absWorkingDir: pluginRoot,
    entryPoints: ["src/desktop-entry.ts"],
    bundle: true,
    write: false,
    format: "cjs",
    platform: "node",
    target: "es2022",
    external: ["react", "@hermes/plugin-sdk"],
    plugins: [
      {
        name: "raw-css-test",
        setup(build) {
          build.onResolve({ filter: /\.css\?raw$/ }, (args) => ({
            path: args.path,
            namespace: "raw-css-test",
          }));
          build.onLoad({ filter: /.*/, namespace: "raw-css-test" }, () => ({
            contents: "export default '';",
            loader: "js",
          }));
        },
      },
    ],
  });
  const react = createMockReact();
  const effectCleanups = [];
  const reactStub = {
    createElement: react.createElement,
    Fragment: react.Fragment,
    ...react.hooks,
    useEffect(fn) {
      const cleanup = fn();
      if (typeof cleanup === "function") effectCleanups.push(cleanup);
    },
  };
  const sdkStub = {
    ROUTES_AREA: "routes",
    SIDEBAR_NAV_AREA: "sidebar",
    PALETTE_AREA: "palette",
    host: { notify() {}, navigate() {} },
  };
  const mod = { exports: {} };
  const fn = new Function("require", "module", "exports", result.outputFiles[0].text);
  fn(
    (id) => {
      if (id === "react") return reactStub;
      if (id === "@hermes/plugin-sdk") return sdkStub;
      return createRequire(import.meta.url)(id);
    },
    mod,
    mod.exports,
  );
  const plugin = mod.exports.default;
  assert.equal(typeof mod.exports.mapApiUrlToPluginRestPath, "function");

  const restCalls = [];
  const contributions = [];
  const disposers = [];
  const ctx = {
    source: "desktop",
    marker: "ctx-bound",
    register(c) {
      contributions.push(c);
      return () => {};
    },
    onDispose(cb) {
      disposers.push(cb);
    },
    async rest(restPath, opts) {
      assert.equal(this.marker, "ctx-bound", "ctx.rest must retain its ctx binding");
      restCalls.push({ restPath, opts });
      return {};
    },
  };

  const prevWindow = globalThis.window;
  const prevEventSource = globalThis.EventSource;
  const prevFetch = globalThis.fetch;
  let rawFetchCalls = 0;
  let esCalls = 0;
  try {
    globalThis.window = { location: { protocol: "file:" } };
    globalThis.fetch = async () => {
      rawFetchCalls += 1;
      throw new Error("Raw fetch must not be called in Desktop mode");
    };
    globalThis.EventSource = class NoSseInDesktop {
      constructor() {
        esCalls += 1;
      }
    };

    plugin.register(ctx);
    const routeContrib = contributions.find((c) => c.area === "routes");
    assert.ok(routeContrib, "Desktop plugin must register ROUTES_AREA contribution");

    const tree = routeContrib.render();
    const text = renderTreeText(tree);
    // Allow initial loadSnapshot microtasks to dispatch
    await new Promise((r) => setTimeout(r, 15));

    assert.equal(rawFetchCalls, 0, "Raw fetch() must never be called when ctx.rest is available");
    assert.equal(esCalls, 0, "EventSource must never be opened in Desktop mode");
    assert.ok(restCalls.length > 0, "Snapshot load must route through ctx.rest");
    assert.ok(
      restCalls.every((c) => c.restPath.startsWith("/proxy/")),
      "All Desktop REST calls must route through /proxy/*",
    );
    const rpcCall = restCalls.find((c) => c.restPath === "/proxy/model-studio/rpc");
    assert.ok(rpcCall, "Model Studio RPC call must be proxied");
    assert.equal(rpcCall.opts.method, "POST");
    assert.equal(typeof rpcCall.opts.body, "object", "JSON body must be parsed to an object for ctx.rest");
    assert.match(text, /Desktop REST/);
  } finally {
    for (const cleanup of effectCleanups) cleanup();
    for (const dispose of disposers) dispose();
    if (prevWindow === undefined) delete globalThis.window;
    else globalThis.window = prevWindow;
    if (prevEventSource === undefined) delete globalThis.EventSource;
    else globalThis.EventSource = prevEventSource;
    if (prevFetch === undefined) delete globalThis.fetch;
    else globalThis.fetch = prevFetch;
  }
});

test("SSE is suppressed on non-HTTP origins and in Desktop mode with calm Desktop REST polling badge", async () => {
  const clientMod = await bundleToCjs("src/api/client.ts");
  const appMod = await bundleToCjs("src/components/CommandCenterApp.ts");

  // 1. Non-HTTP window.location.protocol (file:) suppresses global EventSource when no custom EventSourceCtor is injected
  const prevWindow = globalThis.window;
  const prevEventSource = globalThis.EventSource;
  let globalEventSourceCalls = 0;
  let timerCalls = 0;
  try {
    globalThis.window = { location: { protocol: "file:" } };
    globalThis.EventSource = class ThrowingEventSource {
      constructor() {
        globalEventSourceCalls += 1;
        throw new Error("EventSource must not be opened on file://");
      }
    };

    const statuses = [];
    const handle = clientMod.createTelemetryStream({
      window: "24h",
      setTimeoutFn: () => {
        timerCalls += 1;
        return 1;
      },
      onStatus: (s) => statuses.push(s),
      onEvent: () => {},
    });

    assert.equal(globalEventSourceCalls, 0, "EventSource must never be constructed on file://");
    assert.equal(timerCalls, 0, "No reconnect timer may be scheduled when SSE is suppressed");
    assert.equal(statuses.at(-1).state, "fallback");
    assert.equal(statuses.at(-1).lastError, null);
    handle.reconnectNow();
    assert.equal(globalEventSourceCalls, 0, "reconnectNow must remain suppressed on file://");
    handle.stop();
  } finally {
    if (prevWindow === undefined) delete globalThis.window;
    else globalThis.window = prevWindow;
    if (prevEventSource === undefined) delete globalThis.EventSource;
    else globalThis.EventSource = prevEventSource;
  }

  // 2. Explicit disabled flag suppresses even an injected EventSourceCtor
  let injectedCalls = 0;
  const disabledStatuses = [];
  const disabledHandle = clientMod.createTelemetryStream({
    window: "24h",
    disabled: true,
    EventSourceCtor: class ShouldNotRun {
      constructor() {
        injectedCalls += 1;
      }
    },
    onStatus: (s) => disabledStatuses.push(s),
    onEvent: () => {},
  });
  assert.equal(injectedCalls, 0);
  assert.equal(disabledStatuses.at(-1).state, "fallback");
  assert.equal(disabledStatuses.at(-1).lastError, null);
  disabledHandle.stop();

  // 3. CommandCenterApp with streamDisabled: true renders calm Desktop REST polling badge and never opens EventSource
  const react = createMockReact();
  const effectCleanups = [];
  const prevEsForApp = globalThis.EventSource;
  let appEventSourceCalls = 0;
  try {
    globalThis.EventSource = class ShouldNotOpenInDesktop {
      constructor() {
        appEventSourceCalls += 1;
      }
    };
    appMod.setRuntimeBridge({
      createElement: react.createElement,
      Fragment: react.Fragment,
      ...react.hooks,
      useEffect(fn) {
        const cleanup = fn();
        if (typeof cleanup === "function") effectCleanups.push(cleanup);
      },
      fetchJSON: async () => ({}),
      streamDisabled: true,
      notify: () => {},
    });
    const snap = { ...appMod.createInitialSnapshot("24h"), loading: false };
    const tree = appMod.CommandCenterApp({ initialTab: "roster", initialSnapshot: snap });
    const text = renderTreeText(tree);
    const badge = findNode(tree, (n) => n.type === "button" && n.props?.className?.includes("scc-live-badge"));

    assert.equal(appEventSourceCalls, 0, "CommandCenterApp must not open EventSource when streamDisabled is true");
    assert.ok(badge, "Live status badge button must be rendered");
    assert.equal(badge.props["data-sse-state"], "polling");
    assert.match(text, /Desktop REST/);
    assert.doesNotMatch(text, /SSE Reconnecting/);
  } finally {
    for (const cleanup of effectCleanups) cleanup();
    if (prevEsForApp === undefined) delete globalThis.EventSource;
    else globalThis.EventSource = prevEsForApp;
  }
});
