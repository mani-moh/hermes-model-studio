import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createProviderService, NATIVE_PACKAGE } from '../plugins/local-model-info/dist/server/provider-service.js';
import { parseOptions } from '../plugins/local-model-info/dist/server/storage.js';

function fixture(t, discover) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-inventory-'));
  const oldHome = process.env.XDG_CACHE_HOME;
  process.env.XDG_CACHE_HOME = home;
  const provider = { id: 'example', package: NATIVE_PACKAGE, settings: { baseURL: 'https://example.invalid/v1', apiKey: 'private-test-key' } };
  const configured = discover ? [] : [{ id: 'alias', modelID: 'old' }, { id: 'custom' }, { id: 'stay' }];
  const options = parseOptions({ providers: { example: { discover } } });
  let models, service, response;
  const host = {
    provider: {
      transform: async () => {}, list: async () => ({ data: [provider] }),
      async reload() {
        models = configured.map(m => ({ ...m, providerID: provider.id }));
        service.transformProviders({ update: (_, fn) => fn(provider), models: { list: () => models, update(_, id, fn) {
          const draft = models.find(model => model.id === id);
          const next = draft ?? { id, providerID: provider.id };
          fn(next);
          if (!models.includes(next)) models.push(next);
        } } });
      },
    },
    model: {
      transform: async () => {}, list: async () => ({ data: models }),
      async reload() {
        const record = { provider, models: new Map(models.map(m => [m.id, m])) };
        service.transformModels({ list: () => models, provider: { list: () => [record], get: () => record },
          update: (_, id, fn) => fn(record.models.get(id)) });
      },
    },
  };
  t.mock.method(globalThis, 'fetch', async url => String(url).startsWith('https://models.dev/')
    ? Response.json({}) : response === null ? new Response('', { status: 403 }) : Response.json(response));
  t.after(async () => {
    await service.dispose();
    if (oldHome === undefined) delete process.env.XDG_CACHE_HOME;
    else process.env.XDG_CACHE_HOME = oldHome;
    fs.rmSync(home, { recursive: true, force: true });
  });
  return {
    provider, hostIDs: () => models.map(m => m.id),
    hostEnabledIDs: () => models.filter(m => m.enabled !== false).map(m => m.id),
    cache: () => fs.readFileSync(path.join(home, 'opencode-model-studio/provider-inventory.json'), 'utf8'),
    async restart() {
      await service?.dispose();
      service = createProviderService(host, options, {});
      await service.reloadHost();
    },
    async refresh(body, metadata = !discover) {
      response = body;
      if (metadata) return service.getCatalog({ refresh: true });
      await service.refresh();
      return service.getCatalog({ catalogOnly: true, refresh: true });
    },
    catalog: (compact = false) => service.getCatalog({ catalogOnly: true, compact }),
  };
}

const both = { data: [{ id: 'stay' }, { id: 'old' }] };
const smaller = { data: [{ id: 'stay' }] };
const uncertain = [null, { data: [] }, { ...smaller, has_more: true }, { ...smaller, next_cursor: 'next' },
  { ...smaller, partial: true }, { data: [{ id: 'stay' }, {}] }];
const hidden = catalog => catalog.models.filter(m => m.missingFromProvider).map(m => m.id);

for (const discover of [true, false]) {
  test(`${discover ? 'discovered' : 'configured'} models: only complete snapshots withdraw, restore and persist across restart`, async t => {
    const f = fixture(t, discover);
    const id = discover ? 'old' : 'alias';
    await f.restart();
    assert.deepEqual(hidden(await f.refresh(both)), []);
    for (const body of uncertain) {
      const catalog = await f.refresh(body);
      assert.deepEqual(hidden(catalog), []);
      assert.ok(catalog.models.some(m => m.id === id));
    }
    await f.restart();
    assert.deepEqual([...new Set(hidden(await f.refresh(smaller)))], [id]);
    assert.ok(!f.hostEnabledIDs().includes(id), `withdrawn model is disabled in the host registry: ${f.hostIDs().join(',')} enabled=${f.hostEnabledIDs().join(',')}`);
    if (discover) assert.deepEqual(f.hostEnabledIDs(), ['stay']);
    const { columns } = await f.catalog(true);
    assert.equal(columns.missingFromProvider[columns.id.indexOf(id)], true);
    assert.doesNotMatch(f.cache(), /private-test-key/);
    if (!discover) assert.doesNotMatch(f.cache(), /"old"|"alias"/);
    await f.restart();
    assert.deepEqual(hidden(await f.catalog()), [id]);
    for (const body of uncertain) assert.deepEqual([...new Set(hidden(await f.refresh(body)))], [id]);
    assert.deepEqual(hidden(await f.refresh(both)), []);
    assert.ok(f.hostEnabledIDs().includes(id), 'restored model is enabled in the host registry');
    assert.deepEqual(hidden(await f.catalog()), []);
    if (discover) assert.ok(f.hostIDs().includes(id));
    f.provider.settings.apiKey = 'replacement-test-key';
    assert.deepEqual(hidden(await f.refresh(smaller)), []);
    await f.refresh(both);
    f.provider.settings.baseURL = 'https://other.invalid/v1';
    await f.restart();
    assert.deepEqual(hidden(await f.refresh(smaller)), []);
  });
}

test('metadata-only refresh withdraws and restores discovered routes without registering new models', async t => {
  const f = fixture(t, true);
  await f.restart();
  await f.refresh(both);
   assert.deepEqual([...new Set(hidden(await f.refresh({ data: [{ id: 'new' }] }, true)))], ['stay', 'old']);
   assert.deepEqual(f.hostEnabledIDs(), []);
  assert.deepEqual(hidden(await f.refresh(both, true)), []);
   assert.deepEqual(f.hostEnabledIDs(), ['stay', 'old']);
});
