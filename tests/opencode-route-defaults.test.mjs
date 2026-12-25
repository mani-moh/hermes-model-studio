import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { clearModelsDevCache, discoverAndEnrich, detectEndpoint, applyNativeModel } from '../plugins/local-model-info/dist/server/discovery.js';
import { normalizeModel, compactCatalogModels, fetchMetadata } from '../plugins/local-model-info/dist/server/metadata.js';
import { createProviderService } from '../plugins/local-model-info/dist/server/provider-service.js';
import { parseOptions, StudioStore } from '../plugins/local-model-info/dist/server/storage.js';

function isolated(t) {
  const previous = process.env.XDG_CACHE_HOME;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-route-'));
  const fetch = globalThis.fetch;
  process.env.XDG_CACHE_HOME = tmp;
  clearModelsDevCache();
  t.after(() => {
    clearModelsDevCache();
    globalThis.fetch = fetch;
    if (previous === undefined) delete process.env.XDG_CACHE_HOME;
    else process.env.XDG_CACHE_HOME = previous;
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  return tmp;
}

test('route identity, nested fields and per-field validation agree across runtime and inspector', async t => {
  isolated(t);
  const requests = [];
  const data = [
    { id: 'lab/m' }, { id: 'ambiguous' },
    { id: 'invalid', context_window: -1, max_model_len: '2048', top_provider: { max_completion_tokens: 0 }, limit: { input: 4096, output: '512' } },
    { id: 'nested', context_window: 0, limits: { context_window_tokens: '12345', max_output_tokens: 20000 } },
    { id: 'aion-2.0:32k-context', context_window: 131072, max_output_tokens: 32768, recommended_api: 'openai_responses' },
  ];
  globalThis.fetch = async url => {
    requests.push(String(url));
    if (String(url) !== 'https://models.dev/api.json') return Response.json({ data });
    return Response.json({
      other: { models: { 'lab/m': { limit: { context: 99999 } }, ambiguous: { limit: { context: 7777 } } } },
      literouter: { models: { 'lab/m': { canonical_model_id: 'lab/m', limit: { context: 9000, output: 20000 } } } },
      another: { models: { ambiguous: { limit: { context: 8888 } } } },
    });
  };
  const { nativeModels: models } = await discoverAndEnrich('https://fixture.invalid/v1', { providerID: 'literouter' });
  assert.deepEqual(requests, ['https://fixture.invalid/v1/models', 'https://models.dev/api.json']);
  assert.deepEqual(models.map(m => m.limit), [
    { context: 9000, output: 9000 }, { context: 128000, output: 4096 },
    { context: 2048, input: 2048, output: 512 }, { context: 12345, output: 12345 },
    { context: 32000, input: 32000, output: 32000 },
  ]);
  assert.equal(models.at(-1).endpoint, 'responses');
  for (const [i, model] of models.entries()) {
    const row = normalizeModel({ ...model, providerID: 'literouter' }, {}, data[i]);
    assert.equal(row.limit.context, model.limit.context);
    assert.equal(row.limit.output, model.limit.output);
  }
  const draft = { limit: { context: 1024, output: 128 } };
  applyNativeModel(draft, models.at(-1));
  assert.deepEqual(draft.limit, { context: 1024, input: 1024, output: 128 });
});

test('only unambiguous supported protocol evidence is usable', () => {
  assert.equal(detectEndpoint({ recommended_api: 'openai-responses' }), 'responses');
  assert.equal(detectEndpoint({ endpoints: { chat_completions: { status: 'supported', path: '/v1/chat/completions' } } }), 'chat-completions');
  for (const metadata of [
    { recommended_api: 'responses', api_type: 'unknown' },
    { recommended_api: 'responses', supported_endpoints: ['responses', '/v1/chat/completions'] },
    { recommended_api: 'https://example.invalid/v1/responses' },
    { endpoints: { chat_completions: { status: 'supported', path: '/v1/responses' } } },
  ]) assert.equal(detectEndpoint(metadata), undefined);
});

test('passive LiteRouter tiers cap only documented variants and compact flags are sparse', () => {
  const row = (id, providerID = 'literouter', context = 500000) => normalizeModel({ id, providerID, limit: { context, output: 300000 } }, {}, undefined);
  for (const tier of [32, 64, 128, 256]) assert.equal(row(`x:${tier}k-context`).limit.context, tier * 1000);
  assert.equal(row('x:32k-context', 'other').limit.context, 500000);
  assert.equal(row('x:32k-context:preview').limit.context, 500000);
  assert.equal(row('x:32k-context', 'literouter', 16000).limit.output, 16000);
  assert.equal(compactCatalogModels([row('x')]).columns.missingFromProvider, undefined);
  assert.deepEqual(compactCatalogModels([row('x'), { ...row('y'), missingFromProvider: true }]).columns.missingFromProvider, [false, true]);
});

test('matching cached route replaces inherited package in runtime and inspector, preserving explicit config', async t => {
  const tmp = isolated(t);
  const dir = path.join(tmp, 'opencode-model-studio');
  fs.mkdirSync(dir);
  const pkg = '@opencode/ai/providers/openai-compatible';
  const baseURL = 'https://fixture.invalid/v1';
  const provider = { id: 'literouter', package: pkg, settings: { baseURL } };
  const id = 'aion-3.5:32k-context';
  const model = { id, providerID: provider.id, package: pkg, limit: { context: 262144, output: 65000 } };
  fs.writeFileSync(path.join(dir, 'provider-inventory.json'), JSON.stringify({ literouter: {
    source: JSON.stringify([baseURL, pkg, provider.id]), baseURL, models: [{ id, endpoint: 'responses' }],
  } }));
  const options = parseOptions({ providers: { literouter: { discover: true } } });
  const host = { provider: { transform() {}, list: async () => ({ data: [provider] }) }, model: { transform() {}, list: async () => ({ data: [model] }) } };
  const service = createProviderService(host, options, new StudioStore({ async get() {}, async set() {} }, options));
  t.after(() => service.dispose());
  const record = { provider, models: new Map() };
  const transform = () => service.transformModels({ provider: { list: () => [record], get: () => record }, list: () => [model], update: (_, __, fn) => fn(model) });
  transform();
  assert.equal(model.package, `${pkg}/responses`);
  assert.deepEqual(model.limit, { context: 32000, input: 32000, output: 32000 });
  const ref = { modelID: id, providerID: provider.id };
  assert.equal((await service.resolveModelEndpoint(ref)).effective, 'responses');
  record.models.set(id, { package: pkg, limit: { context: 8000 } });
  model.package = pkg;
  transform();
  assert.equal(model.package, pkg);
  assert.equal(model.limit.context, 8000);
  assert.equal((await service.resolveModelEndpoint(ref)).source, 'configured');
});

test('only complete inventories can establish model absence, including passive metadata fetches', async t => {
  isolated(t);
  const baseURL = 'https://fixture.invalid/v1';
  const data = [{ id: 'one' }];
  for (const [body, options, expected] of [
    [{ data }, {}, true], [data, {}, true], [{ models: data, has_more: false }, {}, true],
    [{ data: [] }], [{ data: [...data, null] }], [{ data: [...data, { id: '' }] }], [{ data: [...data, ...data] }],
    [{ data, has_more: true }], [{ data, nextPageToken: 'cursor' }], [{ data, pagination: { page: 1 } }],
    [{ data, meta: { total: 12 } }], [{ data, partial: true }], [{ data, error: 'failure' }],
    [{ data }, { status: 206 }], [{ data }, { headers: { Link: '<next>; rel="next"' } }],
    [{ data }, { headers: { 'X-Total-Count': '42' } }],
  ]) {
    globalThis.fetch = async url => String(url).includes('models.dev') ? Response.json({}) : Response.json(body, options);
    assert.equal((await discoverAndEnrich(baseURL)).complete, expected ?? false, JSON.stringify(body));
    assert.equal((await fetchMetadata({ baseURL })).complete, expected ?? false, JSON.stringify(body));
  }
  globalThis.fetch = async () => Response.json({ data }, { status: 401 });
  await assert.rejects(discoverAndEnrich(baseURL), /401/);
  await assert.rejects(fetchMetadata({ baseURL }), /401/);
});
