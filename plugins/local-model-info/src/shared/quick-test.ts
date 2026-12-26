import type { QuickTestDiagnostic, QuickTestFailure, QuickTestInput, QuickTestRecord } from "./types.js";

export const ERROR_LABELS = [
  "Error", "TypeError", "AbortError", "TimeoutError", "ClientError", "AIError",
  "ModelNotFoundError", "ProviderNotFoundError", "UnsupportedModelError",
  "Generate.ModelNotFoundError", "Generate.ProviderNotFoundError", "Generate.UnsupportedModelError",
  "InvalidRequest", "Transport", "provider",
];

// Store codes, not prose. Provider text may contain reflected prompts, keys or URLs.
const explanations: Record<string, [string, string, string]> = {
  responses_api_required: ["Endpoint mismatch", "The provider rejected the chat format and indicated the Responses API.", "Select Responses API in this model’s endpoint settings, then test again."],
  reasoning_unsupported: ["Reasoning setting rejected", "The provider does not accept the requested reasoning mode.", "Choose a supported effort or restore the provider default."],
  instructions_required: ["System instructions required", "The route requires instructions and the test could not complete.", "Check whether this route supports system instructions."],
  stream_required: ["Streaming required", "The provider requires a streamed response.", "Check the route’s streaming support. A normal chat may still work."],
  tools_required: ["Tools required", "This model requires tools and the test sends a text-only request.", "Try a tool-enabled chat or use a model that accepts plain text."],
  billing_required: ["Billing or quota limit", "The provider reported a credit, payment or usage limit.", "Check the account’s remaining credits and quota reset time before retrying."],
  rate_limited: ["Rate limit reached", "The provider limited the request rate or token throughput.", "Wait for the limit to reset or reduce concurrent requests."],
  timeout: ["Request timed out", "The test timed out or was cancelled before a reply arrived.", "Check the connection and provider load before retrying."],
  auth_failed: ["Authentication failed", "Provider authentication failed. Check its local credentials.", "Verify the active connection for this provider or sign in again."],
  forbidden: ["Access denied", "The provider or gateway refused access to this route.", "Check model access, account permissions and regional or network restrictions."],
  not_found: ["Model or endpoint not found", "The requested model or API route could not be found.", "Refresh this provider and verify the exact model ID and endpoint format."],
  server_error: ["Service unavailable", "A server or gateway could not complete the request.", "Check the provider’s service status and the gateway connection. Retry later."],
  unsupported_parameter: ["Parameter rejected", "The provider rejected an option sent with the request.", "Check the model’s supported parameters and endpoint format."],
  output_limit_unsupported: ["Output limit unsupported", "This route cannot enforce the test’s output limit. No request was sent.", "Use a route that supports an output limit."],
  empty_output: ["Empty response", "The test returned no visible text.", "Check whether the model supports text replies or needs a larger reasoning budget."],
  transport: ["Connection interrupted", "Studio did not receive a complete result from the generation service.", "Check the connection to the server and its provider gateway."],
  bad_request: ["Request rejected", "The service did not accept the request format.", "Verify the endpoint format and model options before retrying."],
  unsupported_model: ["Generation unavailable", "The selected route does not support this generation request.", "Check that this host and model support text generation."],
  unknown: ["Quick test failed", "No more specific cause was recorded for this test.", "Check the provider connection and model settings. A new test may provide more details."],
};
export const ERROR_HINTS = Object.keys(explanations);
export const FAILURE_LIMIT = 5;
const validStatus = (value: unknown): value is number => typeof value === "number" && Number.isInteger(value) && value >= 100 && value <= 599;

export function projectDiagnostic(raw: Record<string, unknown>): QuickTestDiagnostic {
  const labels: Record<string, string> = {};
  for (const key of ["tag", "name", "reason", "causeName"]) {
    const value = raw[key];
    if (typeof value === "string" && ERROR_LABELS.includes(value)) labels[key] = value;
  }
  const { hint, elapsedMs, causeStatus } = raw;
  return {
    ...labels,
    ...(typeof hint === "string" && ERROR_HINTS.includes(hint) && { hint }),
    ...(typeof elapsedMs === "number" && Number.isSafeInteger(elapsedMs) && elapsedMs >= 0 && elapsedMs <= 86_400_000 && { elapsedMs }),
    ...(validStatus(causeStatus) && { causeStatus }),
  };
}

export function failureOf(record: QuickTestRecord, diagnostic: QuickTestDiagnostic = {}): QuickTestFailure {
  const { checkedAt, httpStatus, timeout } = record;
  return { ...diagnostic, checkedAt, ...(validStatus(httpStatus) && { httpStatus }), ...(timeout === true && { timeout }) };
}

function classify(failure: QuickTestFailure) {
  const status = failure.httpStatus ?? failure.causeStatus;
  if (failure.timeout) return "timeout";
  if (status === 403 && (!failure.hint || failure.hint === "auth_failed")) return "forbidden";
  if (failure.hint && ERROR_HINTS.includes(failure.hint)) return failure.hint;
  if (status === 401) return "auth_failed";
  if (status === 402) return "billing_required";
  if (status === 404 || failure.tag?.endsWith("NotFoundError")) return "not_found";
  if (status === 408 || status === 504 || failure.name === "TimeoutError") return "timeout";
  if (status === 429) return "rate_limited";
  if (status && status >= 500) return "server_error";
  if (failure.tag?.endsWith("UnsupportedModelError")) return "unsupported_model";
  if (failure.reason === "Transport") return "transport";
  if (status === 400 || status === 422 || failure.reason === "InvalidRequest") return "bad_request";
  return "unknown";
}

export function describeFailure(failure: QuickTestFailure) {
  const [title, detail, action] = explanations[classify(failure)];
  const facts: string[] = [];
  if (failure.httpStatus) facts.push(`HTTP ${failure.httpStatus}`);
  if (failure.causeStatus && failure.causeStatus !== failure.httpStatus) facts.push(`Underlying HTTP ${failure.causeStatus}`);
  if (failure.elapsedMs != null) facts.push(`Elapsed: ${failure.elapsedMs.toLocaleString()} ms`);
  if (failure.tag) facts.push(`Type: ${failure.tag}`);
  if (failure.name && failure.name !== failure.tag) facts.push(`Error: ${failure.name}`);
  if (failure.reason) facts.push(`Reason: ${failure.reason}`);
  if (failure.causeName) facts.push(`Cause: ${failure.causeName}`);
  return { checkedAt: failure.checkedAt, title, detail, action, facts };
}

// The native Rune view and embedded Studio must project identical safe records.
export function summarizeQuickTest(
  target: Pick<QuickTestRecord, "providerID" | "modelID">,
  response: any,
  started: number,
): QuickTestInput {
  if (response?.ok === true && typeof response.text === "string" && response.text.trim()) {
    const metrics = response.metrics;
    const counted = Number.isSafeInteger(metrics?.completionTokens) && metrics.completionTokens >= 0;
    const completionTokens = counted ? metrics.completionTokens : Math.max(1, Math.ceil(response.text.length / 4));
    const tokensPerSecond = Number.isFinite(metrics?.tokensPerSecond) && metrics.tokensPerSecond >= 0
      ? metrics.tokensPerSecond : completionTokens * 1000 / Math.max(1, Date.now() - started);
    return { ...target, status: "success", completionTokens, tokensPerSecond,
      estimated: !counted || metrics?.tokenCountSource === "estimated" };
  } else {
    const error = response?.error;
    const code = validStatus(error?.status) ? error.status : error?.causeStatus;
    const diagnostic = projectDiagnostic({
      tag: error?.tag, name: error?.name, reason: error?.reason, causeName: error?.causeName, causeStatus: error?.causeStatus,
      hint: response?.ok === true ? "empty_output" : !response ? "transport" : error?.hint,
      elapsedMs: Math.max(0, Date.now() - started),
    });
    return { ...target, status: "error", diagnostic, ...(validStatus(code) ? { httpStatus: code } : {}) };
  }
}
