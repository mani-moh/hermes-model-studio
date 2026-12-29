import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { createRequire } from "node:module";
import { test } from "node:test";
import { StudioStore, parseOptions } from "../plugins/local-model-info/dist/server/storage.js";

const require = createRequire(import.meta.url);
const root = path.join(import.meta.dirname, "..");

function loadEntry() {
  const source = fs.readFileSync(path.join(root, "plugins/local-model-info/gui/init.js"), "utf8");
  let setup;
  const plugin = { defineWindow(fn) { setup = fn; return { current: true }; } };
  const ui = new Proxy({}, { get: (_target, name) => (...args) => ({ kind: name, args }) });
  const module = { exports: {} };
  const localRequire = (request) => request === "@opencode/plugin" ? plugin : request === "@opencode/ui" ? ui : require(request);
  vm.runInNewContext(`(function (require, module, exports) {\n${source}\n})(require, module, module.exports);`, {
    require: localRequire,
    module,
    console,
    setTimeout,
    clearTimeout,
  }, { filename: path.join(root, "plugins/local-model-info/gui/init.js") });
  return setup;
}

test("native OpenCode window bridges embedded Studio RPC and model selection", async () => {
  const setup = loadEntry();
  const registrations = { panels: [], commands: [], pills: [] };
  const signals = [];
  const editors = [];
  const session = { id: "s", serverId: "server", directory: "/workspace", providerId: "p", modelId: "m" };
  const posted = [];
  let messageListener;
  let serverEventListener;
  const setModelCalls = [];
  const opened = [];
  const inApp = [];
  let allowed = true;
  let automationExpression = '';
  const rpcCalls = [];
  const ctx = {
    CreateSignal() {
      const listeners = [];
      const signal = { Fire() { for (const listener of listeners) listener(); }, Version: () => 0, Connect(listener) { listeners.push(listener); } };
      signals.push(signal);
      return signal;
    },
    CreateEditor(initial = "") { const editor = { Text: () => initial, Version: () => 0, SetText() {} }; editors.push(editor); return editor; },
    GetService(name) {
      if (name === 'Browser') return { OpenAsync: async () => ({ DevtoolsAsync: async (_method, params) => { automationExpression = params.expression; return { result: { value: { ok: true, submitted: true, button: 'Send' } } }; } }) };
      if (name === 'Contracts') return { Use: contract => contract === 'browser' ? { Get: () => ({
        canOpen: ref => allowed && ref.key === `${session.serverId}\n${session.id}`,
        open: (ref, url) => inApp.push([ref.id, url]),
      }) } : undefined };
      if (name === "Embeds") return {
        Available: () => true,
        async CreateAsync(options) { posted.push({ kind: "created", options }); return "embed-1"; },
        Close() {},
        PostMessage(id, payload) {
          if (Buffer.byteLength(JSON.stringify(payload)) > 1024 * 1024 || (payload.id === 'reject' && payload.type === 'studio-catalog')) return false;
          posted.push({ kind: "message", id, payload });
          return true;
        },
        Message: { Connect(listener) { messageListener = listener; return { Disconnect() {} }; } },
      };
      if (name === "Server") return {
        RpcAsync: async (_id, method, input, options) => {
          rpcCalls.push({ method, input, options });
          if (method === "catalog") return { ok: true, text: input.invalid ? "not-json" : JSON.stringify({ output: { models: input.large ? ['😀\\"'.repeat(250000)] : [] } }) };
          return { ok: true, json: { ok: true, method } };
        },
        OnEvent: () => ({ Connect(listener) { serverEventListener = listener; } }),
      };
      if (name === "Sessions") return { Get: (id) => id === "s" ? session : null, Routed: () => session, RoutedChanged: { Connect() {} } };
      if (name === "Models") return { List: () => [{ providerId: "p", modelId: "m", name: "Model" }] };
      if (name === "Composer") return { Active: () => true, Model: () => ({ providerId: "p", modelId: "m", name: "Model" }), SetModel: (...args) => setModelCalls.push(args) };
      if (name === "Layout") return { PanelState: () => "visible", OpenPanel() {} };
      if (name === "Dialog") return { ConfirmAsync: async () => true };
      if (name === "System") return { CopyText() {}, OpenExternal(url) { opened.push(url); } };
      if (name === "Toast") return { Show() {} };
      throw new Error(`unexpected service ${name}`);
    },
    AddCommand(value) { registrations.commands.push(value); },
    AddPanel(value) { registrations.panels.push(value); },
    AddComposerPill(value) { registrations.pills.push(value); },
  };
  setup(ctx);
  const view = { Memo: (_key, _version, build) => build() };
  const props = { sessionId: "s", directory: "/workspace", active: true, placement: "side", width: 900, height: 700 };
  const first = registrations.panels[0].render(view, props);
  assert.equal(first.kind, "col", "the first frame should show the embed loading state");
  await new Promise((resolve) => setImmediate(resolve));
  const second = registrations.panels[0].render(view, props);
  assert.equal(second.kind, "embed", "the embedded Studio should render when the host exposes embeds");

  for (const site of ['gemini', 'muse', 'aistudio', 'chatgpt', 'other', '__proto__', 'https://example.com']) {
    await messageListener('embed-1', { type: 'studio-request', id: 'open', method: 'openWebApp', input: { site, prompt: 'private' } });
  }
  assert.deepEqual(opened, ['https://gemini.google.com/app', 'https://muse.ai/', 'https://aistudio.google.com/', 'https://chatgpt.com/']);
  const pane = (site, embed = 'embed-1') => messageListener(embed, { type: 'studio-request', id: 'pane', method: 'openWebPane', input: { site, sessionId: 's', prompt: 'private' } });
  const sendTask = (directory = '/workspace') => messageListener('embed-1', { type: 'studio-request', id: 'task', method: 'rpc', input: { method: 'webTasks', input: { action: 'list' }, directory, server: 'server' } });
  await sendTask();
  assert.equal(rpcCalls.at(-1).method, 'webTasks');
  await sendTask('/another');
  await pane('gemini');
  await pane('muse', 'closed-panel');
  await pane('other');
  await pane('https://example.com');
  session.serverId = 'different';
  await pane('muse');
  await sendTask();
  session.serverId = 'server';
  session.directory = '/another';
  await pane('muse');
  await sendTask();
  session.directory = '/workspace';
  allowed = false;
  await pane('chatgpt');
  assert.deepEqual(inApp, [['s', 'https://gemini.google.com/app']]);
  assert.equal(rpcCalls.filter(c => c.method === 'webTasks').length, 1);
  assert.equal(opened.length, 4, 'never silently open an external browser');

  await messageListener("embed-1", { type: "studio-request", id: "r1", method: "rpc", input: { method: "providersList", input: {}, directory: "/workspace", server: "server" } });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(JSON.stringify(rpcCalls.at(-1)), JSON.stringify({ method: "providersList", input: {}, options: { directory: "/workspace", server: "server", timeout: 300 } }));
  assert.equal(JSON.stringify(posted.at(-1).payload), JSON.stringify({ type: "studio-response", id: "r1", result: { ok: true, method: "providersList" } }));

  await messageListener("embed-1", { type: "studio-request", id: "r2", method: "setModel", input: { providerID: "q", modelID: "other" } });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(setModelCalls, [["q", "other", undefined]]);
  assert.equal(posted.at(-1).payload.result, true);

  await messageListener("embed-1", { type: "studio-request", id: "auto", method: "automateWebPane", input: { site: "chatgpt", sessionId: "s", prompt: "Review this", submit: true } });
  await new Promise((resolve) => setImmediate(resolve));
  assert.match(posted.at(-1).payload.result, /clicked/i);
  assert.match(automationExpression, /buttons\[0\]\.click/);

  await messageListener("embed-1", { type: "studio-request", id: "web", method: "hostCommand", input: { command: "web-tasks" } });
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(posted.some(m => m.payload?.type === "studio-host-command"));

  for (const invalid of [false, true]) {
    await messageListener("embed-1", { type: "studio-request", id: "r3", method: "rpc", input: { method: "catalog", input: { invalid } } });
    await new Promise((resolve) => setImmediate(resolve));
    const reply = posted.at(-1).payload;
    if (invalid) assert.match(reply.error, /invalid server response/);
    else assert.equal(JSON.stringify(reply.result), '{"models":[]}');
  }

  assert.equal(typeof serverEventListener, "function");
  for (const id of ['big', 'reject']) {
    await messageListener('embed-1', { type: 'studio-request', id, method: 'rpc', catalogChunks: true, input: { method: 'catalog', input: { large: true } } });
    await new Promise(resolve => setImmediate(resolve));
    const frames = posted.filter(m => m.payload?.id === id).map(m => m.payload);
    if (id === 'reject') { assert.match(frames[0].error, /transfer failed/); continue; }
    assert.ok(frames.length > 1);
    let json = '';
    for (const frame of frames) {
      assert.equal(frame.offset, json.length);
      assert.ok(frame.text.isWellFormed());
      json += frame.text;
    }
    assert.ok(frames.at(-1).done);
    assert.deepEqual(JSON.parse(json).output.models, ['😀\\"'.repeat(250000)]);
  }
  serverEventListener({ type: "providersUpdated", data: { providerID: "p" } });
  assert.equal(posted.at(-1).payload.type, "studio-event");
});

test("missing and malformed fingerprint reasons are normalized on read, save and import", async () => {
  const ref = JSON.stringify(["p", "m"]);
  const backend = { async get() { return { [ref]: { ccfp: { decision: "match" } } }; }, async set() {} };
  const store = new StudioStore(backend, parseOptions({}));
  assert.deepEqual((await store.listVerifications())[ref].ccfp.reasons, []);
  const saved = await store.saveVerification(ref, { ccfp: { decision: "match", reasons: ["ok", null] } });
  assert.deepEqual(saved.ccfp.reasons, ["ok"]);
  const other = JSON.stringify(["p", "n"]);
  await store.importVerifications({ [other]: { ccfp: { decision: "match", reasons: "bad" } } });
  assert.deepEqual((await store.listVerifications())[other].ccfp.reasons, []);
});
