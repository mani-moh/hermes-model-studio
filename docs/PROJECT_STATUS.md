# Model Studio — current project status

Snapshot: 2026-12-22
Source: `main` at `dd08f5132fa1d8a3d3f0efbbc95772599986fb5d` (PR #3 merged)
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
3. **Approval decision API — NEXT.** Studio Command Center posts approve/reject decisions to a Studio Telemetry route, but the current telemetry router only exposes GET `/approvals`. Do not present a local optimistic UI change as a durable decision. Define and test the safe transition contract before wiring writes.
4. **v1.1.0 release — BLOCKED ON ACCEPTANCE.** Keep it unpublished until installed checks and release gates are complete.

## Publication state

```text
PR #3     MERGED ── CI green
main      dd08f5132fa1d8a3d3f0efbbc95772599986fb5d
PRs open  none
Issue #1  open (installed acceptance)
Release   v1.0.0 latest; v1.1.0 unreleased
```

Untracked worktrees and draft research notes are intentionally not included in this snapshot or the source commit. Update this report after each substantive implementation or acceptance milestone, with exact test counts and remote state re-read before reporting.
