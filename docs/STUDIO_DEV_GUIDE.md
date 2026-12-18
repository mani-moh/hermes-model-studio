# Hermes Model Studio — Developer & Release Guide

Authoritative reference for developing, testing, validating, syncing, and extending the 4-plugin Hermes Model Studio architecture (`model-studio`, `local-model-info`, `studio-telemetry`, `studio-command-center`) against Hermes Agent.

---

## 1. Quick-Start: Build, Typecheck, Test & Validate

`plugins/hermes-model-studio/dist/core.mjs`, `dist/contract.json`, and `desktop/plugin.js` are gitignored build artifacts, and `plugins/studio-command-center` builds `dashboard/dist/` and `desktop/plugin.js`. **In any fresh checkout or git worktree, you MUST run the Node builds before running Python `test_hermes_*.py` or Node test suites**, otherwise service tests fail with `runtime_unavailable` (`Model Studio contract is missing or invalid`).

Run all commands from the repository / worktree root:

```bash
# 1. Install locked Node dependencies (Node >= 20; CI uses Node 24)
npm ci --prefix plugins/local-model-info

# 2. Build native Hermes core (dist/core.mjs, dist/contract.json, desktop/plugin.js)
npm run build --prefix plugins/local-model-info

# 3. Build legacy OpenCode artifacts BEFORE running the shared/legacy Node test suite
npm run build:legacy --prefix plugins/local-model-info

# 4. TypeScript check (local-model-info)
npm run typecheck --prefix plugins/local-model-info

# 5. Build, typecheck, and test studio-command-center
npm --prefix plugins/studio-command-center run typecheck
npm --prefix plugins/studio-command-center run build
npm --prefix plugins/studio-command-center test

# 6. Node native + shared test suite (matches .github/workflows/verify.yml)
node --test \
  tests/hermes-core.test.mjs \
  tests/hermes-gui.test.cjs \
  tests/hermes-gui-cancellation.test.cjs \
  tests/hermes-release.test.mjs \
  tests/opencode-model-*.test.mjs \
  tests/opencode-aa.test.mjs \
  tests/opencode-model-explorer.test.cjs \
  tests/opencode-model-info-explorer.test.cjs

# 7. Python backend + telemetry test suites (requires fastapi, httpx, and step 2 build outputs)
python3 -m unittest discover -s tests -p 'test_hermes_*.py'
python3 -m unittest discover -s tests -p 'test_studio_telemetry.py'

# 8. Migration integration suite
python3 -B tests/hermes-integration-migration.py

# 9. Dependency security audit
npm audit --omit=dev --prefix plugins/local-model-info
```

### CI Parity: Standalone Python vs Hermes Runtime & `build:legacy`

- **`build:legacy` before Node tests:** `.github/workflows/verify.yml` runs `npm run build:legacy --prefix plugins/local-model-info` before `node --test ...` because shared/legacy Node tests (`tests/opencode-*.test.*`, `tests/hermes-release.test.mjs`) require `dist/server/plugin.mjs`, `dist/shared/rpc.js`, and `plugins/hermes-tab/gui-experimental.cjs`. Keep `build:legacy` in CI/local verification even though Hermes release packaging (`node scripts/package-release.mjs` without `--legacy`) omits legacy outputs.
- **Standalone Python (GitHub Actions `ubuntu-latest` / `windows-latest` parity):** CI runs `python -m unittest discover -s tests -p 'test_hermes_*.py'` and `'test_studio_telemetry.py'` in a clean Python environment **without** `hermes_cli`, `agent`, or `gateway` on `sys.path` (only `fastapi` and `httpx` installed). Under standalone Python:
  - `tests/test_hermes_pinned_host.py` skips (`@unittest.skipUnless(importlib.util.find_spec("hermes_cli") is not None)`).
  - `HermesHost` exercises its standalone fallbacks (`os.environ` + `.env` parsing in `HermesHost.secret()`, `ImportError` fallback for `hermes_cli.config._expand_env_vars` in `effective_config()`), proving loopback checks like `test_bridge_health_probes_loopback_only_and_classifies_statuses` pass without Hermes core.
  - On a machine where `python3` resolves inside a Hermes venv (which injects `hermes-agent` via an editable `.pth` hook), also test in a clean venv or with `hermes_cli` / `agent` / `gateway` excluded from `sys.path` to reproduce CI.
  - Always invoke `unittest` via `discover -s tests` (or `PYTHONPATH=tests`) so tests importing `test_hermes_host` resolve cleanly.
- **Hermes-runtime verification:** Run inside the active Hermes runtime (`HERMES_HOME=$HOME/.hermes hermes --run-module unittest discover -s tests -p 'test_hermes_*.py'` or with `HERMES_SOURCE_ROOT` set) to execute `tests/test_hermes_pinned_host.py` against real `hermes_cli.runtime_provider`, `runtime_provider_custom`, `agent.auxiliary_client`, and `ResponsesApiTransport`.

### Hermes Admission & Doctor Checks

```bash
# Runtime discovery, manifest parsing, import, and register() check
hermes plugins doctor plugins/hermes-model-studio --ci

# Full catalog admission lint (manifest, capability probe, security scan, desktop surface, no core override, isolation)
hermes plugins validate plugins/hermes-model-studio --json
hermes plugins validate plugins/studio-telemetry --json
hermes plugins validate plugins/studio-command-center --json
# With declared Python dependencies installed into a probe venv:
hermes plugins validate plugins/hermes-model-studio --install-deps
```

> **Sprint 2+ admission baseline:** All three installable Hermes plugins (`model-studio`, `studio-telemetry`, `studio-command-center`) pass `hermes plugins validate` (`ok: true`) with **zero `no core override` failures** and **zero `desktop surface` failures**. `model-studio` reports `isolation.verdict="host"` (`host_ready=true`) via `llm_request` middleware, `studio-telemetry` reports `isolation.verdict="in_process"` (`host_ready=false`, expected because its dashboard API streams SSE/WebSocket), and `studio-command-center` reports `isolation.verdict="host"` (`host_ready=true`, 0 warnings) with its in-process `dashboard/plugin_api.py` ASGI REST proxy for remote Desktop `ctx.rest` calls. `model-studio` still emits `private core imports` (catalog rule 9) reviewer warnings on legacy `studio/generation.py` and `studio/host.py` imports; new code must never add new private imports.

---

## 2. Packaging, Sync & Deployment

### Stage a Native Release Archive
Source must be committed (`git status --porcelain` clean) before packaging:

```bash
node scripts/package-release.mjs dist/releases
```

Verify archive checksums in `SHA256SUMS` and extracted file hashes in `model-studio/release.json`. Do not invoke `build:legacy` or `--legacy` for Hermes releases.

### Sync Desktop Bundle & Live Gateway Hot-Reload
Unified packages ship their UI at `plugins/<id>/desktop/plugin.js`, while the Desktop/Webapp renderer loads from `$HERMES_HOME/desktop-plugins/<id>/plugin.js`. When hot-deploying a rebuilt frontend (`model-studio` or `studio-command-center`), update **both** locations and trigger `Ctrl+K` (or `Cmd+K`) → **Reload desktop plugins**:

```bash
cp plugins/hermes-model-studio/desktop/plugin.js "$HERMES_HOME/plugins/model-studio/desktop/plugin.js"
cp plugins/hermes-model-studio/desktop/plugin.js "$HERMES_HOME/desktop-plugins/model-studio/plugin.js"

cp plugins/studio-command-center/desktop/plugin.js "$HERMES_HOME/plugins/studio-command-center/desktop/plugin.js"
cp plugins/studio-command-center/desktop/plugin.js "$HERMES_HOME/desktop-plugins/studio-command-center/plugin.js"
```

To hot-reload Python plugin code or manifest changes into a running gateway without a full daemon restart, run:

```bash
hermes plugins enable <name>
# Or toggle off/on if already enabled:
hermes plugins disable <name> && hermes plugins enable <name>
```

`hermes plugins enable` / `disable` invokes `activate_plugin_now` / `reload_running_gateway()` (`hermes_cli/plugins_activation.py`), triggering `discover_and_load(force=True)` in the running gateway and notifying `hermes serve` / Desktop backend via `/api/dashboard/agent-plugins/activate`. Gateway hooks/transforms, slash commands, and skills activate immediately; newly registered Python tools and system-prompt sections take effect on the next session.

### Backup Hygiene (Never Store Backups Inside `~/.hermes/plugins/`)
Always place manual or script plugin backups under `$HERMES_HOME/backups/plugins/<timestamp>/` (e.g., `~/.hermes/backups/plugins/20261216T060748Z/`), **NEVER** inside `~/.hermes/plugins/` (such as `model-studio.bak/` or `plugins/backups/`). `hermes_cli/plugins_discovery.py` (`scan_directory`) scans every non-dunder subdirectory of `$HERMES_HOME/plugins/` up to depth 2 for `plugin.yaml`, `plugin.yml`, or `plugin.json`; any backup folder inside `$HERMES_HOME/plugins/` will be discovered as a duplicate or colliding plugin.

### Deploy / Rollback on Oracle Host

```bash
# Atomic upload + smoke check + hermes-gateway.service restart
node scripts/deploy-oracle.mjs [--host hermes-oracle] [--bind <local-ip>] [--no-build] [--skip-restart]

# Rollback to previous release snapshot
node scripts/deploy-oracle.mjs --rollback [release-id] [--host hermes-oracle]
```

### OpenCode Provider Sync (Offline Dry-Run First)

```bash
python3 -B integrations/hermes/sync-opencode-providers-to-hermes.py --dry-run
python3 -B integrations/hermes/sync-opencode-providers-to-hermes.py --check-handoff
```

Never pass `--apply` while the legacy scheduled sync writer is active; `--handoff-confirmed` and explicit target flags are required.

---

## 3. Admission Rules: `no-core-overrides` & Surface Boundaries

Enforced statically by `hermes plugins validate` (`hermes_cli/plugin_validate.py`, `plugin_validate_core_override.py`, `plugin_validate_desktop.py`, and `hermes_cli/data/plugin_api.json`):

1. **No Core Overrides (`no core override` — hard fail) & Zero-Core-Override `llm_request` Middleware:**
   - Never assign, delete, `setattr`, `delattr`, `mock.patch`, or `sys.modules[...]`-rebind any attribute on a Hermes module (`agent.*`, `hermes_cli.*`, `gateway.*`, `providers.*`, `tools.*`, `persistence.*`, `hermes_plugins.*`) or object returned by core.
   - Never mutate private state on core objects (e.g., `mgr._hooks[...]`, `mgr._middleware.clear()`).
   - Extend Hermes only via `PluginContext` registrars (`register_hook`, `register_tool`, `register_command`, `register_rpc`, `register_middleware`, etc.), provider profiles, and Desktop/Dashboard SDK slots.
   - **Model Studio `llm_request` middleware pattern:** `plugins/hermes-model-studio/plugin.yaml` declares `provides_middleware: [llm_request]` alongside `provides_tools: [refresh-models, add-provider]`. `register(ctx)` calls `register_routing(ctx, host=service.host)` (`studio/routing.py`), which registers `llm_request_middleware` via `ctx.register_middleware("llm_request", ...)` and disposes cleanly via `ctx.on_unload(dispose_routing)` — with zero core monkey-patching and no `HERMES_PLUGIN_HOST_PROCESS` rejection. `apply_llm_request(...)` resolves `requested_provider or provider` (disambiguating `"custom"` via configured active provider or unambiguous exact `route_url`), preserves `_PROTECTED_REQUEST_KEYS` (`model`, `messages`, `input`, `tools`) and explicit caller `reasoning`, maps Responses scalar keys (`max_tokens` → `max_output_tokens`, `reasoning_effort` → `reasoning.effort`), and merges `extra_body` / `extra_headers`. Validator outcome: `no core override` passes, `isolation.verdict="host"`, `host_ready=true`.
2. **Public Core Imports Only (`private core imports` — reviewer warning):**
   - Import only modules/symbols allowlisted in `~/.hermes/hermes-agent/hermes_cli/data/plugin_api.json` (e.g., `ctx.*`, `providers`, `tools.registry`, `hermes_constants`, `hermes_state`).
3. **Capability Parity (`declared tools/hooks/middleware` — hard fail):**
   - `plugin.yaml` `provides_tools`, `provides_hooks`, and `provides_middleware` must exactly match what `register(ctx)` registers during the isolated capability probe.
4. **Desktop Surface Lint & esbuild Path Hygiene (`desktop surface` — hard fail):**
   - No `eval()` or `new Function()`.
   - No dynamic `import(...)` of anything other than `@hermes/plugin-sdk` or `react` (no URL-scheme imports, no `<script>` injection).
   - No DOM reach into Hermes internal markup (`document.querySelector('[data-slot|tour|sidebar|testid]...')`), no `document.body` `MutationObserver` (`childList`/`subtree`), and no `<webview>` reach.
   - Avoid raw `window.hermesDesktop` bridge calls and hardcoded colors (`#000`, `rgb(...)`); use `ctx.files` / `ctx.os` / `host.request` and `var(--ui-*)` theme variables.
   - **esbuild relative raw-CSS path hygiene:** Custom esbuild plugins (such as `raw-css-loader` in `plugins/studio-command-center/build.mjs`) MUST pass `path.relative(pluginRoot, absPath).split(path.sep).join("/")` as the virtual module `path` (keeping `absPath` in `pluginData`), so built `desktop/plugin.js` and `dashboard/dist/index.js` never emit `/home/` or `.worktrees/` paths in bundle comments.
5. **No Self-Updaters & Exact-SHA Pinning:**
   - Catalog plugins must never download or overwrite their own files at runtime.

---

## 4. Privacy, Security & Cost Guardrails

- **Zero secrets in repo or handoffs:** Never commit `.env`, API keys, live provider configs, captured conversations, `.hermes-handoff/`, or private `.superpowers/` reports. Use synthetic fixtures in tests.
- **No prompt/response/raw-error retention in telemetry:** `pre_api_request`, `post_api_request`, and `api_request_error` receive raw/sanitized conversation and error fields. Telemetry plugins MUST drop `user_message`, `conversation_history`, `request_messages`, `system_prompt`, `assistant_message`, tool arguments, and raw upstream error strings; persist only IDs, model/provider identifiers, latencies, token buckets, status codes, and sanitized error types.
- **No unapproved paid models or silent probes:** Never add background/automatic model calls, paid provider installs, or auto-verification loops. Model verification remains manual and route-bound (`verificationBegin`).
- **Profile-safe paths:** Always resolve storage via `ctx.state`, `get_hermes_home()`, or `$HERMES_HOME` — never hardcode `~/.hermes/` (multi-profile gateways isolate each profile).
- **Auth-safe UI transport:** Desktop plugins use `ctx.rest('/path')` / `ctx.socket('/events', fn)` (keep a polling fallback because `ctx.socket` is a no-op on OAuth remotes). Web Dashboard plugins use `window.__HERMES_PLUGIN_SDK__.fetchJSON` / `authedFetch` / `buildWsUrl` — never read `window.__HERMES_SESSION_TOKEN__` directly.

---

## 5. Standards-First Catalog Audit (Telemetry & Dashboard Plugins)

Audited manifests under `~/.hermes/hermes-agent/plugin-catalog/` against Hermes SDK (`web/src/plugins/sdk.d.ts`, `AnalyticsPage.tsx`) and hook dispatch (`agent/turn_api_request.py`, `agent/turn_response_intake.py`, `agent/api_request_hooks.py`):

| Plugin | Version | Surface / Hooks | Verdict | Notes & Guardrails |
| --- | --- | --- | --- | --- |
| **`dashboard-button`** | `1.1.0` | Desktop (`desktop/plugin.js`), 0 hooks | **Installed (safe)** | One-click Web Dashboard (`127.0.0.1:9119`) access; zero tokens/keys/network. |
| **`hermes-worker-monitor`** | `0.2.0` | Desktop + `GET /summary`, 0 hooks | **Installed (safe)** | Read-only `kanban.db` + `state.db` counts only; card IDs/titles/args never leave backend; zero egress/tokens. |
| **`ctx-monitor`** | `1.0.0` | Desktop + `dashboard/plugin_api.py`, 0 hooks | **Installed (safe)** | Live `CTX %` + `MEM %` (`MEMORY.md`/`USER.md` char counts only, never contents) via `/api/plugins/ctx-monitor/stats`. |
| **`hermes-token-speed`** | `1.1.0` | Desktop (`desktop/plugin.js`), 0 hooks | **Installed (safe)** | Sliding-window `t/s` recalibrated against `UsageStats`, tool time excluded, TTFT tracked; zero writes/network/hooks. |
| **`token-dashboard`** | `1.1.0` | Desktop (`desktop/plugin.js`), 0 hooks | Optional / Reference | Local `focusedUsage` right pane + status chip; zero storage/network. Skip if `studio-command-center` owns right pane. |
| **`token-cost-meter`** | `1.0.0` | Desktop (`desktop/plugin.js`), 0 hooks | Optional / Reference | Status-bar cost chip + bundled `models.dev` table; overlaps with `token-dashboard` / `studio-command-center`. |
| **`cost-sentinel`** | `1.0.0` | `post_api_request`, `api_request_error`, `post_auxiliary_call`, `pre_llm_call`, tool `cost_report` | Reference / Conditional | Uses Hermes pricing engine + per-profile/fleet SQLite; gate off by default. Check 400-char error truncation vs Studio redaction before enabling. |
| **`token-lens`** | `0.1.0` | `pre/post_api_request`, `pre_llm_call`, `on_session_start/finalize` | **Do not install as-is** | Auto-calls main LLM via `ctx.llm` after 10 sessions unless `evolve_rules: false`; writes to root `HERMES_HOME` (not profile-isolated). |
| **`hermes-telemetry`** | `0.10.0` | 12 hooks (`pre/post_api_request`, `pre/post_tool_call`, `subagent_*`, etc.) | **Do not install as-is** | Default `enforce` mode writes a $5/day budget that blocks tools/crons; fetches OpenRouter pricing; keeps 500-char raw errors; unauthenticated `127.0.0.1` server. |

### Installed Safe Catalog Desktop Plugins (4 Active)

```bash
hermes plugins install dashboard-button --enable
hermes plugins install hermes-worker-monitor --enable
hermes plugins install ctx-monitor --enable
hermes plugins install hermes-token-speed --enable
```

---

## 6. 4-Plugin Studio Architecture & Contracts

### Studio 4-Plugin Topology

| Component / Plugin | Repo Path | Runtime Install Targets | Isolation / Verdict | Responsibilities |
| --- | --- | --- | --- | --- |
| **`model-studio`** | `plugins/hermes-model-studio/` | `$HERMES_HOME/plugins/model-studio/` + `$HERMES_HOME/desktop-plugins/model-studio/plugin.js` | `isolation.verdict="host"`, `host_ready=true` | Python service, RPC (`call`, `cancel`), tools (`refresh-models`, `add-provider`), commands (`/refresh-models`, `/reload-models`), `llm_request` middleware, hidden dashboard API (`dashboard/manifest.json` → `plugin_api.py`). |
| **`local-model-info`** | `plugins/local-model-info/` | Build/source workspace only (not installed into `$HERMES_HOME/plugins/`) | N/A (TS/Solid source + Node core) | Shared TypeScript/Solid source (`src/hermes`, `src/gui`, `src/server`, `src/shared`) compiled by `scripts/build-hermes.mjs` into `plugins/hermes-model-studio/{dist/core.mjs,dist/contract.json,desktop/plugin.js}` (plus legacy `build:legacy`). |
| **`studio-telemetry`** | `plugins/studio-telemetry/` | `$HERMES_HOME/plugins/studio-telemetry/` | `isolation.verdict="in_process"`, `host_ready=false` (SSE/WS streaming) | Zero-core-override collector (`pre/post_api_request`, `api_request_error`, `pre/post_auxiliary_call`, `on_session_start/end`), RPCs (`overview`, `attribution`, `studio_state`), SQLite store, and REST/SSE API (including `/approvals`, `/studio-state`). |
| **`studio-command-center`** | `plugins/studio-command-center/` | `$HERMES_HOME/plugins/studio-command-center/` + `$HERMES_HOME/desktop-plugins/studio-command-center/plugin.js` | `isolation.verdict="host"`, `host_ready=true` | Dual-surface UI + REST proxy: Web Dashboard tab `/studio-command-center` + `header-banner` slot (`dashboard/dist/index.js`, `style.css`), `dashboard/plugin_api.py` (`api: plugin_api.py`) for remote Desktop `ctx.rest` proxying, and Desktop SDK bundle (`desktop/plugin.js`). |

### Why Hermes Built-In Analytics Are Hidden by Default
`web/src/pages/AnalyticsPage.tsx` hides built-in token analytics behind `dashboard.show_token_analytics` (default `false`) because `state.db` counts omit auxiliary calls (compression, titling, vision, MCP routing, plugin LLM), provider retries/fallbacks, and cache writes. `AnalyticsPage.tsx` exposes `<PluginSlot name="analytics:top" />` and `<PluginSlot name="analytics:bottom" />` specifically for plugin-backed observability.

### `studio-telemetry` Hook & Backend Contract
- **Manifest (`plugin.yaml`):** Declare `provides_hooks: [pre_api_request, post_api_request, api_request_error, pre_auxiliary_call, post_auxiliary_call]` (plus `on_session_end` / `subagent_stop` if session rollups are needed) and `provides_tools: []`.
- **Turn-scoped hooks (`agent/turn_api_request.py`, `agent/turn_response_intake.py`, `agent/api_request_hooks.py`):**
  - `pre_api_request`: correlation keys (`task_id`, `turn_id`, `api_request_id`, `session_id`), routing (`platform`, `model`, `provider`, `base_url`, `api_mode`), attempt counters (`api_call_count`, `retry_count`), estimates (`message_count`, `tool_count`, `approx_input_tokens`, `request_char_count`, `max_tokens`), timing (`started_at`).
  - `post_api_request`: same correlation/routing keys + `api_duration`, `started_at`, `ended_at`, `first_chunk_at` (`TTFT = first_chunk_at - started_at`, `None` if non-streaming), `finish_reason`, `response_model`, `response.upstream_provider`, normalized `usage` (`prompt_tokens`, `input_tokens`, `output_tokens`, `cache_read_tokens`, `cache_write_tokens`, `reasoning_tokens`, `total_tokens`), `context_length`, `assistant_content_chars`, `assistant_tool_call_count`, `moa_references`.
  - `api_request_error`: correlation/routing keys + `api_duration`, `status_code`, `retry_count`, `max_retries`, `retryable`, `reason`, `error.type` (discard raw `error.message` if untrusted).
  - `pre_auxiliary_call` / `post_auxiliary_call`: identical shape plus `aux_task` — record with `is_auxiliary=True` so auxiliary traffic is accounted separately without polluting main-turn latency/t/s.
- **Storage & HTTP API:** Persist aggregated metrics in profile-scoped SQLite under `ctx.state.data_dir` (`$HERMES_HOME/plugin-data/studio-telemetry/`). Serve read-only JSON/WS routes via `dashboard/manifest.json` (`"api": "plugin_api.py"`) under `/api/plugins/studio-telemetry/...` (automatically guarded by Hermes auth + profile scoping).

### `studio-command-center` Dual-Surface UI Contract
- **Web Dashboard (`dashboard/manifest.json` + IIFE bundle):**
  - Uses `window.__HERMES_PLUGIN_SDK__` (`sdkVersion: "1.1.0"`) and `window.__HERMES_PLUGINS__.register` / `registerSlot`.
  - Mounts telemetry cards into `analytics:top` / `analytics:bottom` (or a dedicated `tab.path`), fetching via `sdk.fetchJSON("/api/plugins/studio-telemetry/...")` and `sdk.buildWsUrl(...)`.
- **Desktop & Webapp (`desktop/plugin.js`):**
  - Imports ONLY `@hermes/plugin-sdk`, `react`, `react/jsx-runtime`.
  - Reads live focus via `host.state.focusedSessionId`, `focusedSessionOwner`, and `focusedUsage`; calls backend via `ctx.rest(...)` (with polling fallback when `ctx.socket` is a no-op on OAuth remotes); renders with `var(--ui-*)` tokens and retains last-known store across transient focus drops.
