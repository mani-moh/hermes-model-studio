# Model Studio — current project status

Snapshot: 2026-12-22
Source: `main` at `f9c9f2b3a312f6a61b43f016662beff3e5cac679` (PR #4 merged)
Release: `v1.1.0` experimental and unpublished; `v1.0.0` remains the latest published release.

## Status at a glance

```text
SOURCE & TESTS       [██████████] verified locally
PLUGIN ADMISSION     [██████████] validator/Doctor pass; warnings remain
GITHUB CI            [██████████] Ubuntu + Windows pass on merged head
INSTALLED ACCEPTANCE [██░░░░░░░░] partial / open (Issue #1)
V1.1.0 RELEASE       [░░░░░░░░░░] not released
LIVE MODEL PROBES    [░░░░░░░░░░] none performed
```

Bars are gate indicators, not feature-completion percentages. A passing build or validator is not proof that installed Desktop/Webapp behavior is accepted.

## Latest verified evidence

| Gate | Result | Scope / caveat |
| --- | --- | --- |
| Native/shared Node | 217 passed | Full CI command on local merged source |
| Hermes Python | 121 passed, 1 skipped | Hermes runtime; one pinned-host test skipped |
| Studio Telemetry | 15 passed | Local suite |
| Migration fixtures | 20 run, 5 skipped | Synthetic fixtures; no real migration |
| Typecheck and native/legacy builds | Passed | `local-model-info` |
| Studio Command Center | 12 passed | Typecheck and build also passed |
| Runtime dependency audit | 0 vulnerabilities | Production dependencies only |
| Plugin Doctor / admission | Passed | No-core-overrides and desktop-surface checks pass |
| GitHub Actions | Passed | Ubuntu, Windows, and legacy smoke checks on merged head |
| Independent correction review | Passed | No security or logic findings |

No paid or live provider inference was performed.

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
3. **Approval decision contract — IN PROGRESS.** Kanban task `t_be4296c2` (run 166, isolated `studio-systems` worktree) is investigating the mismatch: Command Center calls an approve/reject endpoint, but the telemetry router only exposes GET `/approvals`. The card explicitly forbids direct SQLite mutation and shell-string execution from HTTP; it requires a supported, read-back-verified transition or honest operator guidance plus non-optimistic UI behavior. No durable write or completion is claimed yet; independent QA and exact-head CI remain future gates.
4. **v1.1.0 release — BLOCKED ON ACCEPTANCE.** Keep it unpublished until installed checks and release gates are complete.

## Publication state

```text
PR #3     MERGED ── CI green (runtime/test fixes)
PR #4     MERGED ── CI green (status/docs refresh)
main      f9c9f2b3a312f6a61b43f016662beff3e5cac679
PRs open  none (at snapshot)
Issue #1  open (installed acceptance; body retains older evidence)
Release   v1.0.0 latest; v1.1.0 experimental/unreleased
```

PR #4 refreshed the README, changelog, installation guide and verification record, and added this report (5 files; 91 insertions, 9 deletions). Its exact-head Ubuntu, Windows and legacy smoke checks passed. The current main branch has no open PRs at this snapshot. The open Issue #1 body still contains older statements that validator and test outcomes are unknown; later repository/CI evidence in this report supersedes those claims, but installed acceptance remains unresolved.

The companion [offline visual status dashboard](PROJECT_STATUS.html) shows the same evidence and dependency path. Untracked worktrees and draft research notes are intentionally not included in source commits. Update both status views after each substantive implementation or acceptance milestone, and re-read exact remote state before reporting.
