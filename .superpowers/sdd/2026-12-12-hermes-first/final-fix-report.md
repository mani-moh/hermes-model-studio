# Consolidated final-review fix report

Status: DONE_WITH_CONCERNS. Base `fe68673a7c5a2dd358138d01596a044c610ea0c8`. Execution identity: xingchic/gpt-6.1-sol; active medium reasoning variant is not exposed by this harness and cannot be certified. No subagents or external writes; no install/restart/config changes/inference/push/merge/release.

## Findings mapped to fixes

1. HTTP: `dashboard/plugin_api.py` admits `verification` into existing `call_params` and service validation. The actual mounted HTTP regression uses real service validation and route checks, stubbing only `_generate`. Valid binding succeeds, malformed binding and stale route fail before generation, and unknown envelope fields remain HTTP 400.
2. Native Save/Refresh: `_update_entry` uses raw config plus raw overlay by disabling expansion for mutation. Runtime consumers retain expansion. Save resolves the prior URL only for origin/security comparison and retains the original template when the submitted URL is unchanged. Raw keys, headers and unknown fields survive. Native-path regression covers both global and project overlays, Save and Refresh, a genuine stale conflict, origin approval rejection, and no global leakage. Only synthetic environment values and temporary profile storage are used; no keycmd/network.
3. Discovery: terminal `:free` missing input/output maxima inherit independently, each bounded by resolved context where justified. Explicit route/remote fields stay authoritative. Old subtraction/synthetic-zero policy is superseded. Literal regressions cover independent base 131072/131072/32768, exact context=input 64000, remote precedence, urgent 1050000/922000/128000, unknown suffixes and unchanged ID/pricing/non-limit metadata/request counts. No explicit-zero feature expansion.

## RED and GREEN

Before production edits:

- `python -m unittest discover -s tests -p test_hermes_plugin.py`: 4 tests, one expected failure, HTTP 400 versus 200.
- `python -m unittest discover -s tests -p test_hermes_host.py`: 13 tests, native global/project expected conflict exceptions reproduced. Existing memory tests passed.
- `node --test tests/opencode-model-endpoints.test.mjs`: 19 tests, 11 passed/8 failed (seven scenario failures plus parent). Observed 131072/98304/32768 and exact context=input output zero; urgent/exact/remote authority checks passed.

After implementation the plugin focused command passed 4; host command passed 13. The initial post-edit Node attempt still read the pre-build compiled output and repeated RED; the required fresh native build generated the corrected shared artifact. The final exact CI run includes all 19 focused endpoint tests passing. A further native refresh-before-save assertion was added before the final full backend run.

## Fresh required checks

```text
npm run build --prefix plugins/local-model-info
npm run typecheck --prefix plugins/local-model-info
node --test tests/hermes-core.test.mjs tests/hermes-gui.test.cjs tests/hermes-gui-cancellation.test.cjs tests/hermes-release.test.mjs tests/opencode-model-*.test.mjs tests/opencode-aa.test.mjs tests/opencode-model-explorer.test.cjs tests/opencode-model-info-explorer.test.cjs
python -m unittest discover -s tests -p 'test_hermes_*.py'
python -B tests/hermes-integration-migration.py
git diff --check
```

All passed: native build/typecheck; Node **126 passed, 0 failed/skipped**; backend **70 run, 66 passed, 4 skipped**; migration fixtures **20 passed**. Backend warning: installed Starlette TestClient/httpx deprecation; no upgrade. Skips, all requiring unset `HERMES_SOURCE_ROOT`: `test_real_main_chat_builder_keeps_responses_scalars_without_chat_arguments`, `test_real_named_resolvers_and_auxiliary_client_agree_without_network`, `test_real_plugin_registration_has_no_model_calls_and_restores_runtime`, `test_verification_requested_variant_owns_runtime_and_auxiliary_settings` in `test_hermes_pinned_host.py`. Their names/reasons were confirmed with a focused verbose discovery. Lint/coverage not configured/measured; no tooling added. No broad rerun after documentation-only changes.

## Hashes and self-review

Fresh local SHA-256 (before Git line-ending normalization; no installation claim):

| Artifact | SHA-256 |
| --- | --- |
| desktop/plugin.js | 4beaa2897e49d9a1579794542d2b5df5d8da67b34090d9017e1eed1cc4c76e4e |
| dist/core.mjs | 71ef50cab35a4e6d5e3b1debe91e2e5b1110f73b14f9e43e5d4d7b8747311081 |
| studio/host.py | b99850d6b4f895b0e26c5bce5d4a5b706caf6bd7a2e6fb5d37e2e22623febcfe |
| dashboard/plugin_api.py | f9b827bffb99a23f7879bfec7e19c0d49521acc0b778be3d264b39fdf1b7cc2f |
| studio/service.py (unchanged) | 28b8822486ba17ba296f71a32f30345583ee81dc1248202d22be74920c5f197 |

Self-review traced mutation callers (`save_provider`, `merge_discovery`, `remove_provider`), runtime `effective_config` consumers, HTTP `call_params`/service validation and discovery consumers. Existing authentication/profile/session/workspace and stale-route checks remain in force. Diff/secret-output checks use only intended tracked changes and synthetic fixture values; unrelated untracked `docs/AI_GATEWAY_RESEARCH_2026-12-11.md` and `docs/HERMES_INTEGRATION_ANALYSIS.md` were untouched. The first piped Python signature scan failed due to PowerShell quoting; a corrected PowerShell scan of `git diff fe68673..HEAD` found **0 private-key/token signatures** without printing matched values. No new library APIs; no docs lookup was needed. Local issue/PR bodies are amended for eventual delivery, without posting.

README/current verification now incorporate `desktop-report.md` partial old-build acceptance and `ssh-preflight-report.md` successful strict proxy SSH inventory, while preserving historical installed hotfix hashes and release/admission blockers. Generated build files are ignored and are not staged.

## Commits and limitations

Implementation/tests/current public docs commit: `6df056b3ffc13a51dcac65a27574d80a93fb46a3` (8 files, 106 insertions/24 deletions). This final report and the amended local delivery bodies are in the subsequent documentation commit identified by final HEAD in the handoff. One scoped re-review remains pending. Official routing admission/core overrides, latest-source installed equality, loaded bytes, Webapp/full Desktop usability, reliable endpoint editability/hit tests, actual light theme, OAuth, live migration and scheduled-writer handoff remain open. Inherited base metadata does not certify provider capacity. Explicit zero metadata consumer behavior was not expanded. No runtime audit, legacy suite, remote acceptance or installation was repeated beyond the required checks. PR #2 remains draft and v1.1.0 unpublished; published v1.0.0/history are preserved.
