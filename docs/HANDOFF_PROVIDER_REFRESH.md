# Handoff: automatic provider/model list refresh defects

Date: 2026-12-22
Branch: `fix/provider-catalog-refresh` (based on `origin/main` = `e45f603`)
State: TDD RED — three regression tests are committed and fail; implementation has NOT started.
Skill to follow: `hermes-model-studio-dev` (build/test order, admission rules) and `test-driven-development`.

## Project state at handoff

- Repo: `mani-moh/hermes-model-studio`. `origin/main` = `e45f603` (PR #8). PRs #3–#8 are merged; latest post-merge CI run 51101423787 is green (Ubuntu, Windows, legacy smoke).
- Endpoint routing (PR #7), endpoint-cache invalidation, in-flight race protection, inspector wording, and the flaky test-wait hardening are all merged.
- This branch adds ONLY the failing tests (RED) plus this document. The implementation is the next agent's job.
- Standing user authorization: automatic commits/pushes/merges after review + exact-head CI pass. Live provider probes still require explicit per-pair cost approval — do not run them.
- v1.1.0 release is HELD. Installed Desktop/Webapp acceptance is a separate, still-open gate (issue #1).

## User-visible bug being fixed

"The automatic provider model list and info refresh seems broken."

Three defects were confirmed by direct reproduction against the merged main tree (no live providers were contacted; `StudioService._discover` was patched with synthetic fixtures). Repro transcript of the current behavior:

```
Passive catalog: ['one'] discovery calls: 0          # catalog read never triggers discovery
Catalog refresh: ['one'] discovery calls: 1 failure fields: []   # refresh failure invisible
Upstream model count: 2 catalog: ['active', 'retired']
Upstream model count: 1 catalog: ['active', 'retired']           # retired model never removed
```

### Defect 1 — passive catalog never triggers discovery

`studio/service.py` `_dispatch("catalog")` (around line 278) only runs `providerRefresh` when
`input.refresh` is true. The GUI (`studioStore.ts loadCatalog`, `StudioDialog.tsx` onMount) opens
Studio with `loadCatalog(false)`, so opening the dialog reads only cached state:
`_catalog_key`/`_normalized_catalog_cached` serve whatever was on disk. Providers whose upstream
model list changed are never re-queried unless the user manually clicks Refresh, and even then only
if they pass the eligibility filter (see defect 3 note).

### Defect 2 — refresh failures are silently swallowed

`_dispatch("catalog")` calls `self._provider("providerRefresh", ...)` and discards its result; the
catalog response carries no failure/error/warning fields, and `_provider("providerRefresh")` maps every
provider failure to the generic string `"Provider discovery failed. Previous models were retained."`
(`service.py` ~line 696) without naming the provider. The GUI then shows "Updated <time> · N models"
as if the refresh succeeded. The per-provider Reload button in ProvidersTab surfaces failures (it
reads `res.errors[0]`), which is the current workaround.

### Defect 3 — successful refreshes never retire removed models

`studio/host.py` `discovered_entry()` (~line 269) only does `models.setdefault(item["id"], {})` —
it merges new IDs and never deletes IDs the upstream no longer returns. Reproduced: provider goes
from `[retired, active]` to `[active]`; catalog still shows both. A model the user explicitly
configured (non-empty model config) must be preserved; only provider-managed, empty-config IDs
previously discovered by us should be removable.

## Committed RED tests (all currently fail — run to see RED)

```bash
# from the worktree root; build first per the skill if running the full suites
PYTHONPATH=tests python3 -m unittest \
  test_hermes_service.ServiceTests.test_catalog_reports_refresh_failure_without_dropping_existing_models \
  test_hermes_service.ServiceTests.test_automatic_catalog_refresh_checks_only_due_enabled_providers \
  test_hermes_host.HermesHostTests.test_discovery_removes_only_retired_provider_managed_models
```

Observed failures at handoff:

1. `test_catalog_reports_refresh_failure_without_dropping_existing_models` —
   `providerRefresh` key missing from catalog result (`None != 1`).
2. `test_automatic_catalog_refresh_checks_only_due_enabled_providers` —
   `providerRefreshDue` missing (`None is not true`); passive catalog calls `_discover` zero times
   but reports nothing due; `autoRefresh` input is rejected/ignored.
3. `test_discovery_removes_only_retired_provider_managed_models` —
   `retired` survives the second merge; expected exact dict
   `{'manual': {}, 'edited': {'name': 'Pinned'}, 'replacement': {}}`.

The tests encode the target contract:

- `catalog` response gains optional `providerRefreshDue: boolean` (some enabled provider's cached
  discovery is stale past a TTL) and, when a refresh ran during the call,
  `providerRefresh: {failures, errors, warnings, updatedProviderIds, totalModels}`.
- `catalog` input accepts `autoRefresh: boolean`: refresh ONLY the enabled providers whose cached
  discovery is stale (TTL), not every provider on every open (cost bound). Explicit `refresh: true`
  keeps its current force-all semantics but must now surface the refresh outcome.
- A disabled provider (`discover_models: false` or a `providerDiscoverOverrides` false override) is
  never auto-refreshed; a provider with zero `_discover` calls after an autoRefresh pass that had a
  due provider is a bug.
- Retired-model removal only touches provider-managed empty-config IDs (see managed-IDs design).

## Implementation design (drafted, not yet applied)

An earlier draft patch was prepared but never landed (its apply failed on stale context). Key pieces:

### studio/host.py

- `discovered_entry(entry, discovery, *, managed=None)`: when `managed` (a set of provider-managed
  model IDs) is provided, drop `managed - incoming_ids` (retired) before setdefault; keep any model
  with a non-empty user config, and intersect/update `managed` with the new ID set. Models with
  user-edited config (`!= {}`) must never be deleted even if retired upstream — downgrade them to
  "kept by user config".
- New helper `discovery_enabled(identity, entry, overrides)`: centralizes the eligibility check
  currently duplicated in `providerRefresh` and `list_providers`
  (override if bool else `entry.get("discover_models", not explicit)`), and returns False for
  entries without an entry_url.
- `HermesHost.merge_discovery`/`save_provider`: compute the managed ID set from the prior discovery
  cache snapshot (`_managed_discovery_ids`): read
  `hermes:discovery:v1[json.dumps([workspace, identity])]`; if the cached baseURL matches the entry's
  current URL, the managed set = cached `managedModelIDs` if present, else (legacy cache without the
  field) fall back to `nativeModels` IDs when `entry["models_discovered"] is True`, else empty set
  (legacy ambiguous entries are kept, never auto-deleted). Pass `managed=` through
  `discovered_entry` and store `managedModelIDs: sorted(managed)` in `cache_discovery` payloads.
- `list_providers`: use `discovery_enabled`, and include `refreshedAt` from the cached discovery
  `fetchedAt` so the UI can show staleness; guard `dynamic` cache staleness by baseURL+identity.

### studio/service.py

- Constants: `_DISCOVERY_TTL_MS = 15 * 60_000` (stale threshold), `_DISCOVERY_RETRY_SECONDS = 5 * 60`
  (failure backoff).
- `_discovery_attempts: OrderedDict[(home, workspace, providerID)] = (fingerprint, monotonic_time)`
  capped at ~1024, and `_discovery_in_flight: set` to dedupe concurrent refreshes of the same
  provider (the gateway is a shared process; two chats opening Studio must not double-discover).
- New `_discovery_targets(entries, *, identity=None, stale_only=False)`: eligibility + (when
  `stale_only`) staleness = cached discovery exists, matches current baseURL+`discovery_identity`
  fingerprint, and `fetchedAt` within TTL; retry backoff after a failure.
- `_dispatch("catalog")`: when `input.refresh` → force refresh all eligible; when `input.autoRefresh`
  → `_provider("providerRefresh", {}, stale_only=True)`; attach
  `providerRefreshDue` (computed from `_discovery_targets(entries, stale_only=True)` without running
  discovery, skipped when `catalogOnly` is set) and the refresh summary to the returned catalog,
  including cache hits (`with_discovery(hit)`). RequestToken (long-call token) should also be used
  for catalog calls that carry refresh/autoRefresh so the dashboard can show a running request.
- `_provider("providerRefresh", ..., stale_only)`: iterate `_discovery_targets`; per-provider
  `try/except` keeps the "previous models were retained" semantics but the error string must name
  the provider (`f"{key}: provider discovery failed. Previous models were retained."`); on cancelled,
  stop cleanly; only `_catalog_purge()` when something actually updated; record success/failure
  attempt times; a 75s monotonic deadline bounds the auto-refresh pass.
  `studio/process.py` already gives `discover`/`providerTest` a 105s subprocess timeout — do not
  lower it.
- `test_hermes_pinned_host.py` line ~127 expects `providerSave` with an unapproved origin to raise
  `approval_required` — do not change approval semantics in this work.

### RPC contract + GUI

- `plugins/local-model-info/src/shared/rpc.ts`: extend the `catalog` method input with
  `autoRefresh: { type: "boolean" }` (keep `additionalProperties: false`), and output stays
  `type: "object"`. Update the mirrored schema wherever `StudioRpc` re-declares it, and
  `plugins/hermes-model-studio` contract copy if one exists (check `dist/contract.json` build inputs).
- `shared/types.ts`: `CatalogResponse` gains `readonly providerRefreshDue?: boolean;` and
  `readonly providerRefresh?: { failures: number; errors: string[]; warnings: string[];
  updatedProviderIds: string[]; totalModels: number; }`.
- `studioStore.ts loadCatalog`: when the response reports `providerRefresh.failures > 0`, set the
  catalog status to a visible failure line (mirror the ProvidersTab toast style: include
  `errors[0]`), while keeping models selectable. When `providerRefreshDue` is true and the load was
  passive (not refresh/force), trigger one `loadCatalog` variant that passes `autoRefresh: true`
  (fire-and-forget, guarded so at most one auto-refresh is in flight per store instance).
- `StudioDialog.tsx` main Refresh button (`loadCatalog(true)` path) already reloads; with the new
  backend fields its failure line becomes visible without further work — verify via the mounted GUI
  harness (`tests/hermes-gui.test.cjs` "reopening Model Studio" test is the pattern to extend).
- Add GUI-harness regression(s): auto-refresh fires exactly once when due; failure line renders;
  a second passive open within the freshness window does NOT re-trigger discovery. Use the bounded
  real-time wait helper (`untilAsync`-style) for anything timer-driven, per the skill's async-wait
  rule.

### Caching interactions to respect

- `catalog` normalized-cache key (`service.py` ~line 285) includes settings slice + catalogOnly.
  `providerRefreshDue` is time-dependent and must be computed OUTSIDE the cached payload (apply it
  in `with_discovery` after cache retrieval, as designed), otherwise the cached hit freezes
  staleness for up to 60s — acceptable for `Due` but never cache the refresh summary itself into the
  normalized entry. A cache hit after `refresh:true` must still carry the fresh refresh summary
  computed during that same call (compute `refresh` first, then pass into `with_discovery`).
- `models_discovered` flag, `discovery_identity` fingerprint, and workspace-scoped cache keys
  (`json.dumps([workspace, identity])`) are the existing identity primitives — reuse them; do not
  invent a new cache namespace.
- `opencode-model-info.test.mjs` (legacy standalone host) exercises `methods.catalog` including
  `refresh: true` failure semantics (line ~196) — after the service change, run that suite to make
  sure the legacy host's separate implementation (if untouched) still conforms.

## Verification checklist (from the dev skill — run all of it before publishing)

```bash
npm ci --prefix plugins/local-model-info
npm run build --prefix plugins/local-model-info
npm run build:legacy --prefix plugins/local-model-info
npm run typecheck --prefix plugins/local-model-info
node --test tests/hermes-core.test.mjs tests/hermes-gui.test.cjs tests/hermes-gui-cancellation.test.cjs tests/hermes-release.test.mjs tests/opencode-model-*.test.mjs tests/opencode-aa.test.mjs tests/opencode-model-explorer.test.cjs tests/opencode-model-info-explorer.test.cjs
# + mounted GUI harness: NODE_PATH=<main-repo>/plugins/local-model-info/node_modules node --test tests/opencode-model-info-gui.test.cjs
HERMES_HOME="$HOME/.hermes" hermes --run-module unittest discover -s tests -p 'test_hermes_*.py'
# standalone parity venv (fastapi+httpx only, PYTHONPATH unset) — same suite must pass
hermes plugins doctor plugins/hermes-model-studio --ci
hermes plugins validate plugins/hermes-model-studio
```

Publication path: scoped branch → PR (body summarizing the three defects + contract additions) →
exact-head CI (Ubuntu/Windows/legacy) → merge under the standing authorization → post-merge CI check →
refresh `docs/PROJECT_STATUS.md` + `.html` from the merged tree. Keep installed-acceptance and
live-probe gates OUT of the merge claims.

## Known traps

- `provider-service.ts` (legacy OpenCode server) has its own refreshLocked implementation with
  concurrency pooling — that is the OpenCode plugin, NOT the Hermes backend; do not "fix" it here.
  The defects live in `plugins/hermes-model-studio/studio/{service,host}.py` and the native GUI.
- The catalog normalized cache dedupe (`_normalized_catalog_cached`) returns early — any new
  response fields must be added after that early return or they get frozen into the cache.
- Two chats share one gateway process: `_discovery_in_flight` must be process-global on the service
  instance (it is, via `self`), and the auto-refresh pass must tolerate `cancelled` from a closing
  plugin without corrupting `_discovery_attempts`.
- Python standalone CI has no `agent`/`hermes_cli` modules — any test importing them needs the
  `skipUnless(importlib.util.find_spec("agent")...)` guard (existing pattern in
  `test_hermes_generation.py`).
- `plugins/local-model-info/node_modules` in this worktree is a SYMLINK to the main repo's
  node_modules (untracked) — it is NOT committed; `npm ci` in CI rebuilds it.

## Where everything lives

- Merged baseline: `origin/main` `e45f603` (this branch's base).
- This branch: RED tests in `tests/test_hermes_service.py` (+2) and `tests/test_hermes_host.py` (+1),
  this document, and nothing else.
- Historical investigation transcript with exact repro commands is in the Hermes session history
  (session `20261215_225744_482ac6`); a full chat recovery bundle with brief/instructions/timeline/
  state/gaps is at `~/hermes-recovery/20261215_225744_482ac6/` on the agent box (not part of the repo).
- Open release gate: GitHub issue #1 (installed Desktop/Webapp acceptance). v1.0.0 is the only
  published release; do not publish v1.1.0 from this branch without the release gates.
