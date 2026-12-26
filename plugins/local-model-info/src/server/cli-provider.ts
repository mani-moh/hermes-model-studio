import { spawn } from "node:child_process";
import { accessSync, constants, statSync, mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { delimiter, isAbsolute, join } from "node:path";
import type { LanguageModelV3, LanguageModelV3CallOptions, LanguageModelV3StreamPart, LanguageModelV3Usage, SharedV3Warning } from "@ai-sdk/provider";
import type { CliEndpointMode, CliEndpointStatus } from "../shared/endpoints.js";

type Event = Record<string, unknown>;
type Emit = (part: LanguageModelV3StreamPart) => void;
const MAX_INPUT = 8 * 1024 * 1024;
const MAX_OUTPUT = 16 * 1024 * 1024;
const DEFAULT_TIMEOUT = 120_000;
const label = (mode: CliEndpointMode) => mode === "codex-cli" ? "Codex" : "Claude Code";
const record = (value: unknown): Event => value && typeof value === "object" && !Array.isArray(value) ? value as Event : {};
const tokens = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;

function executable(mode: CliEndpointMode) {
  // Never launch a script via cmd.exe or resolve a binary from the workspace.
  const name = (mode === "codex-cli" ? "codex" : "claude") + (process.platform === "win32" ? ".exe" : "");
  const dirs = (process.env.PATH ?? "").split(delimiter).map(dir => dir.replace(/^"|"$/g, ""));
  dirs.push(join(homedir(), ".local", "bin"));
  for (const dir of dirs.filter(isAbsolute)) {
    const file = join(dir, name);
    try { if (statSync(file).isFile()) { accessSync(file, constants.X_OK); return file; } } catch { /* Try the next PATH entry. */ }
  }
}

function cliEnv(mode: CliEndpointMode) {
  // Do not inherit unrelated gateway credentials, custom base URLs or custom headers.
  const common = /^(PATH|HOME|USERPROFILE|APPDATA|LOCALAPPDATA|XDG_CONFIG_HOME|XDG_DATA_HOME|XDG_CACHE_HOME|TMP|TEMP|TMPDIR|SYSTEMROOT|WINDIR|LANG|LC_.*|SSL_CERT_FILE|SSL_CERT_DIR|NODE_EXTRA_CA_CERTS)$/i;
  const auth = mode === "codex-cli" ? /^(CODEX_HOME|CODEX_API_KEY|OPENAI_API_KEY)$/ : /^(CLAUDE_CONFIG_DIR|CLAUDE_CODE_OAUTH_TOKEN|ANTHROPIC_API_KEY)$/;
  return Object.fromEntries(Object.entries(process.env).filter(([key]) => common.test(key) || auth.test(key)));
}

const status = (value: CliEndpointStatus["status"]): CliEndpointStatus => ({
  status: value, available: value !== "unavailable", authenticated: value === "ready" ? true : value === "unauthenticated" ? false : null,
});

function probe(mode: CliEndpointMode): Promise<CliEndpointStatus> {
  const file = executable(mode);
  if (!file) return Promise.resolve(status("unavailable"));
  return new Promise(resolve => {
    let output = "";
    const child = spawn(file, mode === "codex-cli" ? ["login", "status"] : ["auth", "status", "--json"], {
      cwd: homedir(), env: cliEnv(mode), windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
    });
    const timer = setTimeout(() => { child.kill("SIGKILL"); resolve(status("unknown")); }, 2500);
    child.stdout.on("data", capture);
    if (mode === "codex-cli") child.stderr.on("data", capture);
    else child.stderr.resume();
    function capture(chunk: Buffer) { output = (output + chunk.toString()).slice(0, 8192); }
    child.on("error", () => { clearTimeout(timer); resolve(status("unknown")); });
    child.on("close", code => {
      clearTimeout(timer);
      if (mode === "codex-cli") return resolve(status(code === 0 ? "ready" : /not logged in/i.test(output) ? "unauthenticated" : "unknown"));
      try {
        const loggedIn = record(JSON.parse(output)).loggedIn;
        if (loggedIn === true || loggedIn === false) return resolve(status(loggedIn ? "ready" : "unauthenticated"));
      } catch { /* A local CLI diagnostic is not a status payload. */ }
      resolve(status("unknown"));
    });
  });
}

export function createCliStatusReader() {
  let cached: { until: number; result: Promise<Record<CliEndpointMode, CliEndpointStatus>> } | undefined;
  return () => {
    if (cached && cached.until > Date.now()) return cached.result;
    const read = (mode: CliEndpointMode) => probe(mode).catch(() => status("unknown"));
    const result = Promise.all([read("codex-cli"), read("claude-cli")]).then(([codex, claude]) => ({ "codex-cli": codex, "claude-cli": claude }));
    cached = { until: Date.now() + 30_000, result };
    return result;
  };
}

function promptText(options: LanguageModelV3CallOptions): string {
  return options.prompt.map(message => {
    if (message.role === "system") return `[system]\n${message.content}`;
    const parts = message.content.flatMap(part => {
      if (part.type === "text") return [part.text];
      if (part.type === "file") throw new Error("CLI endpoints support text prompts only.");
      if (part.type === "tool-call") return [JSON.stringify({ tool: part.toolName, id: part.toolCallId, input: part.input })];
      if (part.type === "tool-result") {
        if (part.output.type === "content") {
          const text = part.output.value.flatMap(item => item.type === "text" ? [item.text] : []);
          return [JSON.stringify({ tool: part.toolName, id: part.toolCallId, text })];
        }
        return [JSON.stringify({ tool: part.toolName, id: part.toolCallId, output: part.output })];
      }
      return [];
    });
    return parts.length ? `[${message.role}]\n${parts.join("\n")}` : "";
  }).filter(Boolean).join("\n\n");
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
          throw new Error(`${label(mode)} CLI authentication failed. Sign in on the OpenCode host.`);
        }
        throw new Error(`${label(mode)} CLI did not complete the request.`);
      }
      end();
      emit({ type: "finish", finishReason: { unified: raw === "max_tokens" ? "length" : raw === "refusal" ? "content-filter" : "stop", raw }, usage: counts });
    },
  };
}

function args(mode: CliEndpointMode, model: string) {
  return mode === "claude-cli" ? ["--print", "--output-format", "stream-json", "--input-format", "stream-json", "--verbose", "--include-partial-messages",
    "--no-session-persistence", "--tools", "", "--strict-mcp-config", "--setting-sources", "", "--disable-slash-commands", "--max-turns", "1", "--model", model]
    : ["exec", "--json", "--ephemeral", "--ignore-user-config", "--no-read-memories", "--no-subagents", "--disable", "multi_agent_v2",
      "--disable", "shell_tool", "--disable", "hooks", "--disable", "plugins", "--web-search", "disabled", "--sandbox", "read-only", "--skip-git-repo-check",
      "-c", 'approval_policy="never"', "--model", model, "-"];
}

export function createCliLanguageModel(mode: CliEndpointMode, modelId: string, lifetime?: AbortSignal, timeoutMs = DEFAULT_TIMEOUT): LanguageModelV3 {
  const model: LanguageModelV3 = {
    specificationVersion: "v3", provider: mode, modelId, supportedUrls: {},
    async doStream(options) {
      if (!/^[a-z0-9][a-z0-9._:/@+-]{0,255}$/i.test(modelId)) throw new Error("The model ID is not supported by the CLI endpoint.");
      const signal = lifetime && options.abortSignal ? AbortSignal.any([lifetime, options.abortSignal]) : lifetime ?? options.abortSignal;
      if (signal?.aborted) throw new DOMException("CLI request aborted.", "AbortError");
      const file = executable(mode);
      if (!file) throw new Error(`${label(mode)} CLI is not installed on the OpenCode host PATH.`);
      const text = promptText(options);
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
          try { child = spawn(file, args(mode, modelId), { cwd, env: cliEnv(mode), stdio: "pipe", windowsHide: true, detached: process.platform !== "win32" }); }
          catch { clean(); controller.error(new Error(`${label(mode)} CLI could not start.`)); return; }
          const proc = child;
          let stopped = false, bytes = 0, buffer = "", stderr = "";
          const parser = decoder(mode, part => controller.enqueue(part));
          const kill = () => {
            try {
              if (process.platform !== "win32" && proc.pid) process.kill(-proc.pid, "SIGKILL");
              else proc.kill("SIGKILL");
            } catch { /* Already exited. */ }
          };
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
