import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const file = new URL('../plugins/local-model-info/dist/hermes/core.js', import.meta.url);
const core = existsSync(file) ? await import(file) : {};
const ref = JSON.stringify(['example', 'gpt-test']);
async function run(job) {
  assert.equal(typeof core.runStudioCore, 'function', 'native Hermes core must be built');
  return core.runStudioCore(job);
}

test('Hermes core persists settings while preserving unrelated state and rejects invalid RPC input', async () => {
  let result = await run({ method: 'settingsUpdate', input: { aaUsePro: true, displayStyle: 'name' }, state: { unrelated: { keep: true }, 'studio:settings:v1': { autoVerifyFree: true } } });
  assert.equal(result.result.displayStyle, 'name');
  assert.deepEqual(result.state.unrelated, { keep: true });
  result = await run({ method: 'settingsGet', input: {}, state: result.state });
  assert.equal('autoVerifyFree' in result.result, false);
  for (const job of [
    { method: 'settingsUpdate', input: { autoVerifyFree: true } },
    { method: 'settingsUpdate', input: { apiKey: 'must-not-be-accepted' } },
    { method: 'verificationClear', input: { ref: 1 } },
    { method: 'not-a-method', input: {} },
  ]) await assert.rejects(() => run(job), error => error.code === 'invalid_input');
});

test('Hermes does not save OpenCode CLI endpoint preferences', async () => {
  for (const mode of ['codex-cli', 'claude-cli']) {
    const { result, state } = await run({ method: 'modelEndpointSet', input: { providerID: 'example', modelID: 'gpt-test', mode } });
    assert.equal(result.ok, false);
    assert.match(result.message, /OpenCode hosts only/);
    assert.deepEqual(state, {});
  }
});

test('Hermes endpoint choices use explicit metadata, restore configured defaults and issue zero requests', async (t) => {
  const oldFetch = globalThis.fetch;
  globalThis.fetch = () => { throw new Error('endpoint changes cannot call the network'); };
  t.after(() => { globalThis.fetch = oldFetch; });
  let state = {};
  const resolve = async (input) => (await run({ method: 'endpointResolve', input: { providerID: 'example', modelID: 'gpt-test', providerProtocol: 'chat-completions', ...input }, state })).result;
  assert.equal((await resolve({ metadata: { supported_endpoints: ['/v1/responses'] } })).effective, 'responses');
  assert.equal((await resolve({ metadata: { supported_endpoints: ['/v1/messages'] }, supportsAnthropic: true })).effective, 'anthropic-messages');
  assert.equal((await resolve({ metadata: { supported_endpoints: ['/v1/messages', '/v1/responses'] }, supportsAnthropic: true })).effective, 'chat-completions');
  assert.equal((await resolve({ providerProtocol: 'anthropic-messages', supportsAnthropic: true })).effective, 'anthropic-messages');
  assert.equal((await resolve({ providerProtocol: 'anthropic-messages', providerExplicit: true, metadata: { api_type: 'responses' }, supportsAnthropic: true })).effective, 'anthropic-messages');
  assert.equal((await resolve({ metadata: { id: 'gpt-responses-only' } })).effective, 'chat-completions');
  assert.equal((await resolve({ configuredProtocol: 'chat-completions', metadata: { api_type: 'responses' } })).effective, 'chat-completions');
  ({ state } = await run({ method: 'modelEndpointSet', input: { providerID: 'example', modelID: 'gpt-test', mode: 'responses' }, state }));
  assert.equal((await resolve({})).effective, 'responses');
  ({ state } = await run({ method: 'modelEndpointSet', input: { providerID: 'example', modelID: 'gpt-test', mode: 'anthropic-messages' }, state }));
  assert.equal((await resolve({ supportsAnthropic: true })).effective, 'anthropic-messages');
  ({ state } = await run({ method: 'modelEndpointSet', input: { providerID: 'example', modelID: 'gpt-test', mode: 'provider-default' }, state }));
  assert.equal((await resolve({ configuredProtocol: 'responses', metadata: { api_type: 'responses' } })).effective, 'chat-completions');
  ({ state } = await run({ method: 'modelEndpointSet', input: { providerID: 'example', modelID: 'gpt-test', mode: 'auto' }, state }));
  assert.equal((await resolve({ configuredProtocol: 'responses' })).source, 'configured');
  const native = await run({ method: 'modelEndpointSet', input: { providerID: 'custom:example', modelID: 'gpt-test', mode: 'responses' } });
  assert.equal(native.state['studio:model-endpoints:v1']['["custom:example","gpt-test"]'], 'responses');
});

test('Hermes catalog keeps native ids, costs and variants and redacts credentials from remote metadata', async () => {
  const { result } = await run({ method: 'catalog', input: { catalogOnly: true }, secrets: ['private-header-value'],
    models: [{ id: 'gpt-test', providerID: 'example', name: 'Example', variants: [{ id: 'custom' }],
      limit: { context: 64000 }, metadata: { id: 'gpt-test', supported_endpoint_types: ['openai-response'], pricing: { prompt: '0.000002', completion: '0.000006' }, description: 'private-header-value' } }],
    providers: [{ id: 'example', name: 'Example host', protocol: 'chat-completions', baseURL: 'https://fixture.invalid/v1' }] });
  assert.equal(result.models[0].id, 'gpt-test');
  assert.equal(result.models[0].price.input, 2);
  assert.deepEqual(result.models[0].variants, ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'custom']);
  // Endpoint info is resolved lazily (endpointResolve above), not shipped per row.
  assert.equal(result.models[0].endpoint, undefined);
  assert.equal('catalogPrices' in result.models[0], false);
  assert.equal(result.models[0].selectionKey.length, 64);
  assert.equal(result.models[0].limit.context, 64000);
  assert.equal(JSON.stringify(result).includes('private-header-value'), false);
});

test('OpenCode history remains available without marking the untested Hermes route verified', async () => {
  const incoming = { ref, providerID: 'example', modelID: 'gpt-test', label: 'GPT Test', probability: 0.98, decision: 'match', mismatch: 'match', checkedAt: 100, history: [{ checkedAt: 99, label: 'GPT Test', probability: 0.95, mismatch: 'match', decision: 'match' }] };
  const { state } = await run({ method: 'verificationImport', input: { records: { [ref]: incoming } } });
  const { result } = await run({ method: 'verificationList', input: {}, state });
  assert.equal(result.records[ref], undefined, 'imported evidence must not badge the native route');
  const archived = Object.values(result.records)[0];
  assert.equal(archived.label, incoming.label);
  assert.equal(archived.history[0].checkedAt, 99);
  assert.equal(archived.provenance.host, 'opencode');
  const saved = await run({ method: 'verificationSave', input: { ref, entry: { ...incoming, checkedAt: 200, provenance: { host: 'hermes', route: 'profile-a:example', endpoint: 'responses' } } }, state });
  const restored = await run({ method: 'verificationList', input: {}, state: saved.state });
  assert.equal(restored.result.records[ref].provenance.route, 'profile-a:example');
  assert.equal(restored.result.records[ref].history[0].provenance.host, 'hermes');
  assert.equal(Object.keys(restored.result.records).length, 2);
});

test('Hermes core uses the shared style bank and rejects malformed enrollment vectors', async () => {
  const bank = await run({ method: 'styleBankList', input: {} });
  assert.ok(bank.result.templates.length > 0);
  const dimension = bank.result.templates[0].vector.length;
  const enrolled = await run({ method: 'styleBankEnroll', input: { id: 'fixture-model', providerSource: 'example', vector: Array(dimension).fill(0.5) } });
  assert.equal(enrolled.result.template.id, 'fixture-model');
  assert.equal((await run({ method: 'styleBankList', input: {}, state: enrolled.state })).result.templates.some(t => t.id === 'fixture-model'), true);
  await assert.rejects(() => run({ method: 'styleBankEnroll', input: { id: 'fixture-model', providerSource: 'example', vector: [1] } }));
});

test('discovery preserves custom auth headers without disclosing them to the public metadata service', async (t) => {
  const oldFetch = globalThis.fetch;
  const requests = [];
  globalThis.fetch = async (url, init) => {
    requests.push({ url: String(url), init });
    if (String(url) === 'https://fixture.invalid/v1/models') {
      assert.equal(init.headers['X-Provider-Auth'], 'private-header-value');
      return Response.json({ data: [{ id: 'gpt-test', api_type: 'responses' }] });
    }
    assert.equal(String(url), 'https://models.dev/api.json');
    assert.equal(JSON.stringify(init).includes('private-header-value'), false);
    return Response.json({});
  };
  t.after(() => { globalThis.fetch = oldFetch; });
  const { result } = await run({ method: 'discover', input: { baseURL: 'https://fixture.invalid/v1', headers: { 'X-Provider-Auth': 'private-header-value' } }, secrets: ['private-header-value'] });
  assert.equal(result.nativeModels[0].endpoint, 'responses');
  assert.equal(result.rawById['gpt-test'].api_type, 'responses');
  assert.equal(requests.filter(r => r.url.endsWith('/models')).length, 1);
  assert.equal(JSON.stringify(result).includes('private-header-value'), false);
});

test('large discovery round-trips every native model as an object and keeps secret fields redacted', async (t) => {
  const oldFetch = globalThis.fetch;
  const secret = 'fixture-discovery-secret-abcdef';
  const models = Array.from({ length: 316 }, (_, i) => ({
    id: `model-${i}`,
    api_type: 'responses',
    api_key: secret,
    description: `provider-secret=${secret} ${'x'.repeat(9000)}`,
    supported_parameters: ['tools', 'temperature'],
    pricing: { prompt: '0.000002', completion: '0.000004' },
  }));
  globalThis.fetch = async (url) => {
    if (String(url) === 'https://fixture.invalid/v1/models') return Response.json({ data: models });
    assert.equal(String(url), 'https://models.dev/api.json');
    return Response.json({});
  };
  t.after(() => { globalThis.fetch = oldFetch; });
  const { result } = await run({ method: 'discover', input: { baseURL: 'https://fixture.invalid/v1' }, secrets: [secret] });
  assert.equal(result.nativeModels.length, 316);
  assert.ok(result.nativeModels.every(model => model && typeof model === 'object' && !Array.isArray(model) && typeof model.id === 'string' && model.id.length > 0));
  assert.equal(new Set(result.nativeModels.map(model => model.id)).size, 316);
  assert.equal(result.rawById['model-0'].api_type, 'responses');
  assert.equal(result.rawById['model-315'].api_type, 'responses');
  assert.equal(Object.keys(result.rawById).length, 316);
  assert.equal(JSON.stringify(result).includes(secret), false);
  assert.equal('api_key' in result.rawById['model-0'], false);
  assert.ok(result.rawById['model-0'].description.length <= 4096);
  assert.equal(JSON.stringify(result).includes('[Additional metadata omitted]'), false);
});

test('Hermes core pins one AA match per provider/model, survives fresh reads, clears and rejects malformed updates', async () => {
  const refA = JSON.stringify(['prov-a', 'shared-x']);
  const refB = JSON.stringify(['prov-b', 'shared-x']);
  let state = { unrelated: { keep: true } };
  let result = await run({ method: 'settingsUpdate', input: { aaMatch: { providerID: 'prov-a', modelID: 'shared-x', id: 'aa-two' } }, state });
  state = result.state;
  assert.equal(result.result.aaMatches[refA], 'aa-two');
  // A fresh core invocation reading the returned state sees the same pin.
  result = await run({ method: 'settingsGet', input: {}, state });
  assert.equal(result.result.aaMatches[refA], 'aa-two');
  // The same model ID under another provider is independent.
  result = await run({ method: 'settingsUpdate', input: { aaMatch: { providerID: 'prov-b', modelID: 'shared-x', id: 'aa-one' } }, state });
  state = result.state;
  assert.equal(result.result.aaMatches[refA], 'aa-two');
  assert.equal(result.result.aaMatches[refB], 'aa-one');
  // Malformed updates are rejected and leave saved pins untouched.
  for (const input of [
    { aaMatch: { providerID: 'prov-a', modelID: 'shared-x', id: 'bad\nid' } },
    { aaMatch: { providerID: 'prov-a', modelID: 'shared-x', id: 'x'.repeat(513) } },
    { aaMatch: { providerID: 'p'.repeat(129), modelID: 'shared-x', id: 'aa-one' } },
    { aaMatch: { providerID: '', modelID: 'shared-x', id: 'aa-one' } },
    { aaMatch: { providerID: 'prov-a', modelID: 'shared-x' } },
    { aaMatch: { providerID: 'prov-a', modelID: 'shared-x', id: 'aa-one', extra: true } },
    { aaMatches: { [refA]: 'aa-replaced' } },
    { aaMatch: { providerID: 'prov-a', modelID: 'shared-x\u007f', id: 'aa-one' } },
    { aaMatch: { providerID: 'prov-a', modelID: 'shared-x', id: '   ' } },
    { aaMatch: { providerID: 'p', modelID: '"'.repeat(1024), id: 'aa-one' } },
  ]) await assert.rejects(() => run({ method: 'settingsUpdate', input, state }), error => error.code === 'invalid_input', JSON.stringify(input).slice(0, 80));
  result = await run({ method: 'settingsGet', input: {}, state });
  assert.equal(result.result.aaMatches[refA], 'aa-two');
  assert.equal(result.result.aaMatches[refB], 'aa-one');
  // Empty id returns that one model to automatic matching; the other pin survives.
  result = await run({ method: 'settingsUpdate', input: { aaMatch: { providerID: 'prov-a', modelID: 'shared-x', id: '' } }, state });
  state = result.state;
  assert.equal(result.result.aaMatches[refA], undefined);
  assert.equal(result.result.aaMatches[refB], 'aa-one');
  assert.deepEqual(state.unrelated, { keep: true });
});

test('Hermes core sanitizes stored AA matches and caps their count', async () => {
  const good = Object.fromEntries(Array.from({ length: 2005 }, (_, i) => [JSON.stringify([`p-${i}`, `m-${i}`]), `aa-${i}`]));
  good['not-a-ref'] = 'aa-x';
  good[JSON.stringify(['p', ''])] = 'aa-x';
  good[JSON.stringify(['p', 'm'])] = 'bad\nid';
  good[JSON.stringify(['', 'm'])] = 'aa-x';
  const { result } = await run({ method: 'settingsGet', input: {}, state: { 'studio:settings:v1': { aaMatches: good } } });
  assert.ok(Object.keys(result.aaMatches).length <= 2000);
  assert.equal(result.aaMatches['not-a-ref'], undefined);
  assert.equal(result.aaMatches[JSON.stringify(['p', 'm'])], undefined);
});

test('standalone core runs without installed dependencies and never echoes malformed private input', () => {
  const helper = fileURLToPath(new URL('../plugins/hermes-model-studio/dist/core.mjs', import.meta.url));
  const output = JSON.parse(execFileSync(process.execPath, [helper], { input: JSON.stringify({ method: 'settingsGet', input: {} }), encoding: 'utf8' }));
  assert.equal('autoVerifyFree' in output.result, false);
  try {
    execFileSync(process.execPath, [helper], { input: '{"private":"provider-secret","method":"unknown","input":{}}', encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] });
    assert.fail('invalid method must fail');
  } catch (error) {
    assert.equal(error.status, 1);
    assert.equal(JSON.parse(error.stdout).error.code, 'invalid_input');
    assert.equal(String(error.stdout).includes('provider-secret'), false);
    assert.equal(String(error.stderr).includes('provider-secret'), false);
  }
});
