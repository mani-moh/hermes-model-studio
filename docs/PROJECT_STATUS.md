# Model Studio — current project status

Snapshot: 2026-12-22 15:39 UTC
Verified source: `1228cc6bc04da491e4d1c8c708a9df43326c42a6`; [PR #7](https://github.com/mani-moh/hermes-model-studio/pull/7) merged at 15:36 UTC.
Endpoint routing is merged. Independent review and its supplemental test-only review passed; exact-head pre-merge checks and all three post-merge CI jobs passed. Installed Desktop/Webapp acceptance remains separate and open.
Release: `v1.1.0` experimental and unpublished; `v1.0.0` remains the latest published release.

## Status at a glance

```text
MERGED SOURCE + CI   [██████████] PR #7; Ubuntu, Windows, legacy all pass
LOCAL TESTS          [██████████] current endpoint slice passes local gates
PLUGIN ADMISSION     [████████░░] validator/Doctor pass; warnings remain
APPROVAL PANEL       [██████████] merged; truthful read-only contract
ENDPOINT CONTROLS    [██████████] reviewed and merged; installed acceptance separate
INSTALLED ACCEPTANCE [██░░░░░░░░] open (Issue #1)
LIVE MODEL PROBES    [░░░░░░░░░░] none; no exact bounded-spend approval recorded
V1.1.0 RELEASE       [░░░░░░░░░░] held until acceptance gates close
```

Bars show gate state, not feature-completion percentages. Merged source and green CI do not establish deployment or installed Desktop/Webapp acceptance.

## Latest verified evidence

| Gate | Result | Scope / caveat |
| --- | --- | --- |
| GitHub post-merge CI | 3/3 jobs passed | Run [51097781146](https://github.com/mani-moh/hermes-model-studio/actions/runs/51097781146), exact head `1228cc6`: Ubuntu, Windows, unsupported legacy smoke check |
| Native/shared Node | 218 passed | Full prescribed local suite; combined run with the mounted GUI passed 272/272 |
| Mounted legacy GUI | 54 passed | Inspector behavior, in-flight provider-update race, and standalone UI harness |
| Hermes Python runtime | 127 passed, 1 skipped | Full `test_hermes_*.py` in the Hermes venv; the real builder regression runs here |
| Python CI parity | 121 passed, 7 skipped | Clean Python 3.12 venv with only `fastapi` and `httpx`; runtime-dependent pinned tests and real-builder test skip |
| Typecheck + native/legacy builds | Passed | `local-model-info`; native output contains no worktree path leak |
| Migration fixtures | 20 run, 5 skipped | Synthetic fixtures only; no real migration |
| Plugin Doctor / admission | Passed with warnings | Two generated-bundle cautions and seven private-core-import compatibility warnings remain |
| Telemetry + Command Center validators | Passed | Zero warnings on those two plugins |
| Endpoint route regression tests | 17 generation; 14 routing; 48 service passed | Real Hermes builder in runtime; standalone CI gate, all legacy transports vs conflicting metadata, per-model precedence, and direct/event cache invalidation covered |
| Independent endpoint review | Passed | Fresh review approved routing/cache behavior with no security or logic defects; supplemental review approved the test-only detector persistence wait hardening |

No paid or live provider inference was performed.

## Current substantive change — endpoint routing and bounded tests

```text
model settings ── per-model endpoint ──┐
provider settings ─ provider default ───┼─> resolved route ─> bounded quick test
explicit metadata ─ automatic hint ────┘                      (max 32 output tokens)
                  detection sends no provider request          live probes still gated
```

PR #7 adds Chat Completions, Codex Responses, and Hermes-native Anthropic Messages choices, plus provider-level defaults. Automatic endpoint resolution uses explicit model/provider configuration before unambiguous cached metadata; detection is metadata-only and makes no provider request. The inspector labels this as configuration plus metadata. Valid provider `api_mode` and legacy `transport` beat conflicting metadata consistently, while per-model choices remain higher priority. Legacy OpenCode models do not accept the Anthropic Messages choice. Quick-test coverage uses the real Hermes kwargs builder for a generic `/v1` Anthropic proxy, where that builder otherwise omits `max_tokens`; the selected route applies a strict output cap. Provider edits, endpoint changes, refreshes, and provider/model endpoint events invalidate cached inspector route results; signaled endpoint reads bypass host-level in-flight dedupe, and Solid cleanup prevents an obsolete response from repainting the inspector. The real-builder-only regression is skipped in standalone Python and runs in the Hermes runtime.

Status: merged in PR #7 at `1228cc6`. Local code/build/test gates pass in both Hermes runtime and clean Python CI parity; both independent reviews and exact-head pre-merge CI passed. Post-merge CI also passed all three jobs. Synthetic fixtures are not live-provider verification, and deployment/installed acceptance is not yet established for this source.

## Approval-panel fix merged in PR #6

```text
BEFORE: Approve/Reject → unsupported POST → failed remote write
                                         └─ local pill still claimed success

AFTER:  GET /approvals → read-only rows + decision_writes_supported=false
                       └─ validated Copy Inspect command → human/reviewer CLI
                          no decision POST; no optimistic status mutation
```

PR [#6](https://github.com/mani-moh/hermes-model-studio/pull/6) merged at `b0410ff` at 10:40 UTC. Kanban task `t_be4296c2` was independently approved and completed. The panel now provides honest read-only guidance; durable approval transitions were not implemented. This does not certify separate Board-tab actions or installed UX.

## Open gates and risks

1. **Installed acceptance — OPEN.** [Issue #1](https://github.com/mani-moh/hermes-model-studio/issues/1) tracks current-source Webapp/native Desktop behavior, endpoint editing, theme checks, and deployed-byte parity.
2. **Endpoint controls — MERGED.** Provider `transport` precedence, stale endpoint-cache, in-flight provider-event, CI test-import, and flaky test-wait findings were corrected and independently reviewed. PR #7 and its post-merge CI pass; installed acceptance remains open.
3. **Admission warnings — REVIEW.** Doctor/validator pass, but Model Studio still has two generated-text cautions and seven private-import warnings. This is not warning-free admission.
4. **Live verification — NOT RUN.** No exact provider/model pair with bounded spend approval was established for this slice. Synthetic adapter tests are not live verification; no paid probes are authorized by this status update.
5. **v1.1.0 release — HELD.** Keep unpublished until installed acceptance and release/package/deployment gates are complete.

## Publication state

```text
PR #3     MERGED ── runtime/test fixes
PR #4     MERGED ── status/docs refresh
PR #5     MERGED ── offline visual status dashboard
PR #6     MERGED ── read-only approval panel
PR #7     MERGED ── endpoint routing and bounded tests
source    1228cc6bc04da491e4d1c8c708a9df43326c42a6
CI        51097781146 ── all three post-merge jobs passed
Issue #1  open ── installed acceptance
release   v1.0.0 latest; v1.1.0 experimental/unreleased
```

## Next roadmap sequence

1. Completed: independent endpoint-routing review, scoped publication, and PR #7 merge.
2. Completed: exact-head Linux/Windows/legacy checks before merge and post-merge CI.
3. Continue Issue #1 installed acceptance separately; local synthetic tests cannot close it.
4. Reduce or bound admission warnings without weakening validation.
5. Keep live provider/model verification pending until exact pairs and bounded cost approval are explicit; then report catalog, route, synthetic-wire, and live inference evidence separately.
6. Release v1.1.0 only after installed acceptance and release/rollback gates pass.

The companion [offline visual status dashboard](PROJECT_STATUS.html) shows the same evidence and dependency path. It is a snapshot, not a live monitor. This report records the verified endpoint implementation commit; later documentation-only commits do not imply a newer deployment or release.
