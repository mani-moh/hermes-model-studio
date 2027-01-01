# OpenCode setup and Hermes provider migration

Model Studio's OpenCode integration targets the Rune GUI contract bundled with OpenCode Desktop 2.6.7. The GUI and server plugin are separate halves: Desktop loads `gui/plugin.toml`, and OpenCode's server loads the package entry point in `index.js`.

## Web tasks for personal web allowances

In the embedded Studio panel, open **Web tasks**. Ask an agent to “use `web-task` to prepare a Gemini review of this public example, including constraints and expected output” or select **New task**. Other agents in this directory can continue working. Use **Refresh tasks** to see new drafts.

1. Use **Add selected project context** to enter a summary, constraints, expected output or a relative path and a public excerpt. Studio reads no files automatically. The `web-task` tool accepts up to 20 `context.excerpts` with `path` and `text`. The 64,000-character limit includes the generated headings. Save the draft and review the complete prompt. The filters only catch common credential patterns and private paths. Use **Edit as new task** to revise the text or change the destination. The original task and its approval remain unchanged.
2. Use **Copy prompt**, then **Open in OpenCode** for the active session or the separate external browser button for sign-in or hosts without a browser pane. Both open a fixed site URL without attaching the prompt. For an unlisted service choose **Other site** and open it yourself.
3. Check your account, applicable terms, free allowance and billing in the site. Submit the prompt yourself. Studio does not sign in, submit requests, track quota, retrieve web replies or fall back to an API.
4. Paste the response into the matching task and choose **Share reply**. Use **Copy instruction for agent** in the conversation that needs it. Agents can list summaries and read returned answers by ID. Review external content before acting on it. Regular OpenCode model calls can still cost money.

The Web tasks destination list includes Gemini, Meta Muse, Google AI Studio, ChatGPT, Claude, Perplexity, Poe, Microsoft Copilot, HuggingChat, Grok, DeepSeek, Le Chat, Qwen Chat, NotebookLM, You.com and Phind. Every destination has a fixed official URL and terms link. Each task has an automation toggle. **Assisted handoff** copies the reviewed prompt and opens the official URL. **Experimental fill + submit automation** is behind a red **Continue anyway** confirmation: after it opens the page, it attempts to place the prompt into the first visible editable text box and click a visible send/submit/generate button through the OpenCode browser service. It requires the user to already be signed in, never handles credentials or OAuth, never captures cookies, never proxies traffic, and does not read the reply. If the browser service does not allow the operation, use the assisted handoff. Leave automation off when the site's terms or your policy do not allow it. `web-task` also supports `action: "handoff"`, which returns the reviewed prompt, official URL, terms URL, current automation mode and manual-submission instructions. OpenCode's **Open Web Tasks** command and **Copy and open in OpenCode** action provide the native handoff. Model Studio never signs in, scrapes consumer replies or bypasses a site's terms.

Task text persists in OpenCode plugin storage by workspace and directory. Anyone with corresponding Studio access can see it. Delete finished tasks when no longer needed. Deleting a task does not erase copies in chat history, on the clipboard or at a service. Limits: 40 tasks, 64,000 characters per prompt or answer, 800,000 serialized bytes total. Unsaved edits are lost when leaving the tab.

The destinations are [Gemini Apps](https://support.google.com/gemini/answer/16275805?hl=en), [Meta Muse](https://www.meta.com/en-gb/help/subscriptions/1021145227643680), [AI Studio web](https://ai.google.dev/gemini-api/terms) and [ChatGPT Free](https://help.openai.com/en/articles/9275245-chatgpt-free-tier-faq). Keep sensitive, confidential and personal information out of unpaid AI Studio. Check regional and professional-use restrictions. Regular web tasks stay manual. Gemini Apps custom apps and Muse connectors now also have a local MCP receiver. Its implementation follows the documented transport and connector boundaries, but no Google or Meta account has been linked or accepted. The local receiver does not itself give those cloud services a route to Oracle.

### Optional Gemini and Muse MCP receiver (local development)

The OpenCode server must have an exact directory match, a matching workspace ID (if present) and at least one app token. Generate a distinct 256-bit random token for each enabled app and keep it in the private service-manager secret store. Keep secrets out of `opencode.jsonc`, shell history and Model Studio tasks. Use a trusted server: processes that inherit the environment can access the tokens. Anyone with full access to the Studio RPC can approve tasks and view proposals.

| Server environment variable | Value |
| --- | --- |
| `MODEL_STUDIO_MCP_DIRECTORY` | Absolute directory as reported by OpenCode. Only this project location may start the receiver. |
| `MODEL_STUDIO_MCP_WORKSPACE_ID` | Exact workspace ID; omit for the default workspace. |
| `MODEL_STUDIO_GEMINI_MCP_TOKEN` | 64 lowercase hexadecimal characters. Omit to disable Gemini. |
| `MODEL_STUDIO_MUSE_MCP_TOKEN` | 64 lowercase hexadecimal characters. Omit to disable Muse. |
| `MODEL_STUDIO_MCP_PORT` | Default `43179`; use `0` for an OS-assigned test port. |

The local endpoint accepts Streamable HTTP POST at `http://127.0.0.1:43179/mcp/v1` with a bearer token. It rejects requests with an Origin header, enforces a 400,000-byte body limit and allows 60 POSTs per minute per app. A bind error disables the receiver and leaves the manual queue available.

Review a task and choose **Approve for 1 hour**. The app's local client can use `list_tasks` to see approved titles, `get_task` to read a prompt, and `submit_reply` once per assignment. Revoke approval to prevent further reads and submissions. This cannot recall data already retrieved. Use **Refresh tasks** to update expiration and check for replies. A proposal marked **Needs review** stays out of the `web-task` agent tool until you choose **Accept and share with agents**. Discarding a reply requires fresh approval for another attempt.

If no token is set, the connector is off. Restart the OpenCode server after setting environment variables. A local-only listener is **not** reachable from Google or Meta's cloud and is not an external service deployment. This repository does not publish a tunnel, reverse proxy, public DNS, TLS endpoint or OAuth authorization service. Do not expose the listener publicly or enter its local URL as a cloud-connected app. To enable an app, deploy an approved OAuth-protected MCP endpoint on a controlled HTTPS host; follow Google's [Connected Apps OAuth requirements](https://developers.google.com/connected-apps/mcp/oauth) and Meta's [Connector Platform terms](https://platform.muse.ai/terms) and review process first. The local bearer-token receiver is not a substitute for OAuth and has not been approved by either provider.

## Build

```sh
npm ci --prefix plugins/local-model-info
npm run build:opencode --prefix plugins/local-model-info
npm run typecheck --prefix plugins/local-model-info
npm run build:gui --prefix plugins/local-model-info
node --test tests/opencode*.test.*js
```

The second GUI build supplies the legacy entry used by the compatibility tests and release archive. The package also includes the current `gui/plugin.toml` and `gui/init.js`. Set `STUDIO_TEST_CODEX=1` with the Codex executable on PATH to include the local Responses tests. Set `LEADERBOARD_FIXTURES` to a directory containing `hf-leaderboard.parquet` and `livebench.csv` to include the optional official dataset checks.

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

- **Codex CLI** and **Codex ACP** require the official `codex` executable on the OpenCode server and an OpenAI-compatible selected provider with a base URL ending in `/v1`. Use HTTPS or loopback HTTP. On Windows, put the native `.exe` on PATH. Codex always sends native Responses traffic directly to the selected provider, resolves that provider's key and uses its upstream model ID. A provider whose automatic default is Chat Completions may still accept Responses, but Studio cannot infer this from that default; the inspector warns when Responses compatibility is not advertised. If the upstream rejects Responses, the request fails without protocol translation or fallback. Both routes accept inline PNG, JPEG, GIF and WebP images. Neither requires a separate Codex sign-in.
- **Codex ACP** additionally needs Node.js available on the host when OpenCode runs as a standalone executable. The build includes the ACP adapter. Each invocation starts in an isolated, read-only session and replays OpenCode history. The first supported function call returns to OpenCode for permission checks and execution. Its result travels with the next prompt. Usage may be unavailable when a tool handoff ends the stream early.
- **Claude Code CLI** uses the host `claude` executable and a configured CLIProxyAPI route. Set `MODEL_STUDIO_CLIPROXY_BASE_URL` and provide the client key through `MODEL_STUDIO_CLIPROXY_API_KEY` or the private `secrets/model-studio-cliproxyapi-key` file in the OpenCode config directory. This route accepts text only.

These routes use temporary homes and do not support structured output or all generation controls. Keep the server account private: the CLI and its child processes can receive provider credentials in their environment. Opening the provider list displays a masked host credential without importing its value into Studio storage.

## Automatic context and pricing

Studio loads cached models.dev data for configured and discovered models. Refreshing provider metadata looks up the upstream model ID, including aliases. Explicit limits and Studio overrides take precedence. When multiple relays advertise a bare ID, Studio can use an exact, unambiguous publisher entry. Registry prices are estimates in USD per million tokens; relay billing can differ. A missing price means unknown. The runtime only accepts complete USD input/output pairs, including explicit zero prices.

## Checking a provider's model

In the OpenCode Studio **Verification** tab, select the model in the composer. Review the provider, endpoint, effort, credential label, request limit and indicative token cost before starting. Prices from the catalog can be estimates. The provider can bill for attempts even when a check fails or is cancelled.

| Mode | Maximum requests | What you can learn |
| --- | ---: | --- |
| Quick | 3 | Protocol response, input-token differences and reported usage. No identity verdict. |
| Standard | 12 | Three Dubias samples, eight CCFingerprint probes and one protocol check. |
| Deep | 50 | Two fingerprint rounds, 36 identity, knowledge and capability probes, tokenizer and cache comparisons, constrained JSON, a tool-call schema and image recognition. The tool is never executed. |
| Context audit | 1 | Recall of a marker before 1,024–32,000 padding characters. This measures one input length. |
| Progressive context | 3 | Repeat marker recall at one third, two thirds and all of the selected padding. Stop after the first miss. Results show padding characters and reported input tokens. This cannot establish the full context window. |
| Monitor consistency | 36 | Up to three Standard runs, 15–1,440 minutes apart, while the Verification tab stays open. Stops on failure, conflicting predictions, missing evidence or a route change. |

When you load history, Studio checks each saved OpenCode route against the current host configuration. A changed or unavailable route shows **Historical route evidence**. Returning to the original route restores the original assessment. Strong predictions from the same route and reference bank within seven days are compared across the ten latest history entries. A conflict warns of inconsistent results; it cannot prove why a prediction changed.

Open a result and expand **Probe details** to see reported token counts, elapsed time and discrepancies. On Responses streams Studio compares text deltas with the completed output when both are available, and checks for changes in the reported model. It retains these measurements without the text. A non-streaming response supplies no evidence of stream consistency.

Studio serializes verification requests per provider. Other applications and ordinary chat can still consume the provider's concurrency allowance. An HTTP 429 stops the run. Direct verification honors `Retry-After` and otherwise waits 30 seconds before allowing another attempt. Direct diagnostics require a supported OpenAI-compatible Responses or Chat Completions route. Other routes use host generation for supported probes and may lack usage details. Studio checks whether reported token counts agree; invoices and actual cache discounts remain unverified.

The detector checks the [upstream manifest](https://lm.ikale.io/data/bundle.json), verifies the binary hash and model list, and falls back to verified cached data or the mirror if necessary. Fallback scores, uncalibrated rankings, missing references and legacy family matches cannot establish exact identity. A high score is relative to the reference bank. Dated answers and self-reported names provide supporting evidence only.

**Save numeric samples** is off by default. Enabling it keeps the first fingerprint round on the Studio server with the latest record. Resume requires the same route and fills missing samples. Rescoring downloads reference data and makes zero model requests. Only complete three-sample groups receive probabilities. Exported results omit these samples. Review older summaries under **Recent History**.

**Public reports** sends a hostname you enter to Mozhenzhen or retrieves its public free-relay directory. No provider key or private test output is sent to this directory. Other services in this section are reference links. Public reports never change a local verdict.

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
