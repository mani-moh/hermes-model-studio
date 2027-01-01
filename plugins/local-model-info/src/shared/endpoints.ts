export const CHAT_PACKAGE = "@opencode/ai/providers/openai-compatible";
export const RESPONSES_PACKAGE = `${CHAT_PACKAGE}/responses`;
export const CODEX_CLI_PACKAGE = "aisdk:@hermes-model-studio/codex-cli";
export const CODEX_ACP_PACKAGE = "aisdk:@hermes-model-studio/codex-acp";
export const CLAUDE_CLI_PACKAGE = "aisdk:@hermes-model-studio/claude-cli";

export type EndpointProtocol = "responses" | "chat-completions" | "anthropic-messages";
export type CliEndpointMode = "codex-cli" | "codex-acp" | "claude-cli";
export type EndpointEffective = EndpointProtocol | CliEndpointMode;
export type ModelEndpointMode = EndpointProtocol | "auto" | "provider-default" | CliEndpointMode;
export type CliAvailabilityStatus = "ready" | "unauthenticated" | "unavailable" | "unknown";
export interface CliEndpointStatus {
  readonly available: boolean;
  readonly authenticated: boolean | null;
  readonly status: CliAvailabilityStatus;
}
export interface ModelEndpointInfo {
  readonly mode: ModelEndpointMode;
  readonly effective: EndpointEffective | null;
  readonly detected: EndpointProtocol | null;
  readonly source: "manual" | "configured" | "metadata" | "provider";
  readonly editable: boolean;
  readonly supportsCli?: boolean;
  /** Codex may route through either OpenAI-compatible package; upstream Responses support can be unknown. */
  readonly supportsCodexCli?: boolean;
  readonly supportsCodexAcp?: boolean;
  readonly codexResponsesAdvertised?: boolean;
  readonly cli?: Partial<Record<CliEndpointMode, CliEndpointStatus>>;
  readonly supportsAnthropic?: boolean;
}

export function isEndpointMode(value: unknown): value is ModelEndpointMode {
  return value === "auto" || value === "provider-default" || value === "responses" || value === "chat-completions" || value === "anthropic-messages" || value === "codex-cli" || value === "codex-acp" || value === "claude-cli";
}

export function isCliEndpointMode(value: unknown): value is CliEndpointMode {
  return value === "codex-cli" || value === "codex-acp" || value === "claude-cli";
}

export function cliEndpointPackage(mode: CliEndpointMode): string {
  return mode === "codex-cli" ? CODEX_CLI_PACKAGE : mode === "codex-acp" ? CODEX_ACP_PACKAGE : CLAUDE_CLI_PACKAGE;
}

export function packageCliMode(pkg: unknown): CliEndpointMode | undefined {
  if (pkg === CODEX_CLI_PACKAGE) return "codex-cli";
  if (pkg === CODEX_ACP_PACKAGE) return "codex-acp";
  if (pkg === CLAUDE_CLI_PACKAGE) return "claude-cli";
  return undefined;
}

export function packageProtocol(pkg: unknown): EndpointProtocol | undefined {
  if (pkg === RESPONSES_PACKAGE) return "responses";
  if (pkg === CHAT_PACKAGE || pkg === "@ai-sdk/openai-compatible" || pkg === "aisdk:@ai-sdk/openai-compatible") {
    return "chat-completions";
  }
  return undefined;
}

export function protocolPackage(protocol: EndpointProtocol): string | undefined {
  if (protocol === "responses") return RESPONSES_PACKAGE;
  if (protocol === "chat-completions") return CHAT_PACKAGE;
  return undefined;
}

/** Only fixed tokens/paths are evidence; remote URLs and package names never become executable settings. */
export function detectEndpoint(metadata: unknown): EndpointProtocol | undefined {
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) return undefined;
  const raw = metadata as Record<string, unknown>;
  const protocols = new Set<EndpointProtocol>();
  const values = [raw.api_type, raw.apiType, raw.endpoint, raw.endpoint_type, raw.endpointType, raw.recommended_api, raw.recommendedApi];
  for (const field of [raw.supported_endpoints, raw.supported_endpoint_types, raw.supportedEndpoints, raw.supportedEndpointTypes, raw.endpoints]) {
    if (field === undefined) continue;
    if (field === raw.endpoints && field && typeof field === "object" && !Array.isArray(field)) {
      const entries = Object.entries(field);
      if (!entries.length || entries.length > 100) return undefined;
      for (const [key, route] of entries) {
        if (!route || typeof route !== "object" || Array.isArray(route)) return undefined;
        const { status, path } = route as Record<string, unknown>;
        if (status === "unsupported") continue;
        if (status !== "supported" || typeof path !== "string" || !path.startsWith("/")) return undefined;
        values.push(key, path);
      }
      continue;
    }
    if (!Array.isArray(field) || field.length > 100) return undefined;
    // New API names the chat route "openai" specifically in supported_endpoint_types.
    values.push(...field.map(value => field === raw.supported_endpoint_types && value === "openai" ? "chat-completions" : value));
  }
  for (const token of values) {
    if (token === undefined) continue;
    if (typeof token !== "string") return undefined;
    const value = token.trim().toLowerCase().replace(/\/$/, "");
    if (["responses", "/responses", "/v1/responses", "openai-response", "openai-responses", "openai_responses", "openai_response"].includes(value)) protocols.add("responses");
    else if (["openai-chat-completions", "openai_chat_completions", "chat-completions", "chat_completions", "chat/completions", "/chat/completions", "/v1/chat/completions"].includes(value)) {
      protocols.add("chat-completions");
    } else if (["anthropic-messages", "anthropic_messages", "/messages", "/v1/messages"].includes(value)) {
      protocols.add("anthropic-messages");
    } else return undefined;
  }
  return protocols.size === 1 ? [...protocols][0] : undefined;
}
