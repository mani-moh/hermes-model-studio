import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import plugin from '../plugins/local-model-info/index.js';
import { createCliLanguageModel, createCliStatusReader } from '../plugins/local-model-info/dist/server/cli-provider.js';
import { CHAT_PACKAGE, CODEX_CLI_PACKAGE, CLAUDE_CLI_PACKAGE } from '../plugins/local-model-info/dist/shared/endpoints.js';

const opts = { prompt: [{ role: 'system', content: 'fixture system' }, { role: 'user', content: [{ type: 'text', text: 'fixture user' }] }] };

function installFixtures(t) {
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
  assert.equal(process.env.ANTHROPIC_BASE_URL, undefined);
  assert.equal(require('node:path').basename(process.cwd()).startsWith('studio-cli-'), true);
  assert.equal(args.includes(claude ? '--strict-mcp-config' : '--ignore-user-config'), true);
  const model = args[args.indexOf('--model') + 1];
  let input = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', chunk => input += chunk);
  process.stdin.on('end', () => {
    const text = claude ? JSON.parse(input).message.content[0].text : input;
    assert.match(text, /\\[system\\]\\nfixture system[\\s\\S]*\\[user\\]\\nfixture user/);
    assert.equal(args.join(' ').includes('fixture user'), false);
    if (model === 'hang') {
      out({ type: 'item.completed', item: { type: 'agent_message', text: String(process.pid) } });
      setInterval(() => {}, 250);
    } else if (model === 'bad-model') {
      if (claude) out({ type: 'result', subtype: 'success', is_error: true, result: 'unauthorized fixture-credential' });
      else out({ type: 'turn.failed', error: { message: 'Not logged in. fixture-credential' } });
    } else if (model === 'incomplete') {
      out({ type: 'thread.started', thread_id: 'private-thread' });
    } else if (model === 'test-model' && claude) {
      out({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: 'summary' } } });
      const event = JSON.stringify({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'OK' } } });
      process.stdout.write(event.slice(0, 10));
      setImmediate(() => {
        process.stdout.write(event.slice(10) + '\\n');
        out({ type: 'assistant', message: { content: [{ type: 'text', text: 'OK' }] } });
        out({ type: 'result', subtype: 'success', result: 'OK', stop_reason: 'end_turn', usage: { input_tokens: 3, cache_read_input_tokens: 2, output_tokens: 2, output_tokens_details: { thinking_tokens: 1 } } });
      });
    } else if (model === 'test-model') {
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
  const previous = { PATH: process.env.PATH, ANTHROPIC_BASE_URL: process.env.ANTHROPIC_BASE_URL };
  process.env.PATH = `${dir}${path.delimiter}${previous.PATH ?? ''}`;
  process.env.ANTHROPIC_BASE_URL = 'https://unexpected.invalid';
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
    fs.rmSync(dir, { recursive: true, force: true });
  });
}

const posix = { skip: process.platform === 'win32' };
test('official CLI adapter shape: stdin, partial output, usage, and safe auth state', posix, async t => {
  installFixtures(t);
  const flags = await createCliStatusReader()();
  assert.deepEqual(flags, {
    'codex-cli': { available: true, authenticated: true, status: 'ready' },
    'claude-cli': { available: true, authenticated: false, status: 'unauthenticated' },
  });
  for (const mode of ['codex-cli', 'claude-cli']) {
    const model = createCliLanguageModel(mode, 'test-model');
    const result = await model.doGenerate({ ...opts, headers: { 'x-private': 'fixture-header' }, maxOutputTokens: 12 });
    assert.deepEqual(result.content, [{ type: 'reasoning', text: 'summary' }, { type: 'text', text: 'OK' }]);
    assert.equal(result.finishReason.unified, 'stop');
    assert.deepEqual(result.usage, { inputTokens: { total: 5, noCache: 3, cacheRead: 2, cacheWrite: undefined }, outputTokens: { total: 2, text: 1, reasoning: 1 } });
    assert.deepEqual(result.warnings, [{ type: 'unsupported', feature: 'maxOutputTokens' }]);
    await assert.rejects(createCliLanguageModel(mode, 'bad-model').doGenerate(opts), e => /authentication failed/.test(e.message) && !e.message.includes('fixture-credential'));
    await assert.rejects(createCliLanguageModel(mode, 'incomplete').doGenerate(opts), /did not complete/);
  }
});

test('abort, stream cancellation, and timeout terminate the subprocess', posix, async t => {
  installFixtures(t);
  for (const abort of [false, true]) {
    const signal = new AbortController();
    const { stream } = await createCliLanguageModel('codex-cli', 'hang').doStream({ ...opts, abortSignal: signal.signal });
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
  await assert.rejects(createCliLanguageModel('codex-cli', 'hang', undefined, 50).doGenerate(opts), /timed out/);
  await assert.rejects(createCliLanguageModel('codex-cli', '--dangerously-bypass-approvals-and-sandbox').doGenerate(opts), /model ID/);
});

test('select, persist and restore a model-specific CLI endpoint through server RPC and SDK hooks', posix, async t => {
  installFixtures(t);
  const data = new Map();
  const provider = { id: 'fixture', package: CHAT_PACKAGE };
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
  const event = { model: models[0], package: CODEX_CLI_PACKAGE, options: { apiKey: 'fixture-credential' } };
  sdk(event);
  assert.equal(event.sdk.languageModel().modelId, 'test-model');
  assert.equal(event.sdk.languageModel('second-model').modelId, 'second-model', 'reused SDK instances must route the requested model');
  assert.equal((await event.sdk.languageModel().doGenerate(opts)).content.at(-1).text, 'OK');
  assert.equal((await rpc.modelEndpointSet({ ...input, mode: 'claude-cli' })).ok, true);
  await dispose();
  dispose = await plugin.setup(ctx);
  await reload();
  assert.equal(models[0].package, CLAUDE_CLI_PACKAGE);
  const resolved = await rpc.endpointResolve(input);
  assert.equal(resolved.effective, 'claude-cli');
  assert.equal(resolved.editable, true);
  assert.equal(resolved.cli['claude-cli'].status, 'unauthenticated');
  await dispose();
  dispose = await plugin.setup({ ...ctx, aisdk: undefined });
  await reload();
  assert.equal(models[0].enabled, false, 'an unsupported host must not silently use HTTP');
  assert.equal((await rpc.modelEndpointSet({ ...input, mode: 'codex-cli' })).ok, false);
  assert.equal((await rpc.modelEndpointSet({ ...input, mode: 'auto' })).ok, true);
  assert.deepEqual(models[0], baseline);
});
