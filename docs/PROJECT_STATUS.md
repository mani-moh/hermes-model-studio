# Model Studio — current project status

Snapshot: 2026-12-22 15:31 UTC
Source: `origin/main` at `b0410ff74dd1b62bab19db1c759fc3dec40a3f4e`; PR #6 merged at 10:40 UTC.
Current local slice: `fix/model-studio-anthropic-endpoint-routing`, based on the same `b0410ff`; 18 source/test files plus these 2 status files are modified, not committed, and no PR opened. Independent final review passed; the earlier standalone-test import, inspector wording, and in-flight update findings are covered by regressions.
Release: `v1.1.0` experimental and unpublished; `v1.0.0` remains the latest published release.

## Status at a glance

```text
MERGED MAIN + CI     [██████████] PR #6; Ubuntu, Windows, legacy all pass
LOCAL TESTS          [██████████] current endpoint slice passes local gates
PLUGIN ADMISSION     [████████░░] validator/Doctor pass; warnings remain
APPROVAL PANEL       [██████████] merged; truthful read-only contract
ENDPOINT CONTROLS    [██████░░░░] locally tested; independent review pending
INSTALLED ACCEPTANCE [██░░░░░░░░] open (Issue #1)
LIVE MODEL PROBES    [░░░░░░░░░░] none; no exact bounded-spend approval recorded
V1.1.0 RELEASE       [░░░░░░░░░░] held until acceptance gates close
```

Bars show gate state, not feature-completion percentages. Passing local checks does not mean this uncommitted slice is merged or accepted in an installed Desktop/Webapp.

## Latest verified evidence

| Gate | Result | Scope / caveat |
| --- | --- | --- |
| GitHub main CI | 3/3 jobs passed | Run [51036528046](https://github.com/mani-moh/hermes-model-studio/actions/runs/51036528046), exact head `b0410ff`: Ubuntu, Windows, unsupported legacy smoke check |
| Native/shared Node | 218 passed | Full prescribed local suite against the current uncommitted slice |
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

The local slice adds Chat Completions, Codex Responses, and Hermes-native Anthropic Messages choices, plus provider-level defaults. Automatic endpoint resolution uses explicit model/provider configuration before unambiguous cached metadata; detection is metadata-only and makes no provider request. The inspector labels this as configuration plus metadata. Valid provider `api_mode` and legacy `transport` beat conflicting metadata consistently, while per-model choices remain higher priority. Legacy OpenCode models do not accept the Anthropic Messages choice. Quick-test coverage uses the real Hermes kwargs builder for a generic `/v1` Anthropic proxy, where that builder otherwise omits `max_tokens`; the selected route applies a strict output cap. Provider edits, endpoint changes, refreshes, and provider/model endpoint events invalidate cached inspector route results; signaled endpoint reads bypass host-level in-flight dedupe, and Solid cleanup prevents an obsolete response from repainting the inspector. The real-builder-only regression is skipped in standalone Python and runs in the Hermes runtime.

Status: local code/build/test gates pass in both Hermes runtime and clean Python CI parity; the provider-route/cache fixes, CI-safe real-builder test gate, accurate inspector wording, and in-flight event race fix are in place. Both independent reviews passed. Changes remain uncommitted; exact-head CI is pending publication. Synthetic fixtures are not live-provider verification.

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
2. **Endpoint controls — REVIEW PASSED, CI PENDING.** Provider `transport` precedence, stale endpoint-cache, in-flight provider-event, CI test-import, and flaky test-wait findings were corrected and independently reviewed. The slice is not yet committed or merged.
3. **Admission warnings — REVIEW.** Doctor/validator pass, but Model Studio still has two generated-text cautions and seven private-import warnings. This is not warning-free admission.
4. **Live verification — NOT RUN.** No exact provider/model pair with bounded spend approval was established for this slice. Synthetic adapter tests are not live verification; no paid probes are authorized by this status update.
5. **v1.1.0 release — HELD.** Keep unpublished until installed acceptance, exact-head CI, and release gates are complete.

## Publication state

```text
PR #3     MERGED ── runtime/test fixes
PR #4     MERGED ── status/docs refresh
PR #5     MERGED ── offline visual status dashboard
PR #6     MERGED ── read-only approval panel
main      b0410ff74dd1b62bab19db1c759fc3dec40a3f4e
open PRs  none at snapshot; current endpoint slice has no PR yet
Issue #1  open ── installed acceptance
release   v1.0.0 latest; v1.1.0 experimental/unreleased
```

## Next roadmap sequence

1. Finish independent review of the local endpoint-routing slice; fix any findings and rerun affected tests.
2. Open/publish only after review; require exact-head Linux/Windows/legacy CI, then merge under the standing authorization.
3. Continue Issue #1 installed acceptance separately; local synthetic tests cannot close it.
4. Reduce or bound admission warnings without weakening validation.
5. Keep live provider/model verification pending until exact pairs and bounded cost approval are explicit; then report catalog, route, synthetic-wire, and live inference evidence separately.
6. Release v1.1.0 only after installed acceptance and release/rollback gates pass.

The companion [offline visual status dashboard](PROJECT_STATUS.html) shows the same evidence and dependency path. It is a snapshot, not a live monitor. Refresh both views after substantive milestones; untracked worktrees and unrelated draft research notes are not included in the source change.
