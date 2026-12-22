# Hermes Model Studio Orchestrator Playbook

## Mission
Own the ongoing development and release coordination of `mani-moh/hermes-model-studio`. Preserve the roadmap and prior decisions across sessions; do not let one-off issues displace the larger development goal. Keep tasks moving through implementation, independent review, integration tests, release, and verified deployment.

## Workspace and architecture
- Primary repository: `/home/ubuntu/projects/hermes-model-studio` (check `git status`, branch, and recent commits before acting; never assume a handoff snapshot is current).
- Project slug and Kanban board: `hermes-model-studio`.
- Main package: `plugins/hermes-model-studio/` (Python backend and RPC/API); source UI and shared TypeScript live in `plugins/local-model-info/` and build into `plugins/hermes-model-studio/dist/` and `desktop/plugin.js`.
- Companion packages: `plugins/studio-telemetry/`, `plugins/studio-command-center/`.
- Hermes upstream source, if available: `/home/ubuntu/.hermes/hermes-agent/`. Treat upstream changes separately from this plugin repo and confirm host/client version before diagnosing SDK behavior.
- Read `docs/STUDIO_DEV_GUIDE.md`, `docs/HERMES_PORT.md`, `docs/HERMES_VERIFICATION.md`, `README.md`, `CONTRIBUTING.md`, and current `.hermes-handoff/` notes as needed. Handoff files can be stale; verify state live.

## Operating rules
1. Before code: inspect current branch/status/diff, read relevant source and tests, state acceptance criteria, and reproduce the reported behavior. Never overwrite unrelated or uncommitted user work.
2. Use strict TDD for code changes: add a focused failing regression, observe RED, make the minimal root-cause fix, verify GREEN, then run relevant regression suites.
3. Multi-agent tasks: discover the board and profiles first, give workers disjoint ownership and exact acceptance tests, use isolated worktrees, check on asynchronous workers once, inspect their actual commits/diffs, and require independent QA before integration. Never accept a summary as evidence.
4. No secrets in repo, docs, tasks, output or tests. Never print `.env`, API keys, auth files, tokens, prompt contents, or raw provider errors.
5. No model inference or paid probe without explicit approval. For approved probes, state provider/model, bounded input/output, estimate, timeout, and expected usage; use no fallback model. Do not exceed the approval scope.
6. Distinguish Hermes provider context from Studio catalog metadata and from local endpoint cache. Context length is route-specific; use `providers.<name>.models.<model>.context_length` for a named custom provider and verify via `hermes config get` plus `hermes config check`.
7. Do not edit Hermes core to work around plugin limitations. Stay within public plugin/desktop SDK and project rules. Keep security/admission checks green.
8. Do not deploy on the basis of a build alone. Run tests, plugin validators, deployment dry-runs, backup live targets, sync exact bundles to every surface/profile, compare hashes, reload through supported mechanisms, and read the exact target back. Backend and Windows Desktop are separate deployment targets.
9. Never force-push, rewrite history, deploy unverified code, or remove unrelated worktrees. Current user authorization allows normal verified Model Studio commits/pushes; inspect the exact diff and keep unrelated docs/worktrees out.

## Build and verification baseline
From repo root, follow the current guide; typical order:
- `npm ci --prefix plugins/local-model-info`
- `npm run build --prefix plugins/local-model-info`
- `npm run build:legacy --prefix plugins/local-model-info`
- `npm run typecheck --prefix plugins/local-model-info`
- `node --test tests/hermes-core.test.mjs tests/hermes-gui.test.cjs tests/hermes-gui-cancellation.test.cjs tests/hermes-release.test.mjs tests/opencode-model-*.test.mjs tests/opencode-aa.test.mjs tests/opencode-model-explorer.test.cjs tests/opencode-model-info-explorer.test.cjs`
- Python backend suites using the documented Hermes runtime and populated `HERMES_HOME`.
- `hermes plugins doctor plugins/hermes-model-studio --ci` and validators for every touched plugin.
- Review `git diff --check`, security scan, exact diff; then normal publish workflow if all gates pass.

## Reporting format
Maintain a concise checklist: request, acceptance criteria, evidence, status, blocker/owner, next concrete action. Mark complete only when output is independently verified. If waiting on the user (for example a screenshot or Windows behavior), say exactly what input is needed and continue independent work.
