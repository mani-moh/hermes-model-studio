import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as discovery from '../plugins/local-model-info/dist/server/discovery.js';
import { StudioStore, parseOptions } from '../plugins/local-model-info/dist/server/storage.js';
import { createProviderService } from '../plugins/local-model-info/dist/server/provider-service.js';

const CHAT = '@opencode/ai/providers/openai-compatible';
const RESPONSES = `${CHAT}/responses`;
const ref = (id) => JSON.stringify(['example', id]);
test('passive OpenCode catalog uses exact provider registry identity without inheriting price or another provider’s alias', async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-registry-'));
  const previous = process.env.XDG_CACHE_HOME;
  process.env.XDG_CACHE_HOME = tmp;
  t.after(() => {
    if (previous === undefined) delete process.env.XDG_CACHE_HOME;
    else process.env.XDG_CACHE_HOME = previous;
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  const id = 'openai/gpt-6.3-astra-fast';
  const cache = path.join(tmp, 'opencode-model-studio');
  fs.mkdirSync(cache);
  fs.writeFileSync(path.join(cache, 'models-dev.json'), JSON.stringify({ timestamp: Date.now(), data: {
    kilo: { models: { [id]: { id, canonical_model_id: 'openai/gpt-6.3-astra', pricing: { prompt: '3' } } } },
  } }));
  const models = ['kilo', 'another'].map(providerID => ({ id, providerID, cost: [{ input: 5, output: 9 }] }));
  const options = parseOptions({});
  const service = createProviderService({
    model: { list: async () => ({ data: models }) },
    provider: { list: async () => ({ data: models.map(m => ({ id: m.providerID })) }) },
  }, options, new StudioStore(storage(), options), () => {});
  t.after(() => service.dispose());
  const { models: [kilo, other] } = await service.getCatalog({ catalogOnly: true });
  assert.equal(kilo.metadata?.canonical_model_id, 'openai/gpt-6.3-astra');
  assert.equal(other.metadata?.canonical_model_id, undefined);
  assert.equal(kilo.price.input, 5);
});
function storage() {
  const values = new Map();
  return { async get(key) { return structuredClone(values.get(key)); }, async set(key, value) { values.set(key, structuredClone(value)); } };
}

test('public client title keeps OpenCode selectable while private headers stay redacted', async t => {
  const options = parseOptions({});
  const service = createProviderService({
    model: { list: async () => ({ data: [
      { id: 'big-pickle', providerID: 'opencode', name: 'fixture-private-header' },
      { id: 'example', providerID: 'other', headers: { 'X-Title': 'opencode', 'X-Custom': 'fixture-private-header' } },
    ] }) },
    provider: { list: async () => ({ data: [
      { id: 'opencode' }, { id: 'other', headers: { 'x-title': 'opencode' } },
    ] }) },
  }, options, new StudioStore(storage(), options), () => {});
  t.after(() => service.dispose());
  const catalog = await service.getCatalog({ catalogOnly: true });
  assert.equal(catalog.models[0].providerID, 'opencode');
  assert.equal(catalog.providers[0].id, 'opencode');
  assert.ok(!JSON.stringify(catalog).includes('fixture-private-header'));
});

test('endpoint discovery requires explicit unambiguous metadata, never model names or URLs', () => {
  assert.equal(typeof discovery.detectEndpoint, 'function');
  for (const [metadata, expected] of [
    [{ supported_endpoints: ['/v1/responses'] }, 'responses'],
    [{ supported_endpoint_types: ['responses'] }, 'responses'],
    [{ supported_endpoint_types: ['openai'] }, 'chat-completions'],
    [{ supported_endpoints: ['/v1/messages'] }, 'anthropic-messages'],
    [{ supported_endpoint_types: ['anthropic-messages'] }, 'anthropic-messages'],
    [{ supported_endpoint_types: ['anthropic'] }, undefined],
    [{ supported_endpoint_types: ['openai', 'openai-response'] }, undefined],
    [{ supported_endpoint_types: ['openai-response', 'anthropic'] }, undefined],
    [{ supported_endpoints: ['/v1/responses', '/v1/messages'] }, undefined],
    [{ api_type: 'chat_completions' }, 'chat-completions'],
    [{ endpoint: '/v1/chat/completions' }, 'chat-completions'],
    [{ supported_endpoints: ['/v1/responses', '/v1/chat/completions'] }, undefined],
    [{ api_type: 'responses', endpoint: '/v1/chat/completions' }, undefined],
    [{ id: 'gpt-responses-only', name: 'Responses Model' }, undefined],
    [{ endpoint: 'https://untrusted.example/responses' }, undefined],
    [{ supported_endpoints: { responses: true } }, undefined],
    [{ supported_endpoints: ['https://untrusted.example/responses'] }, undefined],
    [{ api_type: '@untrusted/package' }, undefined],
    [null, undefined],
  ]) assert.equal(discovery.detectEndpoint(metadata), expected, JSON.stringify(metadata));
});

test('endpoint preferences survive restart, serialize concurrent edits and reject failed persistence', async () => {
  const backend = storage();
  const store = new StudioStore(backend, parseOptions({}));
  assert.equal(typeof store.setModelEndpoint, 'function');
  await Promise.all([store.setModelEndpoint(ref('first'), 'responses'), store.setModelEndpoint(ref('second'), 'chat-completions')]);
  const restored = new StudioStore(backend, parseOptions({}));
  assert.deepEqual(await restored.getModelEndpoints(), { [ref('first')]: 'responses', [ref('second')]: 'chat-completions' });
  await restored.setModelEndpoint(ref('first'), 'auto');
  assert.equal((await restored.getModelEndpoints())[ref('first')], undefined);
  const failing = new StudioStore({ async get() {}, async set() { throw new Error('disk unavailable'); } }, parseOptions({}));
  await assert.rejects(() => failing.setModelEndpoint(ref('first'), 'responses'), /disk unavailable/);
  assert.deepEqual(await failing.getModelEndpoints(), {});
});

test('normal discovery carries endpoint evidence without adding any probe requests or forwarding provider keys to the catalog', async (t) => {
  const previousFetch = globalThis.fetch;
  const previousCache = process.env.XDG_CACHE_HOME;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-endpoint-discovery-'));
  process.env.XDG_CACHE_HOME = tmp;
  const requests = [];
  t.after(() => {
    globalThis.fetch = previousFetch;
    if (previousCache === undefined) delete process.env.XDG_CACHE_HOME;
    else process.env.XDG_CACHE_HOME = previousCache;
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  globalThis.fetch = async (url, init) => {
    requests.push({ url: String(url), init });
    assert.equal(init.method ?? 'GET', 'GET', 'discovery must never generate content');
    if (String(url) === 'https://fixture.invalid/v1/models') return Response.json({ data: [
      { id: 'first', supported_endpoints: ['/v1/responses'] },
      { id: 'second', supported_endpoint_types: ['openai', 'openai-response'] },
    ] });
    assert.equal(String(url), 'https://models.dev/api.json');
    assert.equal(JSON.stringify(init).includes('provider-secret'), false);
    return Response.json({});
  };
  const output = await discovery.discoverAndEnrich('https://fixture.invalid/v1', { apiKey: 'provider-secret' });
  assert.deepEqual(output.nativeModels.map(model => [model.id, model.endpoint]), [['first', 'responses'], ['second', undefined]]);
  assert.equal(requests.length, 2, 'only existing model discovery and metadata catalog requests');
});

test('discovery keeps saved local selections while sending the original upstream model ID', async t => {
  const previous = globalThis.fetch;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-wire-id-'));
  const cache = process.env.XDG_CACHE_HOME;
  process.env.XDG_CACHE_HOME = tmp;
  discovery.clearModelsDevCache();
  t.after(() => {
    globalThis.fetch = previous;
    discovery.clearModelsDevCache();
    if (cache === undefined) delete process.env.XDG_CACHE_HOME;
    else process.env.XDG_CACHE_HOME = cache;
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  const ids = ['vendor/model[1m]:free', '~vendor/latest', 'flash-官方', 'vendor/id@eu', 'plain'];
  globalThis.fetch = async url => Response.json(String(url).endsWith('/models')
    ? { data: [...ids, 'secret-token[1m]'].map(id => ({ id })) } : {});
  const result = await discovery.discoverAndEnrich('https://fixture.invalid/v1', { apiKey: 'secret-token' });
  assert.deepEqual(result.nativeModels.map(m => m.id), ['vendor/model_1m_:free', '_vendor/latest', 'flash-__', 'vendor/id_eu', 'plain']);
  const wire = JSON.parse(JSON.stringify(result.nativeModels)).map(model => {
    const draft = {};
    discovery.applyNativeModel(draft, model);
    return draft.modelID;
  });
  assert.deepEqual(wire, ids);
});

test('OpenCode classifies media-only discovery without hiding multimodal chat', () => {
  for (const [output, type] of [[['image'], 'image'], [['video'], 'video'], [['audio'], 'speech'], [['text', 'image'], undefined]]) {
    const draft = {};
    discovery.applyNativeModel(draft, {
      id: 'model', name: 'Model', capabilities: { tools: false, input: ['text'], output },
      limit: { context: 8192, output: 1024 }, cost: [], released: 0, status: 'active',
    });
    assert.equal(draft.type, type);
  }
});

test('free-route discovery inherits only missing limits and respects route restrictions', async (t) => {
  const previousFetch = globalThis.fetch;
  const previousCache = process.env.XDG_CACHE_HOME;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-free-route-discovery-'));
  process.env.XDG_CACHE_HOME = tmp;
  discovery.clearModelsDevCache();
  t.after(() => {
    discovery.clearModelsDevCache();
    globalThis.fetch = previousFetch;
    if (previousCache === undefined) delete process.env.XDG_CACHE_HOME;
    else process.env.XDG_CACHE_HOME = previousCache;
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  for (const scenario of [
    { name: 'missing exact route', id: 'gpt-6.3-astra:free', want: { context: 1050000, input: 922000, output: 128000 } },
    { name: 'namespaced route', id: 'vendor/gpt-6.3-astra:free', want: { context: 1050000, input: 922000, output: 128000 } },
    { name: 'exact route wins', id: 'gpt-6.3-astra:free', exact: { context: 64000, input: 56000, output: 8000 }, want: { context: 64000, input: 56000, output: 8000 } },
    { name: 'remote limits win', id: 'gpt-6.3-astra:free', remote: { context_length: 32000, max_output_tokens: 4000 }, exact: { context: 64000, input: 28000, output: 8000 }, want: { context: 32000, input: 28000, output: 4000 } },
    { name: 'independent base maxima', id: 'gpt-6.3-astra:free', baseLimit: { context: 131072, input: 131072, output: 32768 }, want: { context: 131072, input: 131072, output: 32768 } },
    { name: 'remote context bounds inherited limits', id: 'gpt-6.3-astra:free', remote: { context_window: 64000 }, want: { context: 64000, input: 64000, output: 64000 } },
    { name: 'exact context bounds inherited limits', id: 'gpt-6.3-astra:free', exact: { context: 64000, output: 8000 }, want: { context: 64000, input: 64000, output: 8000 } },
    { name: 'exact input leaves independent inherited output', id: 'gpt-6.3-astra:free', exact: { context: 64000, input: 60000 }, want: { context: 64000, input: 60000, output: 64000 } },
    { name: 'exact input equal to context retains output maximum', id: 'gpt-6.3-astra:free', exact: { context: 64000, input: 64000 }, want: { context: 64000, input: 64000, output: 64000 } },
    { name: 'exact input equal to context retains default output', id: 'gpt-6.3-astra:free', exact: { context: 64000, input: 64000 }, baseLimit: { context: 1050000, input: 922000 }, want: { context: 64000, input: 64000, output: 4096 } },
    { name: 'remote output leaves independent inherited input', id: 'gpt-6.3-astra:free', remote: { max_completion_tokens: 200000 }, want: { context: 1050000, input: 922000, output: 200000 } },
    { name: 'unknown suffix keeps defaults', id: 'gpt-6.3-astra:preview', want: { context: 128000, output: 4096 } },
    { name: 'nonterminal free keeps defaults', id: 'gpt-6.3-astra:free:preview', want: { context: 128000, output: 4096 } },
  ]) await t.test(scenario.name, async () => {
    discovery.clearModelsDevCache();
    const item = { id: scenario.id, name: 'Route name', api_type: 'responses', pricing: { prompt: '0', completion: '0' }, ...scenario.remote };
    const requests = [];
    globalThis.fetch = async (url) => {
      requests.push(String(url));
      if (String(url) === 'https://fixture.invalid/v1/models') return Response.json({ data: [item] });
      assert.equal(String(url), 'https://models.dev/api.json');
      return Response.json({ fixture: { models: {
        base: { id: 'gpt-6.3-astra', name: 'Paid base', family: 'paid-family', tool_call: true,
          modalities: { input: ['text', 'image'], output: ['text'] }, status: 'deprecated', release_date: '2026-01-01',
          cost: { input: 5, output: 20 }, limit: scenario.baseLimit ?? { context: 1050000, input: 922000, output: 128000 } },
        ...(scenario.exact ? { route: { id: scenario.id, name: 'Exact route', cost: { input: 0, output: 0 }, limit: scenario.exact } } : {}),
      } } });
    };
    const result = await discovery.discoverAndEnrich('https://fixture.invalid/v1', { displayStyle: 'name' });
    const model = result.nativeModels[0];
    assert.deepEqual(model.limit, scenario.want);
    assert.equal(model.id, scenario.id);
    assert.equal(model.endpoint, 'responses');
    assert.equal(model.name, 'Route name');
    assert.equal(model.family, undefined);
    assert.deepEqual(model.capabilities, { tools: false, input: ['text'], output: ['text'] });
    assert.deepEqual(model.cost, [{ input: 0, output: 0, cache: { read: 0, write: 0 } }], "explicit provider zero prices override any paid base");
    assert.equal(model.status, 'active');
    assert.equal(model.released, 0);
    assert.deepEqual(result.rawById.get(scenario.id), item);
    assert.deepEqual(requests, ['https://fixture.invalid/v1/models', 'https://models.dev/api.json']);
  });
});

function hostHarness(options = {}) {
  const provider = { id: 'example', package: CHAT, settings: { baseURL: 'https://example.invalid/v1', apiKey: 'local-secret' } };
  const source = [
    { id: 'first', providerID: 'example', settings: { baseURL: provider.settings.baseURL, apiKey: 'local-secret' }, headers: { 'X-Custom': 'keep' }, body: { store: false }, variants: [{ id: 'high' }] },
    { id: 'second', providerID: 'example', package: RESPONSES, settings: { apiKey: 'local-secret' } },
  ];
  let models = structuredClone(source);
  let service;
  const providerRecord = { provider, models: new Map([['second', { package: RESPONSES }]]) };
  const host = {
    provider: { transform: async () => {}, async list() { return { data: [provider] }; } },
    model: {
      transform: async () => {},
      async list() { return { data: models }; },
      async reload() {
        models = structuredClone(source);
        service.transformModels({
          list: () => models,
          update: (_pid, id, update) => update(models.find(m => m.id === id)),
          provider: { list: () => [providerRecord], get: () => providerRecord },
        });
      },
    },
  };
  const store = new StudioStore(storage(), parseOptions({}));
  service = createProviderService(host, parseOptions(options), store);
  return { host, service, source, provider, models: () => models };
}

test('endpoint switching changes one model, restores configured/default protocols and makes no HTTP requests', async (t) => {
  const h = hostHarness();
  t.after(() => h.service.dispose());
  const originalFetch = globalThis.fetch;
  globalThis.fetch = () => { throw new Error('endpoint preference must make zero HTTP requests'); };
  t.after(() => { globalThis.fetch = originalFetch; });
  assert.equal(typeof h.service.setModelEndpoint, 'function');
  const original = structuredClone(h.models()[0]);
  assert.equal((await h.service.setModelEndpoint({ providerID: 'example', modelID: 'first', mode: 'responses' })).ok, true);
  assert.equal(h.models()[0].package, RESPONSES);
  const { package: _selectedPackage, ...remaining } = h.models()[0];
  assert.deepEqual({ ...remaining, variants: original.variants }, original);
  assert.equal(h.models()[1].package, RESPONSES);
  assert.equal((await h.service.setModelEndpoint({ providerID: 'example', modelID: 'first', mode: 'anthropic-messages' })).ok, false,
    'OpenCode must not claim support for Hermes-native Anthropic routing');
  const catalog = await h.service.getCatalog({ catalogOnly: true });
  // Catalog rows no longer ship endpoint info; it resolves lazily per model.
  assert.equal(catalog.models[0].endpoint, undefined);
  const resolved = await h.service.resolveModelEndpoint({ providerID: 'example', modelID: 'first' });
  assert.equal(resolved.mode, 'responses');
  assert.equal(resolved.effective, 'responses');
  assert.equal(JSON.stringify(catalog).includes('local-secret'), false);
  await h.service.setModelEndpoint({ providerID: 'example', modelID: 'second', mode: 'provider-default' });
  assert.equal(h.models()[1].package, CHAT);
  await h.service.setModelEndpoint({ providerID: 'example', modelID: 'second', mode: 'auto' });
  assert.equal(h.models()[1].package, RESPONSES);
  await h.service.setModelEndpoint({ providerID: 'example', modelID: 'first', mode: 'auto' });
  assert.equal(h.models()[0].package, undefined);
  for (const input of [
    { providerID: 'example', modelID: 'missing', mode: 'responses' },
    { providerID: 'example', modelID: 'first', mode: 'https://evil.example' },
    { providerID: '__proto__', modelID: 'first', mode: 'responses' },
  ]) assert.equal((await h.service.setModelEndpoint(input)).ok, false);
  h.provider.package = '@opencode/ai/providers/anthropic';
  assert.equal((await h.service.setModelEndpoint({ providerID: 'example', modelID: 'first', mode: 'responses' })).ok, false);
});

test('automatic endpoint hints use matching cached discovery only and preserve explicit model configuration', async (t) => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = () => { throw new Error('cached endpoint detection must make no requests'); };
  t.after(() => { globalThis.fetch = originalFetch; });
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-endpoints-'));
  const previousCache = process.env.XDG_CACHE_HOME;
  t.after(() => {
    if (previousCache === undefined) delete process.env.XDG_CACHE_HOME;
    else process.env.XDG_CACHE_HOME = previousCache;
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  process.env.XDG_CACHE_HOME = tmp;
  const folder = path.join(tmp, 'opencode-model-studio');
  fs.mkdirSync(folder);
  for (const [baseURL, incomingPackage] of [
    ['https://example.invalid/v1', undefined],
    ['https://old-provider.invalid/v1', undefined],
    ['https://example.invalid/v1', RESPONSES],
  ]) {
    fs.writeFileSync(path.join(folder, 'provider-inventory.json'), JSON.stringify({ example: {
      source: JSON.stringify([baseURL, CHAT, 'example']), baseURL,
      models: [{ id: 'first', endpoint: incomingPackage ? 'chat-completions' : 'responses' }, { id: 'second', endpoint: 'chat-completions' }],
    } }));
    const h = hostHarness({ providers: { example: { discover: true } } });
    t.after(() => h.service.dispose());
    if (incomingPackage) h.source[0].package = incomingPackage;
    await h.host.model.reload();
    const expected = incomingPackage ?? (baseURL === 'https://example.invalid/v1' ? RESPONSES : undefined);
    assert.equal(h.models()[0].package, expected, 'stale endpoint hints cannot affect a new provider origin');
    assert.equal(h.models()[1].package, RESPONSES, 'automatic mode preserves explicitly configured model package');
    const catalog = await h.service.getCatalog({ catalogOnly: true });
    assert.equal(catalog.models.find(m => m.id === 'second').endpoint, undefined);
    assert.equal((await h.service.resolveModelEndpoint({ providerID: 'example', modelID: 'second' })).source, 'configured');
    await h.service.dispose();
  }
});
