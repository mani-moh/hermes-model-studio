# Model Studio 1.2.3 regression evidence

## User journey

Choose Codex CLI or Codex ACP for a text model offered by the selected OpenAI-compatible provider, including providers whose automatic SDK default is Chat Completions. Preserve the selected provider, model, credentials and direct native Responses transport. Explain when Responses support is not advertised.

## RED / GREEN

- The server regression failed against the old implementation: Codex endpoint selection returned `false` for the selected Chat Completions provider.
- The inspector regression failed before the warning was built into the UI: no warning appeared when the provider reported Chat Completions.
- After the fix, the CLI/ACP RPC suite passed **3/3**, and the Model Studio GUI suite passed **55/55**. The cases verify Chat Completions-default OpenAI-compatible routes can be explicitly selected, non-OpenAI providers remain rejected, Responses traffic is not translated or silently rerouted, and compatibility warnings appear in the inspector.

## Release verification

Commands ran with Node.js v24.24.0, one CPU core and low priority on Oracle:

| Check | Result |
|---|---|
| `npm run build:opencode --prefix plugins/local-model-info` | PASS |
| `npm run build:gui --prefix plugins/local-model-info` | PASS |
| `npm run typecheck --prefix plugins/local-model-info` | PASS |
| Full OpenCode and Hermes Node suite, randomized seed 1559877526, Codex loopback and benchmark fixtures enabled | **392/392 PASS** |
| `npm audit --omit=dev --prefix plugins/local-model-info` | PASS, zero vulnerabilities |

The local Codex tests use loopback fixtures and dummy credentials. No external model requests or provider credits were used. Provider acceptance of Responses traffic is not inferred from a Chat Completions default; an unsupported upstream continues to fail closed.
