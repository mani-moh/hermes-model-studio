import type { LoopbackBridgeStatus } from "./types.js";

export type ProviderHealthKind =
  | "online"
  | "offline_unreachable"
  | "auth_required"
  | "quota_exhausted"
  | "normal";

export interface ProviderHealthInput {
  readonly id?: string;
  readonly baseURL?: string | null;
  readonly status?: string | null;
  readonly lastError?: string | null;
  readonly authSource?: string | null;
}

export interface ProviderHealthSummary {
  readonly kind: ProviderHealthKind;
  readonly badgeLabel: string | null;
  readonly badgeClass: string;
  readonly detail: string;
  readonly guidance: string | null;
  readonly isLoopback: boolean;
  readonly isProblem: boolean;
}

const OFFLINE_RE =
  /(?:\bhttp\s*5\d\d\b|\b50[0-4]\b|service unavailable|bad gateway|gateway timeout|econnrefused|econnreset|etimedout|enotfound|ehostunreach|fetch failed|bridge unreachable|connection refused|timed out|\boffline\b|\bunreachable\b)/i;

const AUTH_RE =
  /(?:\bhttp\s*40[13]\b|\b401\b|\b403\b|unauthorized|forbidden|auth[_\s-]?required|invalid api key|missing api key|missing credential|oauth\s*\/\s*login required|login required)/i;

const QUOTA_RE =
  /(?:\bhttp\s*402\b|\b402\b|quota[_\s-]?exhausted|insufficient quota|billing[_\s-]?required)/i;

export function isLoopbackUrl(url: string | null | undefined): boolean {
  if (!url) return false;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    const host = parsed.hostname.toLowerCase();
    return host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]";
  } catch {
    return false;
  }
}

export function classifyBridgeStatus(bridge: LoopbackBridgeStatus): ProviderHealthSummary {
  const rawMessage = (bridge.message ?? "").trim();
  const httpNote = bridge.httpStatus != null ? `HTTP ${bridge.httpStatus}` : "";
  if (bridge.status === "online") {
    const parts = [
      bridge.latencyMs != null ? `${bridge.latencyMs}ms` : "OK",
      bridge.modelCount != null ? `(${bridge.modelCount})` : "",
    ].filter(Boolean);
    return {
      kind: "online",
      badgeLabel: "Online",
      badgeClass: "ms-badge-success",
      detail: parts.join(" "),
      guidance: null,
      isLoopback: true,
      isProblem: false,
    };
  }
  if (bridge.status === "auth_required") {
    return {
      kind: "auth_required",
      badgeLabel: "Auth required",
      badgeClass: "ms-badge-warn",
      detail: rawMessage || httpNote || "Missing key or HTTP 401/403",
      guidance:
        "Missing API key or rejected credentials (HTTP 401/403). Open Edit to configure an API key, $ENV_VAR, or complete provider login.",
      isLoopback: true,
      isProblem: true,
    };
  }
  if (bridge.status === "quota_exhausted") {
    return {
      kind: "quota_exhausted",
      badgeLabel: "Quota exhausted",
      badgeClass: "ms-badge-warn",
      detail: rawMessage || httpNote || "HTTP 402",
      guidance:
        "Provider returned HTTP 402 (quota or billing limit exhausted). Switch to another API key or check account quota.",
      isLoopback: true,
      isProblem: true,
    };
  }
  return {
    kind: "offline_unreachable",
    badgeLabel: "Offline / Unreachable",
    badgeClass: "ms-badge-danger",
    detail: rawMessage || httpNote || "Bridge unreachable",
    guidance:
      "Local bridge or upstream tunnel is down (credentials are not rejected). Start or restart the local bridge service and click Check bridges or Refresh.",
    isLoopback: true,
    isProblem: true,
  };
}

export function classifyProviderHealth(
  provider: ProviderHealthInput | null | undefined,
  bridge?: LoopbackBridgeStatus | null,
): ProviderHealthSummary {
  const rawStatus = (provider?.status ?? "").trim();
  const lowerStatus = rawStatus.toLowerCase();
  const rawError = (provider?.lastError ?? "").trim();
  const combined = `${rawStatus} ${rawError}`.trim();
  const loopback = Boolean(bridge) || isLoopbackUrl(provider?.baseURL);

  if (bridge) {
    const bridgeSummary = classifyBridgeStatus(bridge);
    if (bridgeSummary.kind !== "online" || !rawError) {
      return bridgeSummary;
    }
  }

  const explicitAuth =
    lowerStatus === "auth_required" ||
    lowerStatus === "auth_error" ||
    lowerStatus === "auth_failed" ||
    AUTH_RE.test(combined);

  const explicitQuota =
    lowerStatus === "quota_exhausted" ||
    lowerStatus === "billing_required" ||
    QUOTA_RE.test(combined);

  const explicitOffline =
    lowerStatus === "offline" ||
    lowerStatus === "unreachable" ||
    lowerStatus === "timeout" ||
    lowerStatus === "http_error" ||
    lowerStatus === "down" ||
    (!explicitAuth && OFFLINE_RE.test(combined));

  if (explicitOffline) {
    const detail =
      rawError ||
      (rawStatus && !/^(?:offline|unreachable|down|http_error|timeout)$/i.test(rawStatus)
        ? rawStatus
        : loopback
          ? "Bridge unreachable"
          : "Endpoint unreachable");
    return {
      kind: "offline_unreachable",
      badgeLabel: "Offline / Unreachable",
      badgeClass: "ms-badge-danger",
      detail,
      guidance: loopback
        ? "Local bridge or upstream tunnel is down (e.g. HTTP 503 or connection refused) — credentials are not the issue. Start or restart the local bridge and click Check bridges or Refresh."
        : "Provider endpoint is unreachable or returning a server error (5xx). Check service health or network connectivity — credentials are not rejected.",
      isLoopback: loopback,
      isProblem: true,
    };
  }

  if (explicitAuth) {
    const detail =
      rawError ||
      (rawStatus && !/^(?:auth_required|auth_error|auth_failed)$/i.test(rawStatus)
        ? rawStatus
        : "Missing key or HTTP 401/403");
    return {
      kind: "auth_required",
      badgeLabel: "Auth required",
      badgeClass: "ms-badge-warn",
      detail,
      guidance:
        "Missing API key or rejected credentials (HTTP 401/403). Open Edit to configure an API key, $ENV_VAR, or provider login.",
      isLoopback: loopback,
      isProblem: true,
    };
  }

  if (explicitQuota) {
    return {
      kind: "quota_exhausted",
      badgeLabel: "Quota exhausted",
      badgeClass: "ms-badge-warn",
      detail: rawError || rawStatus || "HTTP 402",
      guidance:
        "Provider returned HTTP 402 (quota or billing limit exhausted). Switch API keys or check account credits.",
      isLoopback: loopback,
      isProblem: true,
    };
  }

  if (lowerStatus === "online") {
    return {
      kind: "online",
      badgeLabel: "Online",
      badgeClass: "ms-badge-success",
      detail: rawStatus,
      guidance: null,
      isLoopback: loopback,
      isProblem: false,
    };
  }

  return {
    kind: "normal",
    badgeLabel: null,
    badgeClass: "",
    detail: rawError || rawStatus || "Ready",
    guidance: null,
    isLoopback: loopback,
    isProblem: Boolean(rawError),
  };
}
