# OpenCode setup and Hermes provider migration

Model Studio's OpenCode integration targets the Rune GUI contract bundled with OpenCode Desktop 2.6.7. The GUI and server plugin are separate halves: Desktop loads `gui/plugin.toml`, and OpenCode's server loads the package entry point in `index.js`.

## Build

```sh
npm ci --prefix plugins/local-model-info
npm run build:opencode --prefix plugins/local-model-info
npm run typecheck --prefix plugins/local-model-info
```

Enable the plugin in `~/.config/opencode/opencode.jsonc` using the package or an absolute local package path in `plugins`. The local path is useful during development:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["/absolute/path/to/hermes-model-studio/plugins/local-model-info"],
}
```

OpenCode watches configuration changes. On Desktop, enable the plugin in **Settings → Extensions → Plugins** when prompted. It requests `server-rpc` for provider/model operations, `network` for public verification data, and `embeds` so the complete Solid Model Studio surface can run inside the Rune panel while still using the OpenCode server/client boundary.

## Route a text model through a CLI

Open **Models → model inspector → API endpoint**. Select **Automatic** to return to the configured route. The Hermes host supports HTTP protocols only.

- **Codex CLI** and **Codex ACP** require the official `codex` executable on the OpenCode server and a Responses provider with a base URL ending in `/v1`. Use HTTPS or loopback HTTP. On Windows, put the native `.exe` on PATH. The server resolves the selected provider’s key and uses its upstream model ID. Both routes accept inline PNG, JPEG, GIF and WebP images. Neither requires a separate Codex sign-in.
- **Codex ACP** additionally needs Node.js available on the host when OpenCode runs as a standalone executable. The build includes the ACP adapter. Each invocation starts in an isolated, read-only session and replays OpenCode history. The first supported function call returns to OpenCode for permission checks and execution. Its result travels with the next prompt. Usage may be unavailable when a tool handoff ends the stream early.
- **Claude Code CLI** uses the host `claude` executable and a configured CLIProxyAPI route. Set `MODEL_STUDIO_CLIPROXY_BASE_URL` and provide the client key through `MODEL_STUDIO_CLIPROXY_API_KEY` or the private `secrets/model-studio-cliproxyapi-key` file in the OpenCode config directory. This route accepts text only.

These routes use temporary homes and do not support structured output or all generation controls. Keep the server account private: the CLI and its child processes can receive provider credentials in their environment. Opening the provider list displays a masked host credential without importing its value into Studio storage.

## Automatic context and pricing

Studio loads cached models.dev data for configured and discovered models. Refreshing provider metadata looks up the upstream model ID, including aliases. Explicit limits and Studio overrides take precedence. When multiple relays advertise a bare ID, Studio can use an exact, unambiguous publisher entry. Registry prices are estimates in USD per million tokens; relay billing can differ. A missing price means unknown. The runtime only accepts complete USD input/output pairs, including explicit zero prices.

## Local verification

After the OpenCode build, run `STUDIO_TEST_CODEX=1 node --test tests/opencode-codex-live.test.mjs` from the repository root on a host with Codex. This test uses the installed executable, a loopback Responses server, a dummy key and a simulated host tool result. The history suite uses synthetic requests. Neither test establishes acceptance by an external provider, and provider quotas still apply.

## Import providers

The importer reads `~/.hermes/config.yaml`, preserves unrelated OpenCode config and pre-existing provider fields, maps explicit Responses providers to the Responses runtime, and carries saved model IDs, limits, and capabilities. It converts literal API keys into private files under `~/.config/opencode/secrets/`; environment references remain environment references. Existing configured keys take precedence.

Review a dry run first:

```sh
node scripts/import-hermes-providers.mjs --dry-run
node scripts/import-hermes-providers.mjs
```

Use `--source`, `--target`, and `--secrets-dir` to choose different paths. The importer creates a timestamped config backup under `~/.config/opencode/backups/`, writes key files with mode `0600`, and writes the secrets directory with mode `0700`. It does not copy Hermes OAuth sessions; those need a separate OpenCode sign-in. Providers with no configured key remain keyless.

The provider import run for this workspace migrated 76 provider entries and 6,070 saved model IDs. One pre-existing OpenCode provider key was preserved; 72 Hermes key values were copied into private files, one environment reference remained an environment reference, and two Hermes entries had no key to copy. OpenCode currently recognizes the migrated providers and their model IDs. Live inference was not performed.

## Verification and limitations

The OpenCode GUI includes the complete Model Studio surfaces: Models, Providers, Benchmarks, Verification, Settings, Quick Switcher, active model checks, model inspection, endpoint selection, comparison and arena testing, favorites and recent models, provider discovery filters, bulk API-key import, key rotation and health, bridge health, Artificial Analysis matching and bulk pinning, CSV export, Dubias, CCFingerprint, style enrollment, verification history, and settings cleanup. The Models, Providers, and Verification components are shared with the mature Hermes UI and run inside an isolated OpenCode embed; their requests are forwarded through the native Rune `Server.RpcAsync` bridge and never access OpenCode credentials from the web surface.

The embed requests the compact column/dictionary catalog and decodes it locally. The current live response is about 1.14 MB for 9,187 models, with warm catalog reads around 0.17–0.20 seconds. The native host owns model selection, confirmations, toasts, clipboard writes, and server RPC forwarding. If embeds are unavailable on a host, the smaller native catalog panel remains as a fallback.

Provider and model availability changes over time. A successful config load or model listing does not establish that a remote endpoint accepts inference. The current integration has been typechecked and exercised by the automated contract and server tests; acceptance in an interactive OpenCode Desktop window remains a separate live check.
