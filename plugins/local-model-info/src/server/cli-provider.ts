import { spawn, type ChildProcess } from "node:child_process";
import { accessSync, constants, mkdirSync, statSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { delimiter, isAbsolute, join } from "node:path";
import type { LanguageModelV3, LanguageModelV3CallOptions, LanguageModelV3StreamPart, LanguageModelV3Usage, SharedV3Warning } from "@ai-sdk/provider";
import type { CliEndpointMode, CliEndpointStatus } from "../shared/endpoints.js";

type Event = Record<string, unknown>;
type Emit = (part: LanguageModelV3StreamPart) => void;
const MAX_INPUT = 8 * 1024 * 1024;
const MAX_OUTPUT = 16 * 1024 * 1024;
const DEFAULT_TIMEOUT = 120_000;
const label = (mode: CliEndpointMode) => mode === "codex-cli" || mode === "codex-acp" ? "Codex" : "Claude Code";
const record = (value: unknown): Event => value && typeof value === "object" && !Array.isArray(value) ? value as Event : {};
const tokens = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;

export function stopCliTree(proc: ChildProcess) {
  if (!proc.pid || proc.exitCode !== null || proc.signalCode !== null) return;
  const fallback = () => { try { proc.kill("SIGKILL"); } catch { /* already exited */ } };
  try {
    if (process.platform !== "win32") { process.kill(-proc.pid, "SIGKILL"); return; }
    const taskkill = join(process.env.SystemRoot || "C:\\Windows", "System32", "taskkill.exe");
    const killer = spawn(taskkill, ["/PID", String(proc.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
    killer.once("error", fallback);
    killer.once("exit", code => { if (code !== 0) fallback(); });
  } catch { fallback(); }
}

export function executable(mode: CliEndpointMode | "node") {
  // Never launch a script via cmd.exe or resolve a binary from the workspace.
  const name = (mode === "node" ? "node" : mode === "codex-cli" || mode === "codex-acp" ? "codex" : "claude") + (process.platform === "win32" ? ".exe" : "");
  const dirs = (process.env.PATH ?? "").split(delimiter).map(dir => dir.replace(/^"|"$/g, ""));
  dirs.push(join(homedir(), ".local", "bin"));
  for (const dir of dirs.filter(isAbsolute)) {
    const file = join(dir, name);
    try { if (statSync(file).isFile()) { accessSync(file, constants.X_OK); return file; } } catch { /* Try the next PATH entry. */ }
  }
}

interface CliRouteConfig {
  readonly baseURL: string;
  readonly claudeBaseURL: string;
  readonly apiKey: string;
  readonly headers?: Readonly<Record<string, string>>;
}

export interface CliUpstreamConfig {
  readonly baseURL: string;
  readonly apiKey: string;
  readonly headers?: Readonly<Record<string, string>>;
}

export function resolveProviderSecret(value: unknown): string | undefined {
  if (typeof value !== "string" || !value.trim()) return undefined;
  const raw = value.trim();
  const file = raw.match(/^\{file:(.+)\}$/);
  if (file) {
    const target = file[1].startsWith("~/") ? join(homedir(), file[1].slice(2)) : file[1];
    try {
      const secret = readFileSync(target, "utf8").trim();
      return secret && !/[\u0000-\u001f\u007f]/.test(secret) ? secret : undefined;
    } catch { return undefined; }
  }
  const env = raw.match(/^\{env:([A-Za-z_][A-Za-z0-9_]*)\}$/);
  if (env) {
    const secret = process.env[env[1]]?.trim();
    return secret && !/[\u0000-\u001f\u007f]/.test(secret) ? secret : undefined;
  }
  if (/^\{(?:file|env):/.test(raw) || /[\u0000-\u001f\u007f]/.test(raw)) return undefined;
  return raw;
}

function validHeaders(headers: unknown): Readonly<Record<string, string>> | undefined {
  if (!headers || typeof headers !== "object" || Array.isArray(headers)) return undefined;
  const result: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    if (/^[!#$%&'*+.^_`|~0-9A-Za-z-]{1,128}$/.test(name) && typeof value === "string" && !/[\r\n\u0000]/.test(value) && !/^(authorization|host|content-length|transfer-encoding|connection|proxy-authorization|__proto__)$/i.test(name)) {
      result[name] = value;
    }
  }
  return Object.keys(result).length ? result : undefined;
}

export function makeRoute(baseURL: string, apiKey: string, headers?: unknown): CliRouteConfig {
  let url: URL;
  try { url = new URL(baseURL); } catch { throw new Error("Codex provider base URL is invalid."); }
  const loopback = url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "[::1]";
  if ((url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) || url.username || url.password || url.search || url.hash || !url.pathname.replace(/\/+$/, "").endsWith("/v1")) {
    throw new Error("Codex provider must use HTTPS (or loopback HTTP) and an API base path ending in /v1.");
  }
  const key = apiKey.trim();
  if (!key || key.length > 8192 || /[\u0000-\u001f\u007f]/.test(key)) throw new Error("Codex provider API key is invalid.");
  const normalized = url.toString().replace(/\/+$/, "");
  return { baseURL: normalized, claudeBaseURL: normalized.slice(0, -3).replace(/\/+$/, ""), apiKey: key, headers: validHeaders(headers) };
}

function cliProxyConfig(): CliRouteConfig {
  const configDir = process.env.OPENCODE_CONFIG_DIR || join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "opencode");
  let storedKey = "";
  try { storedKey = readFileSync(join(configDir, "secrets", "model-studio-cliproxyapi-key"), "utf8").trim(); } catch { /* An environment key may be used instead. */ }
  const apiKey = process.env.MODEL_STUDIO_CLIPROXY_API_KEY?.trim() || storedKey;
  if (!apiKey) throw new Error("CLIProxyAPI client key is not configured for Model Studio.");
  if (apiKey.length > 8192 || /[\u0000-\u001f\u007f]/.test(apiKey)) throw new Error("CLIProxyAPI client key is invalid.");
  const raw = process.env.MODEL_STUDIO_CLIPROXY_BASE_URL?.trim() || "http://127.0.0.1:8317/v1";
  let url: URL;
  try { url = new URL(raw); } catch { throw new Error("CLIProxyAPI base URL is invalid."); }
  const loopback = url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "[::1]";
  if ((url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) || url.username || url.password || url.search || url.hash || !url.pathname.replace(/\/+$/, "").endsWith("/v1")) {
    throw new Error("CLIProxyAPI must use HTTPS (or loopback HTTP) and an API base path ending in /v1.");
  }
  const baseURL = url.toString().replace(/\/+$/, "");
  return { baseURL, claudeBaseURL: baseURL.slice(0, -3).replace(/\/+$/, ""), apiKey };
}

function cliEnv(mode: CliEndpointMode, proxy: CliRouteConfig, cwd: string) {
  // Never inherit unrelated provider credentials, OAuth sessions, custom URLs or headers.
  const common = /^(PATH|HOME|USERPROFILE|APPDATA|LOCALAPPDATA|XDG_CONFIG_HOME|XDG_DATA_HOME|XDG_CACHE_HOME|TMP|TEMP|TMPDIR|SYSTEMROOT|WINDIR|LANG|LC_.*|SSL_CERT_FILE|SSL_CERT_DIR|NODE_EXTRA_CA_CERTS)$/i;
  return {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => common.test(key))),
    HOME: cwd,
    USERPROFILE: cwd,
    XDG_CONFIG_HOME: join(cwd, "xdg-config"),
    XDG_DATA_HOME: join(cwd, "xdg-data"),
    XDG_CACHE_HOME: join(cwd, "xdg-cache"),
    ...(mode === "codex-cli" ? { CODEX_HOME: join(cwd, "codex-home") } : { CLAUDE_CONFIG_DIR: join(cwd, "claude-config") }),
    ...(mode === "codex-cli" ? {
      OPENAI_API_KEY: proxy.apiKey,
      ...Object.fromEntries(Object.values(proxy.headers ?? {}).map((value, index) => [`STUDIO_HEADER_${index}`, value])),
    } : {
      ANTHROPIC_API_KEY: proxy.apiKey,
      ANTHROPIC_BASE_URL: proxy.claudeBaseURL,
    }),
  };
}

const status = (value: CliEndpointStatus["status"]): CliEndpointStatus => ({
  status: value, available: value !== "unavailable", authenticated: value === "ready" ? true : value === "unauthenticated" ? false : null,
});

function probe(mode: CliEndpointMode): Promise<CliEndpointStatus> {
  const file = executable(mode);
  if (!file) return Promise.resolve(status("unavailable"));
  // Codex no longer depends on CLIProxyAPI. Its readiness can only reflect
  // whether the executable exists; provider credentials are resolved per call.
  if (mode === "codex-cli" || mode === "codex-acp") return Promise.resolve(status("ready"));
  let proxy: CliRouteConfig;
  try { proxy = cliProxyConfig(); } catch (error) {
    return Promise.resolve(status(error instanceof Error && error.message.includes("client key") ? "unauthenticated" : "unknown"));
  }
  return fetch(`${proxy.baseURL}/models`, {
    headers: { Authorization: `Bearer ${proxy.apiKey}` },
    signal: AbortSignal.timeout(2500),
    redirect: "manual",
  }).then(response => status(response.ok ? "ready" : response.status === 401 || response.status === 403 ? "unauthenticated" : "unknown"))
    .catch(() => status("unknown"));
}

export function createCliStatusReader() {
  let cached: { until: number; result: Promise<Record<CliEndpointMode, CliEndpointStatus>> } | undefined;
  return () => {
    if (cached && cached.until > Date.now()) return cached.result;
    const read = (mode: CliEndpointMode) => probe(mode).catch(() => status("unknown"));
    const result = Promise.all([read("codex-cli"), read("codex-acp"), read("claude-cli")]).then(([codex, acp, claude]) => ({ "codex-cli": codex, "codex-acp": acp, "claude-cli": claude }));
    cached = { until: Date.now() + 30_000, result };
    return result;
  };
}

interface PromptContent {
  readonly text: string;
  readonly images: ReadonlyArray<{ readonly data: Buffer; readonly extension: "png" | "jpg" | "gif" | "webp" }>;
}

function promptContent(options: LanguageModelV3CallOptions, mode: CliEndpointMode): PromptContent {
  const images: Array<{ data: Buffer; extension: "png" | "jpg" | "gif" | "webp" }> = [];
  const text = options.prompt.map(message => {
    if (message.role === "system") return `[system]\n${message.content}`;
    const parts = message.content.flatMap(part => {
      if (part.type === "text") return [part.text];
      if (part.type === "file") {
        if (mode !== "codex-cli" || !part.mediaType.startsWith("image/")) {
          throw new Error("CLI endpoints support text prompts only; Codex CLI accepts image attachments.");
        }
        const extension = ({ "image/png": "png", "image/jpeg": "jpg", "image/gif": "gif", "image/webp": "webp" } as const)[part.mediaType as "image/png" | "image/jpeg" | "image/gif" | "image/webp"];
        if (!extension) throw new Error("Codex CLI image attachments must be PNG, JPEG, GIF, or WebP.");
        let data: Buffer;
        if (part.data instanceof Uint8Array) data = Buffer.from(part.data);
        else if (part.data instanceof URL) {
          if (part.data.protocol !== "data:") throw new Error("Codex CLI image attachments must be supplied inline.");
          const source = part.data.href;
          const comma = source.indexOf(",");
          if (comma < 0) throw new Error("Codex CLI image attachment data is invalid.");
          const metadata = source.slice(0, comma);
          data = /;base64/i.test(metadata) ? Buffer.from(source.slice(comma + 1), "base64") : Buffer.from(decodeURIComponent(source.slice(comma + 1)));
        } else {
          data = Buffer.from(part.data, "base64");
        }
        if (!data.length || data.length > 20 * 1024 * 1024) throw new Error("Codex CLI image attachment is empty or exceeds 20 MiB.");
        images.push({ data, extension });
        return ["[image attached]"];
      }
      if (part.type === "tool-call") return [JSON.stringify({ tool: part.toolName, id: part.toolCallId, input: part.input })];
      if (part.type === "tool-result") {
        if (part.output.type === "content") {
          const content = part.output.value.flatMap(item => item.type === "text" ? [item.text] : []);
          return [JSON.stringify({ tool: part.toolName, id: part.toolCallId, text: content })];
        }
        return [JSON.stringify({ tool: part.toolName, id: part.toolCallId, output: part.output })];
      }
      return [];
    });
    return parts.length ? `[${message.role}]\n${parts.join("\n")}` : "";
  }).filter(Boolean).join("\n\n");
  return { text, images };
}

function usage(mode: CliEndpointMode, raw: Event): LanguageModelV3Usage {
  const claude = mode === "claude-cli";
  const input = tokens(raw.input_tokens), output = tokens(raw.output_tokens);
  const read = tokens(claude ? raw.cache_read_input_tokens : raw.cached_input_tokens);
  const write = tokens(raw.cache_creation_input_tokens ?? raw.cache_write_input_tokens);
  const reasoning = tokens(claude ? record(raw.output_tokens_details).thinking_tokens : raw.reasoning_output_tokens);
  const cached = (read ?? 0) + (write ?? 0);
  return {
    inputTokens: { total: input === undefined ? undefined : claude ? input + cached : input, noCache: input === undefined ? undefined : claude ? input : Math.max(0, input - cached), cacheRead: read, cacheWrite: write },
    outputTokens: { total: output, text: output !== undefined && reasoning !== undefined ? Math.max(0, output - reasoning) : undefined, reasoning },
  };
}

function decoder(mode: CliEndpointMode, emit: Emit) {
  let sequence = 0;
  let active: { kind: "text" | "reasoning"; id: string } | undefined;
  let emittedText = false;
  let partial = false;
  let error = "";
  let complete = false;
  let raw: string | undefined;
  let counts = usage(mode, {});
  const end = () => { if (active) emit({ type: `${active.kind}-end`, id: active.id }); active = undefined; };
  function delta(kind: "text" | "reasoning", value: unknown) {
    if (typeof value !== "string" || !value) return;
    if (kind === "text") emittedText = true;
    if (active?.kind !== kind) { end(); active = { kind, id: String(++sequence) }; emit({ type: `${kind}-start`, id: active.id }); }
    emit({ type: `${kind}-delta`, id: active.id, delta: value });
  }
  return {
    push(line: string) {
      let data: Event;
      try { data = record(JSON.parse(line)); } catch { return; }
      if (mode === "codex-cli") {
        if (data.type === "item.completed") {
          const item = record(data.item);
          if (item.type === "agent_message") delta("text", item.text);
          if (item.type === "reasoning") delta("reasoning", item.text);
          end();
        } else if (data.type === "turn.completed") {
          complete = true; raw = "stop"; counts = usage(mode, record(data.usage));
        } else if (data.type === "turn.failed" || data.type === "error") {
          // Codex can emit recoverable errors before completing a turn.
          error = (typeof record(data.error).message === "string" ? record(data.error).message as string : typeof data.message === "string" ? data.message : "").slice(0, 8192);
          if (data.type === "turn.failed") complete = false;
        }
        return;
      }
      if (data.type === "stream_event") {
        const event = record(data.event), part = record(event.delta), block = record(event.content_block);
        if (event.type === "message_start") partial = false;
        if (event.type === "content_block_start" || event.type === "content_block_stop") end();
        if (part.type === "text_delta" || block.type === "text") { partial = true; delta("text", part.text ?? block.text); }
        if (part.type === "thinking_delta" || block.type === "thinking") { partial = true; delta("reasoning", part.thinking ?? block.thinking); }
      } else if (data.type === "assistant") {
        if (data.error) error = typeof data.error === "string" ? data.error.slice(0, 8192) : "";
        const parts = record(data.message).content;
        if (!partial && !data.error && Array.isArray(parts)) for (const part of parts) {
          if (part?.type === "text") delta("text", part.text);
          if (part?.type === "thinking") delta("reasoning", part.thinking);
          end();
        }
        partial = false;
      } else if (data.type === "result") {
        complete = data.is_error !== true && (data.subtype === "success" || data.subtype === undefined);
        if (!complete) error += typeof data.result === "string" ? data.result.slice(0, 8192) : "";
        else if (!emittedText) delta("text", data.result);
        raw = ["end_turn", "stop_sequence", "max_tokens", "refusal"].find(value => value === data.stop_reason);
        counts = usage(mode, record(data.usage));
      }
    },
    finish(code: number | null, stderr: string) {
      if (code !== 0 || !complete) {
        if (/not logged in|login required|auth(?:entication)?[_ ]failed|invalid[_ ]api[_ ]key|unauthorized|please run \/login|401\b/i.test(error + stderr)) {
          throw new Error(mode === "codex-cli"
            ? "Codex CLI could not authenticate with the selected Responses provider. Check its API key."
            : "CLIProxyAPI rejected authentication for the Claude Code route or its upstream provider. Check the proxy client key and provider API key.");
        }
        throw new Error(`${label(mode)} CLI did not complete the request.`);
      }
      end();
      emit({ type: "finish", finishReason: { unified: raw === "max_tokens" ? "length" : raw === "refusal" ? "content-filter" : "stop", raw }, usage: counts });
    },
  };
}

function args(mode: CliEndpointMode, model: string, baseURL: string, headers?: Readonly<Record<string, string>>, images: readonly string[] = []) {
  return mode === "claude-cli" ? ["--print", "--output-format", "stream-json", "--input-format", "stream-json", "--verbose", "--include-partial-messages",
    "--no-session-persistence", "--tools", "", "--strict-mcp-config", "--setting-sources", "", "--disable-slash-commands", "--max-turns", "1", "--model", model]
    : ["exec", "--json", "--ephemeral", "--ignore-user-config", "--no-read-memories", "--no-subagents", "--disable", "multi_agent_v2",
      "--disable", "shell_tool", "--disable", "hooks", "--disable", "plugins", "--web-search", "disabled", "--sandbox", "read-only", "--skip-git-repo-check",
      "-c", 'approval_policy="never"', "-c", 'model_provider="model_studio_selected_provider"', "-c", 'model_providers.model_studio_selected_provider.name="Model Studio Selected Provider"',
      "-c", `model_providers.model_studio_selected_provider.base_url=${JSON.stringify(baseURL)}`, "-c", 'model_providers.model_studio_selected_provider.wire_api="responses"',
      "-c", 'model_providers.model_studio_selected_provider.env_key="OPENAI_API_KEY"', "-c", 'model_providers.model_studio_selected_provider.requires_openai_auth=false',
      ...(headers ? ["-c", `model_providers.model_studio_selected_provider.env_http_headers={${Object.keys(headers).map((name, i) => `${JSON.stringify(name)}="STUDIO_HEADER_${i}"`).join(",")}}`] : []),
      ...images.flatMap(image => ["--image", image]), "--model", model, "-"];
}

export function createCliLanguageModel(
  mode: Exclude<CliEndpointMode, "codex-acp">,
  modelId: string,
  lifetime?: AbortSignal,
  timeoutMs = DEFAULT_TIMEOUT,
  upstream?: CliUpstreamConfig | (() => Promise<CliUpstreamConfig | undefined>),
): LanguageModelV3 {
  const model: LanguageModelV3 = {
    specificationVersion: "v3", provider: mode, modelId, supportedUrls: {},
    async doStream(options) {
      if (!/^[a-z0-9][a-z0-9._:/@+-]{0,255}$/i.test(modelId)) throw new Error("The model ID is not supported by the CLI endpoint.");
      const signal = lifetime && options.abortSignal ? AbortSignal.any([lifetime, options.abortSignal]) : lifetime ?? options.abortSignal;
      if (signal?.aborted) throw new DOMException("CLI request aborted.", "AbortError");
      const file = executable(mode);
      if (!file) throw new Error(`${label(mode)} CLI is not installed on the OpenCode host PATH.`);
      const configuredUpstream = typeof upstream === "function" ? await upstream() : upstream;
      if (mode === "codex-cli" && !configuredUpstream) {
        throw new Error("Codex CLI requires the selected provider's direct Responses route; no provider URL/API key was available.");
      }
      const proxy = configuredUpstream
        ? makeRoute(configuredUpstream.baseURL, configuredUpstream.apiKey, configuredUpstream.headers)
        : cliProxyConfig();
      const content = promptContent(options, mode);
      const text = content.text;
      const input = mode === "codex-cli" ? text : JSON.stringify({ type: "user", message: { role: "user", content: [{ type: "text", text }] } }) + "\n";
      if (!text || Buffer.byteLength(input) > MAX_INPUT) throw new Error("CLI prompt is empty or too large.");
      const warnings: SharedV3Warning[] = [];
      for (const feature of ["maxOutputTokens", "temperature", "topP", "topK", "stopSequences", "frequencyPenalty", "presencePenalty", "seed", "toolChoice"] as const) {
        if (options[feature] !== undefined) warnings.push({ type: "unsupported", feature });
      }
      if (options.tools?.length) warnings.push({ type: "unsupported", feature: "tools" });
      if (options.responseFormat?.type === "json") throw new Error("CLI endpoints do not support structured output.");

      let cancel: () => void = () => {};
      const stream = new ReadableStream<LanguageModelV3StreamPart>({
        start(controller) {
          controller.enqueue({ type: "stream-start", warnings });
          const cwd = mkdtempSync(join(tmpdir(), "studio-cli-"));
          const clean = () => { try { rmSync(cwd, { recursive: true, force: true }); } catch { /* Best effort. */ } };
          let child;
          try {
            for (const dir of ["xdg-config", "xdg-data", "xdg-cache", mode === "codex-cli" ? "codex-home" : "claude-config"]) mkdirSync(join(cwd, dir), { mode: 0o700 });
            const imagePaths = content.images.map((image, index) => {
              const target = join(cwd, `input-${index + 1}.${image.extension}`);
              writeFileSync(target, image.data, { mode: 0o600, flag: "wx" });
              return target;
            });
            child = spawn(file, args(mode, modelId, proxy.baseURL, proxy.headers, imagePaths), { cwd, env: cliEnv(mode, proxy, cwd), stdio: "pipe", windowsHide: true, detached: process.platform !== "win32" });
          }
          catch { clean(); controller.error(new Error(`${label(mode)} CLI could not start.`)); return; }
          const proc = child;
          let stopped = false, bytes = 0, buffer = "", stderr = "";
          const parser = decoder(mode, part => controller.enqueue(part));
          const kill = () => stopCliTree(proc);
          const settle = () => { stopped = true; clearTimeout(timer); signal?.removeEventListener("abort", abort); };
          const stop = (error?: Error) => { if (!stopped) { settle(); kill(); if (error) controller.error(error); } };
          const abort = () => stop(new DOMException("CLI request aborted.", "AbortError"));
          const timer = setTimeout(() => stop(new Error(`${label(mode)} CLI request timed out.`)), timeoutMs);
          cancel = () => stop();
          signal?.addEventListener("abort", abort, { once: true });
          proc.stdin.on("error", () => { /* Exit status and stderr determine the safe error. */ });
          proc.stdout.setEncoding("utf8");
          proc.stdout.on("data", (chunk: string) => {
            if (stopped) return;
            bytes += Buffer.byteLength(chunk);
            if (bytes > MAX_OUTPUT) { stop(new Error(`${label(mode)} CLI output exceeded the size limit.`)); return; }
            const lines = (buffer + chunk).split("\n");
            buffer = lines.pop() ?? "";
            for (const line of lines) parser.push(line);
          });
          proc.stderr.on("data", (chunk: Buffer) => { stderr = (stderr + chunk.toString()).slice(-8192); });
          proc.on("error", () => stop(new Error(`${label(mode)} CLI could not start.`)));
          proc.on("close", code => {
            clean();
            if (stopped) return;
            settle();
            if (buffer) parser.push(buffer);
            try { parser.finish(code, stderr); controller.close(); }
            catch (error) { controller.error(error); }
          });
          if (signal?.aborted) abort();
          else proc.stdin.end(input);
        },
        cancel() { cancel(); },
      });
      return { stream };
    },
    async doGenerate(options) {
      const reader = (await model.doStream(options)).stream.getReader();
      const content: Array<{ type: "text" | "reasoning"; text: string }> = [];
      let warnings: SharedV3Warning[] = [];
      let finish: Extract<LanguageModelV3StreamPart, { type: "finish" }> | undefined;
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value.type === "stream-start") warnings = value.warnings;
          if (value.type === "text-start" || value.type === "reasoning-start") content.push({ type: value.type === "text-start" ? "text" : "reasoning", text: "" });
          if (value.type === "text-delta" || value.type === "reasoning-delta") content[content.length - 1].text += value.delta;
          if (value.type === "finish") finish = value;
        }
      } finally { reader.releaseLock(); }
      if (!finish) throw new Error(`${label(mode)} CLI did not complete the request.`);
      return { content, finishReason: finish.finishReason, usage: finish.usage, warnings };
    },
  };
  return model;
}
