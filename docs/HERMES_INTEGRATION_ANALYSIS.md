# Hermes integration: current behavior and proposed direction

Inspected on 2026-12-11. Model Studio source: `df972d1800414e66415a65888645f213302bb699` (v1.0.0). AWS Hermes source: `2e0157dd930767521e3f9ed1a7f61a7b59a0576d`. This is an analysis, not an implemented or approved design.

**Scope update:** The owner subsequently selected Hermes and authorized porting the plugins with complete feature coverage. [HERMES_PORT.md](HERMES_PORT.md) is the current specification and implementation ledger. The earlier product research remains background for the broader orchestration goal; it does not cancel the port request.

## Requested outcome

Bring the owner's custom OpenCode Hermes plugin into this repository. Preserve the embedded Hermes web app and make Model Studio's features usable with Hermes chats in the OpenCode tab, standalone Hermes Desktop and the browser web app. Keep room for future OpenCode integrations.

Prior constraints remain: preserve provider credentials/configuration, model choices, settings and verification history; automatic protocol detection adds no requests or generated tokens; do not make paid model calls.

## What exists

- `D:/Projects/random1/plugins/hermes-tab`: an OpenCode GUI plugin, package `hermes-tab@0.1.0`. `src/gui.tsx` creates an Electron `WebContentsView`, a dockable Hermes panel, a panel-menu launcher, an Open Hermes command and a refresh button. It loads the owner's AWS web app. A persistent browser partition retains the embed's session; popup navigation is redirected into the view. A local CONNECT relay was added to work around DNS resolution problems. The relay forwards network traffic; it does not expose OpenCode tools or data to Hermes.
- `D:/Projects/random1/scripts/sync-opencode-providers-to-hermes.py`: a separate Python sync utility. It reads provider definitions and resolves credentials locally, then merges selected providers into AWS Hermes configuration over SSH. A Windows scheduled task calls the utility every ten minutes through `sync-providers-auto.ps1`.
- `~/.hermes/skills/opencode-local/SKILL.md` on AWS: an instructional skill telling Hermes to call its user-device terminal tools and launch the local OpenCode CLI when explicitly requested. The source copy is `D:/Projects/random1/scripts/opencode-local-SKILL.md`.
- `plugins/local-model-info`: the current Studio plugin. Its server owns the catalog, provider management, endpoint choices, settings, analysis connection and persisted verification data. Its GUI owns browsing, filtering, comparison, verification orchestration and composer integration.

The current repository contains no Hermes implementation. The installed Hermes tab and scheduled sync still point to the `random1` workspace.

## How the current OpenCode skill reaches the PC

1. The user asks Hermes to work on their local PC.
2. The skill instructs the agent to call a terminal/file tool with `device="user"`.
3. Hermes' gateway routes that request to the client connection that declared a user device for this chat.
4. Standalone Hermes Desktop receives `device.authorize`, asks its Electron main process for permission and, in Ask mode, shows a consent card.
5. After permission, Electron main issues a grant tied to the chat. `device.exec` runs the command through the local POSIX shell (Git Bash on Windows).
6. The command launches `opencode-cli.exe`; the result returns through Desktop to Hermes.

The skill supplies instructions and the CLI path. The native Desktop connection supplies the execution capability. Installing the skill on the server does not create a connection to the PC.

Both CLI paths checked on this PC exist and returned `opencode v2.5.1`, including the older installation path named in the skill. That path is currently usable; a future installer-path change remains something the integration must handle.

The installed skill describes one-shot `opencode run` delegation. It does not bind a Hermes chat to the currently open OpenCode session, subscribe to its stream, synchronize model selection, expose Model Studio RPCs, or provide an interactive ACP session. Those would be additional integration features.

## Why Desktop and the web embed differ

Hermes' installed source makes the distinction explicit:

- [`store/user-device.ts:9`](https://github.com/NousResearch/hermes-agent/blob/2e0157dd930767521e3f9ed1a7f61a7b59a0576d/apps/desktop/src/store/user-device.ts#L9): the Webapp has no user-device bridge, so it never declares a device.
- [`store/user-device.ts:30`](https://github.com/NousResearch/hermes-agent/blob/2e0157dd930767521e3f9ed1a7f61a7b59a0576d/apps/desktop/src/store/user-device.ts#L30): access is gated by the native `userDeviceExecution` capability and `window.hermesDesktop.userDevice`.
- [`lib/host-capabilities.ts:73`](https://github.com/NousResearch/hermes-agent/blob/2e0157dd930767521e3f9ed1a7f61a7b59a0576d/apps/desktop/src/lib/host-capabilities.ts#L73): user-device execution belongs to the native host.
- [`device-requests.ts:30`](https://github.com/NousResearch/hermes-agent/blob/2e0157dd930767521e3f9ed1a7f61a7b59a0576d/apps/desktop/src/app/session/hooks/use-message-stream/gateway-event/device-requests.ts#L30): a missing bridge is refused with a Desktop-only explanation.
- [`electron/user-device/authority.ts:156`](https://github.com/NousResearch/hermes-agent/blob/2e0157dd930767521e3f9ed1a7f61a7b59a0576d/apps/desktop/electron/user-device/authority.ts#L156): native execution checks device identity, mode and the chat's grant before running.

The current OpenCode plugin creates the remote view without a Hermes native preload or a custom execution bridge. It therefore presents the web app even though OpenCode itself is a desktop application. Electron being underneath both products does not give their separate windows the same IPC capabilities.

There is also a separate current setting: `%APPDATA%/Hermes/user-device.json` contained `mode: "off"` when checked. This investigation did not change it. The installed skill's text claiming Ask is the default is not evidence that this installation has Ask enabled.

One useful nuance: a browser can view a Hermes chat that already has a live native Desktop device connection. The gateway can keep using that declared device; requests still go to Desktop and its approval/execution path. Hermes includes a regression case for a sidecar chat shared between a web viewer and Desktop. This is conditional on the same chat/device connection remaining available; it does not turn the browser into a native executor. The upstream test was inspected, not executed here.

## What the embed makes possible

Keep the embed as the OpenCode presentation surface: it preserves Hermes' own chat and agent interface, updates with the web app and can sit beside the OpenCode workspace. OpenCode can add nearby Studio controls and explicit handoffs such as passing selected code, opening a related session or applying a model choice.

For those actions to affect both products, add an explicit API/connection between them. The display container alone does not synchronize their session identities, provider state, settings, tools or permissions. Avoid coupling to arbitrary page selectors or pretending the embedded web app is standalone Hermes Desktop. Guest content should reach only the operations intentionally exposed by the integration.

For browser-initiated local OpenCode work, an authorized component on the PC must receive and execute requests. OpenCode's plugin/server can be that component while OpenCode is running. Availability when OpenCode is closed would need a separate local process or the already-running Hermes Desktop executor. The AWS backend cannot execute the Windows CLI by itself.

## Feature parity inventory

Parity means equivalent useful behavior in each host, including its own active chat and storage scope. Simply showing the OpenCode Studio beside a Hermes chat does not satisfy Hermes model selection or verification.

| Existing capability | Work required for Hermes |
| --- | --- |
| Catalog, search, filters, sorting and model metadata | Reuse Studio's data contracts and matching/filtering logic; populate Hermes-facing catalog data and expose it through an authenticated backend surface. |
| Favorites, comparison, workload cost calculations and CSV | Reuse the calculations and UI behavior; make persistence scope explicit so data is available where intended. Current favorites are stored per OpenCode server/directory in its renderer. |
| Provider add/edit/test/remove/refresh and discovery controls | Connect the controls to the intended configuration owner; preserve unrelated Hermes provider fields and credentials. Coordinate with the existing scheduled writer. |
| Automatic, Responses, Chat Completions and Provider default | Carry per-model effective protocol and provenance into Hermes routing, including mixed-protocol providers. The existing sync script classifies at provider level and normally excludes Responses providers. |
| Model selection and reasoning variants | Target the active Hermes chat through Hermes' own model-switch API, including its existing policy/confirmation flow. Current Studio selection calls OpenCode's composer. |
| Dubias, CCFingerprint and style checks | Reuse the scorer, challenges and classification rules; issue explicit checks through the selected Hermes route and keep progress, cancellation, retry and safe failures. No live paid probes during development verification. |
| Verification history, style-reference bank and settings | Define shared identifiers, host/route provenance, storage ownership and migration. Preserve existing history; a result through one host's route must not silently claim that another host's route was checked. |
| Confirmed-free automatic verification | Preserve explicit settings, free-model eligibility, concurrency/staleness limits and pause/resume. Opening a new integration must not silently enable generation. |
| Artificial Analysis data and credential connection | Reuse normalization and model matching; keep the AA credential separate from provider credentials and private on the backend. |
| Inspector, settings, docked panel, composer pills, shortcuts and model badges | Register equivalent surfaces with Hermes' plugin SDK. Host-specific presentation differs, but actions must operate on the correct host/chat. |
| Error redaction, validation and safe request boundaries | Retain at each adapter, including authentication, refusal, redirect handling and bounded requests. |
| Packaging, versions, installation and rollback evidence | Include OpenCode/Hermes artifacts, retain the existing installation identities and test extracted packages and upgrades. v1.0.0 remains immutable; a new integration belongs in a later feature release. |

## Existing sync limits to resolve

The script copies selected provider connection fields, rather than Studio's complete model state. It skips loopback endpoints, normally skips Responses providers, does not read plugin endpoint preferences, and does not synchronize Studio settings/history/favorites/analysis. Its server merge reconstructs selected provider entries from a small field set. Carrying forward that merge unchanged would risk losing Hermes-specific fields on updated providers.

The current scheduled task still points at `D:/Projects/random1/scripts/sync-providers-auto.ps1`. Bringing only the embed directory into this repository would leave the operational integration split across two workspaces and retain a competing configuration writer. Migration must include the script/task or replace their actual responsibilities with a tested path.

Loopback routers have an additional reachability constraint: `127.0.0.1` on AWS is AWS, not this PC. Supporting those routes in Hermes requires a deliberately configured local connection/tunnel; copying their URLs cannot make them reachable.

## Approaches

1. **Keep the embed and add the shared integration through plugins (recommended).** Move the custom OpenCode plugin and operational integration into this project. Add a Hermes UI/backend plugin for Studio features across native Desktop and Webapp; the OpenCode embed then receives those same Hermes features. Add a separate authenticated connection for operations involving local OpenCode, with explicit workspace/session targeting and approval for PC actions. Reuse Studio's actual logic and data contracts where portable instead of maintaining separate implementations of scoring and endpoint rules.
2. **Build a Hermes client UI directly in OpenCode.** This offers close control over the OpenCode experience, but requires recreating Hermes features and does not itself provide parity in standalone Hermes or its web app. It is a poor fit for preserving Hermes' complete interface.
3. **Keep the embed and only expand the existing scheduled sync/skill.** This is smaller, but leaves browser-only local execution unavailable and does not provide the full Studio interface or host-correct model selection and verification. It does not meet the requested parity by itself.

The recommendation preserves the embed while recognizing the separate backend and PC-execution responsibilities. It does not require treating remote page content as an unrestricted local terminal.

## Verified and unverified

Verified read-only: custom plugin/script/skill sources; active sync task and its ten-minute interval; AWS gateway active and installed source revision; Hermes device routing/capability/plugin sources; both OpenCode CLI paths and their version output; current Desktop device mode Off; no local standalone Hermes Studio plugin in its desktop-plugins directory.

No product code, credentials, scheduled task, live service or native execution mode changed. No model generation was requested. No end-to-end consent card, real model generation, cross-surface model switch or full integration has been tested. One SSH read transiently failed; the bounded repeat succeeded. Existing untracked Hermes build directories on AWS were left untouched.

Open design question: should browser/embedded requests to local OpenCode work whenever OpenCode is running, without standalone Hermes Desktop, or must local actions also remain available with OpenCode closed? That determines the lifetime of the local execution component.
