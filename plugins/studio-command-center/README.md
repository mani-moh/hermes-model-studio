# Studio Command Center (`studio-command-center`)

Real-time Mission Control dashboard plugin for Hermes Model Studio, supporting both the **Hermes Web Dashboard Plugin SDK** (`window.__HERMES_PLUGIN_SDK__`) and the **Hermes Desktop Plugin SDK** (`@hermes/plugin-sdk`).

## Views
1. **Live Studio Roster & Activity** — live status for specialist profiles (`studio-systems`, `studio-frontend`, `studio-qa`, `studio-tooling`, `studio-ops`), assigned provider+model, active branch/worktree, current Kanban task, live activity stream, and recent commits/artifacts.
2. **Work & Roadmap Board** — interactive Kanban swimlanes for `hermes-model-studio` (dependencies, blockers, reprioritize/unblock/pause/reclaim controls), test/build health panel, and Oracle Service + Loopback Bridge + Key Vault health matrix.
3. **Integrated Cost & Telemetry Console** — token breakdown (input/output/reasoning/cache-read/cache-write/hit-ratio), estimated vs actual USD, cache savings, burn rate (`$/hr`, `$/day`, 30d forecast), configurable soft/hard budget alerts, 6-dimension sortable attribution table with CSV export, and TTFT/p50/p95/tok-s/429 health panel wired to `/api/plugins/studio-telemetry` with graceful empty/loading states.
4. **Operator Action Center** — prominent Pending Model/Provider Approval Gate banner & table, filterable live worker log viewer (Gateway + per-task Kanban logs), and confirmation-gated safe operator actions.

### Approval gate capability boundary

Approval rows are read-only projections of Kanban review and human-blocked tasks. The telemetry plugin does not have a supported public Kanban transition API, so it does not accept approval decisions; the Operator approval panel deliberately provides no Approve/Reject or Unblock control and never changes a gate's status locally. This boundary does not cover the separate Board view's existing task actions. Use the copied `hermes kanban ... show <task-id>` command to inspect the task. For a still-active review rejection, the supported CLI path is `hermes kanban request-changes <task-id> '<reason>'`; a successful review must remain with its designated reviewer and normal completion lifecycle. For a still-pending human-input block (not a dependency or other block), inspect first, then use `hermes kanban unblock <task-id> --reason '<reason>'` and verify the task state by re-reading it. The approval panel does not execute these commands. Include `--board <board-slug>` after `hermes kanban` when operating on a named board.

## Development & Verification

```bash
npm run typecheck --prefix plugins/studio-command-center
npm run build --prefix plugins/studio-command-center
npm test --prefix plugins/studio-command-center
```
