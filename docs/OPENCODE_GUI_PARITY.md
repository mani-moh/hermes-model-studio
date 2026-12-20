# OpenCode GUI parity audit

Date of audit: 2026-12-19. This is an OpenCode Desktop audit; Hermes Desktop and Hermes Webapp are not substitutes for installed-host OpenCode acceptance.

## Current upstream evidence

- `npm view @opencode/plugin version dist.tarball --json` resolved the current published SDK to **2.6.4**, tarball `https://registry.npmjs.org/@opencode/plugin/-/plugin-2.6.4.tgz`.
- The extracted `gui-experimental/plugin.schema.json` declares manifest contract **1.22**.
- The extracted `gui-experimental/opencode.d.ts` declares `plugin.defineWindow`, `WindowContext.GetService`, `AddCommand`, `AddPanel`, `AddComposerPill`, and native `@opencode/ui` nodes.
- The same 2.6.4 contract types `ModelEntry` as `{ providerId: string, modelId: string, name: string, providerName?: string, free: boolean, paid: boolean }`; `ComposerModel` as `{ providerId: string, modelId: string, name: string, variant?: string }`; `Composer.Model(): ComposerModel | null`; and `Composer.SetModel(providerId: string, modelId: string, variant?: string): void`.
- The same contract declares `ModelsService.Get(providerId: string, modelId: string): ModelInfo`; `ModelInfo` has optional `providerName`, `modelName`, `contextLimit`, `outputLimit`, and `paid` fields. The optionality is preserved in the inspector: missing fields are omitted rather than replaced with inferred values.
- Native search and selection use the declared `WindowContext.CreateEditor`, `ui.field({ editor, placeholder, icon, clearable })`, and `ui.button({ text, disabled, onPress })` shapes. `Sessions.Routed()`, `Sessions.Get(sessionId)`, `Sessions.RoutedChanged`, `Layout.PanelState(panelId, sessionId)`, and `Composer.Active()` support memo invalidation and context checks before a selection. The bounded entry captures the rendered route/session context (including the contract's session version and route-generation signal) and rejects callbacks after a route replacement, even when IDs and directories are unchanged.
- Current upstream GUI documentation says the GUI part is a `plugin.toml` folder, and that OpenCode Desktop no longer loads legacy Electron `.cjs` bundles: `https://raw.githubusercontent.com/anomalyco/opencode/dev/services/site/src/docs/content/build/plugins/gui/index.mdx`.
- Upstream source guidance says the generated authoring declarations come from the desktop plugin contract and must not be edited by hand: `https://raw.githubusercontent.com/anomalyco/opencode/dev/packages/plugin/AGENTS.md` and `https://raw.githubusercontent.com/anomalyco/opencode/dev/packages/plugin/script/sync-gui-types.ts`.
- The retained legacy build keeps its existing `@opencode/plugin` 2.5.1 helper, while `tests/fixtures/opencode-plugin-2.6.4-entry.schema.json` records the independently extracted current 2.6.4 manifest entry schema used by the regression; this avoids claiming the legacy SDK exposes current Desktop GUI artifacts.

## Parity matrix

| Surface | Existing adapter | Current API evidence | Gap / result | Priority |
| --- | --- | --- | --- | --- |
| Package activation | `./gui-experimental.cjs` in `plugins/local-model-info/package.json` | Current docs require `./gui/plugin.toml`; legacy `.cjs` is no longer loaded | **Fixed**: export now targets `./gui/plugin.toml` | P1 |
| Command | Legacy `Plugin.define` and `ctx.add(Command, ...)` | 2.6.4 declarations and docs require `plugin.defineWindow` and `ctx.AddCommand` | **Fixed** in `gui/init.js`: Open Model Studio command | P1 |
| Catalog surface | Legacy DOM/Solid picker | Current contract uses `ctx.AddPanel`, `Models.List`, native `ui.field`/`ui.button`, and `UiBoxProps.scrollY` | **Fixed for bounded slice**: searchable catalog, maximum 200 visible rows, per-row model selection through the active composer; empty and no-match states | P1 |
| Model metadata inspector | No current native metadata surface | `Models.Get(providerId, modelId): ModelInfo`; native `ui.col`, `ui.row`, and accessible `role`/`label` props are declared | **Fixed for bounded slice**: selected catalog model shows trusted provider/model identity plus available provider name, model name, context limit, output limit, and paid/free metadata; absent fields are omitted and lookup failures are suppressed | P1 |
| Composer status | Legacy `ctx.add(ComposerPill, ...)` | Current contract uses `ctx.AddComposerPill` with synchronous `show` and menu rows | **Fixed for bounded slice**: routed-model pill opens catalog | P1 |
| Advanced picker and verification | Legacy Model Studio `ModelInspector.tsx` exposes per-model protocol preferences and discovery-metadata detection; `picker.cjs` also has pricing/AA controls | Current OpenCode GUI has `Models.List/Get`, plugin-scoped `Store`, and generic `Server.RequestAsync`; it has no typed config read/update, endpoint/protocol metadata, or GUI generation service | **Not ported**: endpoint preference/detection cannot safely affect OpenCode routing, and manual verification cannot safely issue inference through the current GUI contract; pricing, Artificial Analysis, detector and verification remain separate gaps | P1 remaining |

## Endpoint-control feasibility (current contract)

**Result: audit-only; do not add a native endpoint control or alter routing.** The current published `@opencode/plugin` is 2.6.4 (confirmed with `npm view @opencode/plugin version`); its extracted matching GUI declarations are contract 1.22. `Models.List()` returns provider/model IDs, display names, optional integration, and `free`/`paid`. `Models.Get(providerId, modelId)` returns only optional provider/model display names, context/output limits, and paid state. Neither carries endpoint, protocol, package, or discovery-capability metadata (`gui-experimental/opencode.d.ts`, `ModelEntry`/`ModelInfo`/`ModelsService`; lines 8093–8122, 12275–12296). Free/paid status is not protocol evidence.

OpenCode's [provider documentation](https://opencode.ai/docs/providers/) distinguishes **provider-level** `settings.baseURL` from a model's optional `package` override, and identifies package selection as the runtime handling the API. Its [GUI plugin documentation](https://opencode.ai/docs/build/plugins/gui/) describes the desktop GUI SDK integration. The docs do not make a model's endpoint/protocol selectable through the GUI SDK. The GUI declaration's generic `Server.RequestAsync(method, path, body?)` transports arbitrary server requests but does not declare config semantics, safe merge/precedence behavior, provider/model config read/write operations, or a typed endpoint update; using guessed routes or file writes would be outside the supported GUI contract. `Store.Value` is explicitly this plugin's persisted state, so saving a preference there would not change OpenCode's model routing. Thus the required safe read/write primitives are absent.

The legacy Model Studio implementation is a different product/API: `src/gui/components/ModelInspector.tsx` calls `client.modelEndpointSet` and `client.endpointResolve`; `src/shared/endpoints.ts` restricts switching to fixed OpenAI-compatible package mappings and recognizes only explicit fixed metadata tokens/paths, rejecting unknown or ambiguous values. This uses Model Studio's own RPC, provider configuration, discovery inventory, and storage—not OpenCode GUI APIs. Its metadata rules cannot be applied to OpenCode `Models.Get/List`, which expose no such metadata, nor can its saved override be assumed to influence OpenCode routing.

A supported endpoint slice needs upstream GUI contract support for reading the effective provider/model package/config and a documented write primitive that updates only the intended model-level `package` while preserving provider configuration, credentials, unrelated settings, and config precedence. Metadata-based detection additionally needs an explicit protocol capability field in trusted catalog/discovery data; absent/ambiguous data must remain unknown. Until then, retain the existing catalog and metadata inspector as the supported parity surface; do not infer protocol from model names, URLs, integration IDs, or price metadata.

## Manual verification feasibility (current GUI contract)

**Result: not feasible as a GUI-native feature without an unsupported route.** The package has a separate, application-specific server RPC bridge, but that is not a typed OpenCode GUI generation primitive and must not be treated as one. This is an audit only. No inference request, provider request, credential use, history/settings mutation, or model invocation was performed.

### Versioned sources and API separation

- `npm view @opencode/plugin version dist.tarball dist.integrity --json` resolved **2.6.4** (`sha512-7j8Uu8Nl0X3GS1aV9MP46rcHnoQPXm3cjOGX4U1fylJTMJuuv80HgRXXuS3qvGpJBlIhSbkTeuEBBGIo1lZTJg==`). The matching extracted `gui-experimental/plugin.schema.json` declares **contract 1.22**. The matching extracted declaration is `gui-experimental/opencode.d.ts`; the package README says these GUI artifacts are generated from the Desktop contract and must not be edited by hand. The upstream generator is `packages/plugin/script/sync-gui-types.ts`, whose source copies `opencode.d.ts`, `plugin.schema.json`, and the GUI type files from `packages/desktop/plugins/`.
- The GUI `WindowContext<TOptions>` declaration (`gui-experimental/opencode.d.ts`, `interface WindowContext`, lines 13861 onward) exposes `CreateEditor`, `services`, typed `GetService(...)` overloads, and `AddCommand`/`AddPanel`/`AddComposerPill`; it does **not** expose `client`, `experimental`, `generate`, or `experimental.generate.text`. The available GUI services are declared in the same file, not inherited from the server-plugin context.
- The separate server-plugin `Context` declaration in `dist/promise/plugin.d.ts` (lines 27–66) does expose `experimental.generate: Omit<ExperimentalGenerateApi, "video" | "speech">` and deprecated `generate: Pick<ExperimentalGenerateApi, "text">`. The matching `@opencode/client` 2.6.4 declaration (`dist/promise/generated/client.d.ts`, lines 33–63) types `client.experimental.generate.text(input, requestOptions?)` as returning `Promise<{ text: string }>`; `ExperimentalGenerateTextInput` (`dist/promise/generated/types.d.ts`, lines 5686–5694) contains `prompt` and optional `{ id, providerID, variant }`. This is the **server-plugin/client API**, not a GUI `WindowContext` member. The current server-plugin guide also places `ctx.experimental.generate.text` under its server Context, while its GUI RPC example uses the GUI `Server.RpcAsync` bridge.
- This package's own server side separately declares `StudioRpc.methods.generateText` in `plugins/local-model-info/src/shared/rpc.ts` and registers a handler in `plugins/local-model-info/src/server/index.ts` that calls the server Context's `experimental.generate.text` (falling back to deprecated `ctx.generate.text`) and accepts an RPC `AbortSignal`. That is an application-specific server-plugin bridge, not a GUI service or OpenCode-native generation method. A GUI could call a known registered RPC only through the generic `Server.RpcAsync` bridge and only when the server plugin is loaded with the required `server-rpc` capability; this audit does not infer that route, invoke it, or treat its generic GUI declaration as typed generation support.
- The current upstream GUI guide at `services/site/src/docs/content/build/plugins/gui/index.mdx` explicitly targets contract 1.22, uses `plugin.toml`/`plugin.defineWindow`, and says legacy Electron `.cjs` GUI bundles are not loaded. The published `opencode.ai/docs/build/plugins/gui/` page still contains the older `Plugin.define`/`.cjs` walkthrough; it was not used to infer any 2.6.4 GUI primitive. The generated 2.6.4 package declaration and Desktop contract reference are the controlling sources for this audit.

Source links: [GUI guide source](https://raw.githubusercontent.com/anomalyco/opencode/dev/services/site/src/docs/content/build/plugins/gui/index.mdx), [server-plugin guide source](https://raw.githubusercontent.com/anomalyco/opencode/dev/services/site/src/docs/content/build/plugins/server.mdx), [RPC guide source](https://raw.githubusercontent.com/anomalyco/opencode/dev/services/site/src/docs/content/build/plugins/rpc.mdx), [Desktop contract reference](https://raw.githubusercontent.com/anomalyco/opencode/dev/packages/desktop/crates/opencode-plugin-spec/docs/api.md), [plugin 2.6.4 tarball](https://registry.npmjs.org/@opencode/plugin/-/plugin-2.6.4.tgz), and [client 2.6.4 tarball](https://registry.npmjs.org/@opencode/client/-/client-2.6.4.tgz).

### Exact supported primitives

| Required verification primitive | Contract evidence | Feasibility |
| --- | --- | --- |
| Explicit user gesture | `CommandSpec.run` and `ui.button` `onPress` are declared in `gui-experimental/opencode.d.ts`; `WindowContext.AddCommand` and `AddPanel` are available. `Dialog.ConfirmAsync` is also declared for an explicit confirmation result. | **Supported for a future UI trigger/confirmation.** A button/command can be user-triggered and a confirmation can resolve true/false. The contract does not make a generation request user-triggered automatically; the handler must do so. |
| Prompt/context exposure | `Composer.Text()`, `Composer.Model()`, `Composer.Directory()`, `Sessions.Routed()`, `Sessions.Get(...)`, and read-only `Timeline.Turns(...)` are declared in `gui-experimental/opencode.d.ts`. `Composer.Model()` exposes `{ providerId, modelId, name, variant? }`. | **Supported for reading bounded GUI context.** These are host reads; they do not authorize inference or expose a typed verification request. |
| Model and variant selection | `Models.List()`, `Models.Get(providerId, modelId)`, `Composer.Model()`, `Composer.SetModel(providerId, modelId, variant?)`, and `Composer.SetVariant(variant?)` are declared in `gui-experimental/opencode.d.ts`. | **Supported for catalog display/current-composer selection.** Selection is not a generation call and does not establish endpoint/protocol compatibility. |
| Generation function/API | No GUI `Generate` service or `experimental.generate.text` member exists in `WindowContext` or its typed service list. `Server.RequestAsync<T = any>(method, path, body?, options?)` is only a generic request with untyped `path`/`body`; `Server.RpcAsync<T = any>(rpcId, method, input?)` is a generic server-plugin RPC bridge. The package's own `StudioRpc.generateText` is a separate custom route, not a GUI contract member. | **Missing as a native typed GUI primitive.** Do not guess a route/body or treat generic `RequestAsync`/`RpcAsync` as OpenCode generation. The known custom RPC may be separately audited as an explicitly loaded, capability-gated bridge, but a server-plugin `Context.experimental.generate.text` declaration does not transfer to the GUI window. |
| Cancellation | `task.signal` is an `AbortSignal`; `task.cancel(handle)` cancels a scheduled/waiting task and its pending request. GUI `ServerRequestOptions` has server/directory/headers/timeout but no `signal`; `RequestAsync` returns only a `Promise<ServerResponse<T>>`. | **Partial only.** Scheduling/teardown cancellation exists, but there is no typed GUI generation handle or documented abort contract for a manual inference request. This is insufficient to promise safe verification cancellation. |
| Remote result/error handling | `ServerResponse<T>` has `ok`, `status`, `json?`, `text`, and `error?`; `Resource<T>` has status/json/text/error. Both are generic transport wrappers. | **Transport handling is supported; verification semantics are missing.** The GUI can display a generic response/error only after choosing an undocumented route. It cannot safely type, classify, or bound model-generation output from the current GUI declarations. |
| Local/plugin persistence | `Store.Value`, `Store.SessionValue`, and `Store.Memory` are declared by `StoreService`; `StoreValue.Set` persists plugin-scoped plain data. Desktop `App.ReadDataFileAsync`/`WriteDataFileAsync` are also confined to the plugin's data directory. | **Supported for plugin-owned records only.** These primitives do not write OpenCode provider/model config, credentials, chat history, or server verification state. |

### User-triggered versus automatic generation

The GUI contract has enough surface to render a clearly labeled control and read the current prompt/model, but it does not provide the typed inference operation that the control would need to call natively. The package's custom server RPC is a distinct, explicitly loaded route; it cannot be silently assumed from the GUI declarations. `task.spawn`, `task.defer`, `task.delay`, timers, and signals are scheduling/reactivity primitives, not generation authorization. Automatic or background generation is therefore not a supported parity behavior and was not implemented or exercised. A future manual check must remain dormant until the user explicitly presses a clearly labeled action after seeing the selected provider/model/variant, prompt/context sent, remote-request warning, and possible billing/credential implications; no background retry, mount-time probe, or implicit generation is acceptable.

### Minimum prerequisite and one next action

The minimum contract prerequisite is a published GUI-side typed generation capability (for example, a `WindowContext` service method) that explicitly defines: prompt/context and `{ providerID, id, variant }` input; the effective model/route semantics; typed text result and sanitized error shapes; an abort/cancellation handle; and the required declared capability/host consent for remote inference. A documented, typed GUI-to-server-plugin RPC could satisfy the same prerequisite only if the contract specifies those semantics and capability/consent boundaries; generic `Server.RequestAsync`/`Server.RpcAsync` alone does not.

**Next action:** re-audit the next published `@opencode/plugin` contract only when it adds that typed, cancellable GUI generation primitive and its explicit user-consent/capability semantics; until then, keep manual verification and every other verification gap marked unsupported.

## Regression and validation

The initial activation regression was run before the prior bounded migration and failed with:

```text
AssertionError [ERR_ASSERTION]: Expected values to be strictly equal
+ actual - expected
+ './gui-experimental.cjs'
- './gui/plugin.toml'
```

The new contract regression was run before implementation and failed with:

```text
AssertionError [ERR_ASSERTION]: The input did not match the regular expression /^[A-Za-z0-9_./-]+\\.(js|jsx|ts|tsx)$/
Input: 'init.cjs'
```

The current 2.6.4 declaration check also failed before the bounded catalog fix with:

```text
error TS2769: No overload matches this call.
Object literal may only specify known properties, but 'scroll' does not exist in type 'UiBoxProps'. Did you mean to write 'scrollY'?
```

The searchable model-picker behavior regression was added and run before changing `gui/init.js`. Its expected RED output was:

```text
✖ native model catalog filters models, selects only the routed composer, and reports empty and stale states
AssertionError [ERR_ASSERTION]: catalog must expose a native searchable field
    at TestContext.<anonymous> (.../tests/opencode-model-info-gui-contract.test.mjs:147:10)
```

The regression exercises case-insensitive filtering, selection through the active composer using the catalog row's provider/model IDs, selected-state rendering from `Composer.Model()` with a `Sessions.Get()` fallback, a zero-model catalog, a no-match query, a closed panel, a stale routed session, a same-id/different-server route, and a missing routed session. The entry revalidates session ID, server ID, directory, rendered route/session context, panel visibility, composer availability, and current catalog membership immediately before `Composer.SetModel`.

The review regressions were added and run before the context fix. The first expected RED failure was:

```text
✖ native model catalog invalidates context, binds callbacks to the rendered route, and honors a default composer variant
AssertionError [ERR_ASSERTION]: an active composer without a variant must use the model default
```

The final contract tests also cover cache-faithful context invalidation for panel/composer/routed-session changes, rejection of a callback from a same-ID replacement route, acceptance of fresh equivalent host snapshots, and the distinction between an active composer model with no variant and no active composer model.

The metadata inspector regression was added and run before changing `gui/init.js`. Its expected RED output was:

```text
✖ native model inspector renders trusted Models.Get metadata and omits unavailable fields
AssertionError [ERR_ASSERTION]: selected catalog model must expose an accessible metadata inspector
    at TestContext.<anonymous> (.../tests/opencode-model-info-gui-contract.test.mjs:352:10)
```

The regression exercises populated, partial, absent, and throwing `Models.Get` results through the real entry harness. It checks that provider/model display names, numeric limits, and paid/free state are shown only when present; missing fields produce no fabricated values, and missing or failing lookups do not expose `undefined`, raw errors, or failure text.

After implementation:

- `node --test tests/opencode-model-info-gui-contract.test.mjs tests/opencode-model-info-gui.test.cjs` — **60 passed**; includes the contract, bounded catalog, metadata inspector, memo-context, stale-route, and composer-variant regressions.
- `npm run build --prefix plugins/local-model-info` — passed.
- `npm run build:legacy --prefix plugins/local-model-info` — passed; this validates the explicitly retained legacy artifact separately, not current OpenCode Desktop loading.
- `npm run typecheck --prefix plugins/local-model-info` — passed against the retained legacy build types.
- `/home/ubuntu/projects/hermes-model-studio/.worktrees/t_d36d4dd4/plugins/local-model-info/node_modules/.bin/tsc -p /home/ubuntu/.hermes/profiles/opencodeporter/cache/scratch/opencode-sdk-264/gui-entry-t_20145403-tsconfig.json` — passed; this fresh config explicitly lists `/home/ubuntu/projects/hermes-model-studio/.worktrees/t_20145403/plugins/local-model-info/gui/init.js` and the extracted 2.6.4 declarations (not the parent worktree entry).
- `node --test tests/opencode-model-studio.test.mjs` — **18 passed**.
- README unified Node test command — **214 passed**.
- `node --check plugins/local-model-info/gui/init.js && git diff --check` — passed.
- Changed paths: `plugins/local-model-info/package.json`, `plugins/local-model-info/gui/plugin.toml`, `plugins/local-model-info/gui/init.js`, `tests/fixtures/opencode-plugin-2.6.4-entry.schema.json`, `tests/opencode-model-info-gui-contract.test.mjs`, and `docs/OPENCODE_GUI_PARITY.md`.

The final combined focused GUI-suite invocation passed **60/60**; the separate 18-test Model Studio run and the README unified command passed. No OpenCode runtime executable was available, so this does not replace installed-host acceptance.

## Current manual-verification audit verification

- `npm view @opencode/plugin version dist.tarball dist.integrity --json` — **2.6.4**; tarball `https://registry.npmjs.org/@opencode/plugin/-/plugin-2.6.4.tgz`; integrity recorded above. `npm view @opencode/client version dist.tarball --json` — **2.6.4**; tarball `https://registry.npmjs.org/@opencode/client/-/client-2.6.4.tgz`.
- Inspected the matching extracted `gui-experimental/plugin.schema.json` (**contract 1.22**) and `gui-experimental/opencode.d.ts` symbols `WindowContext`, `CommandSpec`, `ModelsService`, `ServerService`, `StoreService`, `ComposerService`, `TimelineService`, `TaskLibrary`, `ServerResponse`, and `DialogConfirmSpec`; inspected server/client symbols `Context`, `ExperimentalGenerateApi`, `ExperimentalGenerateTextInput`, and `client.experimental.generate.text` in the matching 2.6.4 packages.
- Inspected current upstream sources `services/site/src/docs/content/build/plugins/gui/index.mdx`, `services/site/src/docs/content/build/plugins/server.mdx`, `services/site/src/docs/content/build/plugins/rpc.mdx`, `packages/plugin/AGENTS.md`, `packages/plugin/script/sync-gui-types.ts`, and `packages/desktop/crates/opencode-plugin-spec/docs/api.md`. The source-backed distinction between GUI `WindowContext` and server-plugin `Context` is recorded above.
- `node --test tests/opencode-model-info-gui-contract.test.mjs` — **8 passed**.
- `/home/ubuntu/projects/hermes-model-studio/.worktrees/t_d36d4dd4/plugins/local-model-info/node_modules/.bin/tsc -p /home/ubuntu/.hermes/profiles/opencodeporter/cache/scratch/t_b641d627-evidence/gui-entry-tsconfig.json` — passed; `files` explicitly target this candidate's `plugins/local-model-info/gui/init.js` plus the freshly extracted 2.6.4 GUI declaration. `--listFilesOnly` confirmed the candidate entry and extracted declaration paths.
- `node --check plugins/local-model-info/gui/init.js` and `git diff --check` — passed after the audit document update.
- The approved baseline paths (`package.json`, `gui/init.js`, `gui/plugin.toml`, the 2.6.4 schema fixture, and the focused contract test) were copied byte-for-byte from `/home/ubuntu/projects/hermes-model-studio/.worktrees/t_20145403` and verified with `cmp`; only `docs/OPENCODE_GUI_PARITY.md` differs from that baseline.
- Broader legacy GUI/build tests were not rerun because this worktree has no generated `plugins/local-model-info/dist/shared/explorer.js` or `gui-experimental.cjs`, and no local `node_modules`; no artifact was fabricated and no implementation change was made to bypass that prerequisite. No inference/provider/network request was sent by this audit.


`command -v opencode opencode-desktop opencode2` found no executable (`opencode=missing`, `opencode-desktop=missing`, `opencode2=missing`). Therefore installed-host runtime acceptance, GUI rendering in OpenCode Desktop, and behavior against an installed OpenCode server remain unverified. No Hermes Desktop/Webapp result is presented as OpenCode evidence.
