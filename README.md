# Model Studio for Hermes

Browse models, manage providers, compare metadata, choose API endpoints, and run manual behavioral model checks in **Hermes Desktop and Webapp**.

**v1.1.0 remains unpublished and experimental.** PRs [#2](https://github.com/mani-moh/hermes-model-studio/pull/2), [#3](https://github.com/mani-moh/hermes-model-studio/pull/3), and [#4](https://github.com/mani-moh/hermes-model-studio/pull/4) are merged. The current Model Studio plugin validator passes the no-core-overrides and Desktop-surface checks, but reports a security-scan caution and private-core-import compatibility warnings. Real installed Desktop/Webapp acceptance remains open in [issue #1](https://github.com/mani-moh/hermes-model-studio/issues/1). See [installation](docs/INSTALL_HERMES.md), the [current verification record](docs/HERMES_VERIFICATION.md), the [project status](docs/PROJECT_STATUS.md), and its [offline visual dashboard](docs/PROJECT_STATUS.html).

## Features

- Model search, filters, ranking, favorites, comparison, CSV export, pricing and workload costs.
- Provider management and cached discovery, with credentials retained on the backend.
- Per-model Responses, Chat Completions, provider default, and automatic endpoint selection from existing explicit metadata. Detection adds zero requests or generated tokens.
- Reasoning variants, manual Dubias/CCFingerprint checks, optional experimental style classification, and route-bound verification history.
- Optional Artificial Analysis integration with a separate credential.
- Inspector, settings, side panel, command palette, keyboard shortcuts and composer controls.

Behavioral similarity does not prove remote model identity. Pricing, capabilities, availability, and verification are distinct signals. Automatic free-model checking and its queue/settings have been removed; historical evidence remains readable.

## Install and develop

Follow the [Hermes installation and recovery guide](docs/INSTALL_HERMES.md). A remote agent needs the backend on its host and a matching frontend on the PC running native Desktop; hosted Webapp serves its frontend itself. An unbuilt source checkout is not an installable package.

```powershell
npm ci --prefix plugins/local-model-info
npm run build --prefix plugins/local-model-info
npm run typecheck --prefix plugins/local-model-info
node --test tests/hermes-core.test.mjs tests/hermes-gui.test.cjs tests/hermes-gui-cancellation.test.cjs tests/hermes-release.test.mjs tests/opencode-model-*.test.mjs tests/opencode-aa.test.mjs tests/opencode-model-explorer.test.cjs tests/opencode-model-info-explorer.test.cjs
python -m unittest discover -s tests -p 'test_hermes_*.py'
python -B tests/hermes-integration-migration.py
```

The default build produces the native Hermes core, contract and frontend. Shared source remains under `plugins/local-model-info`; shared regression filenames retain historical prefixes. Native CI covers Linux and Windows. Real acceptance requires official Doctor/admission checks and usable UI on Hermes Desktop and Webapp.

Current source verification on `main` (`dd08f51`, 2026-12-22): the native/shared Node suite passes 217/217; Hermes Python tests pass 121 with one real-host skip; Studio Telemetry passes 15; migration fixtures run 20 with five skips. Native and legacy builds, Model Studio typecheck, runtime audit (zero vulnerabilities), Doctor, and plugin validators pass. GitHub CI passed on Linux and Windows for the merged head. Admission warnings and installed-surface limitations are recorded separately; no live inference was performed. See the [evidence record](docs/HERMES_VERIFICATION.md) for scope and provenance.

From committed, reviewed source, stage an unpublished native archive with `node scripts/package-release.mjs <output-directory>`. Verify `SHA256SUMS` and extracted `release.json` hashes. Do not publish while Hermes acceptance gates remain open.

## Project layout

| Path | Purpose |
| --- | --- |
| `plugins/hermes-model-studio` | Native Python service, registration, generated core/frontend |
| `plugins/local-model-info/src/hermes` | Hermes UI/host adapter and bundled core entry point |
| `plugins/local-model-info/src/gui` | Shared views and manual verification clients |
| `plugins/local-model-info/src/server` | Reused metadata, discovery, provider and storage logic |
| `plugins/local-model-info/src/shared` | Contracts, scoring, reference data and explorer logic |
| `scripts/build-hermes.mjs` | Native build, independent of the legacy embed |
| `docs/HERMES_VERIFICATION.md` | Installed evidence and remaining limitations |

## Unsupported legacy OpenCode mode

OpenCode integration and the Hermes-in-OpenCode embed are retained as **unsupported legacy mode**. They do not define Hermes behavior or block a Hermes release. Published v1.0.0 assets, tags and Git history remain unchanged.

Use `npm run build:legacy --prefix plugins/local-model-info` explicitly for legacy artifacts. Use `node scripts/package-release.mjs <output-directory> --legacy` to package the legacy Studio plugin. The separate embed output stays at `plugins/hermes-tab/gui-experimental.cjs`. See [legacy installation](docs/INSTALL.md). Optional migration/delegation tools are retained and never run automatically on installation.

## Privacy and research

Never commit credentials, live configuration, captured conversations or private verification captures. Credentials go only to the configured provider; public research downloads must never receive them. Source-host evidence retains its provenance and cannot certify an untested Hermes route.

Read [security guidance](SECURITY.md), [contributing](CONTRIBUTING.md), [third-party notices](THIRD_PARTY_NOTICES.md), and [changelog](CHANGELOG.md). Historical release reports describe their original target and revision.
