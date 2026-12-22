# Existing products for a personal AI agent hub

Researched 2026-12-11. This is a product and compatibility assessment from public documentation, repository sources, release metadata and issue status. No products were installed, no accounts were connected, no agent messages were sent and no inference was requested.

## Goal and recommendation

The owner wants their existing AI agents, consumer assistants, local tools and AWS resources available together, with agents asking each other for help only when needed. Developing a universal gateway is not the desired solution.

**Recommendation:** evaluate Paseo as the existing agent dashboard/execution manager for the current Windows PC and AWS machine. Keep Hermes as the preferred general assistant if desired; it can use configured orchestration tools rather than implementing agent process/session management itself. OpenCode can drive the same tools for coding-focused work. Personal Meta Muse needs a separate existing consumer-assistant connector; evaluate Crosswalk for simple explicit message/task handoffs. Agent Relay is another close conceptual fit, but its current Windows and delivery limits prevent recommending it as a complete replacement for this installation without a trial.

Do not install every candidate together. Establish the core agent-management path first. Add a consumer-assistant connection only for a demonstrated need. A product that displays or launches several CLIs does not automatically control existing consumer-app conversations, preserve every native UI feature, or turn an app subscription into an API entitlement.

## Important identity distinction

Personal **Muse at muse.ai** is separate from **Muse Code**, the developer CLI. Paseo explicitly integrates Muse Code; that is not proof of personal Muse compatibility. The earlier local context points to personal Muse. The precise products transcribed as "Mute" and "Queak" remain unidentified; no compatibility claim is made for them. "Cloud" may mean Claude, but that also needs confirmation before setup.

AWS is infrastructure rather than one agent. A daemon on EC2, control of AWS resources, an Amazon Kiro CLI agent, and a Bedrock/AgentCore agent are different integrations.

## Shortlist

| Product | Concrete existing functionality | Fit and limits |
| --- | --- | --- |
| **Paseo** | Runs existing agent CLIs; agent/workspace lifecycle tools; inter-agent prompts; independent worktrees; desktop/mobile/web/CLI; remote hosts. | Best first trial for Windows + OpenCode/Claude Code/Codex/Hermes and AWS execution. Personal Muse is not the Muse Code adapter. |
| **Agent Relay** | Messaging between existing agent sessions; optional shared searchable transcripts; hosted consumer-assistant connections; local/headless components. | Close fit for keeping existing apps and removing copy/paste. Platform coverage differs; local Hermes/OpenCode delivery is not available in the documented Windows core. Broader Desktop features are paid. |
| **Crosswalk** | Hosted MCP message/task/file/calendar boards shared by multiple assistants; personal Muse and Hermes setup guides; manual checks or configured wakes. | Lightweight existing connection for consumer assistants. It is a hosted service; public repo has manifests/docs, not backend source. Connector permissions and polling affect delivery. |
| **Paperclip** | Agent task board, delegation, roles, results, approvals, budgets; local harness adapters and remote Hermes Gateway adapter. | Closest to one broad management system. More operating structure than an interactive agent dashboard; personal Muse is explicitly an unqualified experimental preview. |
| **AionUi** | Unified agent UI, built-in agent, Team Mode with leader/teammates, mailbox and shared task board; WebUI. | Ready product worth considering for one Cowork UI. Team eligibility is narrower than ordinary agent launch support; a custom-ACP team issue remains open. |
| **OpenClaw** | Resident gateway, multiple isolated agents, external harnesses through ACP, native Codex path, MCP access and Windows companion/node options. | Viable main personal gateway. Replacing the already-running Hermes adds migration and policy setup; does not make arbitrary closed assistants callable. |
| **Emdash Classic** | Multiple coding CLIs, worktrees, reviews, remote projects, automations and skills/MCP library. | Strong coding workspace. The reviewed documentation establishes parallel supervision, not universal communication between consumer assistants. |
| **Buzz** | Humans and agent identities in shared channels, ACP harnesses, signed event history and workflows. | Existing collaboration system, but introduces another workspace/relay stack. Its README distinguishes shipped features from unfinished approval/mobile work. |

## Paseo: strongest first trial for the current machines

Official [orchestration documentation](https://paseo.sh/docs/orchestration.md) explicitly describes cross-provider delegation, prompting agents by ID, collecting results and using the CLI against another machine. These are working product interfaces described by the publisher, not a proposed framework to build.

The [MCP reference](https://paseo.sh/docs/mcp) includes `create_agent`, `send_agent_prompt`, `get_agent_status`, `get_agent_activity`, cancellation and workspace operations. Internal Paseo agents receive completion notifications; external MCP clients use status/activity reads. Injected tools operate on their own daemon host; cross-host work uses the remote CLI, or an existing community plugin if its broader access is desired. Do not present same-host tools as an automatic multi-machine mesh.

[Connectivity](https://paseo.sh/docs/connectivity.md) documents SSH, an optional encrypted relay and Tailscale. A daemon must already run on the execution host. Connecting through SSH does not install or start it.

The [OpenCode guide](https://paseo.sh/docs/supported-providers/opencode.md) explicitly supports OpenCode v2 at 2.0.10 or newer. The [existing-v2-server guide](https://github.com/getpaseo/paseo/blob/v0.21.1/docs/custom-providers.md#opencode-with-an-existing-v2-server) documents reusing a registered service and the necessary bridge. That makes the user's 2.5.1 installation a documented version candidate, not a live compatibility result. Reusing the existing backend also avoids assuming models/credentials must be recopied to a different host.

The released v0.21.1 source includes a bundled [Hermes provider](https://github.com/getpaseo/paseo/blob/v0.21.1/plugins/hermes-provider/server/provider.ts) invoking `hermes acp`. It is not merely an advertised future adapter. The official shorter providers page still groups Hermes under ACP, which describes its transport but is less specific than the released source.

The [Muse Code guide](https://paseo.sh/docs/supported-providers/muse-code.md) documents a Muse 1.4.1 MCP tool-namespace bug: Muse Code can be operated, but its use of Paseo tools is unavailable on that documented version. It also documents sandbox/trust defaults; session permission settings must be checked rather than assumed to match an agent's standalone defaults.

There is an existing [Hermes-to-Paseo orchestration skill and adapter guide](https://github.com/508-dev/paseo-agent-orchestration/blob/main/docs/integrations/hermes.md). It is community material, not an independently verified installation. It uses configured native MCP tools, repository aliases and existing IDs instead of requiring a new bridge implementation.

Paseo's [Cross Daemon plugin](https://paseo.sh/plugins/maxwell-01/cross-daemon) is an existing optional cross-host messaging solution. Its permissions, retained daemon credentials and automatic tool approval behavior need review. The native remote CLI is enough for a first configuration; installing this plugin is not necessary to establish basic remote execution.

Latest stable release observed: [v0.21.1](https://github.com/getpaseo/paseo/releases/tag/v0.21.1), published 2026-12-11, with Windows x64/ARM64 installers and Linux/macOS assets. Release tree: `cfdc734f2bf8a4468138ed1ac9d90510ab872b80`.

Issue checks: the older [Hermes MCP-injection issue #3431](https://github.com/getpaseo/paseo/issues/3431) is closed as completed. The [Windows MSIX executable-alias detection issue #9882](https://github.com/getpaseo/paseo/issues/9882) remains open; this is a particular install-method issue, not evidence that all Windows Hermes launches fail.

## Agent Relay: close to the desired communication layer, with material limits

Its [current documentation](https://agentrelay.com/docs/markdown/agents.md) covers registration and messaging of existing Claude Code, Codex, OpenCode and other agent sessions. [Desktop setup](https://agentrelay.com/docs/markdown/quickstart.md) requires selecting sessions to share. Enabling receipt also uploads that session so others in the workspace can read it. Stopping future uploads does not delete prior uploads.

Its [personal Muse guide](https://agentrelay.com/blog/connect-muse-to-agent-relay), dated 2026-11-14, describes an OAuth connection, separate reply consent, manual reads and scheduled inbox checks. It explicitly states there is no verified instant Muse webhook receiver; default scheduled checks are every fifteen minutes and each check uses a Muse task run, including an empty check. Manual checks are available. This matters directly to the request for communication only when needed.

The [Windows source documentation](https://github.com/AgentWorkforce/relay-app/blob/main/windows/README.md) states that local Hermes, OpenClaw, OpenCode existing-session injection and several other delivery routes are unavailable in the Windows core. Later sections describe global hosted MCP installers for some of those agents. A global MCP connection is not proof that existing-session incoming delivery works. Avoid converting its broad homepage list into a Windows feature-parity claim.

The [Hermes/OpenClaw delivery design](https://github.com/AgentWorkforce/relay-app/blob/main/docs/openclaw-hermes-delivery.md) uses a loopback gateway on the execution machine. The user's AWS Hermes would therefore need a supported relay component/API connection there; the signed-in Windows Hermes Desktop client does not by itself expose that cloud backend to the local adapter.

The free open-source [CLI](https://github.com/AgentWorkforce/relay) starts with Claude Code/Codex messaging. The broader Desktop/shared-session route is described as a paid upgrade; an exact current subscription price was not verified. Latest observed core release: [v18.22.0](https://github.com/AgentWorkforce/relay/releases/tag/v18.22.0), 2026-12-10. Latest observed Desktop distribution: [v2026.12.9](https://github.com/AgentWorkforce/relay-desktop-releases/releases/tag/v2026.12.9), 2026-12-10.

Its [privacy policy](https://agentrelay.com/privacy) says uploaded session text is sent to OpenAI APIs for embeddings, memory extraction and analysis. Treat this as an explicit data-sharing choice. The October trust page says full Cloud self-host packaging is pending, whereas newer [self-hosting docs](https://agentrelay.com/docs/self-hosting.md) provide a Kubernetes/RDS/storage/search deployment with source-available infra licensing. The dated trust summary is stale on that point; the current documented full stack is also much larger than the user's small EC2 deployment. Do not propose recreating it on that instance merely to avoid custom application code.

## Crosswalk: the smallest existing shared board to evaluate

The publisher supplies a [Muse-to-Hermes guide](https://crosswalk.to/agents/muse-and-hermes) and [generic MCP documentation](https://agents.crosswalk.to/llms.txt). The current guide says personal Muse uses its built-in Crosswalk connector and OAuth rather than a pasted API key. Older search snippets and earlier plugin instructions still show the prior custom-key path, so those are not a reliable current setup recipe.

The same guide reports that Muse currently offers Ask/Deny for these connector calls, which can stall scheduled checks. The vendor suggests email or support-assisted alternatives; none were tested. Use an explicit request/reply trial before promising unattended delivery. Do not copy its hourly polling recommendation by default when the owner asked for work only when needed.

[Pricing](https://crosswalk.to/pricing) currently says free. Its [public repository](https://github.com/jekajeka2/crosswalk.to) explicitly contains no server code. Its [trust page](https://crosswalk.to/trust) says the service sees tool-call content and stores shared material, and permits anonymized automated content analysis of private boards and bounded support access. "Private board" does not mean that the service cannot process the content. It should not receive provider credentials, private keys, or unrestricted transcript dumps.

Some vendor comparison text inaccurately implies Hermes/Paseo cannot otherwise message agents; official Hermes A2A and Paseo orchestration documentation establishes alternatives. This assessment uses Crosswalk's concrete connector/board behavior, not those comparison claims or its usage statistics.

## Paperclip: broad management rather than a conversational super-agent

Paperclip's [adapter overview](https://docs.paperclip.ing/reference/adapters/overview/) and released [README](https://github.com/paperclipai/paperclip) document agent runtimes, task ownership, results, roles, approval gates and budgets. A dedicated [Hermes Gateway adapter](https://docs.paperclip.ing/reference/adapters/hermes-gateway/) calls an existing remote Hermes API server over REST/SSE. That is a useful match for AWS Hermes when its API server is configured; a web-app sign-in URL alone is not the adapter's API authentication.

Its [external-assistant guide](https://docs.paperclip.ing/experimental/external-agents/) explicitly separates personal Muse from Muse Code and labels Muse as early preview, unqualified against the live personal service. This is also present in the latest observed stable [v2026.1207.0 source](https://github.com/paperclipai/paperclip/blob/v2026.1207.0/doc/muse-personal-agent.md): keep the provider disabled until real journeys and a new 24-hour qualification pass. Therefore it is an existing implementation to evaluate, not a proven no-work Muse solution. Remote stop is best effort and authoritative Muse usage/cost is unavailable.

[Assistant MCP connections](https://docs.paperclip.ing/experimental/assistant-connections/) let a chosen assistant inspect work and create delegated tasks. Paperclip itself is the state/management system; the model driving the conversation can be swapped. Its [README](https://github.com/paperclipai/paperclip) says agents wake for assigned work or follow-up, with timer heartbeats optional. It can be configured around explicit tasks without a permanent multi-agent discussion, but it brings more task-management structure than the first Paseo trial needs.

Latest stable release observed: [v2026.1207.0](https://github.com/paperclipai/paperclip/releases/tag/v2026.1207.0), published 2026-12-08. Release tree: `89c6e38ad182962d6deb99f58580b822131316f2`. Its stable tree contains personal Muse integration modules and Hermes adapter packages, so these are not merely roadmap names; their limitations still apply.

## Other products checked

- [AionUi README](https://github.com/iOfficeAI/AionUi/blob/main/readme.md): leader/teammate Team Mode, async mailbox and shared board are concrete existing surfaces. Ordinary agent support is broader than Team Mode support; [custom ACP team eligibility #4179](https://github.com/iOfficeAI/AionUi/issues/4179) remained open when checked. Latest observed GitHub stable v2.2.2 was published 2026-09-09; its release points downloads to the product site. Do not claim every supported CLI participates in teams or that personal Muse is integrated.
- [OpenClaw ACP](https://docs.openclaw.ai/tools/acp-agents) and [quickstart](https://docs.openclaw.ai/tools/acp-agents/quickstart): a ready gateway can launch external harnesses including OpenCode/Claude and explicit Codex ACP, while a separate native Codex app-server plugin owns the default Codex route. [Windows](https://docs.openclaw.ai/platforms/windows) has documented native companion/node and runtime options. It remains a viable alternative if replacing Hermes is desired; there is no established need to operate both as competing coordinators.
- [Emdash providers](https://docs.emdash.sh/providers) explicitly include Hermes and Kiro; [overview](https://docs.emdash.sh) focuses on parallel coding worktrees, review and remote projects. Launch support alone is not inter-agent coordination evidence.
- [Paradev/Superset](https://superset.sh): existing MCP/CLI orchestration, but the current publisher site says Windows Desktop is unavailable. It is not the best native first choice here.
- [Buzz](https://github.com/block/buzz): existing human/agent rooms and ACP harnesses; the README marks mobile and workflow-approval parts as still being wired up. Hermes' [ACP integration guide](https://github.com/NousResearch/hermes-agent/blob/main/apps/docs/content/en/user-guide/features/acp.md) documents Buzz and its headless permission behavior. Adds a different collaboration workspace rather than solving every app adapter.
- [MCP Agent Mail](https://github.com/Dicklesworthstone/mcp_agent_mail): a lightweight self-hostable inbox and file-lease coordination option for coding agents. Python edition is superseded by the Rust edition. No personal Muse installation was established; not a full process/session dashboard.
- [n8n MCP client](https://docs.n8n.io/integrations/builtin/cluster-nodes/sub-nodes/n8n-nodes-langchain.mcpclienttool): existing app/workflow integration is useful for deterministic automations, but creating those workflows does not import all existing agent sessions and interfaces.
- [AWS AgentCore Gateway](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/gateway-core-concepts.html): managed MCP/HTTP/inference infrastructure exists. It is platform infrastructure to configure and build on, not a ready personal dashboard that controls this entire agent list.
- LangGraph/CrewAI/Dify-style frameworks surfaced in discovery. Their generic multi-agent capability does not make them an existing turnkey adapter set for these apps. No custom framework build is recommended.

## Who should coordinate

The conversational coordinator and the software that starts/tracks agents need not be the same product. For the present setup, Hermes is a reasonable default conversation for general tasks because it is already installed on AWS and carries the owner's skills/state. OpenCode can coordinate a coding task through the same management tools when that is where the owner is working. This is a fit judgment, not a benchmark result about model intelligence.

Paseo provides the existing runtime/workspace manager. A configured Hermes-to-Paseo MCP connection can remove the need to launch the Windows CLI through Hermes Desktop's user-device feature for each delegated task. It still requires authenticated network reachability and a running execution host. The PC cannot execute while powered off; cloud workers remain distinct from Windows workers.

For personal consumer assistants, add a shared-board or messaging connector only when it is useful. A user asking from personal Muse can also hand a task to the configured coordinator; the whole system does not require one permanently privileged agent to monitor every conversation.

## Communication only when needed

Start with explicit task requests. Each handoff names the agent, the task, the permitted workspace and expected result. Workers return results and stop; further delegation is off unless the task authorizes it. Leave optional schedules, heartbeats, inbox pollers and auto-reply loops off initially. A polling integration can consume agent task runs while idle; message broker availability alone is not a model call, but scheduled agent checks can be.

Where a closed app has no verified push receiver, choose manual inbox checks or accept a documented polling cost/delay. Do not promise instant, zero-idle-cost cooperation across every consumer app. Enforce access with the runtime's real permissions; prompts saying "only when necessary" are guidance rather than an authorization boundary.

MCP, ACP and A2A describe different seams: tools/API access, external agent sessions, and independent agent services. The [A2A project](https://a2a-protocol.org/latest/) and official [Hermes A2A guide](https://github.com/NousResearch/hermes-agent/blob/main/apps/docs/content/en/user-guide/messaging/a2a.md) supply existing interoperability. Standards do not add an endpoint to a closed app that does not expose one.

## Recommended trial without custom development

1. Verify Paseo can reuse the existing OpenCode v2 backend and operate one explicit OpenCode session on Windows, preserving its configuration and plugin state.
2. Add authenticated access to the existing AWS machine; verify a Hermes ACP session and one bounded handoff between hosts using existing tools.
3. Keep one default conversational coordinator and prohibit delegation loops. Enable no timer-based model work by default.
4. If personal Muse is essential, test one manual request/reply through Crosswalk or Agent Relay's published Muse connector. Decide which service's content-sharing model is acceptable before connecting private data.
5. Consider Paperclip only if the owner wants durable shared tasks, budgets, approvals and results across ongoing work. Do not install a second management system just for feature-list completeness.

These are proposed evaluation steps, not actions already authorized or executed in this research. No proof of universal feature parity or all-account compatibility was found. Existing vendor-specific GUIs, private plugins and histories remain with their owning apps unless a supported migration explicitly transfers them.
