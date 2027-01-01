import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import plugin from '../plugins/local-model-info/index.js';
import { createCliLanguageModel, createCliStatusReader } from '../plugins/local-model-info/dist/server/cli-provider.js';
import { CHAT_PACKAGE, RESPONSES_PACKAGE, CODEX_CLI_PACKAGE, CLAUDE_CLI_PACKAGE } from '../plugins/local-model-info/dist/shared/endpoints.js';

const opts = { prompt: [{ role: 'system', content: 'fixture system' }, { role: 'user', content: [{ type: 'text', text: 'fixture user' }] }] };
const direct = () => ({ baseURL: 'https://fixture.provider.invalid/v1', apiKey: 'fixture-credential' });
const cliModel = (mode, id, timeout) => createCliLanguageModel(mode, id, undefined, timeout, mode === 'codex-cli' ? direct() : undefined);

async function installFixtures(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-cli-fixture-'));
  const script = `#!${process.execPath}
const assert = require('node:assert/strict');
const name = require('node:path').basename(process.argv[1]);
const args = process.argv.slice(2);
const claude = name === 'claude';
const out = (event) => process.stdout.write(JSON.stringify(event) + '\\n');
if (args[0] === 'auth' || args[0] === 'login') {
  if (claude) out({ loggedIn: false, apiKey: 'fixture-credential' });
  process.exitCode = claude ? 1 : 0;
} else {
  assert.equal(args.includes('fixture-header'), false);
  if (claude) assert.ok(process.env.ANTHROPIC_BASE_URL.startsWith('http://127.0.0.1:') && !process.env.ANTHROPIC_BASE_URL.endsWith('/v1'));
  else assert.equal(process.env.ANTHROPIC_BASE_URL, undefined);
const directCodex = !claude && args.some(arg => arg.includes('fixture.provider.invalid'));
assert.equal(process.env[claude ? 'ANTHROPIC_API_KEY' : 'OPENAI_API_KEY'], directCodex ? 'fixture-credential' : 'fixture-proxy-key');
  assert.equal(process.env.HOME, process.cwd());
  assert.equal(process.env.USERPROFILE, process.cwd());
  assert.equal(process.env.CODEX_API_KEY, undefined);
  assert.equal(process.env.CLAUDE_CODE_OAUTH_TOKEN, undefined);
  assert.equal(require('node:path').basename(process.cwd()).startsWith('studio-cli-'), true);
  assert.equal(args.includes(claude ? '--strict-mcp-config' : '--ignore-user-config'), true);
  const model = args[args.indexOf('--model') + 1];
  assert.ok(model.startsWith('fixture/') || model === 'test-model');
  const imageFlags = args.flatMap((value, index) => value === '--image' ? [args[index + 1]] : []);
  if (imageFlags.length) {
    assert.equal(claude, false, 'only Codex receives native image flags');
    assert.equal(imageFlags.length, 1);
    assert.deepEqual([...require('node:fs').readFileSync(imageFlags[0])], [137, 80, 78, 71]);
  }
  if (!claude) {
    assert.ok(args.includes('model_provider="model_studio_selected_provider"'));
    assert.ok(args.includes('model_providers.model_studio_selected_provider.wire_api="responses"'));
    assert.ok(args.includes('model_providers.model_studio_selected_provider.requires_openai_auth=false'));
    const urlConfig = args.find(arg => arg.startsWith('model_providers.model_studio_selected_provider.base_url='));
    assert.ok(directCodex
      ? urlConfig.startsWith('model_providers.model_studio_selected_provider.base_url="https://fixture.provider.invalid/v1"')
      : urlConfig.startsWith('model_providers.model_studio_selected_provider.base_url="http://127.0.0.1:') && urlConfig.endsWith('/v1"'));
  }
  let input = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', chunk => input += chunk);
  process.stdin.on('end', () => {
    const text = claude ? JSON.parse(input).message.content[0].text : input;
    if (imageFlags.length) assert.match(text, /Describe the screenshot/);
    else assert.match(text, /\\[system\\]\\nfixture system[\\s\\S]*\\[user\\]\\nfixture user/);
    assert.equal(args.join(' ').includes('fixture user'), false);
    if (model === 'fixture/hang') {
      out({ type: 'item.completed', item: { type: 'agent_message', text: String(process.pid) } });
      setInterval(() => {}, 250);
    } else if (model === 'fixture/bad-model') {
      if (claude) out({ type: 'result', subtype: 'success', is_error: true, result: 'unauthorized fixture-credential' });
      else out({ type: 'turn.failed', error: { message: 'Not logged in. fixture-credential' } });
    } else if (model === 'fixture/incomplete') {
      out({ type: 'thread.started', thread_id: 'private-thread' });
    } else if (model === 'fixture/test-model' && claude) {
      out({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: 'summary' } } });
      const event = JSON.stringify({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'OK' } } });
      process.stdout.write(event.slice(0, 10));
      setImmediate(() => {
        process.stdout.write(event.slice(10) + '\\n');
        out({ type: 'assistant', message: { content: [{ type: 'text', text: 'OK' }] } });
        out({ type: 'result', subtype: 'success', result: 'OK', stop_reason: 'end_turn', usage: { input_tokens: 3, cache_read_input_tokens: 2, output_tokens: 2, output_tokens_details: { thinking_tokens: 1 } } });
      });
    } else if (model === 'fixture/test-model' || model === 'test-model') {
      out({ type: 'item.completed', item: { type: 'reasoning', text: 'summary' } });
      out({ type: 'item.completed', item: { type: 'agent_message', text: 'OK' } });
      out({ type: 'turn.completed', usage: { input_tokens: 5, cached_input_tokens: 2, output_tokens: 2, reasoning_output_tokens: 1 } });
    } else {
      throw new Error('Unexpected model ID');
    }
  });
}
`;
  for (const name of ['codex', 'claude']) fs.writeFileSync(path.join(dir, name), script, { mode: 0o700 });
  const proxy = http.createServer((request, response) => {
    if (request.url !== '/v1/models' || request.headers.authorization !== 'Bearer fixture-proxy-key') {
      response.writeHead(401).end();
      return;
    }
    response.writeHead(200, { 'content-type': 'application/json' }).end('{"data":[{"id":"fixture/test-model"}]}');
  });
  await new Promise(resolve => proxy.listen(0, '127.0.0.1', resolve));
  const address = proxy.address();
  const baseURL = `http://127.0.0.1:${address.port}/v1`;
  const previous = Object.fromEntries(['PATH', 'ANTHROPIC_BASE_URL', 'OPENAI_API_KEY', 'CODEX_HOME', 'CODEX_API_KEY', 'CLAUDE_CONFIG_DIR', 'CLAUDE_CODE_OAUTH_TOKEN', 'MODEL_STUDIO_CLIPROXY_BASE_URL', 'MODEL_STUDIO_CLIPROXY_API_KEY'].map(key => [key, process.env[key]]));
  process.env.PATH = `${dir}${path.delimiter}${previous.PATH ?? ''}`;
  process.env.ANTHROPIC_BASE_URL = 'https://direct-cli.invalid';
  process.env.OPENAI_API_KEY = 'fixture-direct-credential';
  process.env.CODEX_HOME = '/private/codex-home';
  process.env.CODEX_API_KEY = 'fixture-direct-codex-credential';
  process.env.CLAUDE_CONFIG_DIR = '/private/claude-config';
  process.env.CLAUDE_CODE_OAUTH_TOKEN = 'fixture-direct-claude-credential';
  process.env.MODEL_STUDIO_CLIPROXY_BASE_URL = baseURL;
  process.env.MODEL_STUDIO_CLIPROXY_API_KEY = 'fixture-proxy-key';
  t.after(() => {
    proxy.close();
    for (const [key, value] of Object.entries(previous)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
    fs.rmSync(dir, { recursive: true, force: true });
  });
}

const posix = { skip: process.platform === 'win32' };
test('official CLI adapter shape: stdin, partial output, usage, and safe auth state', posix, async t => {
  await installFixtures(t);
  const flags = await createCliStatusReader()();
  assert.deepEqual(flags, {
    'codex-cli': { available: true, authenticated: true, status: 'ready' },
    'codex-acp': { available: true, authenticated: true, status: 'ready' },
    'claude-cli': { available: true, authenticated: true, status: 'ready' },
  });
  for (const mode of ['codex-cli', 'claude-cli']) {
    const model = cliModel(mode, 'fixture/test-model');
    const result = await model.doGenerate({ ...opts, headers: { 'x-private': 'fixture-header' }, maxOutputTokens: 12 });
    assert.deepEqual(result.content, [{ type: 'reasoning', text: 'summary' }, { type: 'text', text: 'OK' }]);
    assert.equal(result.finishReason.unified, 'stop');
    assert.deepEqual(result.usage, { inputTokens: { total: 5, noCache: 3, cacheRead: 2, cacheWrite: undefined }, outputTokens: { total: 2, text: 1, reasoning: 1 } });
    assert.deepEqual(result.warnings, [{ type: 'unsupported', feature: 'maxOutputTokens' }]);
    if (mode === 'codex-cli') {
      const imageResult = await model.doGenerate({
        prompt: [{ role: 'user', content: [
          { type: 'text', text: 'Describe the screenshot.' },
          { type: 'file', mediaType: 'image/png', data: new Uint8Array([137, 80, 78, 71]), filename: 'fixture.png' },
        ] }],
      });
      assert.equal(imageResult.content.at(-1).text, 'OK');
    }
    await assert.rejects(cliModel(mode, 'fixture/bad-model').doGenerate(opts), e => /authenticat/.test(e.message) && !e.message.includes('fixture-credential'));
    await assert.rejects(cliModel(mode, 'fixture/incomplete').doGenerate(opts), /did not complete/);
  }
  await assert.rejects(createCliLanguageModel('codex-cli', 'fixture/test-model').doGenerate(opts), /direct Responses route/);
  const key = process.env.MODEL_STUDIO_CLIPROXY_API_KEY;
  const base = process.env.MODEL_STUDIO_CLIPROXY_BASE_URL;
  const previousConfigDir = process.env.OPENCODE_CONFIG_DIR;
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-cliproxy-secret-'));
  process.env.OPENCODE_CONFIG_DIR = configDir;
  delete process.env.MODEL_STUDIO_CLIPROXY_API_KEY;
  await assert.rejects(createCliLanguageModel('claude-cli', 'fixture/test-model').doGenerate(opts), /CLIProxyAPI client key is not configured/);
  process.env.MODEL_STUDIO_CLIPROXY_API_KEY = key;
  process.env.MODEL_STUDIO_CLIPROXY_BASE_URL = 'http://example.invalid/v1';
  await assert.rejects(createCliLanguageModel('claude-cli', 'fixture/test-model').doGenerate(opts), /must use HTTPS/);
  process.env.MODEL_STUDIO_CLIPROXY_BASE_URL = base;

  try {
    fs.mkdirSync(path.join(configDir, 'secrets'), { mode: 0o700 });
    fs.writeFileSync(path.join(configDir, 'secrets', 'model-studio-cliproxyapi-key'), key, { mode: 0o600 });
    process.env.OPENCODE_CONFIG_DIR = configDir;
    delete process.env.MODEL_STUDIO_CLIPROXY_API_KEY;
    const result = await createCliLanguageModel('claude-cli', 'fixture/test-model').doGenerate(opts);
    assert.equal(result.content.at(-1).text, 'OK', 'a user config secret file can provide the client key');
  } finally {
    if (previousConfigDir === undefined) delete process.env.OPENCODE_CONFIG_DIR; else process.env.OPENCODE_CONFIG_DIR = previousConfigDir;
    process.env.MODEL_STUDIO_CLIPROXY_API_KEY = key;
    fs.rmSync(configDir, { recursive: true, force: true });
  }
});

test('abort, stream cancellation, and timeout terminate the subprocess', posix, async t => {
  await installFixtures(t);
  for (const abort of [false, true]) {
    const signal = new AbortController();
    const { stream } = await cliModel('codex-cli', 'fixture/hang').doStream({ ...opts, abortSignal: signal.signal });
    const reader = stream.getReader();
    let pid;
    while (!pid) {
      const { done, value } = await reader.read();
      assert.equal(done, false);
      if (value.type === 'text-delta') pid = Number(value.delta);
    }
    const exit = new Promise((resolve, reject) => {
      const until = Date.now() + 2_000;
      function check() {
        try { process.kill(pid, 0); } catch (e) { if (e.code === 'ESRCH') { resolve(); return; } reject(e); return; }
        if (Date.now() >= until) reject(new Error('CLI was left running'));
        else setTimeout(check, 20);
      }
      check();
    });
    if (abort) {
      signal.abort(new Error('private abort reason'));
      await assert.rejects(reader.read(), { name: 'AbortError', message: 'CLI request aborted.' });
    } else await reader.cancel();
    await exit;
  }
  await assert.rejects(cliModel('codex-cli', 'fixture/hang', 50).doGenerate(opts), /timed out/);
  await assert.rejects(cliModel('codex-cli', '--dangerously-bypass-approvals-and-sandbox').doGenerate(opts), /model ID/);
});

test('select, persist and restore a model-specific CLI endpoint through server RPC and SDK hooks', posix, async t => {
  await installFixtures(t);
  const data = new Map();
  const provider = { id: 'fixture', package: RESPONSES_PACKAGE, settings: { baseURL: 'https://fixture.provider.invalid/v1', apiKey: 'fixture-credential' } };
  const originals = [
    { providerID: provider.id, id: 'model', modelID: 'test-model', type: 'chat' },
    { providerID: provider.id, id: 'image', type: 'image' },
  ];
  let models = structuredClone(originals), sdk, transform, rpc;
  const reload = async () => {
    models = structuredClone(originals);
    transform({ list: () => models, update: (_provider, id, update) => update(models.find(m => m.id === id)),
      provider: { get: () => ({ provider }), list: () => [] } });
  };
  const ctx = {
    storage: { get: async key => structuredClone(data.get(key)), set: async (key, value) => data.set(key, structuredClone(value)) },
    model: { list: async () => ({ data: models }), reload, transform: async fn => { transform = fn; } },
    provider: { list: async () => ({ data: [provider] }) },
    aisdk: { hook: async (hook, fn) => { assert.equal(hook, 'sdk'); sdk = fn; } },
    rpc: { register: async (_contract, handlers) => { rpc = handlers; } },
  };
  let dispose = await plugin.setup(ctx);
  t.after(() => dispose());
  await reload();
  const baseline = structuredClone(models[0]);
  const input = { providerID: provider.id, modelID: 'model' };
  assert.equal((await rpc.modelEndpointSet({ ...input, modelID: 'image', mode: 'codex-cli' })).ok, false);
  assert.equal((await rpc.modelEndpointSet({ ...input, mode: 'codex-cli' })).ok, true);
  assert.equal(models[0].package, CODEX_CLI_PACKAGE);
  assert.equal(models[1].package, undefined);
  const untouched = { model: models[1], package: CHAT_PACKAGE, sdk: 'original' };
  sdk(untouched);
  assert.equal(untouched.sdk, 'original');
  const event = { model: models[0], package: CODEX_CLI_PACKAGE, options: { baseURL: 'https://fixture.provider.invalid/v1', apiKey: 'fixture-credential' } };
  sdk(event);
  assert.equal(event.sdk.languageModel().modelId, 'test-model');
  assert.equal(event.sdk.languageModel('second-model').modelId, 'second-model', 'direct calls keep the upstream model ID');
  assert.equal((await event.sdk.languageModel().doGenerate(opts)).content.at(-1).text, 'OK');
  provider.package = CHAT_PACKAGE;
  const chatRoute = await rpc.endpointResolve(input);
  assert.equal(chatRoute.supportsCodexCli, true);
  assert.equal(chatRoute.codexResponsesAdvertised, false);
  assert.equal((await rpc.modelEndpointSet({ ...input, mode: 'codex-cli' })).ok, true, 'Codex may send native Responses traffic through an OpenAI-compatible provider even when its automatic default is Chat Completions');
  assert.equal(models[0].package, CODEX_CLI_PACKAGE);
  assert.equal((await rpc.modelEndpointSet({ ...input, mode: 'codex-acp' })).ok, true, 'ACP uses the same native Responses route');
  assert.equal(models[0].package, 'aisdk:@hermes-model-studio/codex-acp');
  provider.package = RESPONSES_PACKAGE;
  assert.equal((await rpc.endpointResolve(input)).codexResponsesAdvertised, true);
  assert.equal((await rpc.modelEndpointSet({ ...input, mode: 'codex-acp' })).ok, true);
  assert.equal(models[0].package, 'aisdk:@hermes-model-studio/codex-acp');
  const acp = { model: models[0], package: models[0].package };
  sdk(acp);
  assert.equal(acp.sdk.languageModel().modelId, 'test-model', 'direct route preserves the actual upstream id');
  provider.package = '@ai-sdk/anthropic';
  await reload();
  assert.equal(models[0].enabled, false, 'non-OpenAI providers stay unsupported and preferences fail closed');
  provider.package = RESPONSES_PACKAGE;
  assert.equal((await rpc.modelEndpointSet({ ...input, mode: 'claude-cli' })).ok, true);
  await dispose();
  dispose = await plugin.setup(ctx);
  await reload();
  assert.equal(models[0].package, CLAUDE_CLI_PACKAGE);
  const resolved = await rpc.endpointResolve(input);
  assert.equal(resolved.effective, 'claude-cli');
  assert.equal(resolved.editable, true);
  assert.equal(resolved.cli['claude-cli'].status, 'ready');
  await dispose();
  dispose = await plugin.setup({ ...ctx, aisdk: undefined });
  await reload();
  assert.equal(models[0].enabled, false, 'an unsupported host must not silently use HTTP');
  assert.equal((await rpc.modelEndpointSet({ ...input, mode: 'codex-cli' })).ok, false);
  assert.equal((await rpc.modelEndpointSet({ ...input, mode: 'auto' })).ok, true);
  assert.deepEqual(models[0], baseline);
});
