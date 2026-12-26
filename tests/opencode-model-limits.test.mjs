import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { applyCatalogLimits, overrideLimits } from '../plugins/local-model-info/dist/server/model-limits.js';
import { compactCatalogModels } from '../plugins/local-model-info/dist/server/metadata.js';
import { createProviderService } from '../plugins/local-model-info/dist/server/provider-service.js';
import { StudioStore, parseOptions } from '../plugins/local-model-info/dist/server/storage.js';
import { runStudioCore } from '../plugins/local-model-info/dist/hermes/core.js';

const CHAT = '@opencode/ai/providers/openai-compatible';
const invalid = { code: 'invalid_input' };
function fixture(initial = {}) {
  const data = structuredClone(initial);
  const backend = {
    async get(key) { return structuredClone(data[key]); },
    async set(key, value) { data[key] = structuredClone(value); },
  };
  const reopen = () => new StudioStore(backend, parseOptions({}));
  return { store: reopen(), reopen, data, backend };
}

test('token-limit overrides merge per field, clamp to context and keep route caps independent', () => {
  const row = {
    providerID: 'example', id: 'model',
    limit: { context: 200000, input: 150000, output: 64000, contextSource: 'Provider API', inputSource: 'Provider API', outputSource: 'Provider API' },
  };
  const provider = JSON.stringify(['example']);
  const model = JSON.stringify(['example', 'model']);
  assert.equal(applyCatalogLimits(row, {}), row, 'no override returns the original row');

  const inherited = applyCatalogLimits(row, { [provider]: { output: 8000 } });
  assert.deepEqual(inherited.limit, { ...row.limit, output: 8000, outputSource: 'Provider override' });
  const specific = applyCatalogLimits(row, {
    [provider]: { context: 64000, input: 40000, output: 32000 },
    [model]: { input: 20000, output: 12000 },
  });
  assert.deepEqual(specific.limit, {
    context: 64000, input: 20000, output: 12000,
    contextSource: 'Provider override', inputSource: 'Model override', outputSource: 'Model override',
  });

  // A narrower model context clamps inherited fields while retaining their source attribution.
  const narrowed = applyCatalogLimits(row, { [model]: { context: 32000 } });
  assert.deepEqual(narrowed.limit, {
    context: 32000, input: 32000, output: 32000,
    contextSource: 'Model override', inputSource: 'Provider API', outputSource: 'Provider API',
  });
  // Explicit input/output maxima cannot exceed the selected context window.
  assert.deepEqual(overrideLimits({ context: 128000 }, { context: 64000, input: 80000, output: 90000 }), { context: 64000, input: 64000, output: 64000 });
  assert.deepEqual(overrideLimits({ context: 128000, input: 50000 }, undefined, { input: 90000 }), { context: 128000, input: 90000 });
  // LiteRouter route tiers remain an upper bound and cannot be raised by manual overrides.
  const tiered = applyCatalogLimits({ ...row, providerID: 'literouter' }, {
    [JSON.stringify(['literouter'])]: { context: 128000, input: 40000, output: 50000 },
  }, 32000);
  assert.deepEqual(tiered.limit, {
    context: 32000, input: 32000, output: 32000,
    contextSource: 'Provider override', inputSource: 'Provider override', outputSource: 'Provider override',
  });
});

test('token-limit storage validates, persists, resets per field scope and rejects malformed writes', async () => {
  const { store, reopen, data, backend } = fixture();
  const providerKey = JSON.stringify(['example']);
  const modelKey = JSON.stringify(['example', 'model']);
  await store.updateSettings({ limitOverride: { providerID: 'example', limits: { context: 100000, input: 50000, output: 10000 } } });
  await store.updateSettings({ limitOverride: { providerID: 'example', modelID: 'model', limits: { input: 25000 } } });
  assert.deepEqual((await reopen().getSettings()).limitOverrides, {
    [providerKey]: { context: 100000, input: 50000, output: 10000 },
    [modelKey]: { input: 25000 },
  });
  // Clearing one entry and one model-scoped setting leaves unrelated overrides and provider configuration intact.
  await store.updateSettings({ limitOverride: { providerID: 'example', modelID: 'model', limits: {} } });
  assert.deepEqual((await reopen().getSettings()).limitOverrides, {
    [providerKey]: { context: 100000, input: 50000, output: 10000 },
  });
  await store.updateSettings({ limitOverride: { providerID: 'example', limits: {} } });
  assert.deepEqual((await reopen().getSettings()).limitOverrides, {});
  assert.equal(JSON.stringify(data).includes('baseURL'), false);

  for (const patch of [
    { providerID: 'example', limits: { context: 0 } },
    { providerID: 'example', limits: { context: -1 } },
    { providerID: 'example', limits: { context: 1.5 } },
    { providerID: 'example', limits: { context: 100_000_001 } },
    { providerID: 'example', limits: { input: 1001, context: 1000 } },
    { providerID: 'example', limits: { output: 1001, context: 1000 } },
    { providerID: 'example', limits: { other: 10 } },
    { providerID: ' ', limits: { context: 1000 } },
    { providerID: 'example', modelID: '', limits: { context: 1000 } },
    { providerID: 'example', limits: { context: '1000' } },
    { providerID: 'example', limits: { context: 1000 }, extra: true },
  ]) await assert.rejects(store.updateSettings({ limitOverride: patch }), invalid, JSON.stringify(patch));

  await store.updateSettings({ limitOverride: { providerID: 'example', limits: { context: 2000 } } });
  const set = backend.set;
  backend.set = async () => { throw new Error('disk unavailable'); };
  await assert.rejects(store.updateSettings({ limitOverride: { providerID: 'example', limits: { context: 3000 } } }), /disk unavailable/);
  backend.set = set;
  assert.deepEqual((await reopen().getSettings()).limitOverrides, { [providerKey]: { context: 2000 } });
});

test('stored limit overrides drop corrupt entries and enforce the documented entry cap', async () => {
  const valid = { providerID: 'example', limits: { context: 128000, input: 64000, output: 32000 } };
  const raw = {
    [JSON.stringify(['example'])]: { context: 128000, input: 64000, output: 32000 },
    [JSON.stringify(['bad-scalar'])]: 5,
    [JSON.stringify(['bad-field'])]: { context: 1000, extra: 1 },
    [JSON.stringify(['bad-order', 'model'])]: { output: 5000, context: 1000 },
    'not-json': { context: 1000 },
    [JSON.stringify(['bad-range'])]: { context: 100_000_001 },
  };
  const { store, data } = fixture({ 'studio:settings:v1': { limitOverrides: raw } });
  assert.deepEqual((await store.getSettings()).limitOverrides, {
    [JSON.stringify(['example'])]: { context: 128000, input: 64000, output: 32000 },
  });

  const full = {};
  for (let i = 0; i < 5000; i++) full[JSON.stringify([`provider-${i}`])] = { context: 2048 };
  const capped = fixture({ 'studio:settings:v1': { limitOverrides: full } });
  await assert.rejects(capped.store.updateSettings({ limitOverride: { providerID: 'one-more', limits: valid.limits } }), invalid);
  assert.equal(Object.keys(capped.data['studio:settings:v1'].limitOverrides).length, 5000);
});

test('limit overrides apply to runtime drafts, passive catalog rows and compact input fields without extra requests', async (t) => {
  const cache = process.env.XDG_CACHE_HOME;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-limits-'));
  process.env.XDG_CACHE_HOME = tmp;
  const previousFetch = globalThis.fetch;
  globalThis.fetch = () => { throw new Error('limit changes must not call upstream'); };
  t.after(() => {
    globalThis.fetch = previousFetch;
    if (cache === undefined) delete process.env.XDG_CACHE_HOME;
    else process.env.XDG_CACHE_HOME = cache;
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  const provider = { id: 'example', package: CHAT, settings: { baseURL: 'https://fixture.invalid/v1' } };
  const initialLimit = { context: 200000, input: 150000, output: 64000 };
  const model = { id: 'model', providerID: 'example', package: CHAT, limit: { ...initialLimit } };
  const record = { provider, models: new Map([['model', { package: CHAT, limit: { ...initialLimit } }]]) };
  const host = {
    provider: { transform() {}, list: async () => ({ data: [provider] }) },
    model: { transform() {}, list: async () => ({ data: [model] }) },
  };
  const { store, reopen } = fixture();
  const options = parseOptions({ providers: { example: { discover: true } } });
  const service = createProviderService(host, options, store);
  t.after(() => service.dispose());
  service.syncSettingsCache(await store.getSettings());
  const editor = {
    provider: { list: () => [record], get: () => record },
    list: () => [model],
    update: (_providerID, id, fn) => { if (id === 'model') fn(model); },
  };

  await store.updateSettings({ limitOverride: { providerID: 'example', limits: { context: 100000, input: 60000, output: 20000 } } });
  await store.updateSettings({ limitOverride: { providerID: 'example', modelID: 'model', limits: { output: 12000 } } });
  service.syncSettingsCache(await store.getSettings());
  service.transformModels(editor);
  assert.deepEqual(model.limit, { context: 100000, input: 60000, output: 12000 });

  const catalog = await service.getCatalog({ catalogOnly: true });
  assert.deepEqual(catalog.models[0].limit, {
    context: 100000, input: 60000, output: 12000,
    contextSource: 'Provider override', inputSource: 'Provider override', outputSource: 'Model override',
  });
  const compact = await service.getCatalog({ catalogOnly: true, compact: true });
  assert.deepEqual(compact.columns.limitContext, [100000]);
  assert.deepEqual(compact.columns.limitInput, [60000]);
  assert.deepEqual(compact.columns.limitOutput, [12000]);
  const sources = compact.dictionaries.limitSources;
  assert.equal(sources[compact.columns.contextSource[0]], 'Provider override');
  assert.equal(sources[compact.columns.inputSource[0]], 'Provider override');
  assert.equal(sources[compact.columns.outputSource[0]], 'Model override');

  // Reset removes only the model scope; a provider-default edit survives.
  await store.updateSettings({ limitOverride: { providerID: 'example', modelID: 'model', limits: {} } });
  service.syncSettingsCache(await store.getSettings());
  model.limit = { ...initialLimit };
  service.transformModels(editor);
  assert.deepEqual(model.limit, { context: 100000, input: 60000, output: 20000 },
    'reset inherits the provider override and clamps inherited fields to it');
  const inherited = await service.getCatalog({ catalogOnly: true });
  assert.deepEqual(inherited.models[0].limit, {
    context: 100000, input: 60000, output: 20000,
    contextSource: 'Provider override', inputSource: 'Provider override', outputSource: 'Provider override',
  });

  // Clearing the provider scope restores the original automatic limits for both runtime and catalog.
  await store.updateSettings({ limitOverride: { providerID: 'example', limits: {} } });
  service.syncSettingsCache(await store.getSettings());
  model.limit = { ...initialLimit };
  service.transformModels(editor);
  assert.deepEqual(model.limit, initialLimit);
  const restored = await reopen().getSettings();
  assert.deepEqual(restored.limitOverrides, {});
  const row = (await service.getCatalog({ catalogOnly: true })).models[0];
  assert.equal(row.limit.context, initialLimit.context);
  assert.equal(row.limit.input, initialLimit.input);
  assert.equal(row.limit.output, initialLimit.output);
  assert.equal(row.limit.contextSource.includes('override'), false);
});

test('compact catalog omits optional input columns when no row carries an input limit', () => {
  const row = (id, input) => ({
    id, providerID: 'example', name: id, provider: 'Example',
    price: { input: 0, output: 0, currency: 'USD', source: 'Provider API', unit: 'per 1M tokens' },
    limit: { context: 8192, input, output: 1024, contextSource: 'Provider API', inputSource: 'Provider API', outputSource: 'Provider API' },
    variants: [], capabilities: { tools: false, reasoning: false, image: false }, metadata: null, selectionKey: '',
  });
  const without = compactCatalogModels([row('one', null)]).columns;
  assert.equal('limitInput' in without, false);
  assert.equal('inputSource' in without, false);
  const withInput = compactCatalogModels([row('one', null), row('two', 4096)]);
  assert.deepEqual(withInput.columns.limitInput, [null, 4096]);
  assert.deepEqual(withInput.columns.inputSource, [0, 0]);
});

test('Hermes catalog applies model/provider overrides for display and resets without hidden config writes', async () => {
  const model = { id: 'gpt-test', providerID: 'example', limit: { context: 200000, input: 150000, output: 64000 }, metadata: {} };
  const providers = [{ id: 'example', name: 'Example', settings: { baseURL: 'https://fixture.invalid/v1' } }];
  let state = {};
  async function call(method, input, extra = {}) {
    const output = await runStudioCore({ method, input, state, models: [model], providers, ...extra });
    state = output.state;
    return output.result;
  }
  const baseline = (await call('catalog', { catalogOnly: true })).models[0];
  assert.equal(baseline.limit.contextSource, 'Hermes catalog/config (may include defaults)');
  await call('settingsUpdate', { limitOverride: { providerID: 'example', limits: { context: 100000, input: 80000, output: 20000 } } });
  await call('settingsUpdate', { limitOverride: { providerID: 'example', modelID: 'gpt-test', limits: { input: 40000 } } });
  const limited = (await call('catalog', { catalogOnly: true })).models[0];
  assert.deepEqual(limited.limit, {
    context: 100000, input: 40000, output: 20000,
    contextSource: 'Provider override', inputSource: 'Model override', outputSource: 'Provider override',
  });
  await call('settingsUpdate', { limitOverride: { providerID: 'example', limits: {} } });
  const reset = (await call('catalog', { catalogOnly: true })).models[0];
  assert.equal(reset.limit.context, 200000);
  assert.equal(reset.limit.input, 40000, 'model override remains until its own scope is reset');
  assert.equal(reset.limit.output, 64000);
  assert.equal(reset.limit.contextSource, 'Hermes catalog/config (may include defaults)');
  assert.equal(reset.limit.inputSource, 'Model override');
  await assert.rejects(call('settingsUpdate', { limitOverride: { providerID: 'example', limits: { context: 100 } }, limitOverrides: {} }), invalid);
});
