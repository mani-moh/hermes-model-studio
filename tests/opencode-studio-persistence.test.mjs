import test from 'node:test';
import assert from 'node:assert/strict';
import { StudioStore, parseOptions } from '../plugins/local-model-info/dist/server/storage.js';
import { runStudioCore } from '../plugins/local-model-info/dist/hermes/core.js';

const ref = (provider, model) => JSON.stringify([provider, model]);
const target = { providerID: 'custom:one', modelID: 'family/model' };
const key = ref(target.providerID, target.modelID);
const quickKey = 'studio:quick-tests:v1';
const settingsKey = 'studio:settings:v1';
const invalid = { code: 'invalid_input' };

function fixture(data = {}) {
  const backend = {
    async get(k) { return structuredClone(data[k]); },
    async set(k, value) { data[k] = structuredClone(value); },
  };
  const reopen = () => new StudioStore(backend, parseOptions({}));
  return { store: reopen(), reopen, data, backend };
}

test('visibility changes merge independently with AA and discovery settings, including concurrent writes', async () => {
  const { store, reopen, data } = fixture();
  const other = { ...target, providerID: 'two' };
  await Promise.all([
    store.updateSettings({ providerVisibility: { providerID: 'two', hidden: true } }),
    store.updateSettings({ modelVisibility: { ...target, hidden: true } }),
    store.updateSettings({ aaMatch: { ...target, id: 'aa-model' }, providerDiscoverOverrides: { two: false } }),
    store.updateSettings({ modelVisibility: { ...other, hidden: true } }),
    store.updateSettings({ providerVisibility: { providerID: target.providerID, hidden: true } }),
  ]);
  const saved = await reopen().getSettings();
  assert.deepEqual(saved.hiddenProviderIDs, ['two', target.providerID]);
  assert.deepEqual(saved.hiddenModelRefs, [key, ref('two', target.modelID)]);
  await store.updateSettings({ modelVisibility: { ...other, hidden: false } });
  await store.updateSettings({ providerVisibility: { providerID: target.providerID, hidden: false } });
  assert.deepEqual(await reopen().getSettings(), { ...saved, hiddenProviderIDs: ['two'], hiddenModelRefs: [key] });
  assert.deepEqual(saved.aaMatches, { [key]: 'aa-model' });
  assert.deepEqual(saved.providerDiscoverOverrides, { two: false });
  assert.deepEqual(Object.keys(data), [settingsKey]);
});

test('invalid visibility patches and read failures leave stored settings intact', async () => {
  const { store, data, backend } = fixture({ [settingsKey]: { aaUsePro: true } });
  for (const patch of [
    { hiddenProviderIDs: [] }, { hiddenModelRefs: [] },
    { providerVisibility: { providerID: ' ', hidden: true } },
    { providerVisibility: { ...target, hidden: true } },
    { modelVisibility: { ...target, hidden: 1 } },
    { modelVisibility: { ...target, modelID: 'a\nb', hidden: true } },
    { modelVisibility: { ...target, modelID: '"'.repeat(1024), hidden: true } },
  ]) await assert.rejects(store.updateSettings({ ...patch, aaUsePro: false }), invalid);
  backend.get = async () => { throw new Error('read failed'); };
  await assert.rejects(store.updateSettings({ modelVisibility: { ...target, hidden: true } }), /read failed/);
  assert.deepEqual(data[settingsKey], { aaUsePro: true });
});

test('quick tests persist only terminal summary fields, replace per exact model and recover after write failures', async () => {
  const { store, data, backend, reopen } = fixture();
  const success = { ...target, status: 'success', completionTokens: 0, tokensPerSecond: 3.2, estimated: false };
  const [record] = await Promise.all([
    store.saveQuickTest({ ...success, checkedAt: 1, prompt: 'private', response: 'private', detail: 'private' }),
    store.saveQuickTest({ ...success, providerID: 'two' }),
  ]);
  assert.ok(record.checkedAt > 1);
  assert.deepEqual(record, { ...success, checkedAt: record.checkedAt });
  assert.deepEqual(Object.keys(data), [quickKey]);
  assert.ok(!JSON.stringify(data).includes('private'));
  const failure = { ...target, status: 'error', httpStatus: 504, timeout: true };
  const set = backend.set;
  backend.set = async () => { throw new Error('quota'); };
  await assert.rejects(store.saveQuickTest(failure), /quota/);
  assert.deepEqual((await store.listQuickTests())[key], record);
  backend.set = set;
  const latest = await store.saveQuickTest(failure);
  const records = await reopen().listQuickTests();
  assert.deepEqual(records[key], { ...failure, checkedAt: latest.checkedAt,
    failures: [{ checkedAt: latest.checkedAt, httpStatus: 504, timeout: true }] });
  assert.equal(records[ref('two', target.modelID)].status, 'success');
  for (const patch of [{ status: 'running' }, { completionTokens: -1 }, { tokensPerSecond: Infinity }, { httpStatus: 999 }, { timeout: 'true' }]) {
    await assert.rejects(store.saveQuickTest({ ...success, ...patch }), invalid);
  }
});

test('quick tests sanitize stored records and retain only the latest 500', async () => {
  const entries = { wrong: { ...target, status: 'error', checkedAt: 5 } };
  for (let i = 1; i <= 500; i++) {
    entries[ref('one', String(i))] = { providerID: 'one', modelID: String(i), status: 'success', checkedAt: i, detail: 'private' };
  }
  const { store, data } = fixture({ [quickKey]: entries });
  await store.saveQuickTest({ ...target, status: 'error' });
  const records = data[quickKey];
  assert.equal(Object.keys(records).length, 500);
  assert.equal(records.wrong, undefined);
  assert.equal(records[ref('one', '1')], undefined);
  assert.equal(records[ref('one', '2')].checkedAt, 2);
  assert.equal(records[key].status, 'error');
  assert.ok(!JSON.stringify(records).includes('private'));
});

test('a model retains five safe failures across successes, restarts and concurrent writes', async () => {
  const { store, data, reopen } = fixture();
  const failure = { ...target, status: 'error', httpStatus: 400,
    diagnostic: { hint: 'responses_api_required', tag: 'AIError', reason: 'InvalidRequest', causeStatus: 422, elapsedMs: 75 } };
  await Promise.all(Array.from({ length: 7 }, (_, i) => store.saveQuickTest({ ...failure,
    diagnostic: { ...failure.diagnostic, elapsedMs: i, body: 'secret' }, failures: [{ detail: 'secret' }] })));
  await store.saveQuickTest({ ...target, status: 'success' });
  await store.saveQuickTest({ ...target, providerID: 'other', status: 'success' });
  const saved = await reopen().listQuickTests();
  assert.equal(saved[key].status, 'success');
  assert.deepEqual(saved[key].failures.map(f => f.elapsedMs), [6,5,4,3,2]);
  assert.equal(saved[key].failures[0].hint, 'responses_api_required');
  assert.equal(saved[key].failures[0].causeStatus, 422);
  assert.equal(saved[key].failures[0].httpStatus, 400);
  assert.ok(saved[key].failures[0].checkedAt > 0);
  assert.equal(saved[ref('other', target.modelID)].failures, undefined);
  assert.ok(!JSON.stringify(data).includes('secret'));
  for (const patch of [{hint:'secret'}, {tag:'secret'}, {elapsedMs:-5}, {reason:'constructor'}, {causeStatus:998}]) {
    await assert.rejects(store.saveQuickTest({ ...failure, diagnostic: { ...failure.diagnostic, ...patch } }), invalid);
  }
  data[quickKey][key].failures.unshift({ checkedAt: 10, hint:'secret', body:'private' });
  assert.ok(!JSON.stringify(await reopen().listQuickTests()).includes('secret'));
});

test('Hermes RPC round trips visibility and quick tests without accepting wholesale or raw fields', async () => {
  let state = {};
  async function call(method, input) {
    const output = await runStudioCore({ method, input, state });
    state = output.state;
    return output.result;
  }
  await call('settingsUpdate', { modelVisibility: { ...target, hidden: true } });
  await call('settingsUpdate', { providerVisibility: { providerID: 'two', hidden: true } });
  const { record } = await call('quickTestSave', { ...target, status: 'success' });
  assert.deepEqual(await call('quickTestList', {}), { records: { [key]: record } });
  const diagnostic = { hint:'empty_output', elapsedMs:100 };
  await call('quickTestSave', { ...target, status:'error', diagnostic });
  assert.equal((await call('quickTestList', {})).records[key].failures[0].hint, 'empty_output');
  await assert.rejects(call('quickTestSave', { ...target, status:'error', diagnostic:{...diagnostic, detail:'secret'} }), invalid);
  const settings = await call('settingsGet', {});
  assert.deepEqual(settings.hiddenProviderIDs, ['two']);
  assert.deepEqual(settings.hiddenModelRefs, [key]);
  await assert.rejects(call('quickTestSave', { ...target, status: 'success', response: 'private' }), invalid);
  await assert.rejects(call('settingsUpdate', { hiddenProviderIDs: [] }), invalid);
  await assert.rejects(call('settingsUpdate', { hiddenModelRefs: [] }), invalid);
});
