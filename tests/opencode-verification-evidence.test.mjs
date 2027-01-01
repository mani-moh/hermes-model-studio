import test from 'node:test';
import assert from 'node:assert/strict';
import * as v from '../plugins/local-model-info/dist/shared/verification.js';
import * as cc from '../plugins/local-model-info/dist/shared/ccfingerprint.js';
import {buildSync} from '../plugins/local-model-info/node_modules/esbuild/lib/main.js';
import {StudioStore,parseOptions} from '../plugins/local-model-info/dist/server/storage.js';

const claim = {id:'gpt-6.3-astra'};
test('upstream manifest is consulted first, downloads only the fixed binary, rejects corrupt files',async t=>{
  const {loadCurrentDetector}=service('detector');
  const urls=[];
  t.mock.method(global,'fetch',async(url,init)=>{
    urls.push(url);assert.equal(init.credentials,'omit');
    if(url==='https://lm.ikale.io/data/bundle.json')return Response.json({schema:'lmfpd-data-v1',detector_schema:'shared-detector-v2',built_at:'2026-12-30',models:[{id:claim.id,display_name:claim.id,family:'gpt',family_name:'GPT',response_count:108}],files:{'shared_detector.bin':{bytes:4,sha256:'a'.repeat(64),url:'https://not-trusted.example'}}});
    return new Response('oops');
  });
  await assert.rejects(loadCurrentDetector());
  assert.deepEqual(urls.slice(0,2),['https://lm.ikale.io/data/bundle.json','https://raw.githubusercontent.com/Ikaleio/dubias/main/data/shared_detector.bin']);
  assert.ok(!urls.some(u=>u.includes('not-trusted')));
});
test('Deep includes all bundled dated and capability probes; context recall has one bounded dispatch',async()=>{
  const d=cc.BUNDLED_CCFP_DATASET;
  assert.equal(cc.selectCcfpProbes(d,true).length,1+d.knowledge.length+d.capability.length);
  const {runAudit}=service('verificationAudit');
  const options={model:{providerID:'p',id:claim.id},source:'manual',ref:'fixture',method:'context',signal:new AbortController().signal,
    route:{routeFingerprint:'b'.repeat(64),endpoint:'responses',diagnostics:true},contextChars:50000,
    client:{generateText:async input=>{assert.ok(input.prompt.length<=33000);return {ok:true,text:'wrong',metrics:{inputTokens:17000,completionTokens:1}}}},directory:'/'};
  const row=await runAudit(options);assert.equal(row.audit.requests,1);assert.ok(row.audit.checks.some(c=>c.status==='fail'));
});
function service(name) {
  const {outputFiles}=buildSync({entryPoints:[`plugins/local-model-info/src/gui/services/${name}.ts`],bundle:true,platform:'node',format:'cjs',write:false});
  const module={exports:{}};
  new Function('module','exports',outputFiles[0].text)(module,module.exports);
  return module.exports;
}
test('capability probes are sequential, use the selected variant and stop at a rate limit', async t=>{
  const {runCcfpCheck}=service('ccfpDetector');
  t.mock.method(global,'fetch',async()=>new Response(null,{status:503}));
  const seen=[];
  const session={directory:'/',server:{client:{studioGenerateText:async input=>{
    seen.push(input.model.variant);await new Promise(setImmediate);
    return {ok:false,error:{status:429}};
  }}}};
  await runCcfpCheck({model:{providerID:'p',id:claim.id},session,ref:'fixture',source:'manual'});
  assert.deepEqual(seen,[undefined]);
});

test('Quick runs bounded diagnostics and no identity claim; a changed route blocks resume',async()=>{
  const {runAudit}=service('verificationAudit');
  const calls=[];
  const options={model:{providerID:'p',id:claim.id,variant:'high'},source:'manual',ref:'fixture',method:'quick',signal:new AbortController().signal,
    route:{routeFingerprint:'b'.repeat(64),endpoint:'responses',diagnostics:true},
    client:{generateText:async input=>{calls.push(input);return {ok:true,text:'OK',metrics:{inputTokens:20,completionTokens:1}}}},directory:'/' };
  const result=await runAudit(options);
  assert.equal(calls.length,3);assert.equal(result.audit.requests,3);assert.equal(result.audit.inputTokens,60);
  assert.equal(v.verificationVerdict(result).kind,'insufficient');assert.ok(calls.every(c=>c.model.variant==='high'));
  await assert.rejects(runAudit({...options,method:'resume',previous:{provenance:{route:'a'.repeat(64)}}}),/route/i);
  assert.equal(calls.length,3);
});

test('audits retain the route fingerprint used by stale-route badges and exact verdicts', async () => {
  const {runAudit}=service('verificationAudit');
  const routeFingerprint='c'.repeat(64);
  const row=await runAudit({model:{providerID:'p',id:claim.id},source:'manual',ref:'fixture',method:'quick',
    signal:new AbortController().signal,route:{routeFingerprint,endpoint:'responses',diagnostics:true},
    client:{generateText:async()=>({ok:true,text:'OK',metrics:{inputTokens:2,completionTokens:1,totalTokens:3}})},directory:'/'});
  assert.equal(row.provenance?.routeFingerprint,routeFingerprint);
  assert.equal(row.provenance?.route,undefined);
});
const candidate = (model, probability = .89) => ({model, label:model, probability});
test('audit cancellation targets only its pending request and stops before the next probe',async()=>{
  const {runAudit}=service('verificationAudit');
  const controller=new AbortController();
  let started, finish;
  const sent=new Promise(resolve=>{started=resolve});
  const cancelled=[];
  let calls=0;
  const run=runAudit({model:{id:claim.id,providerID:'p'},method:'quick',signal:controller.signal,route:{diagnostics:true,routeFingerprint:'b'.repeat(64)},
    client:{generateText:input=>new Promise(resolve=>{calls++;finish=resolve;started(input.verification.requestID)}),
      verificationCancel:async ({requestID})=>cancelled.push(requestID)}});
  const id=await sent;
  controller.abort();finish({ok:true,text:'OK'});
  await assert.rejects(run,{name:'AbortError'});
  assert.equal(calls,1);assert.deepEqual(cancelled,[id]);
});

test('a different same-family version alone is not evidence of a downgrade; rescoring cannot confirm mismatch',()=>{
  const label='gpt-6.3-astra';
  const evidence={covered:true,valid:3,bankSize:90,bankDate:'2026-12-30',sha256:'b'.repeat(64),secondLabel:label,secondProbability:.93};
  const record={modelID:'gpt-6.2-astra',matches:[candidate(label)],label,evidence};
  assert.equal(v.verificationVerdict(record).kind,'family');
  assert.notEqual(v.verificationVerdict({...record,modelID:'claude-opus-5',evidence:{...evidence,rescored:true}}).kind,'mismatch');
});

test('usage and model consistency are independent; missing totals are unverified', async()=>{
  const {runAudit}=service('verificationAudit');
  let n=0;
  const row=await runAudit({method:'quick',model:{providerID:'p',id:claim.id},route:{diagnostics:true,routeFingerprint:'1'.repeat(64)},signal:new AbortController().signal,
    client:{generateText:async()=>({ok:true,text:'OK',metrics:{inputTokens:20,completionTokens:2,modelMatches:++n!==2}})}});
  assert.equal(row.audit.checks.find(c=>c.name==='Usage').status,'unknown');
  assert.equal(row.audit.checks.find(c=>c.name==='Returned model').status,'fail');
});
test('same-family and prefix lookalikes never establish the advertised version', () => {
  for (const name of ['gpt-4o', 'gpt-6.2-astra', 'gpt-6.3-astra-mini', 'gpt-6.3']) {
    assert.equal(v.classifyVerificationMismatch(claim, candidate(name), null), 'family');
  }
  assert.equal(v.classifyVerificationMismatch(claim, candidate(claim.id), 'partial'), 'low_confidence');
  assert.equal(v.classifyVerificationMismatch(claim, candidate(claim.id), null, false), 'unavailable');
});

test('a conflicting GPT version, missing probes and unknown identity do not verify Astra', () => {
  const dataset = {...cc.BUNDLED_CCFP_DATASET, identities:[{label:'GPT-6.3',pattern:'gpt-6\\.3',released:'2026-12'}, {label:'GPT-6.2',pattern:'gpt-6\\.2'}, ...cc.BUNDLED_CCFP_DATASET.identities]};
  const probes = cc.selectCcfpProbes(dataset);
  const answers = Object.fromEntries(probes.map(p=>[p.id,p.kind==='self_declare'?'GPT-6.2 Astra':p.kind==='knowledge'?'unknown':String(p.check.numeric??p.check.exact??p.check.contains??p.check.any?.[0])]));
  const score = () => cc.scoreCcfpResponses(claim.id,dataset,probes,answers);
  assert.equal(score().capabilityPassed,4);
  assert.equal(score().decision,'unknown');
  answers[probes[0].id]='Unknown';
  assert.equal(score().decision,'unknown');
  delete answers[probes.at(-1).id];
  assert.equal(score().outcomes.at(-1).passed,null);
  assert.equal(score().decision,'unknown');
  assert.equal(cc.evaluateCcfpCheck('7 was my guess. Final answer: 2',{numeric:7}),false);
});

test('conflicting rounds and missing references are explicit and conservative', () => {
  const current = {modelID:claim.id, label:claim.id, matches:[candidate(claim.id)], probability:.89, mismatch:'match', decision:null};
  assert.equal(v.verificationVerdict(current).kind,'insufficient');
  const evidence = {covered:true,valid:3,bankSize:90,bankDate:'2026-12-30',sha256:'a'.repeat(64)};
  assert.equal(v.verificationVerdict({...current,evidence:{...evidence,covered:false}}).kind,'unavailable');
  assert.equal(v.verificationVerdict({...current,evidence:{...evidence,secondLabel:'gpt-4o'}}).kind,'inconsistent');
  assert.equal(v.verificationVerdict({...current,evidence,decision:'failed'}).kind,'failed');
});

test('durable history rejects write failures and drops malformed samples', async () => {
  let state, fail = true;
  const backend = {get:async()=>state, set:async(_,v)=>{ if(fail)throw Error('offline');state=v; }};
  const store = new StudioStore(backend,parseOptions({}));
  const ref = JSON.stringify(['12zx',claim.id]);
  const row = {label:'gpt-4o',probability:.99,mismatch:'match',evidence:{bankDate:'2026-12-30',bankSize:90,sha256:'a'.repeat(64),covered:true,valid:3,samples:[{expected_count:300,numbers:[-3,'secret']}]}};
  await assert.rejects(store.saveVerification(ref,row));
  assert.deepEqual(await store.listVerifications(),{});
  fail=false;
  await store.saveVerification(ref,row);
  const saved=(await new StudioStore(backend,parseOptions({})).listVerifications())[ref];
  assert.equal(saved.history[0].evidence.bankSize,90);
  assert.equal(saved.mismatch,'family');
  assert.equal(saved.evidence.samples,undefined);
});

test('verification transport binds the server route, caps and serializes Responses',async t=>{
  const {verificationTransport}=await import('../plugins/local-model-info/dist/server/verification-transport.js');
  const p={id:'12zx',settings:{baseURL:'https://fixture.invalid/v1',apiKey:'private-fixture'}};
  const m={...claim,providerID:p.id,modelID:'actual-model',package:'@opencode/ai/providers/openai-compatible/responses'};
  const ctx={model:{list:async()=>({data:[m]})},provider:{list:async()=>({data:[p]})}};
  let inFlight=0,peak=0,count=0;
  t.mock.method(global,'fetch',async(url,init)=>{
    count++;peak=Math.max(peak,++inFlight);await new Promise(setImmediate);inFlight--;
    assert.equal(String(url),'https://fixture.invalid/v1/responses');
    assert.equal(init.redirect,'error');
    const body=JSON.parse(init.body);
    assert.equal(body.model,'actual-model');assert.equal(body.max_output_tokens,4096);
    return new Response('data: '+JSON.stringify({type:'response.completed',response:{status:'completed',model:'actual-model',output:[{content:[{type:'output_text',text:'test'}]}],usage:{input_tokens:36,output_tokens:3}}})+'\n\n');
  });
  const svc=verificationTransport(ctx,new AbortController().signal);
  const route=await svc.route(m);assert.equal(route.ok,true);assert.doesNotMatch(JSON.stringify(route),/private-fixture/);
  const call=()=>svc.generate({model:m,prompt:'test',verification:{probe:'fingerprint',routeFingerprint:route.routeFingerprint}});
  const out=await Promise.all([call(),call()]);assert.equal(peak,1);assert.equal(out[0].text,'test');assert.equal(out[1].metrics.inputTokens,36);
  assert.deepEqual(out,JSON.parse(JSON.stringify(out)),'OpenCode validates JSON before serialization');
  p.settings.apiKey='changed';assert.equal((await call()).ok,false);assert.equal(count,2);
  const changed=await call();assert.deepEqual(changed,JSON.parse(JSON.stringify(changed)));
});

test('429 stops the queue for the provider, respects Retry-After and keeps RPC data JSON-safe',async t=>{
  const {verificationTransport}=await import('../plugins/local-model-info/dist/server/verification-transport.js');
  const model={providerID:'limited',id:'m'};
  const p={id:'limited',package:'@opencode/ai/providers/openai-compatible',settings:{baseURL:'https://fixture.invalid/v1',apiKey:'fixture'}};
  const svc=verificationTransport({provider:{list:async()=>({data:[p]})},model:{list:async()=>({data:[model]})}},new AbortController().signal);
  const {routeFingerprint}=await svc.route(model);
  let calls=0;
  t.mock.method(global,'fetch',async()=>{calls++;return new Response('private',{status:429,headers:{'Retry-After':'120'}})});
  const run=()=>svc.generate({model,prompt:'ping',verification:{probe:'protocol',routeFingerprint}});
  const both=await Promise.all([run(),run()]);
  assert.equal(calls,1);assert.equal(both[0].error.retryAfterMs,120000);assert.ok(both[1].error.retryAfterMs>118000);
  assert.doesNotMatch(JSON.stringify(both),/private/);
});

test('public evidence is opt-in, exact-host and credential-free',async t=>{
  const {publicEvidence}=await import('../plugins/local-model-info/dist/server/provider-evidence.js');
  let count=0;
  t.mock.method(global,'fetch',async(url,init)=>{
    count++;assert.equal(url,'https://mozhenzhen.com/api/mzz/mcp');assert.equal(init.credentials,'omit');
    return Response.json({result:{structuredContent:{found:true,provider:{official_url:'https://unrelated.example/',slug:'test'}}}});
  });
  assert.equal((await publicEvidence({host:'localhost'})).status,'unknown');assert.equal(count,0);
  assert.equal((await publicEvidence({host:'example.com'})).status,'unknown');assert.equal(count,1);
});

test('bound chat honors configured variant settings, checks tool arguments and rejects truncation',async t=>{
  const {verificationTransport}=await import('../plugins/local-model-info/dist/server/verification-transport.js');
  const m={providerID:'p',id:'m',package:'@opencode/ai/providers/openai-compatible',variants:[{id:'high',body:{reasoning_effort:'high'},headers:{'x-fixture':'active'}}]};
  const p={id:'p',settings:{baseURL:'https://fixture.invalid/v1',apiKey:'fixture'}};
  const svc=verificationTransport({provider:{list:async()=>({data:[p]})},model:{list:async()=>({data:[m]})}},new AbortController().signal);
  const model={id:'m',providerID:'p',variant:'high'};
  const {routeFingerprint}=await svc.route(model);
  const requests=[];
  t.mock.method(global,'fetch',async(url,init)=>{
    requests.push({url,headers:init.headers,body:JSON.parse(init.body)});
    return Response.json({choices:[{finish_reason:requests.length===1?'tool_calls':'length',message:{tool_calls:[{function:{name:'record_answer',arguments:'{"answer":17}'}}]}}]});
  });
  const call=()=>svc.generate({model,prompt:'tool',verification:{probe:'tool',routeFingerprint}});
  assert.equal((await call()).metrics.tool,true);
  assert.equal(requests[0].headers['x-fixture'],'active');assert.equal(requests[0].body.max_tokens,256);
  assert.equal((await call()).ok,false);
  m.body={model:'other'};assert.equal((await call()).ok,false);assert.equal(requests.length,2);
});

test('store only projects supported fields, omitting probe text even inside nested evidence',async()=>{
  const store=new StudioStore(undefined,parseOptions({}));
  const ref=JSON.stringify(['p','m']);
  const saved=await store.saveVerification(ref,{ccfp:{decision:'unknown',prompt:'private text',outcomes:[{id:'a',kind:'knowledge',passed:null,response:'private text'}]},
    style:{decision:'failed',signals:{identitySample:'private text'},matches:[{raw:'private text'}]}});
  assert.doesNotMatch(JSON.stringify(saved),/private text/);
});

const fingerprint='1'.repeat(64);
const strong = {ref:JSON.stringify(['relay',claim.id]),providerID:'relay',modelID:claim.id,checkedAt:100,source:'manual',
  matches:[candidate(claim.id)],label:claim.id,probability:.89,provenance:{host:'opencode',routeFingerprint:fingerprint},
  evidence:{covered:true,valid:3,bankSize:90,bankDate:'2026-12-30',sha256:'b'.repeat(64),secondLabel:claim.id,secondProbability:.93}};

test('historical route cannot qualify as current, including old route field and key rotation',async()=>{
  const {verificationTransport}=await import('../plugins/local-model-info/dist/server/verification-transport.js');
  const p={id:'relay',settings:{baseURL:'https://fixture.invalid/v1',apiKey:'first'},package:'@opencode/ai/providers/openai-compatible/responses'};
  let reads=0;
  const svc=verificationTransport({provider:{list:async()=>({data:[p]})},model:{list:async()=>{reads++;return {data:[{providerID:p.id,id:claim.id}]}}}},new AbortController().signal);
  const {routeFingerprint}=await svc.route(strong);
  const rec={...strong,provenance:{host:'opencode',route:routeFingerprint}};
  const list=async()=> (await svc.reviewRoutes({[strong.ref]:rec}))[strong.ref];
  assert.equal(v.verificationVerdict(await list()).kind,'exact');
  p.settings.apiKey='second';
  const stale=await list();assert.equal(v.verificationVerdict(stale).kind,'historical');assert.equal(reads,3);
  assert.doesNotMatch(JSON.stringify(stale),/first|second"/);assert.equal(rec.routeStale,undefined);
  p.settings.apiKey='first';assert.equal(v.verificationVerdict(await list()).kind,'exact');
});

test('repeat checks compare only calibrated recent predictions from this route and bank',async()=>{
  const first={...strong,checkedAt:1,label:'gpt-6.2-astra',evidence:{...strong.evidence,secondLabel:undefined}};
  const next={...strong,history:[strong,first]};
  assert.equal(v.verificationVerdict(next).kind,'inconsistent');
  for (const other of [{...first,provenance:{host:'opencode',routeFingerprint:'a'.repeat(64)}},{...first,probability:.6},
    {...first,evidence:{...first.evidence,sha256:'c'.repeat(64)}},{...first,staleDetector:true},{...first,decision:'failed'},
    {...first,evidence:{...first.evidence,rescored:true}}]) assert.equal(v.verificationVerdict({...strong,history:[other]}).kind,'exact');
  let state;const backend={get:async()=>state,set:async(_,v)=>{state=v}};
  const store=new StudioStore(backend,parseOptions({}));await store.saveVerification(first.ref,first);await store.saveVerification(strong.ref,strong);
  assert.equal(v.verificationVerdict((await new StudioStore(backend,parseOptions({})).listVerifications())[strong.ref]).kind,'inconsistent');
});

test('monitor stops for failed checks, stale or incomplete evidence and conflicting runs',()=>{
  assert.equal(v.monitorCanContinue(strong),true);
  for(const row of [{...strong,staleDetector:true},{...strong,decision:'failed'},{...strong,ccfp:{decision:'degraded'}},
    {...strong,audit:{checks:[{name:'Returned model',status:'fail'}]}},{...strong,evidence:{...strong.evidence,valid:2}},
    {...strong,evidence:{...strong.evidence,secondLabel:'other'}}])assert.equal(v.monitorCanContinue(row),false);
});

test('a higher version with weak capability scores is not a downgrade; contradictory reports preclude green',()=>{
  assert.equal(v.verificationVerdict({...strong,modelID:'gpt-6.2-astra',ccfp:{decision:'degraded'}}).kind,'degraded');
  assert.notEqual(v.verificationVerdict({...strong,provenance:{host:'opencode',route:'unbound'}}).kind,'exact');
  assert.notEqual(v.verificationVerdict({...strong,evidence:{...strong.evidence,secondProbability:1.2}}).kind,'exact');
  assert.notEqual(v.verificationVerdict({...strong,label:'another model'}).kind,'exact');
});

test('context steps stay within declared budget, report actual lengths and stop after a miss',async()=>{
  const {runAudit}=service('verificationAudit');
  const calls=[];
  const options={model:{id:claim.id,providerID:'relay'},method:'context',contextChars:16000,contextSteps:3,route:{diagnostics:true,routeFingerprint:fingerprint},
    signal:new AbortController().signal,client:{generateText:async({prompt})=>{calls.push(prompt.length);return {ok:true,text:calls.length===2?'wrong':prompt.match(/marker: (\S+)/)[1],metrics:{inputTokens:500,completionTokens:3,totalTokens:503}}}}};
  const result=await runAudit(options);assert.equal(calls.length,2);assert.ok(calls[0]<calls[1]);assert.equal(result.audit.requests,2);
  assert.match(result.audit.checks[0].detail,/500 input tokens/);assert.equal(result.audit.checks[1].status,'fail');
  assert.equal(v.verificationBudget('context',16000,3).requests,3);
  assert.equal(v.verificationBudget('context',16000,3).outputTokens,768);
});

test('a zero tokenizer delta and an impossible cached count are never positive evidence',async()=>{
  const {runAudit}=service('verificationAudit');let i=0;
  const row=await runAudit({method:'quick',model:{id:claim.id,providerID:'relay'},signal:new AbortController().signal,route:{diagnostics:true,routeFingerprint:fingerprint},client:{generateText:async()=>{
    const n=[20,31,17][i++];return {ok:true,text:'OK',metrics:{inputTokens:n,completionTokens:1,totalTokens:n+1,cachedTokens:50}};
  }}});
  assert.equal(row.audit.checks.find(c=>c.name==='Usage').status,'warn');
  assert.equal(row.audit.checks.find(c=>c.name==='Tokenizer deltas').status,'warn');
  assert.equal(row.audit.probes.length,3);assert.equal(row.audit.probes[1].inputTokens,31);
  const saved=await new StudioStore(undefined,parseOptions({})).saveVerification(strong.ref,{...row,audit:{...row.audit,probes:row.audit.probes.map(x=>({...x,prompt:'private text'}))}});
  assert.equal(saved.audit.probes.length,3);assert.doesNotMatch(JSON.stringify(saved),/private text/);
});

test('Responses detects inconsistent streamed output, identity switches and extra tool calls',async t=>{
  const {verificationTransport}=await import('../plugins/local-model-info/dist/server/verification-transport.js');
  const model={id:'m',providerID:'stream'};
  const p={id:'stream',settings:{baseURL:'https://fixture.invalid/v1',apiKey:'fixture'},package:'@opencode/ai/providers/openai-compatible/responses'};
  const svc=verificationTransport({provider:{list:async()=>({data:[p]})},model:{list:async()=>({data:[model]})}},new AbortController().signal);
  const {routeFingerprint}=await svc.route(model);
  const call={type:'function_call',name:'record_answer',arguments:'{"answer":17}'};
  const frames=[{type:'response.created',response:{model:'other'}},{type:'response.output_text.delta',delta:'other'},
    {type:'response.completed',response:{status:'completed',model:'m',output:[{content:[{type:'output_text',text:'OK'}]},call,call]}}];
  t.mock.method(global,'fetch',async()=>new Response(frames.map(f=>'data: '+JSON.stringify(f)+'\n\n').join('')));
  const result=await svc.generate({model,prompt:'tool',verification:{probe:'tool',routeFingerprint}});
  assert.equal(result.metrics.modelMatches,false);assert.equal(result.metrics.streamConsistent,false);assert.equal(result.metrics.tool,false);
});

test('stream text disagreement alone fails the audit; non-streaming replies make no stream claim',async t=>{
  const {verificationTransport}=await import('../plugins/local-model-info/dist/server/verification-transport.js');
  const model={id:'m',providerID:'text'};
  const p={id:'text',settings:{baseURL:'https://fixture.invalid/v1',apiKey:'fixture'},package:'@opencode/ai/providers/openai-compatible/responses'};
  const svc=verificationTransport({provider:{list:async()=>({data:[p]})},model:{list:async()=>({data:[model]})}},new AbortController().signal);
  const route=await svc.route(model);
  const response={status:'completed',model:'m',output:[{content:[{type:'output_text',text:'OK'}]}]};
  let delta='different';
  t.mock.method(global,'fetch',async()=>delta?new Response([{type:'response.output_text.delta',delta},{type:'response.completed',response}].map(f=>`data: ${JSON.stringify(f)}\n\n`).join('')):Response.json(response));
  const run=()=>service('verificationAudit').runAudit({model,method:'quick',route,client:{generateText:input=>svc.generate(input)},signal:new AbortController().signal});
  const result=await run();
  assert.ok(result.audit.checks.some(c=>c.name==='Stream consistency' && c.status==='fail'));
  delta='OK';assert.equal((await run()).audit.probes[0].streamConsistent,true);
  delta='';assert.equal((await run()).audit.probes[0].streamConsistent,undefined);
});

test('review uses one catalog snapshot, legacy evidence stays inconclusive and stale reviews are reversible',async()=>{
  const {verificationTransport}=await import('../plugins/local-model-info/dist/server/verification-transport.js');
  const p={id:'relay',settings:{baseURL:'https://fixture.invalid/v1',apiKey:'fixture'},package:'@opencode/ai/providers/openai-compatible/responses'};
  let reads=0;const models=[claim.id,'other'].map(id=>({id,providerID:p.id}));
  const svc=verificationTransport({provider:{list:async()=>({data:[p]})},model:{list:async()=>{reads++;return {data:models}}}},new AbortController().signal);
  const {routeFingerprint}=await svc.route(strong);
  const other=JSON.stringify(['relay','other']);
  const reviewed=await svc.reviewRoutes({[strong.ref]:{...strong,routeStale:true,provenance:{host:'opencode',routeFingerprint}},[other]:{...strong,ref:other,modelID:'other'},legacy:{...strong,provenance:undefined}});
  assert.equal(reads,2);assert.equal(v.verificationVerdict(reviewed[strong.ref]).kind,'exact');
  assert.equal(reviewed[other].routeStale,true);assert.equal(v.verificationVerdict(reviewed.legacy).kind,'family');
});

test('monitor stops on conflicting history; stale fallback history cannot cause a conflict after restart',async()=>{
  const older={...strong,checkedAt:5,label:'other',matches:[candidate('other')],evidence:{...strong.evidence,secondLabel:'other'}};
  assert.equal(v.monitorCanContinue({...strong,history:[older]}),false);
  let state;const backend={get:async()=>state,set:async(_,v)=>{state=v}};
  const store=new StudioStore(backend,parseOptions({}));
  await store.saveVerification(strong.ref,{...older,staleDetector:true});await store.saveVerification(strong.ref,strong);
  assert.equal(v.verificationVerdict((await new StudioStore(backend,parseOptions({})).listVerifications())[strong.ref]).kind,'exact');
});
