# Changelog

Changes are listed by date. Source publication and installation are separate steps; a source entry does not imply every installation has updated.

## 1.2.3 — 2027-01-01

- Allow explicit Codex CLI and ACP selection for OpenAI-compatible providers whose automatic default is Chat Completions. Codex still sends native Responses requests to the selected provider and fails closed when the route is unsupported.
- Warn in both Studio interfaces when Responses compatibility is not advertised.

## 1.2.2 — 2027-01-01

- Fix Dubias challenge preparation in embedded browsers without `crypto.randomUUID()`.
- Identify checks that stopped before sending a provider request, including older failed checks in the inspector.

## 1.2.1 — 2027-01-01

- Recheck saved routes, compare recent strong predictions on the same route and detector bank, and stop monitoring when evidence conflicts.
- Add progressive context recall and per-probe timing, usage and stream diagnostics. Require confirmation before sending verification probes.
- Preserve legacy fingerprints for resume and rescoring and show inconclusive capability results separately from failures.

## 1.2.0 — 2026-12-31

- Verify Dubias reference updates against the upstream manifest and mark fallback data. Distinguish strong exact matches from family similarity, missing references and insufficient evidence.
- Add Quick, Standard, Deep and context checks in the OpenCode Verification tab, with cost estimates, cancellation, opt-in monitoring and optional numeric sample retention for resume and rescoring.
- Serialize verification requests per provider, respect rate limits on direct routes, and fix missing usage fields that could cause OpenCode to reject RPC results.
- Show capability, protocol, reported usage and public provider reports separately. See [the verification guide](docs/OPENCODE.md#checking-a-providers-model) for limits and privacy details.

## 1.1.1 — 2026-12-29

- Fixed automatic withdrawal of models absent from complete provider inventories, including configured aliases, host registry disabling, persistence and restoration.
- Added task-level assisted and experimental website automation controls with a red terms-of-service confirmation, OpenCode browser integration and optional prompt fill plus visible submit-button click.
- Expanded web-task destinations, terms links, native Open Web Tasks command, handoff metadata and copy/open browser workflow.

## 1.1.0 — 2026-12-29

- Native Hermes port with shared Studio interface, scoring, settings and private profile storage; progress and parity evidence are tracked in [HERMES_PORT.md](docs/HERMES_PORT.md).
- Native favorites persistence across client surfaces and historical verification host attribution.
- Removed automatic free-model verification, background queues and their settings. Manual verification and existing history remain available; legacy opt-in settings cannot restart automatic checks.
- Separate Hermes package with standalone core, frontend, native backend and file checksums; published v1.0.0 artifacts remain immutable.
- Closed reviewed generation deadline, Responses truncation, inspector-cancellation and HTTP 403 billing-classification regressions; aligned worker/bridge/UI deadlines and added deterministic regression coverage in PR #3. Installed acceptance remains tracked separately.
- Added verified Codex CLI and ACP routing through selected Responses providers, including images, tool replay, cancellation, isolated ACP sessions, and provider-specific long-history handling.
- Restored model metadata, context/output limits, endpoint preferences, pricing provenance, benchmark imports, comparison behavior, and the Intelligence Index alongside selected benchmarks.
- Added project-scoped reviewed web tasks, bounded project context, OpenCode browser-pane handoff, and an opt-in loopback Gemini/Muse MCP receiver with approval and proposal review.
- Published the current OpenCode GUI manifest, standalone ACP adapter, dependency notices, release hashes, and the offline project infographic.

## 1.0.0 — 2026-12-11

First numbered public release. The package's historical private `2.0.0` label is replaced by `1.0.0`; the Studio title displays this version.

### Included

- All existing unified Model Studio browsing, provider management, verification, comparison, composer and settings features.
- Persistent per-model Automatic, Responses, Chat Completions and Provider default endpoint choices, with zero additional detection requests or generated tokens.
- Safe generation failures from `ca03c88`, including bounded retry and preserved provider configuration/history.
- Downloadable built plugin with self-contained server/RPC entrypoints, source revision, file hashes, archive checksum, installation guide and bundled dependency license notices.
- Windows/Linux CI for locked installs, build, typecheck, all synthetic tests and runtime dependency audit.

### Fixed and verified

- Repaired the legacy GUI harness to execute the current Solid renderer/store. Migrated all 16 obsolete failing cases and added endpoint UI coverage; no tests skipped.
- Fixed standalone RPC packaging: extracted releases import both server and contract without installing dependencies.
- Used relative archive paths so packaging also works with Git Bash's GNU tar on Windows.
- Applied a compatible `glob` cancellation fix beneath the pinned SDK. Runtime audit has zero findings; 16 moderate and 1 high development-tree affected package remain documented, requiring SDK/tooling migration rather than an incompatible forced override.
- Established a reproducible pinned Dubias scorer source and included OpenCode/jsonc-parser MIT notices.
- Full build and typecheck pass; **114/114 tests pass**. See [release evidence](docs/RELEASE_1.0.0.md).

### Known limits

Live provider HTTP 400 and fingerprint identity accuracy are not established by synthetic tests. The pinned SDK does not declare the retry's system field. Original project code has no blanket open-source license; third-party permissions remain as documented.

## 2026-12-11 — Per-model endpoint controls

### Added

- API endpoint selection in the model inspector: Automatic, Responses, Chat Completions and Provider default.
- Persistent per-model choices without editing provider configuration or credentials. Automatic restores the model's configured protocol; Provider default explicitly bypasses a model-level package override.
- Automatic protocol selection from explicit, unambiguous metadata already returned by discovery. Detection sends no additional requests and generates no tokens. Model names, arbitrary URLs and package strings are never protocol evidence.
- Known New API `supported_endpoint_types` values are recognized. Missing or mixed protocol metadata leaves the configured endpoint unchanged.
- Inspector displays the effective protocol, its source, and whether discovery supplied usable evidence.
- Endpoint preference saves update the local model catalog without fetching provider metadata or starting automatic verification.

### Validation

See [endpoint verification](docs/ENDPOINT_VERIFICATION.md) for test evidence and limitations. Unsupported provider protocols keep their existing behavior; this release adds switching between the two OpenAI-compatible text protocols only.

## 2026-12-11 — Safe generation failures (`ca03c88`)

### Fixed

- Prevented arbitrary upstream messages, reflected prompts and credentials from reaching generation failure RPC responses and newly generated verification diagnostics.
- Returned fixed explanations for recognized error categories, validated diagnostic labels and HTTP statuses.
- Preserved the bounded missing-instructions retry and existing provider configuration/history.

Validated with build/typecheck, 24 focused tests and independent review. Historical suite at that revision: 86/102 passed, with 16 known legacy GUI harness failures. [Detailed evidence](docs/ERROR_REDACTION_VERIFICATION.md).

## 2026-12-11 — Initial public baseline (`c46f9d9`, `cfb3f77`)

- Published the unified explorer, provider manager, verification dashboard, inspector, composer controls, settings and comparison.
- Added primary-source fingerprinting research, an improvement roadmap, third-party notices and fresh-clone verification.
- Recorded known redaction, historical GUI harness and dependency audit findings. [Baseline evidence](docs/BASELINE_VERIFICATION.md).
