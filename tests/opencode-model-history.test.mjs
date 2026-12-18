import test from 'node:test';
import assert from 'node:assert/strict';
import plugin from '../plugins/local-model-info/index.js';

async function setup(t) {
  const hooks = [];
  const dispose = await plugin.setup({
    rpc: { register: async () => {} },
    session: { hook: async (name, handle, scope) => hooks.push({ name, handle, scope }) },
  });
  t.after(dispose);
  return async (name, providerID, payload) => {
    const event = { model: { providerID, id: 'gpt-6.3-astra' }, kind: 'primary', ...payload };
    for (const hook of hooks) {
      if (hook.name === name && (!hook.scope?.providerID || hook.scope.providerID === providerID)) await hook.handle(event);
    }
    return event;
  };
}

const request = (body, endpoint = 'responses', signal) => new Request(`https://fixture.invalid/v1/${endpoint}`, {
  method: 'POST', body: JSON.stringify(body), signal,
  headers: { 'content-type': 'application/json', 'x-fixture': 'intact', 'content-length': String(Buffer.byteLength(JSON.stringify(body))) },
});
const turns = count => Array.from({ length: count }, (_, i) => [
  { role: 'user', content: `question ${i}` }, { role: 'assistant', content: `answer ${i}` },
]).flat();

test('OpenCode collapses only outgoing long Xingchi Responses bodies and keeps every earlier item', async t => {
  const send = await setup(t);
  const input = [{ role: 'system', content: 'system' }, { role: 'developer', content: 'policy' }, ...turns(109), { role: 'user', content: 'latest' }];
  const body = { input, model: 'gpt-6.3-astra', stream: true, reasoning: { effort: 'high' } };
  const controller = new AbortController();
  const original = request(body, 'responses', controller.signal);
  const { request: sent } = await send('http.request', 'xingchic', { request: original });
  assert.notEqual(sent, original, 'long requests need a transport-only rewrite');
  assert.deepEqual(await original.json(), body);
  const result = await sent.clone().json();
  assert.deepEqual(result.input.slice(0, 2), input.slice(0, 2));
  assert.deepEqual(result.input.slice(3), input.slice(-81));
  assert.equal(result.input[2].role, 'user');
  const text = result.input[2].content[0].text;
  assert.match(text, /EARLIER TRANSCRIPT/);
  assert.deepEqual(text.split('\n').filter(line => /^\d+: /.test(line)).map(line => JSON.parse(line.slice(line.indexOf(' ') + 1))), input.slice(2, -81));
  assert.deepEqual({ ...result, input }, body);
  assert.equal(sent.headers.get('x-fixture'), 'intact');
  assert.equal(sent.headers.has('content-length'), false);
  assert.equal((await send('http.request', 'xingchic', { request: sent })).request, sent);
  controller.abort();
  assert.ok(sent.signal.aborted);
});

test('79 model blocks, unrelated providers and other endpoints are untouched', async t => {
  const send = await setup(t);
  for (const [provider, req] of [
    ['xingchi', request({ input: turns(79) })], ['other', request({ input: turns(110) })],
    ['xingchic', request({ input: turns(110) }, 'embeddings')], ['xingchi', request({ input: 'hello' })],
  ]) {
    assert.equal((await send('http.request', provider, { request: req })).request, req);
    assert.equal(req.bodyUsed, false);
  }
});

test('80 model blocks trigger collapse and grouped Responses calls stay with their outputs', async t => {
  const send = await setup(t);
  const input = Array.from({ length: 80 }, (_, i) => [
    { type: 'reasoning', summary: [] }, { type: 'function_call', call_id: `c${i}`, name: 'read', arguments: '{}' },
    { type: 'function_call_output', call_id: `c${i}`, output: `${i}` },
  ]).flat();
  for (const id of ['xingchi', 'xingchi-astra', 'cpa-local-codex']) {
    const frame = JSON.stringify({ type: 'response.create', input });
    const result = JSON.parse((await send('experimental.ws.send', id, { frame })).frame);
    assert.deepEqual(result.input.slice(1), input.slice(120));
  }
  input.push({ type: 'function_call_output', call_id: 'c39', output: 'late result' });
  const response = await send('http.request', 'xingchi', { request: request({ input }) });
  const result = await response.request.json();
  assert.deepEqual(result.input.slice(1), input.slice(117));
});

test('Chat Completions keeps structured tool pairs, developer instructions and the latest user message', async t => {
  const send = await setup(t);
  const messages = [{ role: 'developer', content: 'instructions' }, ...turns(61), ...Array.from({ length: 40 }, (_, i) => [
    { role: 'assistant', tool_calls: [{ id: `k${i}`, type: 'function', function: { name: 'read', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: `k${i}`, content: 'result' },
  ]).flat(), { role: 'user', content: 'continue' }];
  const event = await send('http.request', 'xingchic', { request: request({ messages }, 'chat/completions') });
  const wire = await event.request.json();
  assert.deepEqual(wire.messages[0], messages[0]);
  assert.match(wire.messages[1].content, /EARLIER TRANSCRIPT/);
  assert.deepEqual(wire.messages.slice(2), messages.slice(-81));
});
