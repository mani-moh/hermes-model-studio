# Model Studio 1.1.0 verification

Date: 2026-12-29. The `v1.1.0` tag identifies the source revision for this release. The OpenCode archive includes `release.json` with SHA-256 hashes for every packaged file and a matching `SHA256SUMS` entry.

## Delivered behavior

- Shared Hermes and OpenCode Model Studio services for provider/model discovery, endpoint selection, limits, pricing, benchmarks, comparison, verification and settings.
- Codex CLI and ACP routes through the selected Responses provider, with image input, OpenCode tool handoff/replay, cancellation, cleanup and isolated read-only ACP sessions.
- Provider-aware long-conversation handling, including capped relay rotation and bounded outgoing history while preserving structured tool pairs.
- Project-scoped web tasks with reviewed prompts, bounded user-entered project context, manual official-site submission, browser-pane opening and reviewed replies.
- Optional loopback-only Gemini and Muse MCP receiver with app-specific tokens, exact project scoping, one-hour assignments, single-use submissions and private proposals.
- Current Rune GUI manifest and embedded Solid surface packaged with the server plugin, RPC contract and standalone ACP adapter.

## Verification

| Check | Result |
| --- | --- |
| Full OpenCode suite with Codex and leaderboard fixtures | 267 passed, 0 failed, 0 skipped |
| Production build | Passed |
| TypeScript typecheck | Passed |
| Focused web-task/MCP coverage | 83.86% lines, 89.95% branches |
| Runtime dependency audit | 0 known vulnerabilities |
| Release archive packaging | Passed; 31 packaged files hash-verified |
| Windows embed-fixed desktop deployment | Installed over Tailscale, backed up and active |
| Desktop plugin API state | `local-model-info` active with server, RPC and GUI enabled |

## Boundaries

Live Gemini/Muse account eligibility, OAuth registration, public HTTPS connector hosting, quota consumption, OpenCode Web acceptance and Android acceptance are external follow-up work. The local MCP receiver remains loopback-only and does not connect Google or Meta cloud services by itself. Live paid inference was not part of release verification; Codex integration was exercised against a loopback Responses fixture using the installed executable.
