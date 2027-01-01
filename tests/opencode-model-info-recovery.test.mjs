import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';
import { createHash } from 'node:crypto';
import harness from './model-studio-harness.cjs';

const { createDocument, click, elements, button, byLabel } = harness;
const source = readFileSync(new URL('../plugins/local-model-info/gui/embed.ts', import.meta.url), 'utf8');
const script = JSON.parse(source.split('EMBED_SCRIPT = ')[1].trim().slice(0, -1));
const compact = { compact: 1, dictionaries: { providers: ['p'] }, columns: { id: ['atlas'], provider: [0] } };

// Exercise the shipped Solid bundle and message bridge, without a live server or WebView.
async function studio(catalog, records = {}, chunked = false, globals = {}, model) {
  const document = createDocument();
  document.head = document.createElement('head');
  document.getElementById = () => null;
  const window = document.createElement('window');
  window.document = document;
  window.setTimeout = () => 0;
  window.__MODEL_STUDIO_HOST__ = { sessionId: 's', serverId: 'srv', directory: '/fixture', model };
  const calls = [];
  const results = {
    catalog, settingsGet: {}, analysis: { status: 'Not connected', models: [] },
    providersList: { providers: [] }, verificationList: { records }, endpointResolve: null,
  };
  window.opencode = { postMessage(request) {
    calls.push(request);
    const handler = request.method === 'rpc' ? results[request.input.method] : results[request.method] ?? true;
    const result = typeof handler === 'function' ? handler(request.input.input) : handler;
    if (chunked && request.catalogChunks) {
      const json = JSON.stringify({ output: result });
      for (let offset = 0; offset < json.length; offset += 8192) {
        const detail = { type: 'studio-catalog', id: request.id, offset, text: json.slice(offset, offset + 8192), done: offset + 8192 >= json.length };
        queueMicrotask(() => window.dispatchEvent({ type: 'opencode:message', detail }));
      }
      return;
    }
    queueMicrotask(() => window.dispatchEvent({ type: 'opencode:message', detail: {
      type: 'studio-response', id: request.id, result,
    } }));
  } };
  vm.runInNewContext(script, {
    document, window, console, AbortController, AbortSignal, crypto, TextEncoder, TextDecoder,
    Response, Blob, URL, setTimeout, clearTimeout, queueMicrotask,
    localStorage: { getItem: () => null, setItem() {} },
    ...globals,
  }, { filename: 'embed.js' });
  await new Promise(setImmediate);
  const body = document.body;
  return { body, calls, results, press: label => click(button(body, label)) };
}

test('verification exposes bounded modes, keeps paid probes and public lookup idle, and downgrades legacy matches', async () => {
  const ref = '["p","atlas"]';
  const h = await studio(compact, { [ref]: { ref,providerID:'p',modelID:'atlas',label:'gpt-4o',probability:0.9,mismatch:'match',matches:[] } });
  await click(elements(h.body).find(n=>n.localName==='button' && /^Verification/.test(n.textContent)));
  assert.match(h.body.textContent,/Insufficient evidence/);
  assert.match(h.body.textContent,/Context audit/);
  assert.match(h.body.textContent,/Public reports/);
  assert.ok(!h.calls.some(x=>['generateText','publicEvidence'].includes(x.input?.method)));
});

// A minimal valid Dubias header lets us exercise challenge generation without
// network access, a scoring bank, or replacing the bundled challenge generator.
function detectorFixture() {
  const built_at = '2026-12-30', schema = 'shared-detector-v2';
  const header = Buffer.from(JSON.stringify({schema,bank_built_at:built_at,model_ids:['atlas'],response_counts:[108]}));
  const bytes = Buffer.alloc(4 + Math.ceil(header.length / 4) * 4);
  bytes.writeUInt32LE(header.length); header.copy(bytes,4);
  const bundle = {schema:'lmfpd-data-v1',detector_schema:schema,built_at,
    models:[{id:'atlas',display_name:'Atlas',family:'test',family_name:'Test',response_count:108}],
    files:{'shared_detector.bin':{bytes:bytes.length,sha256:createHash('sha256').update(bytes).digest('hex')}}};
  return async url => new Response(url.endsWith('bundle.json') ? JSON.stringify(bundle) : bytes);
}

async function recheckInEmbed(webCrypto) {
  const ref='["p","atlas"]';
  const record={ref,providerID:'p',modelID:'atlas',decision:'failed',errorStage:'model',errorMessage:'The selected provider or model could not complete the request.',audit:{mode:'both',requests:0,checks:[]}};
  const h=await studio(compact,{[ref]:record},false,{crypto:webCrypto,fetch:detectorFixture()});
  let saved;
  Object.assign(h.results,{verificationRoute:{ok:true,endpoint:'responses',diagnostics:true,routeFingerprint:'a'.repeat(64)},
    generateText:{ok:false,error:{status:429,hint:'rate_limited'}},confirm:true,
    verificationSave:({entry})=>{saved=entry;return {ok:true,record:entry}}});
  await click(elements(h.body).find(n=>n.localName==='tr' && n.textContent.includes('atlas')));
  const before=byLabel(h.body,'Model inspector').textContent;
  await h.press('Re-check');
  await harness.until(()=>saved);
  assert.equal(saved.evidence?.covered,true,'bank was validated before challenge generation');
  return {before,saved,probes:h.calls.filter(x=>x.input?.method==='generateText')};
}

test('inspector Re-check reaches Dubias in a WebView without randomUUID or subtle', async () => {
  const {saved,probes}=await recheckInEmbed({getRandomValues:crypto.getRandomValues.bind(crypto)});
  assert.equal(probes.length,1,saved.errorMessage);
  assert.equal(probes[0].input.input.verification.probe,'fingerprint');
  assert.equal(saved.audit.requests,1);
  assert.match(saved.errorMessage,/429/);
});

test('inspector labels a zero-request failure as local, including previously saved checks', async () => {
  const {saved,probes,before}=await recheckInEmbed({});
  assert.equal(probes.length,0);
  assert.equal(saved.errorStage,'preparation');
  assert.match(saved.errorMessage,/no provider request/i);
  assert.match(before,/no provider request/i);
  assert.doesNotMatch(before,/selected provider or model could not/i);
});

test('embedded Quick confirms first, preserves selected effort, then saves one bounded result', async () => {
  const h=await studio(compact,{},false,{}, {providerID:'p',modelID:'atlas',variant:'high'});
  const routeFingerprint='a'.repeat(64);
  let saved;
  Object.assign(h.results,{verificationRoute:{ok:true,endpoint:'responses',diagnostics:true,credentialLabel:'key 1234abcd',routeFingerprint},
    generateText:{ok:true,text:'OK',metrics:{inputTokens:10,completionTokens:1}},confirm:false,
    verificationSave:({entry})=>{saved=entry;return {ok:true,record:entry}}});
  await click(elements(h.body).find(n=>n.localName==='button' && /^Verification/.test(n.textContent)));
  const probes=()=>h.calls.filter(x=>x.input?.method==='generateText');
  await h.press('Quick · 3');
  assert.equal(probes().length,0);assert.equal(saved,undefined);
  assert.match(h.calls.find(c=>c.method==='confirm').input.description,/3 requests/);
  h.results.confirm=true;
  await h.press('Quick · 3');
  await harness.until(()=>saved);
  assert.equal(probes().length,3);
  assert.ok(probes().every(x=>x.input.input.model.variant==='high' && x.input.input.verification.routeFingerprint===routeFingerprint));
  assert.equal(saved.audit.inputTokens,30);assert.equal(saved.label,null);
  assert.match(h.body.textContent,/Monitor/);
});

test('Web tasks keeps the prompt on the server until copy and shares only the selected reply', async () => {
  const { body, calls, results, press } = await studio(compact, {}, true);
  results.webTasks = { tasks: [] };
  await press('Web tasks');
  const fields = tag => elements(body).filter(e => e.localName === tag);
  await harness.input(fields('select')[0], 'aistudio');
  assert.match(body.textContent, /Check billing/);
  const task = { id: 'task1', title: 'Review', prompt: 'Public sample', site: 'aistudio' };
  await harness.input(fields('input')[0], task.title);
  await harness.input(fields('textarea')[0], task.prompt);
  results.webTasks = { tasks: [task] };
  await press('Save draft');
  assert.equal(calls.at(-1).input.input.prompt, task.prompt);
  assert.equal(calls.at(-1).input.directory, '/fixture');
  assert.ok(!calls.some(c => c.method === 'openWebApp' || c.method === 'copy'));
  await press('Copy prompt');
  assert.equal(calls.at(-1).input.text, task.prompt);
  await press('Copy and open in OpenCode');
  assert.equal(calls.at(-2).method, 'copy');
  assert.equal(calls.at(-1).method, 'openWebPane');
  await press('Open in OpenCode');
  assert.equal(calls.at(-1).method, 'openWebPane');
  assert.equal(JSON.stringify(calls.at(-1).input), '{"site":"aistudio","sessionId":"s"}');
  await press('Open Google AI Studio ↗');
  assert.equal(JSON.stringify(calls.at(-1).input), '{"site":"aistudio"}');
  const answer = '<script>untrusted</script>';
  await harness.input(fields('textarea')[1], answer);
  results.webTasks = { tasks: [{ ...task, answer }] };
  await press('Share reply');
  assert.equal(calls.at(-1).input.input.id, task.id);
  assert.equal(calls.at(-1).input.input.answer, answer);
  assert.equal(fields('script').length, 0);
  await press('Copy instruction for agent');
  assert.match(calls.at(-1).input.text, /task1/);
  assert.ok(!calls.at(-1).input.text.includes(answer));
});

test('Web tasks displays receiver state and reviews the selected connector proposal', async () => {
  const { body, calls, results, press } = await studio(compact, {}, true);
  const task = { id: 'check', site: 'gemini', title: 'Example', prompt: 'Demo' };
  results.webTasks = { tasks: [task] };
  await press('Web tasks');
  await click(elements(body).find(n => n.localName === 'button' && n.textContent.includes(task.title)));
  assert.match(body.textContent, /Local connector off/);
  assert.doesNotMatch(body.textContent, /Approve for 1 hour/);
  results.webTasks.receiver = { sites: ['gemini'], port: 43210 };
  await press('Refresh tasks');
  results.webTasks.tasks = [{ ...task, approval: { assignment: 'review', expires: Date.now() + 3600000 } }];
  await press('Approve for 1 hour');
  assert.equal(calls.at(-1).input.input.action, 'approve');
  assert.ok(button(body, 'Revoke approval'));
  results.webTasks.tasks = [{ ...task, proposal: { id: 'first', text: '<script>demo</script>' } }];
  await press('Refresh tasks');
  assert.match(body.textContent, /Needs review/);
  assert.ok(!elements(body).some(n => n.localName === 'script'));
  results.webTasks.tasks = [{ ...task, answer: 'Reviewed' }];
  await press('Accept and share with agents');
  assert.equal(calls.at(-1).input.input.proposalID, 'first');
  assert.match(body.textContent, /Answered/);
  assert.doesNotMatch(body.textContent, /failed to render/);
});

test('Web tasks count the formatted context, clear it on New task and save only enabled excerpts', async () => {
  const { body, calls, results, press } = await studio(compact, {}, true);
  results.webTasks = { tasks: [] };
  await press('Web tasks');
  const fields = tag => elements(body).filter(n => n.localName === tag);
  async function enable(value) {
    const box = fields('input')[1];
    box.checked = value;
    await harness.fire(box, 'change');
  }
  await enable(true);
  await harness.input(fields('textarea')[1], 'Previous draft');
  await press('New task');
  await enable(true);
  assert.equal(fields('textarea')[1].value, '');
  await harness.input(fields('input')[0], 'Demo');
  await harness.input(fields('textarea')[0], 'Check');
  await harness.input(fields('textarea')[1], 'a'.repeat(63995));
  assert.ok(button(body, 'Save draft').disabled);
  await enable(false);
  assert.match(body.textContent, /5 \/ 64000/);
  assert.ok(!button(body, 'Save draft').disabled);
  await enable(true);
  await harness.input(fields('textarea')[1], 'Demo');
  await harness.input(fields('input')[2], 'src/main.ts');
  assert.ok(button(body, 'Save draft').disabled);
  await harness.input(fields('textarea')[4], 'sample');
  const prompt = 'Check\n\nProject summary:\nDemo\n\nSelected public excerpts:\n--- src/main.ts ---\nsample';
  assert.ok(body.textContent.includes(`${prompt.length} / 64000`));
  results.webTasks = { tasks: [{ id: 'demo', title: 'Demo', site: 'gemini', prompt }] };
  await press('Save draft');
  assert.deepEqual(JSON.parse(JSON.stringify(calls.at(-1).input.input.context)), { summary: 'Demo', excerpts: [{ path: 'src/main.ts', text: 'sample' }] });
  assert.equal(fields('textarea')[0].value, prompt);
});

test('Web tasks can revise a draft before sending it to a different app', async () => {
  const { body, calls, results, press } = await studio(compact, {}, true);
  const task = { id: 'sample', site: 'gemini', title: 'Review', prompt: 'Example A' };
  results.webTasks = { tasks: [task] };
  await press('Web tasks');
  const box = elements(body).filter(n => n.localName === 'input')[1];
  box.checked = true;
  await harness.fire(box, 'change');
  await harness.input(elements(body).filter(n => n.localName === 'textarea')[1], 'Unrelated work');
  await click(elements(body).find(n => n.localName === 'button' && n.textContent.includes(task.title)));
  await press('Edit as new task');
  const field = tag => elements(body).find(n => n.localName === tag);
  assert.equal(field('textarea').value, task.prompt);
  await harness.input(field('textarea'), 'Example B');
  await harness.input(field('select'), 'muse');
  results.webTasks = { tasks: [{ ...task, id: 'copy', site: 'muse', prompt: 'Example B' }, task] };
  await press('Save draft');
  assert.equal(calls.at(-1).input.input.action, 'create');
  assert.equal(calls.at(-1).input.input.prompt, 'Example B');
  assert.equal(calls.at(-1).input.input.context, undefined);
  assert.equal(calls.at(-1).input.input.site, 'muse');
  assert.ok(!calls.some(c => c.method === 'openWebPane' || c.method === 'copy'));
});

test('Web tasks exposes an explicit assisted handoff toggle per task', async () => {
  const { body, results, press } = await studio(compact, {}, true);
  const task = { id: 'assist', site: 'claude', title: 'Review', prompt: 'Example', automation: 'off' };
  results.webTasks = { tasks: [task] };
  await press('Web tasks');
  await click(elements(body).find(n => n.localName === 'button' && n.textContent.includes(task.title)));
  assert.match(body.textContent, /Automation is off/);
  await press('Continue anyway: enable fill + submit automation');
  results.webTasks = { tasks: [{ ...task, automation: 'assist' }] };
  await press('Refresh tasks');
  assert.match(body.textContent, /Assisted handoff is on/);
});

test('filter rail docks only in wide panes and respects manual toggles within each mode', async () => {
  let resize;
  class ResizeObserver {
    constructor(notify) { this.notify = notify; }
    observe(target) {
      if (harness.hasClass(target, 'ms-models-layout')) {
        resize = width => this.notify([{ target, contentRect: { width } }]);
      }
    }
    disconnect() {}
  }
  const { body, press } = await studio(compact, {}, false, { ResizeObserver });
  resize(390);
  assert.ok(button(body, 'Show filters'));
  resize(1068);
  assert.ok(button(body, 'Hide filters'));
  resize(870);
  await press('Show filters');
  resize(850);
  assert.ok(button(body, 'Hide filters'));
});

test('large wrapped catalogs cross the message bridge without a provider refresh', async () => {
  const columns = { id: Array.from({ length: 9200 }, (_, i) => `atlas-${i}`), provider: Array(9200).fill(0) };
  const { body, calls } = await studio({ ...compact, columns, metadata: ['x'.repeat(1048576)] }, {}, true);
  assert.match(body.textContent, /9,?200 models/);
  assert.ok(byLabel(body, 'Favorite atlas-0'));
  const request = calls.find(c => c.input.method === 'catalog');
  assert.ok(request.catalogChunks && request.input.input.catalogOnly && !request.input.input.refresh);
});

test('unexpected catalog envelope never replaces the panel; retry accepts a valid compact catalog', async () => {
  const { body, results, press, calls } = await studio({ ok: true, status: 200 });
  assert.match(body.textContent, /Could not load the model catalog/);
  results.catalog = compact;
  await press('Retry');
  assert.ok(byLabel(body, 'Favorite atlas'));
  assert.doesNotMatch(body.textContent, /failed to render|Could not load/);
  assert.equal(calls.filter(c => c.input.method === 'catalog').length, 2);
  assert.ok(calls.every(c => !c.input.input?.refresh));
});

test('failed refresh preserves the last usable catalog; valid empty catalog clears it', async () => {
  const { body, results, press } = await studio(compact);
  for (const response of [null, { models: [null] }, { compact: 1, columns: {} }, { ...compact, columns: { id: ['orphan'] } }]) {
    results.catalog = response;
    await press('Refresh');
    assert.match(body.textContent, /Showing the last loaded catalog/);
    assert.ok(byLabel(body, 'Favorite atlas'));
  }
  results.catalog = { models: [] };
  await press('Retry');
  assert.doesNotMatch(body.textContent, /failed to render|Refresh failed/);
  assert.ok(!byLabel(body, 'Favorite atlas'));
});

test('legacy records without reasons and compact rows without variants still render the badge and inspector', async () => {
  const records = { '["p","atlas"]': { ccfp: { decision: 'match' } }, invalid: null };
  const { body } = await studio(compact, records);
  const row = elements(body).find(n => n.localName === 'tr' && n.textContent.includes('atlas'));
  assert.match(row.textContent, /Insufficient evidence/);
  assert.doesNotMatch(row.textContent, /✓ OK/);
  await click(row);
  assert.ok(byLabel(body, 'Model inspector'));
  assert.doesNotMatch(body.textContent, /failed to render/);
});

test('a failed tab stays isolated; copied diagnostics omit exception contents and retry restores Settings', async () => {
  const { body, calls, press } = await studio(compact);
  const proto = Object.getPrototypeOf(body);
  const listen = proto.addEventListener;
  proto.addEventListener = function (type, handler) {
    if (this.localName === 'select' && type === 'change') {
      throw 'private fixture info /home/private/example';
    }
    return listen.call(this, type, handler);
  };
  await press('Settings');
  proto.addEventListener = listen;
  assert.match(body.textContent, /Settings failed to render/);
  assert.doesNotMatch(body.textContent, /private|Model Studio failed to render/);
  assert.ok(button(body, 'Quick switch'));
  await press('Copy diagnostics');
  const copied = calls.find(c => c.method === 'copy').input.text;
  assert.match(copied, /^Model Studio\nSettings failed to render(?:\n\d+:\d+){1,5}$/);
  await press('Retry');
  assert.ok(button(body, 'Clear history'));
  assert.doesNotMatch(body.textContent, /failed to render/);
  assert.equal(calls.filter(c => c.input.method === 'catalog').length, 1);
});

test('model panel shows detailed diagnostics and copies only safe facts; table keeps the short status', async () => {
  const { body, calls, results, press } = await studio(compact);
  results.generateText = { ok:false, error:{ status:400, hint:'responses_api_required', reason:'InvalidRequest', detail:'private-fixture' } };
  results.quickTestSave = { record:{ providerID:'p', modelID:'atlas', status:'error', httpStatus:400, checkedAt:12345,
    failures:[{ checkedAt:12345, httpStatus:400, reason:'InvalidRequest', hint:'responses_api_required', elapsedMs:73 }] } };
  await press('Quick test atlas');
  await new Promise(setImmediate);
  const row = elements(body).find(n => n.localName === 'tr' && n.textContent.includes('atlas'));
  assert.match(row.textContent, /✕ 400/);
  assert.doesNotMatch(row.textContent, /InvalidRequest|Next step:|private-fixture/);
  await click(row);
  const panel = byLabel(body, 'Model inspector');
  assert.match(panel.textContent, /Endpoint mismatch/);
  assert.match(panel.textContent, /Elapsed: 73 ms/);
  assert.match(panel.textContent, /Next step:.*Responses API/);
  await press('Copy error log');
  const copy = calls.find(c => c.method === 'copy').input.text;
  assert.match(copy, /p\/atlas/);
  assert.match(copy, /InvalidRequest/);
  assert.doesNotMatch(JSON.stringify(calls), /private-fixture/);
  assert.equal(calls.filter(c => c.input.method === 'generateText').length, 1);
});

test('context preflight covers three lengths and inconclusive capabilities stay neutral',async()=>{
 const ref=JSON.stringify(['p','atlas']);const h=await studio(compact,{[ref]:{ref,providerID:'p',modelID:'atlas',ccfp:{decision:'unknown'}}},false,{}, {providerID:'p',modelID:'atlas'});
 h.results.verificationRoute={ok:true,routeFingerprint:'a'.repeat(64),diagnostics:true,endpoint:'responses'};h.results.confirm=false;
 await click(elements(h.body).find(n=>n.localName==='button' && /^Verification/.test(n.textContent)));
 assert.match(h.body.textContent,/Capabilities inconclusive/);
 await h.press('Progressive context · 3');
 assert.match(h.calls.find(c=>c.method==='confirm').input.description,/3 requests/);
 assert.equal(h.calls.filter(x=>x.input?.method==='generateText').length,0);
});
