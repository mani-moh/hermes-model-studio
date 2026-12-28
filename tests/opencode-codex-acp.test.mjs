import test from 'node:test';
import assert from 'node:assert/strict';
import { createCodexAcpLanguageModel } from '../plugins/local-model-info/dist/server/codex-acp-provider.js';

const upstream = {
  baseURL: 'https://responses.fixture.invalid/v1',
  apiKey: 'fixture-acp-secret',
  headers: { 'x-provider-route': 'fixture-route' },
};

const agent = String.raw`
let buffer = '';
const out = value => process.stdout.write(JSON.stringify(value) + '\n');
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => {
  buffer += chunk;
  for (;;) {
    const end = buffer.indexOf('\n');
    if (end < 0) break;
    const line = buffer.slice(0, end);
    buffer = buffer.slice(end + 1);
    if (!line) continue;
    const request = JSON.parse(line);
    const reply = result => out({ jsonrpc: '2.0', id: request.id, result });
    if (request.method === 'initialize') {
      reply({ protocolVersion: 1, agentCapabilities: { promptCapabilities: { image: true } }, authMethods: [{ id: 'gateway', name: 'gateway' }] });
    } else if (request.method === 'authenticate') {
      const gateway = request.params?._meta?.gateway;
      if (gateway?.baseUrl !== 'https://responses.fixture.invalid/v1' || gateway?.headers?.Authorization !== 'Bearer fixture-acp-secret') throw new Error('missing gateway route');
      if (gateway.headers['x-provider-route'] !== 'fixture-route') throw new Error('missing provider header');
      if (process.env.INITIAL_AGENT_MODE !== 'read-only') throw new Error('not read-only');
      if (process.env.CODEX_HOME !== require('node:path').join(process.cwd(), 'codex-home')) throw new Error('not isolated');
      if (Object.keys(process.env).some(key => /OPENAI_API_KEY|CODEX_API_KEY/.test(key))) throw new Error('credential inherited in environment');
      reply({});
    } else if (request.method === 'session/new') {
      if (request.params?._meta?.codex?.ephemeral !== true) throw new Error('session was not ephemeral');
      if (request.params?.mcpServers?.length !== 0) throw new Error('unexpected MCP servers');
      if (request.params?.configOptions?.[0]?.value !== 'fixture/model') throw new Error('wrong model');
      reply({ sessionId: 'fixture-session', modes: { currentModeId: 'read-only', availableModes: [{ id: 'read-only', name: 'Read only' }] } });
    } else if (request.method === 'session/prompt') {
      const blocks = request.params?.prompt ?? [];
      const text = blocks.filter(item => item.type === 'text').map(item => item.text).join('\n');
      if (!text.includes('[user]') || !text.includes('Describe this image')) throw new Error('prompt text missing');
      const image = blocks.find(item => item.type === 'image');
      if (!image || image.mimeType !== 'image/png' || image.data !== 'iVBORw==') throw new Error('inline image missing');
      out({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'fixture-session', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'fixture response' } } } });
      reply({ stopReason: 'end_turn' });
    } else if (request.method === 'session/cancel') {
      reply({});
    } else {
      out({ jsonrpc: '2.0', id: request.id, error: { code: -32601, message: 'not implemented' } });
    }
  }
});
`;

const opts = {
  prompt: [{ role: 'user', content: [
    { type: 'text', text: 'Describe this image' },
    { type: 'file', mediaType: 'image/png', data: new Uint8Array([137, 80, 78, 71]), filename: 'sample.png' },
  ] }],
};

test('Codex ACP routes through the selected Responses gateway with an isolated fresh read-only session and inline image', async () => {
  const model = createCodexAcpLanguageModel('fixture/model', undefined, upstream, 2_000, {
    command: process.execPath,
    args: ['-e', agent],
  });
  const result = await model.doGenerate(opts);
  assert.deepEqual(result.content, [{ type: 'text', text: 'fixture response' }]);
  assert.equal(result.finishReason.unified, 'stop');
});

test('Codex ACP rejects unsafe routes and hides upstream errors', async () => {
  const unsafe = createCodexAcpLanguageModel('fixture/model', undefined, {
    baseURL: 'http://provider.fixture.invalid/v1', apiKey: 'fixture-acp-secret',
  });
  await assert.rejects(unsafe.doStream(opts), /HTTPS \(or loopback HTTP\)/);
  const missing = createCodexAcpLanguageModel('fixture/model');
  await assert.rejects(missing.doStream(opts), /selected Responses provider/);
});


test('ACP rejects a failed spawn, timeout and credential-bearing protocol failures safely', async () => {
  const model = (launch, ms = 2000) => createCodexAcpLanguageModel('fixture/model', undefined, upstream, ms, launch);
  await assert.rejects(model({command: 'nonexistent-studio-test-program'}).doGenerate(opts), /could not start/);
  await assert.rejects(model({command:process.execPath,args:['-e','setInterval(()=>{},500)']}, 100).doGenerate(opts), /timed out/);
  const failed = agent.replace("reply({ stopReason: 'end_turn' });", `out({jsonrpc:'2.0', id:request.id,error:{code:-32603,message:'fixture-acp-secret'}});`);
  await assert.rejects(model({command:process.execPath,args:['-e',failed]}).doGenerate(opts), e => /could not complete/.test(e.message) && !e.message.includes(upstream.apiKey));
});

test('ACP stops hanging agents and cleans up isolated homes on abort and stream cancellation', async () => {
  const fs = await import('node:fs');
  const hang = agent.replace("text: 'fixture response'", 'text: process.cwd()').replace("reply({ stopReason: 'end_turn' });", 'setInterval(()=>{},500);');
  for (const abort of [true,false]) {
    const control = new AbortController();
    const model = createCodexAcpLanguageModel('fixture/model',control.signal,upstream,3000,{command:process.execPath,args:['-e',hang]});
    const reader = (await model.doStream(opts)).stream.getReader();
    await reader.read(); await reader.read();
    const home = (await reader.read()).value.delta;
    assert.ok(fs.existsSync(home));
    if (abort) {
      control.abort();
      await assert.rejects(reader.read(), { name:'AbortError' });
    } else await reader.cancel();
    const until = Date.now()+3000;
    while (fs.existsSync(home) && Date.now()<until) await new Promise(r=>setTimeout(r,15));
    assert.equal(fs.existsSync(home),false);
  }
});
