# Model Studio — current project status

Snapshot: 2026-12-22
Source: `main` at `b0410ff74dd1b62bab19db1c759fc3dec40a3f4e` (PR #6 merged; evidence checked 10:42 UTC)
Release: `v1.1.0` experimental and unpublished; `v1.0.0` remains the latest published release.

## Status at a glance

```text
SOURCE & TESTS       [██████████] verified locally
PLUGIN ADMISSION     [██████████] validator/Doctor pass; warnings remain
GITHUB CI            [██████████] Ubuntu + Windows + legacy pass on b0410ff
APPROVAL PANEL       [██████████] reviewed + merged; read-only guidance
INSTALLED ACCEPTANCE [██░░░░░░░░] partial / open (Issue #1)
V1.1.0 RELEASE       [░░░░░░░░░░] not released
LIVE MODEL PROBES    [░░░░░░░░░░] none performed
```

Bars are gate indicators, not feature-completion percentages. A passing build or validator is not proof that installed Desktop/Webapp behavior is accepted.

## Latest verified evidence

| Gate | Result | Scope / caveat |
| --- | --- | --- |
| Native/shared Node | 217 passed | Recorded runtime-fix baseline; PR #6 post-merge CI also passed |
| Hermes Python | 121 passed, 1 skipped | Recorded runtime-fix baseline; one pinned-host test skipped |
| Studio Telemetry | 15 passed | Independently rerun on PR #6 branch |
| Migration fixtures | 20 run, 5 skipped | Synthetic fixtures; no real migration |
| Typecheck and native/legacy builds | Passed | `local-model-info` |
| Studio Command Center | 13 passed | Independently rerun on PR #6 branch; typecheck/build passed; rebuild left tracked source unchanged |
| Runtime dependency audit | 0 vulnerabilities | Production dependencies only |
| Model Studio Doctor / admission | Recorded pass + warnings | Two generated-text cautions and seven private-import warnings remain at the recorded baseline |
| Telemetry + Command Center admission | Passed, zero warnings | Both validators independently rerun for PR #6 |
| GitHub Actions | 3/3 jobs passed | Post-merge run [51036528046](https://github.com/mani-moh/hermes-model-studio/actions/runs/51036528046) at b0410ff: Ubuntu, Windows, legacy |
| Independent correction review | Passed | No security or logic findings |

No paid or live provider inference was performed.

## Approval-panel fix merged in PR #6

```text
BEFORE: Approve/Reject → unsupported POST → failed remote write
                                         └─ local pill still claimed success

AFTER:  GET /approvals → read-only rows + decision_writes_supported=false
                       └─ validated Copy Inspect command → human/reviewer CLI
                          no decision POST; no optimistic status mutation
```

The existing Kanban card `t_be4296c2` was independently approved by `studio-qa` and is done. [PR #6](https://github.com/mani-moh/hermes-model-studio/pull/6) merged at 10:40 UTC (8 files; 78 insertions, 223 deletions). It removes approval-panel Approve/Reject/Copy Unblock controls, removes the unsupported client write method and local success mutation, validates copied task/board identifiers, declares the read-only API boundary, updates capability documentation, and regenerates the tracked Desktop bundle.

This is the safe guidance-only outcome, not durable approval support. Decisions remain with the supported Kanban CLI and designated reviewer lifecycle. The separate Board tab's existing task actions were not changed or certified by this slice. No deployment or installed acceptance is claimed.

Exact PR-head Ubuntu/Windows/legacy checks passed. One initial Ubuntu run had existing GUI-wait failures and passed on rerun; the independent second run and post-merge main run passed. This is evidence of a successful rerun, not a fix for the timing issue. Regression scope: 15 Telemetry tests, 13 Command Center tests, typecheck/build, both touched-plugin validators with zero warnings, and diff whitespace checks.

## Changes merged in PR #3

```text
generation worker ── 60s → 255s ─┐
SDK request       ─────── 240s ───┼── bridge/UI 270s
                                  └── cancellation still explicit

Responses max_output_tokens stop → keep visible text + usage → reject only if empty

ModelsTab callbacks → ModelInspector → host confirmation
                                  ├─ accepted: close Studio
                                  └─ cancelled/refused: restore same dialog + inspector

HTTP 403 + explicit exhausted funds/quota → billing_required
HTTP 403 + insufficient permissions/scopes → auth_failed
```

Additional regression coverage reproduces the inspector confirmation path and uses a bounded real-time wait so the test remains reliable under loaded CI workers.

## Open gates and risks

1. **Installed acceptance — OPEN.** Issue #1 tracks Webapp dialog interaction, endpoint editability, light-theme checks, and native Desktop verification. No current deployed-byte parity is claimed.
2. **Admission warnings — REVIEW.** The current validator returns `ok: true` and passes no-core-overrides/Desktop-surface checks. It still flags two generated-bundle text matches and seven private-core-import compatibility warnings. These are not counted as clean warnings-free admission.
3. **Approval panel — FIX MERGED; WRITES UNSUPPORTED.** PR #6 completes `t_be4296c2` with honest read-only guidance. No direct SQLite mutation, request-shell execution, or lifecycle bypass was added. Durable approval transitions are not implemented; separate Board actions and installed UX remain outside this approval-panel verification.
4. **GUI timing reliability — FOLLOW-UP RISK.** Required checks are green, but initial GUI-wait failures on PRs #5/#6 passed only on rerun. Do not describe those reruns as a timing fix.
5. **v1.1.0 release — BLOCKED ON ACCEPTANCE.** Keep it unpublished until installed checks and release gates are complete.

## Publication state

```text
PR #3     MERGED ── CI green (runtime/test fixes)
PR #4     MERGED ── CI green (status/docs refresh)
PR #5     MERGED ── CI green (offline visual dashboard)
PR #6     MERGED ── CI green (read-only approval panel)
main      b0410ff74dd1b62bab19db1c759fc3dec40a3f4e
PRs open  none (at snapshot)
Issue #1  open (installed acceptance; body retains older evidence)
Release   v1.0.0 latest; v1.1.0 experimental/unreleased
```

PR #5 added the responsive offline dashboard (3 files; 294 insertions, 9 deletions), verified at 390px and 1440px with contained diagram/table scrolling. PR #6 is integrated, not merely reviewed. The current main branch has no open PRs at this evidence snapshot. [Issue #1](https://github.com/mani-moh/hermes-model-studio/issues/1) remains the existing installed-acceptance gate; no duplicate task or graph was created for the delayed review notification. Its older unknown-validator/test statements were superseded by later evidence and an issue comment, not by installed acceptance.

Next: continue acceptance against existing Issue #1—verify current deployed bytes, actual Webapp/native Desktop interactions, endpoint editing, and light/dark themes. Retain admission and GUI-wait risks separately. The report is a fixed source snapshot, not a live monitor; later documentation-only commits do not change its implementation baseline.

The companion [offline visual status dashboard](PROJECT_STATUS.html) shows the same evidence and dependency path. Untracked worktrees and draft research notes are intentionally not included in source commits. Update both status views after each substantive implementation or acceptance milestone, and re-read exact remote state before reporting.
