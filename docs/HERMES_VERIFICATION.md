# Hermes port verification — v1.1.0

## Current source and acceptance status, 2026-12-22

**v1.1.0 remains experimental and unpublished.** PRs [#2](https://github.com/mani-moh/hermes-model-studio/pull/2) and [#3](https://github.com/mani-moh/hermes-model-studio/pull/3) are merged; current source is `dd08f5132fa1d8a3d3f0efbbc95772599986fb5d`. Published v1.0.0 remains immutable. [Issue #1](https://github.com/mani-moh/hermes-model-studio/issues/1) remains open for installed Desktop/Webapp acceptance; no live deployment, migration, scheduled-writer handoff, or provider inference is claimed here.

### Latest source and CI evidence

- Native/shared Node CI: **217 passed**. Hermes Python suite: **121 passed, 1 skipped**. Studio Telemetry: **15 passed**. Migration fixtures: **20 run, 5 skipped**.
- Native and legacy builds, local-model-info typecheck, Studio Command Center typecheck/build/tests, runtime dependency audit (**0 vulnerabilities**), Model Studio Plugin Doctor, and all three plugin validators passed.
- The current Model Studio validator passes **no core override** and **desktop surface** checks. It still reports a security-scan caution for two generated-bundle `inline_shell_exec` text-filter matches and seven private-core-import compatibility warnings. The validator reports `ok: true`; these warnings remain explicit compatibility/security review items.
- GitHub Actions passed on Ubuntu and Windows for the merged head; unsupported legacy smoke checks also passed. An independent review of the latest four regression corrections found no security concerns or logic errors.
- No paid/live model call was performed. Source/test/build evidence does not establish deployed-byte parity or usable Desktop/Webapp UI; those remain acceptance work under issue #1.

### Local implementation and independent review

- Displayed `provider/model` identifiers are searchable. User-defined inventory rows map to an existing configured `custom:<key>` provider, with exact catalog membership required before endpoint selection or generation. Sparse cached discovery retains inventory prices/capabilities; unknown models and unconfigured identities are rejected. The final focused service run passed 19 tests.
- Installed-search acceptance now first requires an existing table with zero rows for a nonexistent query, then finds and hit-tests the exact matching row. An inert-input regression failed before the fix and passes afterward; wrong-first-row and covered-row cases remain covered. The scoped Phase 3 re-review is PASS / ADDRESSED. This tests the acceptance logic locally, not the installed UI.
- The composer verification menu chooses available viewport space, caps its height and closes on outside scroll/resize. Local browser checks with the real rebuilt frontend and a synthetic host confirmed top/bottom placement, containment, internal scrolling and control hit tests with zero generation calls. A native-build regression rejects invocation of the legacy embed builder. Both independent review findings are addressed; actual light-theme/Desktop evidence remains open.

| Latest check | Result and scope |
| --- | --- |
| Native/shared Node suite, final fix wave | **126 passed**, zero failures/skips; exact CI command, including independent maxima and retained urgent positive/precedence/isolation checks |
| Native build and TypeScript check | Passed fresh after final fixes; acceptance-script syntax remains historical Phase 3 evidence |
| Python backend suite, final fix wave | **66 passed, 4 real-host skips**; HTTP binding validation and native raw-reference Save/Refresh regressions included |
| Migration fixtures, final fix wave | **20 passed**; no real migration |
| Validation-only native package at `1d94606` | All 37 manifest hashes, standalone core, malformed worker rejection and service import passed; temporary archive removed, never installed or published |

Fresh results are recorded in the final-fix report; older package/browser evidence retains its original scope. No provider inference was performed. Installed-version Starlette emits an httpx deprecation warning; no dependency changes were made. Lint and coverage are not configured/measured.

### Independent installed result and cleanup

The independent installed verdict remains **BLOCKED / NOT ACCEPTED** for full acceptance. The signed-in hosted Webapp rendered with a connected agent; its visible, hit-testable Model Studio entry did not open the dialog through real pointer input. CSP blocked script evaluation; no bypass was attempted. The later `desktop-report.md` establishes **PARTIAL older-build acceptance**: native Hermes launched, connected, opened Studio through a real click, searched the target and opened its exact inspector. Endpoint enabled/editable state and hit-testing, actual light theme, and latest-source acceptance remain unverified. Its installed frontend hash was `fdafa5a831991797cf8243cf079d1a17fa66cecbebf9f118cff47f6c3ba5a881`, differing from the current local frontend.

The later `ssh-preflight-report.md` records successful strict-host-verified SSH through the existing local proxy at `127.0.0.1:10810`, superseding direct port-22 refusal as a connectivity blocker. Read-only inventory found matching AWS package/materialized frontend hashes `fdafa5a831991797cf8243cf079d1a17fa66cecbebf9f118cff47f6c3ba5a881`, core `0098f33565652e8b61ae57381283ca41a523f62909f9ca1501ab5818f0e3a786`, and service `10d725e2e969147b244a21fcf726b7e4babb98c08c46b75458e070b4c41c3b3d`. Latest-source equality, loaded-process bytes, runtime route behavior and remote cleanup remain unverified. No new remote action occurred in this fix wave. Earlier installed dark contrast and reachable-control checks apply only to their observed build.

Subsequent local cleanup removed 60 explicitly identified diagnostic files and the two emptied diagnostic directories. The diagnostic recovery configuration was first copied and hash-verified outside those directories. Installation/recovery/reference directories and the context-hotfix baseline were retained. Configuration diagnostic references, former task tunnel PID and local listener were absent; the installed frontend hash was unchanged by cleanup. The remote cleanup retry also failed before execution. This supersedes only the earlier local-leftovers observation, not the installed acceptance verdict.

### Scoped urgent context correction

The shared discovery fix inherits only missing independent limits from a terminal `:free` model's base metadata, bounds inherited input and output maxima by resolved context where needed, and preserves explicit route/remote limits. The earlier subtraction and synthetic-zero policy was superseded because input and output maxima are independent. Base metadata is an **estimate**, not free-route capacity evidence. The urgent positive case remains 1,050,000 / 922,000 / 128,000; all 19 focused endpoint tests pass, including independent 131,072 / 131,072 / 32,768 and exact context=input 64,000 cases. A Hermes consumer still treats explicit zero output as absent when merging catalog metadata; no new zero feature was added.

An authorized local legacy hotfix was built from immutable v1.0.0 source plus only reviewed `discovery.ts` from `b974170`, tested in isolation and installed with an intact backup. The installed bundle SHA-256 is `c205c6cfe44f81a0b0f3f3d1b89cf715fa365735a1bcde9b8e1cd3403c8e3c01`; this local override does not change published v1.0.0 assets or restore product support for OpenCode.

After the user-reported server restart, controller and worker API observations confirmed the free-route registry entry at context/input/output **1,050,000 / 922,000 / 128,000**. The user had independently selected parent model `xingchic/gpt-6.1-sol`, variant `max`; its effective window remained **922,000**, compaction trigger **783,700**, and its whole-model fingerprint was unchanged. No configuration or model selection was changed by the agent, and the agent did not request the restart.

The final context-install report confirms all 324 experimental-provider IDs and non-limit fingerprints were preserved; three entries, including the target, changed limits only. Across four providers, 45 existing terminal-`:free` entries changed limits only. Global inventory changed from 3,726 to 3,752 after restart/fresh discovery (31 added, five removed), with unrelated metadata updates also observed. These differences are not established effects of the fallback patch; whole-registry equality is not claimed. No inference established actual provider capacity or enforcement. The exact original bundle remains at `%LOCALAPPDATA%/Temp/opencode/astra-context-v1.0.0-baseline-20261212/live-original-plugin-35cc00449caca2a0.mjs`, SHA-256 `35cc00449caca2a0e34b2136490b45996377b235fc5cb0ab995e982417ad5407`. Any rollback must verify both installed and backup hashes first and preserve subsequent unrelated changes; no rollback was performed.

## Historical Hermes-first repair observations

Hermes Desktop and hosted Webapp are the active targets. OpenCode integrations are retained as unsupported legacy mode; their embed Refresh is no longer a Hermes release gate. Historical OpenCode evidence below does not certify Hermes.

The reported color defect was reproduced on the signed-in Hermes Webapp: its dialog used `--ui-bg-primary` at alpha 0.10 and options used `--ui-bg-secondary` at alpha 0.07. These tokens are overlay fills. The native adapter also left `color-scheme: light dark`, overriding the host's selected dark scheme. The fix uses Hermes' opaque elevated/editor surfaces and inherits the host color scheme. The browser regression failed before correction and passes after installing the rebuilt frontend and reloading Hermes: 69 dialog/select/option elements have opaque backgrounds, dark scheme, and minimum foreground contrast 17.16:1. The 35 focused native GUI/cancellation tests pass. Windows frontend files also received the same build; native Desktop and an actual light-theme session remain unverified.

The shell and manual-check popover now portal outside hidden/clipping host containers. Installed pointer checks have confirmed the seven header controls and Close, Run both, CCFP, and Open Studio are reachable. No inference was invoked. This fixes visible controls; it does not resolve routing admission or complete installed acceptance.

At the earlier repair checkpoint, the displayed-identifier search fix and an initial inventory repair were copied to AWS and Windows, and the gateway restart returned `active`. The 18-service-test observation predates the final sparse-cache repair and 19-test run above. It does not establish deployment of that later backend change.

At that earlier checkpoint, the native/shared suite had 106 passes and Python had 63 passes plus four real-host skips; migration fixtures had 20 passes. Native build/typecheck and extracted-package checks passed. The temporary tunnel stopped carrying traffic, the page became blank during restart/reload, and SSH later became unreachable. The initial endpoint editability repair was installed but had no final live catalog acceptance. These observations are historical; later local tests do not establish installed acceptance.

Repository identity is `mani-moh/hermes-model-studio`; PRs #2 and #3 have since merged, while issue #1 remains open and v1.0.0 remains the latest published release. The older sections below are historical baseline evidence; installed hashes and pending observations describe those earlier revisions, not current-source or deployed-copy parity.

At that checkpoint, the AWS backend was installed/enabled and the matching frontend copied to Windows with a rollback copy. These are point-in-time installation statements, not current source-equality claims. No v1.1.0 release was published and the scheduled provider writer was not repointed.

## Historical delivery blockers

- A complete official `hermes plugins validate` run against the installed `9341a6b` package fails the **no core override** check: `aux.resolve_provider_client` and the two `install_runtime` calls in `studio/routing.py`. The documented contract forbids these rebindings, even when disposal restores them. Desktop-surface checks pass. The security scan reports caution for two generated JavaScript `inline_shell_exec` matches and warns about private Python imports. These warnings remain review items, not a clean admission result.
- The earlier Windows Desktop test reached a connection error while refreshing the remote gateway's WebSocket ticket. A fresh installed-surface check is pending. The updater has now ended and the control socket responds. A fresh browser reaches the Nous Portal sign-in page through the public Webapp URL; authenticated plugin acceptance remains unverified.
- The AWS checkout changed externally from pinned revision `2e0157d` to `750c82d` during testing. After the updater ended, the gateway was restarted to load current source, then restarted after installing the final package. The final process is active/running and its control socket responds. The CLI's update warning persists despite the confirmed restart; no update marker was manually removed. Original pinned-host evidence remains scoped to its original revision; current-source checks are recorded separately.
- OpenCode now loads the repository embed from a stable installed directory. A live check preserves login and reloads the page but still displays a Refresh failure. Logs show the earlier client rejecting `show`/`reload` as missing methods. Inspection of the installed OpenCode 2.5.1 source reveals that IPC clients retain their first method set by token id across GUI reloads. A fresh controls token and a failing-then-passing cached-client regression address that case; a new live check is pending.
- The free desktop test agent initially inspected Firefox Webapp, not native Hermes Desktop (none was running). Market discovers Model Studio v1.1.0 as Agent + Desktop, but the frontend switch is Off. Composer/dialog/docking observations from that disabled Webapp do not certify native Desktop. Enabling the frontend and a native-app check remain acceptance work.

These findings were tracked in [issue #1](https://github.com/mani-moh/hermes-model-studio/issues/1) and [PR #2](https://github.com/mani-moh/hermes-model-studio/pull/2), which has since merged. The older installed-package core-override failure is historical; current source passes that validator check, while the scan/import warnings and installed acceptance gap remain. v1.0.0 remains immutable and latest published.

## Historical delivery repair evidence

- Fresh checks after the final review fixes: 166/166 Node tests, 62 local Python passes with four real-host skips, 20/20 migration tests, both builds, both TypeScript checks, and runtime dependency audit with zero findings.
- Initial GitHub CI exposed a Linux build failure: Node attempted to parse esbuild's native executable. The build now uses esbuild's portable JavaScript API. Final implementation `9341a6ba08507a9244407073e5c84e5b85414085` passes [Linux and Windows push CI](https://github.com/mani-moh/opencode-model-studio/actions/runs/48874416633) and [PR CI](https://github.com/mani-moh/opencode-model-studio/actions/runs/48874423529).
- A Windows CI race was reproduced deterministically: an empty lock-file initialization wrote a byte while another owner held that byte-range lock. Removing the unnecessary write makes contention follow the existing bounded retry path; the new regression passes.
- The shipped `opencode-local` skill was not registered with Hermes. Registration now uses `ctx.register_skill`; the existing plugin registration regression failed before the fix and passes after it.
- The destroyed-view refresh regression failed because Refresh silently returned when its embed was missing. Refresh now recreates the view through the host's current window and preserves `persist:hermes-tab`; the built regression and extracted-package smoke tests pass. The embed's separate TypeScript check also passes after installing its declared type dependencies.
- On current AWS source `750c82d8c6ea29fe0d431cd71d4baef86692eb64`, the final installed package passes the official Plugin Doctor (real discovery/import/registration, two tools), and all four real-host resolver/registration/variant/Responses-builder tests pass without inference. These checks do not establish live frontend acceptance or override the admission failure.
- The validator's two generated JavaScript `inline_shell_exec` matches were inspected: both are template strings used to filter provider/history search text (`desktop/plugin.js:9337` and `:9752` in the final build), not execution calls. The scanner output is retained without suppression; the private-import and core-override compatibility findings remain unresolved.

## Historical installed development artifacts

Implementation revision `9341a6ba08507a9244407073e5c84e5b85414085` was installed on AWS and Windows at this historical checkpoint. Both extracted archives passed all 66 file hashes and native core/worker/import smoke checks. These are unpublished development artifacts, not hashes for latest source:

| Archive | SHA-256 |
| --- | --- |
| `hermes-model-studio-v1.1.0.tar.gz` | `56885b07a95246238bcfac5d19a3247452a13671142dc1a7fac245e094edbc23` |
| `opencode-model-studio-v1.1.0.tar.gz` | `e2cc5acc25118b773211a8a34eee06b3df7f4b99d4e171249fcb20a666994ed1` |

The matching Desktop/Webapp frontend hash is `1a81b3742c6f5297d3ce90261ce6d6e2a240d765e827807e422303e7fcdd1b85`; the installed OpenCode embed hash is `e68016d5cda8294c09dc4ae7d37ce1313077ae7aa4175f7808817d4d84c67703`. The AWS recovery copy is `/home/ubuntu/.hermes/backups/model-studio-before-9341a6b-ggvvo2va`. Windows keeps the original configuration and frontend under `%LOCALAPPDATA%/Temp/opencode/hermes-install-9341a6b-1797022848094`. Installation changed the embed package path and package files; it did not replace provider configuration or the scheduled writer.

## Public routing contract investigation

The source review on 2026-12-12 compared public upstream `f3325ca7cb4d83de562638e01afdd47b3063e464` with the recorded host `750c82d8c6ea29fe0d431cd71d4baef86692eb64`. It did not establish a supported boundary covering this port's entire route contract. The named-custom runtime, auxiliary resolution and middleware findings remain admission blockers; public upstream review does not establish the host was upgraded to that revision.

Pinned upstream evidence: [runtime resolution ladder](https://github.com/NousResearch/hermes-agent/blob/f3325ca7cb4d83de562638e01afdd47b3063e464/hermes_cli/runtime_provider.py#L1358), [named-custom extras](https://github.com/NousResearch/hermes-agent/blob/f3325ca7cb4d83de562638e01afdd47b3063e464/hermes_cli/runtime_provider_custom.py#L808), [auxiliary profile clients](https://github.com/NousResearch/hermes-agent/blob/f3325ca7cb4d83de562638e01afdd47b3063e464/agent/auxiliary_client.py#L4984), and [middleware exception handling](https://github.com/NousResearch/hermes-agent/blob/f3325ca7cb4d83de562638e01afdd47b3063e464/hermes_cli/middleware.py#L206). `strict_client` propagates registered-profile client errors; it does not cover the preceding named-custom path. It therefore does not remove the admission blocker.

The recorded host investigation found:

- `ProviderProfile.api_mode_for_model` is public, but the named-custom resolver returns its configured runtime before generic profile resolution; `_apply_custom_provider_extras` copies capabilities, headers and request overrides without invoking that hook. Registering a generic profile alone would not preserve the existing named route identity and precedence.
- `llm_request` runs after the host has chosen its transport and built that transport's arguments. `llm_execution` receives a continuation bound to the existing agent and transport (`agent/turn_api_call.py:93`); changing request kwargs does not change those bindings. Implementing an entire alternate client there would also need streaming, interruption, retry and response adaptation.
- Both middleware kinds fail open. An exception from Studio's imported-setting validation would fall through to the original call (`hermes_cli/middleware.py:206`), violating the requirement to reject unrepresentable settings before inference.
- Auxiliary client resolution is a separate path (`agent/auxiliary_client.py:5152`), with no matching middleware registration boundary in that resolver.

The supported next step needs a host hook before client/transport selection, carrying the exact profile, workspace, named provider, model, effort and effective runtime, with a fail-closed validation outcome and equivalent auxiliary coverage. Until that exists, the compatibility adapter remains experimental and the admission failure blocks a supported v1.1.0 release. No core lint is suppressed and no provider identities are rewritten to hide this limitation.

## Historical baseline evidence

| Check | Result | Coverage |
| --- | --- | --- |
| Node suites, including integration/embed tests | 166 passed, no skips | Shared catalog/filters/ranking/cost/CSV, providers, endpoints, detectors, style bank, AA, history, native routes/selection, route-bound checks, cancellation, relay and packages |
| Python backend suites on Windows | 62 passed, 4 real-host checks skipped locally | Locked storage including empty Windows byte-range contention, corruption refusal, provider scopes, migration, origin boundaries, process/cancellation, route binding and shared-core RPC |
| Real AWS Hermes revision `2e0157dd930767521e3f9ed1a7f61a7b59a0576d` | 4 passed | Named and auxiliary resolver agreement, real main-chat Responses argument builder, exact verification variant settings, plugin registration/disposal |
| Updated AWS Hermes revision `750c82d8c6ea29fe0d431cd71d4baef86692eb64` | 4 passed; official Doctor passed; official validator failed | Fresh isolated-host checks pass; three core overrides block plugin admission |
| Migration integration suite | 20 passed | Read-only export, original state preservation, redaction, worker contract and scheduled-writer conflict |
| TypeScript typecheck and OpenCode/Hermes builds | Passed | Shared code, native frontend/core, preserved embed built using existing locked dependencies |
| Real extracted native package | Passed | Every file hash, standalone Node settings call, Python service import, malformed worker rejection, frontend bundle and integrations |
| Compiled native UI in Chromium | Passed with synthetic data | Catalog, inspector, endpoint save, settings and verification tab; removed automatic-check controls absent; zero generation calls and no console errors |

Pinned checks use a temporary Hermes profile and fake provider clients. They call the real resolver and request builders without sending inference. The verification test replaces the redundant upstream endpoint-body lookup because importing its agent initializer provisions a separate profile runtime; Studio's own effective body/header handling is exercised by the test.

## Historical baseline review fixes

Each issue below was reproduced with a failing regression before its fix:

1. Origin changes now refuse existing model/variant headers as well as provider headers, even when a replacement key is supplied.
2. Main-chat Responses overrides convert token and reasoning fields to Responses names; the real pinned transport builder verifies the final arguments.
3. Verification binds both runtime and auxiliary resolution to its explicitly requested effort, preserving that variant's body and headers.
4. Provider saving merges discovery models in the same mutation as its configuration write. Cached metadata retains the saved route identity and cannot certify an interleaved replacement endpoint.
5. Imported configured prices reach the catalog without discovery, retaining configuration provenance and workload/filter/comparison behavior.
6. Secondary chats that omit a browser workspace now derive it from the authorized server session for listing, catalog, endpoint and verification calls. Explicit global provider mutations remain global.
7. A global provider save under a project shadow uses the global definition for discovery, credentials and its stale-data check, preserving the project definition.
8. Manual checks capture a route fingerprint before probing and bind it to every probe and save. Endpoint/credential/wire changes before, during or between probes refuse evidence; explicit efforts cannot drift. Save rejection cannot paint an optimistic local badge or merge successful evidence from a different route. Capturing the route uses local RPC only and makes no provider request.

Additional regressions cover arbitrary Responses body forwarding, cached-client isolation, the packaged worker, and old `autoVerifyFree: true` settings issuing zero automatic checks. Historical automatic-check evidence remains readable; automatic checking and its settings/queue UI are removed at the owner's request.

## Deployment requirements and remaining acceptance

- The pinned Hermes revision requires `plugins.isolation: in_process` for actual-chat compatibility hooks. Model Studio refuses plugin-host registration before partial functionality can load. Do not override managed isolation policy.
- Node 20 or newer must be available to the gateway, or configured through `HERMES_MODEL_STUDIO_NODE`/the plugin node setting. An isolated, checksum-verified Node runtime was used for AWS tests.
- Migrated scalar settings without a Responses representation fail before inference. The original definitions remain in the recovery snapshot for review.
- Live Desktop/Webapp/embed rendering, OAuth, real migration and scheduled-task handoff are not certified by synthetic checks. Migration apply still guards against the enabled original scheduled writer. Installation instructions distinguish remote Desktop's local frontend from Webapp's host frontend; no per-browser file installation is required.
- Existing loopback providers need an intentionally connected local device when Hermes runs remotely. This port does not redirect them to the owner's computer.
- No claim is made about the existing `agentr/gpt-6.2-sol` HTTP 400 without authorized live evidence.
