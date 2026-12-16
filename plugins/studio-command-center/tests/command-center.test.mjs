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
