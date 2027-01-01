import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = new URL('../plugins/local-model-info/', import.meta.url);
const { build } = createRequire(new URL('package.json', root))('esbuild');
const bundle = await build({
  entryPoints: [fileURLToPath(new URL('src/gui/services/studioStore.ts', root))],
  bundle: true, write: false, platform: 'browser', format: 'esm',
});
const { getStudioStore } = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].contents).toString('base64')}`);
const ref = JSON.stringify(['p', 'a']);
const models = ['a','b','c','d'].map(id => ({ id, name:id, providerID: id === 'b' ? 'q' : 'p', provider:'Test',
  price:{}, limit:{}, variants:[], missingFromProvider: id === 'c' }));
async function fixture(t, overrides) {
  const rpc = { settingsGet: async () => ({}), catalog: async () => ({ models, providers: [] }), ...overrides };
  const store = getStudioStore({ directory: '/test', server: { id: t.name, client: { rpc: () => rpc } } });
  t.after(() => store.dispose());
  await store.loadCatalog();
  return store;
}

test('hidden provider, model and withdrawal are independent and cannot leak into pickers', async t => {
  const store = await fixture(t, { settingsGet: async () => ({ hiddenProviderIDs:['q'], hiddenModelRefs:[ref] }) });
  assert.deepEqual(store.filteredModels().map(m => m.id), ['d']);
  assert.equal(store.hiddenModelCount(), 2);
  store.setShowHiddenModels(true);
  assert.deepEqual(store.filteredModels().map(m => m.id), ['a','c','d']);
  assert.deepEqual(store.selectableModels().map(m => m.id), ['d']);
  assert.equal(store.catalog().models.length, 4);
});

test('saved summaries survive mounting and late loads, failed storage never retries generation', async t => {
  const old = { providerID:'p', modelID:'a', checkedAt:1, status:'error', httpStatus:401 };
  const calls = [];
  const store = await fixture(t, {
    quickTestList: async () => ({ records: { [ref]:old } }),
    generateText: async input => { calls.push(input); return { ok:true, text:'private response', metrics:{completionTokens:2,tokensPerSecond:14} }; },
    quickTestSave: async data => { calls.push(data); throw new Error('disk full'); },
  });
  await store.loadQuickTests();
  assert.equal(store.quickTestResults[ref].httpStatus, 401);
  assert.equal(calls.length, 0);
  await Promise.all([store.runQuickTest(models[0]), store.runQuickTest(models[0]), store.runQuickTest(models[2])]);
  await store.loadQuickTests();
  assert.equal(calls.length, 2);
  assert.equal(calls[0].maxOutputTokens, 12);
  assert.doesNotMatch(JSON.stringify(calls[1]), /private|prompt|detail/);
  assert.equal(store.quickTestResults[ref].tokensPerSecond, 14);
  assert.equal(store.quickTestResults[ref].unsaved, true);
});

test('file import works without AA, ranks matches and clears without retaining stale scores', async t => {
  const store = await fixture(t);
  await store.importBenchmarks(new File(['model,Quality\na,1\nd,7\n'], 'Independent.csv'));
  const [index] = store.externalIndexes();
  assert.equal(index.count, 2);
  assert.equal(store.filters().benchmark, index.key);
  assert.deepEqual(store.filteredModels().map(m => m.id), ['d','a','b']);
  await store.clearBenchmarks();
  assert.equal(store.externalIndexes().length, 0);
  assert.ok(store.rankedModels().every(m => !m.externalBenchmark));
});

test('inspector receives an actionable, sanitized log without changing the simple row code', async t => {
  let saved;
  const store = await fixture(t, {
    generateText: async () => ({ ok:false, error:{ status:400, hint:'responses_api_required', tag:'AIError',
      reason:'InvalidRequest', causeStatus:422, causeName:'secret', detail:'secret', headers:'secret' } }),
    quickTestSave: async data => {
      saved = data;
      return { record:{ ...data, checkedAt:12345, failures:[{...data.diagnostic,httpStatus:data.httpStatus,checkedAt:12345}] } };
    },
  });
  await store.runQuickTest(models[0]);
  const result = store.quickTestResults[ref];
  assert.equal(result.httpStatus, 400);
  assert.equal(saved.diagnostic.hint, 'responses_api_required');
  assert.ok(saved.diagnostic.elapsedMs >= 0);
  assert.doesNotMatch(JSON.stringify([result, saved]), /secret/);
  assert.match(result.failures[0].action, /responses/i);
  assert.match(result.failures[0].facts.join(' '), /InvalidRequest/);
  assert.match(result.failures[0].facts.join(' '), /422/);
});

test('audits without a confirmation surface cannot send probes',async t=>{
  let calls=0;
  const store=await fixture(t,{verificationRoute:async()=>({ok:true,routeFingerprint:'b'.repeat(64),diagnostics:true}),generateText:async()=>{calls++;return {ok:true,text:'OK'}},verificationSave:async({entry})=>({ok:true,record:entry})});
  await assert.rejects(store.verifyModel(models[0],'manual','quick'),/confirmation/i);
  assert.equal(calls,0);
});

test('changing active credentials refreshes verification status and new fingerprints allow offline rescore preflight',async t=>{
  let stale=false;
  const store=await fixture(t,{verificationRoute:async()=>{throw Error('no live lookup')},providerKeySelect:async()=>{stale=true;return {ok:true}},providersList:async()=>({providers:[]}),
    verificationList:async()=>({records:{[ref]:{ref,providerID:'p',modelID:'a',provenance:{host:'opencode',routeFingerprint:'c'.repeat(64)},routeStale:stale}}})});
  await store.loadVerifications();
  await store.selectProviderKey({providerID:'p',keyId:'other'});
  assert.equal(store.verifications[ref].routeStale,true);
  await assert.rejects(store.verifyModel(models[0],'manual','rescore'),/saved samples/i);
});
