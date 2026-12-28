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

Install the official `codex` or `claude` executable on the **OpenCode server**, not just the device displaying Studio. No Codex or Claude subscription sign-in is required for this route. For **Codex CLI**, the selected provider’s own base URL and API key are passed directly to a Codex custom provider, so the provider receives the real Codex Responses request instead of a Chat Completions translation. On Windows the host needs a native executable on PATH, not a `.cmd` shim.

Select **Models → model inspector → API endpoint → Codex CLI**, **Codex ACP**, or **Claude Code CLI**. Codex routes are available only for providers configured with the Responses package; ordinary Chat Completions providers are rejected rather than silently translated. The CLI runs headlessly with per-request temporary config/home directories, so saved CLI logins and direct CLI auth cannot take over. OpenCode remains the intermediary: it selects the provider/model and supplies the provider credential to the real CLI process.

CLIProxyAPI is not required for the strict Codex path. The existing `scripts/sync-model-studio-cliproxyapi.mjs` remains available for Claude Code and compatibility routes, but it must not be used as evidence of Codex-client identity because a proxy can translate Responses into another protocol. No CLI subscription or provider OAuth is needed.

The executable’s normal CLI home, config and saved login directories are redirected to private per-request temporary directories. Codex CLI accepts PNG, JPEG, GIF, and WebP attachments through Codex’s native `--image` input. **Codex ACP** uses the maintained ACP adapter, forwards inline images, and exposes OpenCode tools through MCP-over-ACP; tool calls return to OpenCode for execution. Each OpenCode model call gets a fresh ephemeral ACP session, which can reset provider conversation-level turn counters such as 100-turn caps. It does not reset account-wide quotas. Claude Code CLI remains text-only. Structured output and API generation limits are not supported on these routes. Select **Automatic** to restore the configured route. The Hermes host supports HTTP protocols only.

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
