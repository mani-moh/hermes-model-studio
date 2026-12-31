# Third-party sources and publication status

No blanket license is assigned to the project's original code. The owner is publishing this release; recipients receive only the permissions granted by the applicable licenses. Third-party material retains its own license and notices. Choosing a project-wide open-source license remains an owner decision.

| Material | Source | Handling |
| --- | --- | --- |
| Codex ACP adapter 2.18.0 | https://github.com/agentclientprotocol/codex-acp | Apache-2.0. The release includes the published adapter entry point. See `LICENSES/ACP-codex-acp.txt`. |
| Agent Client Protocol TypeScript SDK 2.16.1 | https://github.com/agentclientprotocol/typescript-sdk | Apache-2.0. Bundled into the server plugin. See `LICENSES/ACP-sdk.txt`. |
| Model Context Protocol TypeScript SDK 1.32.3 and Zod 4.6.7 | https://github.com/modelcontextprotocol/typescript-sdk · https://github.com/colinhacks/zod | MIT. See `LICENSES/Web-task-MCP.txt` for both licenses and the MIT, ISC and BSD-3-Clause notices for dependencies included in the server bundle. |
| Dubias scorer (`dubias-detector.cjs`), reference-bank integration and three tokenizer probes | https://github.com/mani-moh/dubias · https://github.com/Ikaleio/dubias | MIT, copyright 2026 xqy2006; see `LICENSES/Dubias-MIT.txt`. Detector data is fetched separately. Tokenizer examples and counts are from `data/tokenizer_bank.json`. |
| CCFingerprint bundled data subset and derived scorer | https://github.com/HoneyMeta/ccfingerprint | MIT, copyright 2026 HoneyMeta; see `LICENSES/CCFingerprint-MIT.txt`. Included dataset sections match revision `b2c33ff4093d949df6d09ecc434481104baf2f3c`; local snapshot omits upstream behavior and note sections. |
| OpenCode RPC/schema helper, 2.5.1 | https://github.com/anomalyco/opencode/tree/d98c6c183c72d0f9aa66108721b2a27c04936df2 | MIT, copyright 2025 opencode; `LICENSES/OpenCode-MIT.txt`. Small RPC definition helper is included in the OpenCode server/RPC bundles. OpenCode supplies its GUI SDK and Solid runtime. |
| Solid runtime for the native Hermes frontend | https://github.com/solidjs/solid | MIT, copyright 2016–2025 Ryan Carniato; `LICENSES/Solid-MIT.txt`. The Hermes build bundles the locked Solid client runtime; Hermes supplies React and its SDK. |
| seroval / seroval-plugins | https://github.com/lxsmnsyc/seroval | MIT, copyright 2025 Alexis Munsayac; `LICENSES/Seroval-MIT.txt`. Notices retained for Solid's locked runtime dependencies if included by the build. |
| jsonc-parser, 3.3.1 | https://github.com/microsoft/node-jsonc-parser | MIT, copyright Microsoft; `LICENSES/Jsonc-parser-MIT.txt`. Parser, scanner, formatter and edits are bundled in the server. |
| Build dependencies | `plugins/local-model-info/package-lock.json` | Installed through the package manager for source builds. The release excludes node_modules; build tool implementations are not included in the plugin. |
| Artificial Analysis | https://artificialanalysis.ai/ | Optional external metadata service; account terms and API access apply separately. No account keys or captured datasets are included. |

Do not interpret public availability of a research catalog as permission to relicense or redistribute it.
