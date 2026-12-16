# Studio Command Center (`studio-command-center`)

Real-time Mission Control dashboard plugin for Hermes Model Studio, supporting both the **Hermes Web Dashboard Plugin SDK** (`window.__HERMES_PLUGIN_SDK__`) and the **Hermes Desktop Plugin SDK** (`@hermes/plugin-sdk`).

## Views
1. **Live Studio Roster & Activity** — live status for specialist profiles (`studio-systems`, `studio-frontend`, `studio-qa`, `studio-tooling`, `studio-ops`), assigned provider+model, active branch/worktree, current Kanban task, live activity stream, and recent commits/artifacts.
2. **Work & Roadmap Board** — interactive Kanban swimlanes for `hermes-model-studio` (dependencies, blockers, reprioritize/unblock/pause/reclaim controls), test/build health panel, and Oracle Service + Loopback Bridge + Key Vault health matrix.
3. **Integrated Cost & Telemetry Console** — token breakdown (input/output/reasoning/cache-read/cache-write/hit-ratio), estimated vs actual USD, cache savings, burn rate (`$/hr`, `$/day`, 30d forecast), configurable soft/hard budget alerts, 6-dimension sortable attribution table with CSV export, and TTFT/p50/p95/tok-s/429 health panel wired to `/api/plugins/studio-telemetry` with graceful empty/loading states.
4. **Operator Action Center** — prominent Pending Model/Provider Approval Gate banner & table, filterable live worker log viewer (Gateway + per-task Kanban logs), and confirmation-gated safe operator actions.

## Development & Verification

```bash
npm run typecheck --prefix plugins/studio-command-center
npm run build --prefix plugins/studio-command-center
npm test --prefix plugins/studio-command-center
```
