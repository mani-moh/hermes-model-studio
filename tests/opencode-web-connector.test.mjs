import assert from 'node:assert/strict';
import test from 'node:test';
import { randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import plugin from '../plugins/local-model-info/index.js';
import { createWebTasks } from '../plugins/local-model-info/dist/server/web-tasks.js';
import { startWebTaskMcp } from '../plugins/local-model-info/dist/server/web-task-mcp.js';
import { webApps } from '../plugins/local-model-info/dist/shared/web-tasks.js';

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

test('official web app registry exposes fixed URLs and safe handoff metadata', async () => {
  assert.ok(webApps.length >= 15);
  for (const app of webApps) {
    if (app.site !== 'other') assert.match(app.url, /^https:\/\//);
    assert.ok(app.label.length > 2);
    assert.ok(['manual', 'connector'].includes(app.mode));
    if (app.site !== 'other') assert.match(app.termsURL, /^https:\/\//);
  }
  assert.equal(webApps.find(app => app.site === 'gemini')?.mode, 'connector');
  assert.equal(webApps.find(app => app.site === 'gemini')?.automationPolicy, 'experimental-submit');
  assert.equal(webApps.find(app => app.site === 'chatgpt')?.mode, 'manual');
});

test('agent handoff returns an OpenCode-ready prompt without submitting it', async () => {
  const { agent, draft } = fixture();
  const id = await draft('chatgpt');
  const handoff = await agent({ action: 'handoff', id });
  assert.equal(handoff.url, 'https://chatgpt.com/');
  assert.equal(handoff.mode, 'manual');
  assert.equal(handoff.prompt, 'Sample for chatgpt');
  assert.match(handoff.instructions, /submit it yourself/i);
});

test('assisted handoff is explicit per task and remains copy-and-open only', async () => {
  const { rpc, agent } = fixture();
  const created = await agent({ action: 'create', site: 'claude', title: 'Assist', prompt: 'Public example', automation: 'assist' });
  const task = (await rpc({ action: 'list' })).tasks[0];
  assert.equal(task.automation, 'assist');
  const handoff = await agent({ action: 'handoff', id: created.id });
  assert.equal(handoff.automation, 'assist');
  assert.equal(handoff.automationPolicy, 'experimental-submit');
  assert.match(handoff.warning, /never fills|never signs in|never submits/i);
  await rpc({ action: 'automation', id: created.id, automation: 'off' });
  assert.equal((await rpc({ action: 'list' })).tasks[0].automation, 'off');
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
  const { rpc, connector, draft } = fixture();
  const id = await draft('gemini');
  await rpc({ action: 'approve', id });
  const gemini = randomBytes(32).toString('hex');
  const muse = randomBytes(32).toString('hex');
  await assert.rejects(startWebTaskMcp(connector, { MODEL_STUDIO_GEMINI_MCP_TOKEN: gemini, MODEL_STUDIO_MUSE_MCP_TOKEN: gemini }));
  await assert.rejects(startWebTaskMcp(connector, { MODEL_STUDIO_GEMINI_MCP_TOKEN: 'short' }));
  assert.equal(await startWebTaskMcp(connector, {}), undefined);
  const service = await startWebTaskMcp(connector, {
    MODEL_STUDIO_GEMINI_MCP_TOKEN: gemini, MODEL_STUDIO_MUSE_MCP_TOKEN: muse, MODEL_STUDIO_MCP_PORT: '0',
  });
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

test('bundled plugin limits the receiver to the configured project and app, and keeps manual tasks available', async t => {
  const require = createRequire(new URL('../plugins/local-model-info/package.json', import.meta.url));
  const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
  const { StreamableHTTPClientTransport } = require('@modelcontextprotocol/sdk/client/streamableHttp.js');
  const token = randomBytes(32).toString('hex');
  const before = process.env;
  process.env = { ...before, MODEL_STUDIO_MCP_DIRECTORY: process.cwd(), MODEL_STUDIO_MCP_PORT: '0', MODEL_STUDIO_GEMINI_MCP_TOKEN: token };
  delete process.env.MODEL_STUDIO_MUSE_MCP_TOKEN;
  delete process.env.MODEL_STUDIO_MCP_WORKSPACE_ID;
  const disposers = [];
  t.after(async () => { process.env = before; for (const dispose of disposers.reverse()) await dispose(); });
  async function setup(directory, workspaceID) {
    const data = new Map();
    let rpc, tool;
    const dispose = await plugin.setup({
      location: { directory, workspaceID }, storage: { async get(k) { return structuredClone(data.get(k)); }, async set(k,v) { data.set(k, structuredClone(v)); } },
      rpc: { register(_, handlers) { rpc = handlers.webTasks; } },
      tool: { transform(fn) { fn({ add(def) { if (def.name === 'web-task') tool = def; } }); } },
    });
    disposers.push(dispose);
    return { rpc, tool };
  }
  const create = { action: 'create', site: 'gemini', title: 'Review', prompt: 'Public example' };
  for (const [dir, ws] of [[process.cwd() + '-other'], [process.cwd(), 'other']]) {
    const { rpc } = await setup(dir, ws);
    const off = await rpc(create);
    assert.equal(off.receiver, undefined);
    await assert.rejects(rpc({ action: 'approve', id: off.tasks[0].id }));
  }
  const { rpc, tool } = await setup(process.cwd());
  const { receiver, tasks: [{ id }] } = await rpc(create);
  assert.deepEqual(receiver.sites, ['gemini']);
  assert.ok(receiver.port > 0);
  assert.ok(!JSON.stringify(receiver).includes(token));
  process.env.MODEL_STUDIO_MCP_PORT = String(receiver.port);
  const conflict = await setup(process.cwd());
  assert.equal((await conflict.rpc(create)).receiver, undefined);
  const muse = (await rpc({ ...create, site: 'muse' })).tasks[0];
  await assert.rejects(rpc({ action: 'approve', id: muse.id }));
  await rpc({ action: 'approve', id });
  const client = new Client({ name: 'local-fixture', version: '1' });
  disposers.push(() => client.close());
  await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${receiver.port}/mcp/v1`), {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
  }));
  const call = async (name, args) => JSON.parse((await client.callTool({ name, arguments: args })).content[0].text);
  const { tasks: [{ assignment }] } = await call('list_tasks', {});
  assert.equal((await call('get_task', { assignment })).prompt, create.prompt);
  assert.equal((await call('submit_reply', { assignment, answer: 'Local review' })).status, 'awaiting_review');
  const read = async () => JSON.parse((await tool.execute({ action: 'read', id })).content);
  assert.equal((await read()).answer, undefined);
  const task = (await rpc({ action: 'list' })).tasks.find(t => t.id === id);
  await rpc({ action: 'accept', id, proposalID: task.proposal.id });
  assert.equal((await read()).answer, 'Local review');
});
