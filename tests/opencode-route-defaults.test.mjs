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


test('publisher metadata fills missing limits and costs even when several relays list the same model', async t => {
  isolated(t);
  const id = 'gpt-test';
  const catalog = { openai: { models: { [id]: {id, limit:{context:850000,output:50000},cost:{input:2,output:7,cache_read:0.5}} } },
    relay: { models: { [id]: {id,limit:{context:11000},cost:{input:8,output:15}} } } };
  const data = [{id}, {id:'priced', pricing:{prompt:'0.000002',completion:'0.000009'}},
    {id:'free', pricing:{input_usd_per_1m:0,output_usd_per_1m:0}}, {id:'partial',input_cost:5},
    {id:'foreign', pricing:{prompt:'0.000002',completion:'0.000009',currency:'EUR'}}];
  globalThis.fetch = async url => Response.json(String(url).includes('models.dev') ? catalog : {data});
  const {nativeModels} = await discoverAndEnrich('https://example.invalid/v1',{providerID:'custom'});
  assert.deepEqual(nativeModels[0].limit,{context:850000,output:50000});
  assert.deepEqual(nativeModels.map(m=>m.cost[0]?.input),[2,2,0,undefined,undefined]);
  assert.equal(nativeModels[1].cost[0].output,9);
  const draft = {cost:[{input:12,output:13}]};
  applyNativeModel(draft,nativeModels[0]);
  assert.equal(draft.cost[0].input,12);
});

test('configured aliases use cached registry at startup and authenticated provider metadata on refresh', async t => {
  const dir=isolated(t);
  fs.mkdirSync(path.join(dir,'opencode-model-studio'),{recursive:true});
  fs.writeFileSync(path.join(dir,'opencode-model-studio/models-dev.json'), JSON.stringify({timestamp:Date.now(),data:{openai:{models:{'gpt-test':{id:'gpt-test',limit:{context:750000,output:60000},cost:{input:3,output:10}}}}}}));
  process.env.TEST_STUDIO_METADATA_KEY='fixture-private-value';
  t.after(()=>delete process.env.TEST_STUDIO_METADATA_KEY);
  const provider={id:'example',package:'@opencode/ai/providers/openai-compatible/responses',settings:{baseURL:'https://example.invalid/v1',apiKey:'{env:TEST_STUDIO_METADATA_KEY}'}};
  const record={provider,models:new Map([['alias',{limit:{output:10000}}]])};
  let model,service,hit=false;
  const reload=async()=>{
    model={id:'alias',providerID:provider.id,modelID:'gpt-test',limit:{context:200000,output:10000},cost:[]};
    service.transformModels({list:()=>[model],update:(_,id,fn)=>fn(model),provider:{get:()=>record,list:()=>[record]}});
  };
  const host={model:{list:async()=>({data:[model]}),reload},provider:{list:async()=>({data:[provider]})}};
  const options=parseOptions({});service=createProviderService(host,options,new StudioStore(undefined,options));
  t.after(()=>service.dispose());
  globalThis.fetch=async (url,init)=>{
    hit=init.headers.Authorization==='Bearer fixture-private-value';
    return Response.json({data:[{id:'gpt-test',context_length:300000,max_output_tokens:25000,pricing:{prompt:'0.000001',completion:'0.000005'}}]});
  };
  await reload();
  assert.equal(model.limit.context,750000);
  assert.equal(model.limit.output,10000);
  assert.equal(model.cost[0].input,3);
  const first=(await service.getCatalog({catalogOnly:true})).models[0];
  assert.match(first.price.source,/models.dev/);
  assert.equal(hit,false);
  const refreshed=await service.getCatalog({refresh:true});
  assert.ok(hit);
  assert.equal(refreshed.models[0].price.input,1);
  assert.equal(refreshed.models[0].limit.context,300000);
  assert.equal(model.cost[0].output,5);
  assert.deepEqual(model.limit,{context:300000,output:10000});
  assert.ok(!JSON.stringify(refreshed).includes('fixture-private-value'));
});


test('host defaults on imported models yield to registry values, including when only output is explicit', async t => {
  const dir=isolated(t);
  const prev=process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME=dir;
  t.after(()=>{if(prev===undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME=prev;});
  fs.mkdirSync(path.join(dir,'opencode-model-studio'),{recursive:true});
  fs.writeFileSync(path.join(dir,'opencode-model-studio/models-dev.json'),JSON.stringify({timestamp:Date.now(),data:{anthropic:{models:{m:{id:'m',limit:{context:1000000,output:128000}}}}}}));
  fs.mkdirSync(path.join(dir,'opencode'));
  fs.writeFileSync(path.join(dir,'opencode','opencode.jsonc'),JSON.stringify({providers:{relay:{models:{alias:{limit:{output:32000}},m:{}}}}}));
  const provider={id:'relay',package:'@opencode/ai/providers/openai-compatible',settings:{baseURL:'https://relay.invalid/v1'}};
  const models=['alias','m'].map(id=>({id,providerID:'relay',modelID:'m',limit:{context:200000,output:32000}}));
  const record={provider,models:new Map(models.map(m=>[m.id,structuredClone(m)]))};
  const options=parseOptions({}); const service=createProviderService({},options,new StudioStore(undefined,options));
  t.after(()=>service.dispose());
  await service.loadConfiguredLimits();
  service.transformModels({list:()=>models,update:(_,id,fn)=>fn(models.find(m=>m.id===id)),provider:{get:()=>record,list:()=>[record]}});
  assert.deepEqual(models.map(m=>m.limit),[{context:1000000,output:32000},{context:1000000,output:128000}]);
});
