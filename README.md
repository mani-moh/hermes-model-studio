# Model Studio

Model Studio shares provider, model, endpoint, benchmark, and verification services between Hermes and OpenCode. The OpenCode Desktop integration targets the experimental Rune GUI contract and uses the OpenCode server RPC client.

## OpenCode

- Search and select models from the current server, with lazy model details and model-specific Responses/Chat Completions controls.
- Manage OpenAI-compatible providers, refresh and test discovery, and store provider API keys through the server.
- Browse Artificial Analysis benchmark records and connect its key separately.
- Run manual Dubias, CCFingerprint, and experimental style checks. Check history is saved through server RPC.
- Configure provider scope, display labels, and reasoning settings.

See [OpenCode installation, provider migration, and development](docs/OPENCODE.md).

## Hermes

Hermes Desktop and Webapp retain the richer explorer with filters, ranking, favorites, comparison, CSV export, workload costs, provider management, endpoint controls, and model checks. Follow the [Hermes installation and recovery guide](docs/INSTALL_HERMES.md). Hermes release and installed-surface evidence is in [docs/HERMES_VERIFICATION.md](docs/HERMES_VERIFICATION.md).

Behavioral similarity does not prove remote model identity. Pricing, capabilities, availability, and verification are distinct signals. Model checks are manual; no free-model background check queue is used.

## Build and test

```sh
npm ci --prefix plugins/local-model-info
npm run build:opencode --prefix plugins/local-model-info
npm run typecheck --prefix plugins/local-model-info
node --test tests/opencode-*.test.mjs tests/opencode-*.test.cjs
```

`npm run build:hermes --prefix plugins/local-model-info` builds the Hermes artifacts. `npm run build:legacy --prefix plugins/local-model-info` is retained for historical Electron-compatible artifacts.

## Project layout

| Path | Purpose |
| --- | --- |
| `plugins/local-model-info/gui` | Current OpenCode Desktop GUI entry and manifest |
| `plugins/local-model-info/src/server` | OpenCode server plugin, provider management, discovery, and storage |
| `plugins/local-model-info/src/gui` | Shared Hermes UI and verification/check services |
| `plugins/local-model-info/src/shared` | RPC, data types, scoring, endpoint and explorer logic |
| `plugins/hermes-model-studio` | Hermes native Python service and generated frontend |
| `scripts/import-hermes-providers.mjs` | Secure Hermes-to-OpenCode provider import |
| `docs/OPENCODE.md` | OpenCode setup and migration guide |

## Privacy

Never commit credentials, live configuration, captured conversations, or private verification captures. The provider importer writes API keys to mode-0600 files under the OpenCode secrets directory and stores file references in user config. See [SECURITY.md](SECURITY.md) for the project guidance.

## Project history

Hermes release artifacts, tags, and migration tools retain their published history. Optional migration and delegation tools are not run during installation. See [contributing](CONTRIBUTING.md), [third-party notices](THIRD_PARTY_NOTICES.md), and [changelog](CHANGELOG.md).
