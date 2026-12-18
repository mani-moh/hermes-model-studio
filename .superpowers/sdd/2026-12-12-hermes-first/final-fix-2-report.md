# Final fix wave 2 report

Status: DONE_WITH_CONCERNS. Base `3c193f7a467d6818ffefc13b810b7a5639ff0a35`. This wave fixes the one remaining scoped P2 only. No subagents, remote/install/push/inference or unrelated document changes were made.

## Finding and behavior

`StudioService._discover` validated a raw `${env:...}` provider URL before the repaired host mutation boundary. Refresh therefore recorded a discovery failure, and same-origin Save returned the invalid-endpoint error. The service now expands only the source URL used for discovery and origin comparison, using `hermes_cli.config._expand_env_vars` only when `host._backend is None`. Raw provider entries, credentials, headers, unknown fields, workspace overlays and `_update_entry` snapshot comparisons remain unchanged. Literal URLs under an injected `MemoryBackend` retain their prior behavior.

## RED/GREEN evidence

The new service regression was written first and run against the unchanged base:

```text
python -m unittest discover -s tests -p 'test_hermes_service.py'
Ran 20 tests ... FAILED (3 failures)
```

The three failures were the new Refresh assertion (`failures: 1`), same-origin Save (`invalid: Use an HTTP or HTTPS endpoint...`), and changed-origin approval assertion receiving the same invalid error. The existing service tests passed.

After the minimal service edit:

```text
python -m unittest discover -s tests -p 'test_hermes_service.py'  # 20 passed
python -m unittest discover -s tests -p 'test_hermes_host.py'     # 13 passed
```

The service-level regression uses the real `_discover`, stubs only the outbound core `run`, and proves:

- Refresh sends `https://example.test/v1` to the core, merges models, and retains the raw URL, key, header and unknown field.
- Same-origin Save completes through `_discover` and retains the raw template.
- A genuinely changed origin remains `approval_required` before the core boundary.
- A config mutation between discovery and Save remains `conflict`.

## Required fresh checks

- `python -m unittest discover -v -s tests -p 'test_hermes_*.py'`: **71 run, 67 passed, 4 skipped**, no failures. The four skips are the existing `test_hermes_pinned_host.py` tests requiring unset `HERMES_SOURCE_ROOT`: `test_real_main_chat_builder_keeps_responses_scalars_without_chat_arguments`, `test_real_named_resolvers_and_auxiliary_client_agree_without_network`, `test_real_plugin_registration_has_no_model_calls_and_restores_runtime`, and `test_verification_requested_variant_owns_runtime_and_auxiliary_settings`.
- `python -B tests/hermes-integration-migration.py`: **20 passed**.
- `git diff --check`: passed.
- Diff secret-output scan: no private-key/token signatures; only synthetic fixture names/values appear. No values from user configuration were printed.

No Node rebuild was needed because no shared TypeScript changed. Findings 1 and 3 remain untouched. No documentation correction was required: the existing broad raw-reference Save/Refresh claim is now complete through the service discovery path.

## Files and commit

Changed files are `plugins/hermes-model-studio/studio/service.py`, `tests/test_hermes_service.py`, and this report. The single scoped commit contains the implementation, service regression and report; its exact SHA is the final `HEAD` reported with this handoff.

Out-of-scope `entry_url` consumers in `routing.py`, `migration.py`, and the Refresh result `baseURL` were not changed because the service-level Save/Refresh regression passed and no additional break was established.

## Remaining limitations

Official Hermes routing admission still rejects the core overrides. Latest-source installed equality, loaded process bytes, live provider capacity, complete Desktop/Webapp acceptance, endpoint editability, actual light theme, OAuth, migration and scheduled-writer handoff remain unverified. PR #2 remains draft and v1.1.0 unpublished. The scoped re-review remains the next step; this report does not self-certify release acceptance.
