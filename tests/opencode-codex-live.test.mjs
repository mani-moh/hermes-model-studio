import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createCodexAcpLanguageModel } from '../plugins/local-model-info/dist/server/codex-acp-provider.js';
import { createCliLanguageModel } from '../plugins/local-model-info/dist/server/cli-provider.js';

// Uses the installed Codex binary, with a loopback-only fixture and dummy credentials.
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
const prompt = [{ role: 'user', content: [{ type: 'text', text: 'Use fixture_lookup.' }, { type: 'file', mediaType: 'image/png', data: png }] }];
const tools = [{ type: 'function', name: 'fixture_lookup', description: 'Return fixture value', inputSchema: { type: 'object', properties: { key: { type: 'string' } }, required: ['key'] } }];
for (const mode of ['cli','acp']) test(`real Codex ${mode} sends selected model and image to loopback Responses`, {skip: !process.env.STUDIO_TEST_CODEX, timeout: 45000}, async t => {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    if (req.url !== '/v1/responses') { res.writeHead(404).end(); return; }
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    requests.push({body, headers: req.headers});
    const group = body.tools?.find(tool => tool.name === 'mcp__opencode_tools');
    const name = (group?.tools ?? body.tools)?.find(tool => tool.name?.endsWith('fixture_lookup'))?.name;
    const item = name && requests.length === 1
      ? { type: 'function_call', ...(group ? {namespace: group.name} : {}), name, call_id: 'call_lookup', arguments: '{"key":"abc"}', id: 'fc_1', status: 'completed' }
      : { type: 'message', id: 'msg_1', role: 'assistant', status: 'completed', content: [{type:'output_text',text:'fixture OK', annotations:[]}] };
    const response = { id: 'resp_1', object:'response', model:body.model, created_at: 1780000000 };
    res.writeHead(200, {'Content-Type':'text/event-stream'});
    const send = (type, fields) => res.write(`event: ${type}\ndata: ${JSON.stringify({type,...fields})}\n\n`);
    send('response.created',{response:{...response,status:'in_progress',output:[]}});
    send('response.output_item.done',{output_index:0,item});
    send('response.completed',{response:{...response,status:'completed',output:[item],usage:{input_tokens:21,output_tokens:7,total_tokens:28,input_tokens_details:{cached_tokens:4},output_tokens_details:{reasoning_tokens:2}}}});
    res.end();
  });
  await new Promise(resolve => server.listen(0,'127.0.0.1',resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const route = {baseURL:`http://127.0.0.1:${server.address().port}/v1`,apiKey:'local-fixture',headers:{'x-studio-test':'pass'}};
  const model = mode === 'acp' ? createCodexAcpLanguageModel('fixture/custom-model',undefined,route,15000) : createCliLanguageModel('codex-cli','fixture/custom-model',undefined,15000,route);
  const first = await model.doGenerate({prompt, tools: mode === 'acp' ? tools : []});
  assert.equal(requests[0].body.model,'fixture/custom-model');
  assert.equal(requests[0].headers.authorization,'Bearer local-fixture');
  assert.equal(requests[0].headers['x-studio-test'],'pass');
  assert.match(JSON.stringify(requests[0].body.input),/input_image/);
  if (mode === 'cli') return assert.equal(first.content.at(-1).text,'fixture OK');
  assert.equal(first.finishReason.unified,'tool-calls');
  const call = first.content.at(-1);
  assert.equal(call.toolName,'fixture_lookup');
  assert.deepEqual(JSON.parse(call.input),{key:'abc'});
  const second = await model.doGenerate({prompt:[...prompt,{role:'assistant',content:[{...call,input:JSON.parse(call.input)}]}, {role:'tool',content:[{type:'tool-result',toolCallId:call.toolCallId,toolName:call.toolName,output:{type:'text',value:'fixture-result-42'}}]}],tools});
  assert.equal(requests.length,2);
  assert.notEqual(requests[0].headers['session-id'],requests[1].headers['session-id']);
  assert.match(JSON.stringify(requests[1].body.input),/fixture-result-42/);
  assert.match(second.content.at(-1).text,/fixture OK$/);
  assert.equal(second.usage.inputTokens.total,21);
  assert.equal(second.usage.outputTokens.total,7);
});
