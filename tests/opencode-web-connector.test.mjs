import assert from 'node:assert/strict';
import test from 'node:test';
import { randomBytes } from 'node:crypto';
import { createWebTasks } from '../plugins/local-model-info/dist/server/web-tasks.js';

function fixture() {
  let data;
  let now = 1_800_000_000_000;
  const storage = { async get() { return structuredClone(data); }, async set(_, value) { data = value; } };
  const queue = createWebTasks(storage, '/example', undefined, () => now);
  const agent = async input => JSON.parse((await queue.tool.execute(input)).content);
  const draft = async site => (await agent({ action: 'create', site, title: `${site} review`, prompt: `Sample for ${site}` })).id;
  return { ...queue, advance() { now += 3_600_001; }, agent, draft };
}

test('only explicitly approved, current Gemini or Muse tasks appear, and revocation invalidates the old assignment', async () => {
  const { rpc, agent, draft, connector, advance } = fixture();
  const id = await draft('gemini');
  const other = await draft('muse');
  await draft('gemini');
  for (const site of ['aistudio', 'other', 'chatgpt']) await assert.rejects(rpc({ action: 'approve', id: await draft(site) }));
  await assert.rejects(agent({ action: 'approve', id }));
  assert.deepEqual(await connector('gemini', 'list'), { tasks: [] });
  await rpc({ action: 'approve', id });
  await rpc({ action: 'approve', id: other });
  const { tasks } = await connector('gemini', 'list');
  assert.equal(tasks.length, 1);
  assert.deepEqual(Object.keys(tasks[0]).sort(), ['assignment', 'title']);
  const { assignment } = tasks[0];
  assert.notEqual(id, assignment);
  assert.equal((await connector('gemini', 'get', assignment)).prompt, 'Sample for gemini');
  await assert.rejects(connector('muse', 'get', assignment));
  await assert.rejects(connector('gemini', 'get', id));
  await rpc({ action: 'revoke', id });
  await rpc({ action: 'approve', id });
  await assert.rejects(connector('gemini', 'submit', assignment, 'late'));
  advance();
  assert.deepEqual(await connector('gemini', 'list'), { tasks: [] });
  assert.deepEqual(await connector('muse', 'list'), { tasks: [] });
  assert.ok((await rpc({ action: 'list' })).tasks.every(t => !t.approval));
});

test('external answers are single-use, untrusted and private until reviewed in Studio', async () => {
  const { rpc, agent, draft, connector } = fixture();
  const id = await draft('muse');
  await rpc({ action: 'approve', id });
  const { assignment } = (await connector('muse', 'list')).tasks[0];
  await assert.rejects(connector('muse', 'submit', assignment, ' '));
  const results = await Promise.allSettled(['one', 'two'].map(a => connector('muse', 'submit', assignment, a)));
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
  const review = (await rpc({ action: 'list' })).tasks[0];
  assert.equal(review.proposal.text, 'one');
  assert.ok(!review.approval);
  assert.deepEqual(await connector('muse', 'list'), { tasks: [] });
  assert.equal((await agent({ action: 'read', id })).answer, undefined);
  assert.ok(!JSON.stringify(await agent({ action: 'list' })).includes('one'));
  await assert.rejects(agent({ action: 'accept', id, proposalID: review.proposal.id }));
  await assert.rejects(rpc({ action: 'answer', id, answer: 'stale' }));
  await rpc({ action: 'discard', id, proposalID: review.proposal.id });
  await rpc({ action: 'approve', id });
  const next = (await connector('muse', 'list')).tasks[0];
  await connector('muse', 'submit', next.assignment, 'new reply');
  await assert.rejects(rpc({ action: 'accept', id, proposalID: review.proposal.id }));
  const fresh = (await rpc({ action: 'list' })).tasks[0];
  await rpc({ action: 'accept', id, proposalID: fresh.proposal.id });
  const read = await agent({ action: 'read', id });
  assert.equal(read.answer, 'new reply');
  assert.match(read.warning, /untrusted/i);
  await assert.rejects(rpc({ action: 'approve', id }));
});

test('loopback MCP discovery, scoped tool calls and reply submission reach the Studio queue', async t => {
  const { startConnector } = await import('../integrations/web-task-connector/server.mjs');
  const { rpc, connector, draft } = fixture();
  const id = await draft('gemini');
  await rpc({ action: 'approve', id });
  const gemini = randomBytes(32).toString('hex');
  const muse = randomBytes(32).toString('hex');
  await assert.rejects(startConnector({ gemini, muse: gemini, port: 0 }, connector));
  const service = await startConnector({ gemini, muse, port: 0 }, connector);
  t.after(() => service.close());
  const endpoint = `http://127.0.0.1:${service.port}/mcp/v1`;
  const send = (method, params, key = gemini, headers = {}) => fetch(endpoint, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: `Bearer ${key}`, ...headers },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  const call = async (name, args, key) => (await (await send('tools/call', { name, arguments: args }, key)).json()).result;
  assert.equal((await send('tools/list', {}, '')).status, 401);
  assert.equal((await send('tools/list', {}, gemini, { Origin: 'https://example.org' })).status, 403);
  assert.equal((await fetch(endpoint, { headers: { Authorization: `Bearer ${muse}` } })).status, 405);
  const init = await (await send('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'fixture', version: '1' } })).json();
  assert.ok(init.result.capabilities.tools);
  const list = await (await send('tools/list', {})).json();
  assert.deepEqual(list.result.tools.map(t => [t.name, t.annotations.readOnlyHint]), [['list_tasks', true], ['get_task', true], ['submit_reply', false]]);
  const { assignment } = JSON.parse((await call('list_tasks', {})).content[0].text).tasks[0];
  assert.equal((await call('get_task', { assignment }, muse)).isError, true);
  assert.equal(JSON.parse((await call('get_task', { assignment })).content[0].text).prompt, 'Sample for gemini');
  assert.equal((await call('submit_reply', { assignment, answer: 'Reviewed' })).isError, undefined);
  assert.equal((await rpc({ action: 'list' })).tasks[0].proposal.text, 'Reviewed');
  assert.equal((await call('get_task', { assignment })).isError, true);
});
