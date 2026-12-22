const assert = require('node:assert/strict');
const { test } = require('node:test');
const { createHermesHarness, plain, flush } = require('./hermes-gui-harness.cjs');
const { elements, button, field, click, input, until, hasClass, fire } = require('./model-studio-harness.cjs');

async function untilAsync(predicate, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.ok(predicate(), `Condition did not settle within ${timeoutMs}ms`);
}

test('composer verification fits nonzero viewport-edge anchors and closes when its anchor moves', async t => {
  const h = await createHermesHarness();
  t.after(() => h.dispose());
  h.exports.default.register(h.ctx);
  h.mount('titleBar.right', 'studio');
  await until(() => h.calls.some(call => call.method === 'model.options'));
  await flush();
  const composer = h.mount('composer.top', 'studio');
  await until(() => composer.node.textContent.includes('Check model'));
  const trigger = button(composer.node, 'Check model');
  const popover = () => elements(h.document).find(node => node.id === 'ms-hermes-check-popover');
  trigger.getBoundingClientRect = () => ({ left: 40, top: 100, right: 140, bottom: 128, width: 100, height: 28 });
  await click(trigger);
  assert.equal(popover().style.top, '134px', 'Near the top edge the controls must open below the button');
  assert.equal(popover().style['max-height'], '480px');
  await fire(popover(), 'scroll');
  assert.ok(popover(), 'Scrolling the verification controls must keep them open');
  await fire(composer.node, 'scroll');
  assert.equal(popover(), undefined, 'Ancestor scrolling invalidates the captured anchor');
  trigger.getBoundingClientRect = () => ({ left: 40, top: 700, right: 140, bottom: 728, width: 100, height: 28 });
  await click(trigger);
  assert.equal(popover().style.bottom, '106px');
  assert.equal(popover().style['max-height'], '480px');
  await fire(h.window, 'resize');
  assert.equal(popover(), undefined, 'Resizing invalidates the captured anchor');
  h.window.innerHeight = 240;
  trigger.getBoundingClientRect = () => ({ left: 40, top: 100, right: 140, bottom: 128, width: 100, height: 28 });
  await click(trigger);
  assert.equal(popover().style['max-height'], '98px', 'Short viewports must limit height to the available space');
  composer.dispose();
  assert.equal((h.window.listeners.get('resize') ?? []).length, 0);
  assert.equal((h.document.listeners.get('scroll') ?? []).length, 0);
});

test('Hermes search accepts the displayed provider/model identifier', async t => {
  const h = await createHermesHarness();
  t.after(() => h.dispose());
  h.exports.default.register(h.ctx);
  h.mount('titleBar.right', 'studio');
  await until(() => h.calls.some(call => call.method === 'model.options'));
  await flush();
  h.registrations.get('palette:models-info').data.run();
  await until(() => h.document.body.textContent.includes('Fixture X'));
  const dialog = elements(h.document).find(node => hasClass(node, 'ms-studio-dialog'));
  const rows = () => elements(dialog).filter(node => hasClass(node, 'ms-row'));
  await input(field(dialog, 'Search models and providers'), 'p/x');
  await flush();
  // until() polls setImmediate ticks only — too short for the real 150ms debounce; poll the real clock first.
  for (let i = 0; i < 200; i++) { if (rows().length === 1 && rows()[0].textContent.includes('p/x')) break; await new Promise(r => setTimeout(r, 10)); }
  await until(() => rows().length === 1 && rows()[0].textContent.includes('p/x'));
  assert.equal(rows().length, 1, 'Pasting the visible identifier must retain exactly its model');
  assert.ok(rows()[0].textContent.includes('p/x'));
  await input(field(dialog, 'Search models and providers'), 'p/not-present');
  await flush();
  for (let i = 0; i < 200; i++) { if (rows().length === 0) break; await new Promise(r => setTimeout(r, 10)); }
  await until(() => rows().length === 0);
  assert.equal(rows().length, 0);
});

test('Models tab quick test uses a bounded probe and shows TPS or a useful failure detail', async t => {
  const results = [
    { ok: true, text: 'OK', metrics: { completionTokens: 2, tokensPerSecond: 20, tokenCountSource: 'provider' } },
    { ok: false, error: { status: 401, detail: 'Provider authentication failed. Check its local credentials.' } },
  ];
  const h = await createHermesHarness({ rpc: { generateText: async () => results.shift() } });
  t.after(() => h.dispose());
  h.exports.default.register(h.ctx);
  h.mount('titleBar.right', 'studio');
  await until(() => h.calls.some(call => call.method === 'model.options'));
  await flush();
  h.registrations.get('palette:models-info').data.run();
  await until(() => h.document.body.textContent.includes('Fixture X'));
  const dialog = elements(h.document).find(node => hasClass(node, 'ms-studio-dialog'));
  await click(button(dialog, 'Quick test Fixture X'));
  await until(() => dialog.textContent.includes('20 t/s'));
  const testCall = h.calls.find(call => call.params?.method === 'generateText');
  assert.deepEqual(testCall.params.input.model, { providerID: 'p', id: 'x' });
  assert.equal(testCall.params.input.maxOutputTokens, 12);
  assert.ok(testCall.params.input.prompt.length <= 40, 'Quick probe prompt must stay tiny');
  await click(button(dialog, 'Quick test Fixture X'));
  await until(() => dialog.textContent.includes('Provider authentication failed'));
});

test('installed acceptance requires working search and clicks only a visible matching row', async t => {
  const fs = require('node:fs');
  const vm = require('node:vm');
  const source = fs.readFileSync(require.resolve('../scripts/check-hermes-installed.js'), 'utf8');
  async function run(covered, inertSearch = false) {
    let inspected = '', closed = false, visibleRows = 1;
    const row = {
      textContent: 'p/x', contains: node => node === row,
      getBoundingClientRect: () => ({ x: 0, y: 0, width: 100, height: 20 }),
      getAttribute: () => null, click: () => { inspected = 'p/x'; },
    };
    const slug = { textContent: 'p/x', closest: () => row };
    const search = { value: '', dispatchEvent() { if (!inertSearch) visibleRows = !this.value || this.value === 'p/x' ? 1 : 0; } };
    const table = { getAttribute: () => String(visibleRows) };
    const drawer = { get textContent() { return inspected; }, querySelector: () => ({ options: [0, 1, 2, 3], disabled: false }) };
    const tab = { click() {}, dispatchEvent() {}, getAttribute: () => 'true' };
    const popover = { textContent: 'CCFP', querySelectorAll: () => [], querySelector: () => ({ click() {} }) };
    const dialog = {
      querySelectorAll: selector => selector === '.ms-model-slug' && visibleRows ? [slug] : [],
      querySelector: selector => {
        if (selector === 'table[aria-rowcount]') return table;
        if (selector === '.ms-model-slug') return visibleRows ? slug : null;
        if (selector.startsWith('input[')) return search;
        if (selector === 'tr.ms-row') return covered || inertSearch ? row : { click: () => { inspected = 'wrong/model'; } };
        if (selector === '.ms-drawer') return inspected && drawer;
        if (selector.startsWith('#ms-tab-')) return tab;
        if (selector.startsWith('[role=tabpanel]')) return { hidden: false, textContent: 'Panel' };
        if (selector === '[aria-label="Close Model Studio"]') return { click: () => { closed = true; } };
        return null;
      },
    };
    let opened = false;
    const document = {
      body: {}, elementFromPoint: () => covered ? null : row,
      querySelector: selector => {
        if (selector === '.ms-studio-dialog[open]') return opened ? dialog : null;
        if (selector === '.ms-hermes-composer button') return { click: () => { opened = true; } };
        if (selector.includes('ms-hermes-check-popover')) return selector.startsWith('#') ? popover : { click() {} };
        return null;
      },
    };
    try {
      return await vm.runInNewContext(source, { document, Event: class {}, KeyboardEvent: class {},
        MutationObserver: class { observe() {} disconnect() {} }, setTimeout: callback => setTimeout(callback, 0), clearTimeout });
    } finally {
      assert.equal(closed, true, 'Acceptance must close its dialog even on failure');
      assert.equal(search.value, '', 'Acceptance must restore the search');
    }
  }
  await t.test('matching row is clicked even when the first row differs', async () => {
    assert.equal((await run(false)).checks.searchModels, 1);
  });
  await t.test('covered matching row cannot pass acceptance', async () => {
    await assert.rejects(run(true), /hidden or covered/);
  });
  await t.test('inert input events cannot pass search acceptance', async () => {
    await assert.rejects(run(false, true), /Hermes UI did not settle: empty search results/);
  });
});

test('Webapp dialogs escape the hidden title-bar slot and are removed on disposal', async t => {
  const h = await createHermesHarness();
  t.after(() => h.dispose());
  h.exports.default.register(h.ctx);
  const shell = h.mount('titleBar.right', 'studio');
  shell.node.hidden = true;
  await until(() => h.calls.some(call => call.method === 'model.options'));
  await flush();
  h.registrations.get('palette:models-info').data.run();
  await until(() => elements(h.document).some(node => hasClass(node, 'ms-studio-dialog')));
  const dialog = elements(h.document).find(node => hasClass(node, 'ms-studio-dialog'));
  for (let parent = dialog.parentNode; parent; parent = parent.parentNode) {
    assert.notEqual(parent, shell.node, 'A modal inside the hidden Webapp title bar cannot be seen or clicked');
  }
  await click(button(dialog, 'Close Model Studio'));
  assert.ok(!elements(h.document).some(node => hasClass(node, 'ms-studio-dialog')));
  h.dispose();
  assert.ok(!elements(h.document).some(node => hasClass(node, 'ms-hermes-shell')));
});

test('Hermes RPC and cancellation retain the captured source, profile, chat and request id', async t => {
  let finish;
  const h = await createHermesHarness({ rpc: { catalog: () => new Promise(resolve => { finish = resolve; }) } });
  t.after(() => h.dispose());
  const bridge = h.exports.createHermesHost(h.ctx);
  await until(() => bridge.current());
  const target = bridge.current();
  const controller = new AbortController();
  const pending = target.call('catalog', {}, { signal: controller.signal });
  const rejected = assert.rejects(pending, { name: 'AbortError' });
  await until(() => finish);
  h.changeSession();
  controller.abort();
  await rejected;
  const call = h.calls.find(item => item.params?.method === 'catalog');
  const cancel = h.calls.find(item => item.method === 'plugin.model-studio.cancel' && item.params.request_id === call.params.request_id);
  assert.deepEqual(call.route, { connectionId: 'aws', mode: 'remote', profile: 'work', targetProfile: 'remote-work' });
  assert.equal(call.params.session_id, 's1');
  assert.equal(call.params.workspace, '/srv/project');
  assert.ok(cancel, 'Cancellation must reach the backend owning the pending request');
  assert.deepEqual(cancel.route, call.route);
  finish(h.data);
  await assert.rejects(target.call('providerRemove', { providerID: 'p' }), /session|changed|active/i);
});

test('model switching awaits native confirmation, preserves deferred picks, and scopes every reasoning level to the chat', async t => {
  let confirmRequest;
  const h = await createHermesHarness({
    switchModel: async params => params.confirm_expensive_model ? { deferred: true } : { confirm_required: true, confirm_message: 'Expensive model' },
    confirm: async options => { confirmRequest = options; if (options.isStale()) return false; const result = await options.requestConfirmed(); options.finish?.(result); return true; },
  });
  t.after(() => h.dispose());
  const bridge = h.exports.createHermesHost(h.ctx);
  await until(() => bridge.current()?.screen.composer.model());
  const target = bridge.current();
  const selected = await target.screen.composer.setModel({ providerID: 'p', modelID: 'x', variant: 'max' });
  assert.equal(selected, true);
  assert.equal(h.confirms.length, 1);
  assert.equal(target.screen.composer.model().variant, 'max');
  assert.ok(h.notices.some(item => /next turn|queued/i.test(item.message)), 'Deferred selection must remain visibly queued');
  const switches = h.calls.filter(call => call.method === 'config.set' && call.params.key === 'model');
  assert.equal(switches.length, 2);
  assert.equal(switches[0].params.session_id, 's1');
  assert.match(switches[0].params.value, /^x --provider p --session(?: --reasoning max)?$/);
  assert.equal(switches[1].params.confirm_expensive_model, true);
  h.native.requestProfile = async (route, method, params) => { h.calls.push({ route: plain(route), method, params: plain(params) }); return { value: params.value }; };
  for (const variant of ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']) {
    assert.equal(await target.screen.composer.setVariant(variant), true);
    const call = h.calls.at(-1);
    assert.equal(call.params.key, 'reasoning');
    assert.equal(call.params.value, variant);
    assert.equal(call.params.session_id, 's1');
    assert.equal(call.params.scope, 'session');
  }
  h.changeSession();
  assert.equal(confirmRequest.isStale(), true);
  await assert.rejects(confirmRequest.requestConfirmed(), /session|changed|active/i);
});

test('native registrations mount the existing dialog, inspector, settings, side panel and composer popover', async t => {
  const h = await createHermesHarness({ supportsAnthropic: true });
  t.after(() => h.dispose());
  h.exports.default.register(h.ctx);
  const shell = h.mount('titleBar.right', 'studio');
  await until(() => h.calls.some(call => call.method === 'model.options'));
  await flush();
  h.registrations.get('palette:models-info').data.run();
  await until(() => elements(h.document).some(node => hasClass(node, 'ms-studio-dialog')));
  const dialog = elements(h.document).find(node => hasClass(node, 'ms-studio-dialog'));
  await until(() => dialog.textContent.includes('Fixture X'));
  assert.equal(elements(dialog).filter(node => node.getAttribute('role') === 'tab').length, 3);
  await click(button(dialog, 'Favorite Fixture X'));
  await until(() => h.calls.some(call => call.params?.method === 'preferencesUpdate'));
  assert.deepEqual(h.calls.find(call => call.params?.method === 'preferencesUpdate').params.input, { favorites: ['["p","x"]'] });
  await click(elements(dialog).find(node => hasClass(node, 'ms-row')));
  assert.ok(dialog.textContent.includes('API endpoint'));
  const endpoint = field(dialog, 'API endpoint for Fixture X');
  assert.ok([...endpoint.options].some(option => option.value === 'anthropic-messages'));
  await input(endpoint, 'anthropic-messages');
  await until(() => h.calls.some(call => call.params?.method === 'modelEndpointSet' && call.params.input.mode === 'anthropic-messages'));
  await click(button(dialog, 'Close inspector'));
  await click(elements(dialog).find(node => node.id === 'ms-tab-providers'));
  assert.ok(dialog.textContent.includes('Add provider'));
  await click(elements(dialog).find(node => node.id === 'ms-tab-verification'));
  assert.ok(dialog.textContent.includes('Style'));
  assert.doesNotMatch(dialog.textContent, /Verify free models|Pause queue/);
  await click(button(dialog, 'Dock side'));
  const workspace = [...h.registrations.entries()].find(([key]) => key.startsWith('workspace:'))?.[1];
  assert.ok(workspace, 'Dock must open a native Hermes tool panel');
  const side = h.mountReact(workspace.render());
  await until(() => side.node.textContent.includes('Fixture X'));
  const settings = h.mountReact(h.settingsPages.get('model-studio').render());
  await until(() => elements(settings.node).some(node => node.getAttribute('aria-label') === 'Universal reasoning efforts'));
  assert.doesNotMatch(settings.node.textContent, /Auto-verify|Background check concurrency|Verification expiry window|Treat unverified/);
  await input(field(settings.node, 'Default provider config scope'), 'project');
  assert.equal(h.settings.defaultProviderScope, 'project');
  assert.equal(field(settings.node, 'Artificial Analysis API key').type, 'password');
  const composer = h.mount('composer.top', 'studio');
  await until(() => composer.node.textContent.includes('Check model'));
  await click(button(composer.node, 'Check model'));
  const popover = elements(h.document).find(node => hasClass(node, 'ms-popover'));
  assert.ok(popover);
  for (let parent = popover.parentNode; parent; parent = parent.parentNode) {
    assert.notEqual(parent, composer.node, 'Verification actions must escape the clipped composer');
  }
  assert.ok(popover.textContent.includes('Run both'));
  assert.equal(elements(h.document).filter(node => node.localName === 'iframe').length, 0);
  assert.equal(h.calls.filter(call => call.params?.method === 'generateText').length, 0);
});

test('slash equivalents consume only exact Studio commands and retain attached or ordinary drafts', async t => {
  const h = await createHermesHarness();
  t.after(() => h.dispose());
  h.exports.default.register(h.ctx);
  h.mount('titleBar.right', 'studio');
  await until(() => h.calls.some(call => call.method === 'model.options'));
  await flush();
  const { handler } = h.registrations.get('composer.middleware:commands').data;
  for (const text of ['/models-info', '/add-provider', '/remove-provider', '/verify-model']) assert.equal(await handler({ text }), null);
  for (const draft of [{ text: 'hello' }, { text: '/models-info extra' }, { text: '/models-info', attachments: [{}] }]) assert.equal(await handler(draft), draft);
});

test('disabling native Studio disposes roots, host subscriptions and pending backend work', async () => {
  const h = await createHermesHarness();
  h.exports.default.register(h.ctx);
  const shell = h.mount('titleBar.right', 'studio');
  await until(() => h.calls.some(call => call.method === 'model.options'));
  await flush();
  h.registrations.get('palette:models-info').data.run();
  await until(() => h.document.body.textContent.includes('Fixture X'));
  assert.ok(h.listeners > 0);
  h.dispose();
  assert.equal(h.listeners, 0);
  assert.equal(h.timers.size, 0);
  assert.equal(shell.node.childNodes.length, 0);
});

test('native preferences persist through the pinned owner without widening the public Studio RPC contract', async t => {
  const h = await createHermesHarness();
  t.after(() => h.dispose());
  const bridge = h.exports.createHermesHost(h.ctx);
  await until(() => bridge.current());
  const { client } = bridge.current().session.server;
  assert.deepEqual(plain(await client.studioPreferences.get()), { favorites: [] });
  await client.studioPreferences.set({ favorites: ['["p","x"]'] });
  const call = h.calls.find(item => item.params?.method === 'preferencesUpdate');
  assert.deepEqual(call.params.input, { favorites: ['["p","x"]'] });
  assert.equal(call.route.targetProfile, 'remote-work');
  assert.equal(client.rpc().preferencesUpdate, undefined);
});

test('refused model changes leave the shared Studio dialog open until a later accepted native result', async t => {
  let answer;
  const h = await createHermesHarness({ switchModel: () => new Promise(resolve => { answer = resolve; }) });
  t.after(() => h.dispose());
  h.exports.default.register(h.ctx);
  const shell = h.mount('titleBar.right', 'studio');
  await until(() => h.calls.some(call => call.method === 'model.options'));
  await flush();
  h.registrations.get('palette:models-info').data.run();
  await until(() => h.document.body.textContent.includes('Fixture X'));
  await click(button(h.document.body, 'Use'));
  await until(() => answer);
  assert.ok(h.document.body.textContent.includes('Fixture X'), 'Async switch must not close the picker optimistically');
  answer({ ok: false, message: 'Model refused' });
  await flush();
  assert.ok(h.document.body.textContent.includes('Fixture X'), 'Refused switch must leave the picker open');
  assert.ok(h.notices.some(item => item.kind === 'error'));
});

test('declining Hermes expensive-model confirmation keeps the picker open without a second rejection toast', async t => {
  const h = await createHermesHarness({ switchModel: async () => ({ confirm_required: true, confirm_message: 'Expensive' }) });
  t.after(() => h.dispose());
  h.exports.default.register(h.ctx);
  const shell = h.mount('titleBar.right', 'studio');
  await until(() => h.calls.some(call => call.method === 'model.options'));
  await flush();
  h.registrations.get('palette:models-info').data.run();
  await until(() => h.document.body.textContent.includes('Fixture X'));
  await click(button(h.document.body, 'Use'));
  await untilAsync(() => h.confirms.length === 1);
  await flush();
  assert.ok(h.document.body.textContent.includes('Fixture X'));
  assert.equal(h.notices.filter(item => item.kind === 'error').length, 0);
  assert.equal(h.calls.filter(item => item.method === 'config.set').length, 1);
});

test('generation RPC leaves startup and transport headroom around the request deadline', async t => {
  const h = await createHermesHarness({ rpc: { generateText: async () => ({ ok: true, text: 'OK' }) } });
  t.after(() => h.dispose());
  const bridge = h.exports.createHermesHost(h.ctx);
  await until(() => bridge.current());
  await bridge.current().call('generateText', { prompt: 'Say OK', maxOutputTokens: 12, model: { providerID: 'p', id: 'x' } });
  const call = h.calls.find(item => item.params?.method === 'generateText');
  assert.equal(call.timeoutMs, 270_000, 'Let the 255s worker report its result before the bridge deadline');
});

test('declining an inspector selection restores the same Studio dialog and inspector', async t => {
  const h = await createHermesHarness({ switchModel: async () => ({ confirm_required: true, confirm_message: 'Expensive' }) });
  t.after(() => h.dispose());
  h.exports.default.register(h.ctx);
  h.mount('titleBar.right', 'studio');
  await until(() => h.calls.some(call => call.method === 'model.options'));
  await flush();
  h.registrations.get('palette:models-info').data.run();
  await until(() => h.document.body.textContent.includes('Fixture X'));
  const dialog = elements(h.document).find(node => hasClass(node, 'ms-studio-dialog'));
  await click(elements(dialog).find(node => hasClass(node, 'ms-row')));
  await click(button(dialog, 'Use model'));
  await untilAsync(() => h.confirms.length === 1);
  await flush();
  assert.ok(elements(h.document).includes(dialog), 'Cancellation must restore the original dialog, not dispose it');
  assert.ok(dialog.open, 'The Studio dialog must be modal again after cancellation');
  assert.ok(button(dialog, 'Use model'), 'Keep the inspector and its pending selection');
  assert.equal(h.notices.filter(item => item.kind === 'error').length, 0);
  assert.equal(h.calls.filter(item => item.method === 'config.set').length, 1);
});

test('deferred selection survives old metadata and unqualified events until its own route confirms the selected model', async t => {
  const h = await createHermesHarness({ switchModel: async () => ({ deferred: true }) });
  t.after(() => h.dispose());
  const bridge = h.exports.createHermesHost(h.ctx);
  await until(() => bridge.current()?.screen.composer.model());
  const target = bridge.current();
  await target.screen.composer.setModel({ providerID: 'p', modelID: 'queued', variant: 'low' });
  h.emit({ type: 'session.info', session_id: 's1', data: { model: 'x', provider: 'p' } });
  await flush();
  assert.equal(target.screen.composer.model().modelID, 'queued');
  assert.equal(target.screen.composer.model().variant, 'low');
  await target.screen.composer.setModel({ providerID: 'p', modelID: 'x', variant: 'max' });
  h.emit({ type: 'session.info', session_id: 's1', data: { model: 'x', provider: 'p', reasoning_effort: 'high' } });
  await flush();
  assert.equal(target.screen.composer.model().variant, 'max', 'Old effort metadata must not overwrite a deferred same-model pick');
});

test('visit guards reject old handles when a chat is left and reopened and ambiguous owners fail closed', async t => {
  const h = await createHermesHarness();
  t.after(() => h.dispose());
  const bridge = h.exports.createHermesHost(h.ctx);
  await until(() => bridge.current());
  const old = bridge.current();
  h.changeSession('s2');
  await until(() => bridge.current()?.sessionID === 's2');
  h.changeSession('s1');
  await until(() => bridge.current()?.sessionID === 's1');
  await assert.rejects(old.screen.composer.setModel({ providerID: 'p', modelID: 'x' }), /session|changed|active/i);
  h.state.focusedSessionOwner.set(null);
  assert.equal(bridge.current(), undefined);
  assert.equal(h.calls.filter(call => call.method === 'config.set').length, 0);
});

test('composer and native row badges update from exact Hermes evidence and ignore archived OpenCode history', async t => {
  const h = await createHermesHarness();
  t.after(() => h.dispose());
  const ref = '["p","x"]';
  const record = { ref, providerID: 'p', modelID: 'x', label: 'Reference X', probability: .8, mismatch: 'match',
    decision: 'match', matches: [], free: false, source: 'manual', attempts: 1, checkedAt: Date.now(), provenance: { host: 'hermes' } };
  h.records[JSON.stringify(['opencode', ref])] = { ...record, provenance: { host: 'opencode' } };
  h.exports.default.register(h.ctx);
  h.mount('titleBar.right', 'studio');
  await until(() => h.calls.some(call => call.method === 'model.options'));
  await flush();
  const composer = h.mount('composer.top', 'studio');
  await until(() => composer.node.textContent.includes('Check model'));
  let decoration = h.registrations.get('modelMenu.row:verification').data.decorate({ provider: 'p', model: 'x' });
  assert.ok(!decoration?.badge, 'Imported evidence must not badge an unverified native model');
  h.records[ref] = record;
  h.emit({ type: 'plugin.model-studio.verificationUpdated', connectionId: 'aws', profile: 'remote-work', payload: { ref } });
  await until(() => composer.node.textContent.includes('Reference X'));
  decoration = h.registrations.get('modelMenu.row:verification').data.decorate({ provider: 'p', model: 'x' });
  assert.match(decoration.badge, /Reference X/);
});

test('disable cancels pending generation and abort listeners are removed without dispatching later work', async () => {
  let finish;
  const h = await createHermesHarness({ rpc: { generateText: () => new Promise(resolve => { finish = resolve; }) } });
  const bridge = h.exports.createHermesHost(h.ctx);
  await until(() => bridge.current());
  const target = bridge.current();
  const signal = target.session.server.client.studioSignal;
  const pending = target.call('generateText', { prompt: 'synthetic fixture', model: { providerID: 'p', id: 'x', variant: 'high' } }, { signal });
  const rejected = assert.rejects(pending, { name: 'AbortError' });
  await until(() => finish);
  h.dispose();
  await rejected;
  assert.equal(signal.aborted, true, 'Disable must abort detector downloads and backoff through the shared signal');
  const request = h.calls.find(item => item.params?.method === 'generateText');
  assert.ok(h.calls.some(item => item.method === 'plugin.model-studio.cancel' && item.params.request_id === request.params.request_id));
  finish({ ok: true, text: 'fixture' });
  await flush();
  await assert.rejects(target.call('verificationSave', {}), /session|changed|active/i);
  assert.equal(h.listeners, 0);
});

test('Webapp REST fallback is captured to the exact ambient owner and cancellation stays on that owner', async t => {
  const h = await createHermesHarness();
  t.after(() => h.dispose());
  h.native.profileRoutes = async () => { throw new Error('No Desktop registry in Webapp'); };
  h.native.request = async (method, params) => method === 'model.options' ? { provider: 'p', model: 'x' } : { value: 'high' };
  let finish;
  const restCalls = [];
  h.ctx.rest = async (path, options) => {
    restCalls.push({ path, ...plain(options) });
    if (path === '/cancel') return { ok: true };
    return new Promise(resolve => { finish = resolve; });
  };
  const bridge = h.exports.createHermesHost(h.ctx);
  await until(() => bridge.current());
  const target = bridge.current();
  const pending = target.call('catalog', { catalogOnly: true });
  const rejected = assert.rejects(pending, { name: 'AbortError' });
  await until(() => finish);
  h.changeSession();
  await rejected;
  assert.equal(restCalls[0].path, '/rpc');
  assert.equal(restCalls[0].method, 'POST');
  assert.equal(restCalls[0].body.session_id, 's1');
  assert.equal(restCalls[0].body.workspace, '/srv/project');
  assert.equal(restCalls[1].path, '/cancel');
  assert.equal(restCalls[1].body.request_id, restCalls[0].body.request_id);
  finish(h.data);
  h.state.connectionId.set('different');
  await assert.rejects(target.call('settingsUpdate', { aaUsePro: false }), /session|changed|active/i);
});

test('a pinned RPC failure cannot retry on ambient REST and duplicate profile routes cannot acquire a target', async t => {
  const h = await createHermesHarness();
  t.after(() => h.dispose());
  const bridge = h.exports.createHermesHost(h.ctx);
  await until(() => bridge.current());
  const target = bridge.current();
  h.native.requestProfile = async () => { throw new Error('Pinned backend unavailable'); };
  await assert.rejects(target.call('catalog', {}), /Pinned backend unavailable/);
  h.native.profileRoutes = async () => [
    { connectionId: 'aws', mode: 'remote', profile: 'work', targetProfile: 'a' },
    { connectionId: 'aws', mode: 'remote', profile: 'work', targetProfile: 'b' },
  ];
  h.changeSession();
  await flush();
  assert.equal(bridge.current(), undefined);
});

test('a focused remote tile never forwards the ambient machine workspace to its backend', async t => {
  const h = await createHermesHarness({ rpc: { providerSave: async () => ({ ok: true }) } });
  t.after(() => h.dispose());
  h.state.connectionId.set('local');
  h.state.profile.set('default');
  h.state.activeSessionId.set('primary');
  h.state.cwd.set('C:\\Users\\fixture\\local-project');
  const bridge = h.exports.createHermesHost(h.ctx);
  await until(() => bridge.current());
  await bridge.current().call('providerSave', { providerID: 'p', baseURL: 'https://fixture.invalid', scope: 'project' });
  const call = h.calls.find(item => item.params?.method === 'providerSave');
  assert.equal(call.route.connectionId, 'aws');
  assert.equal(call.params.session_id, 's1');
  assert.equal(call.params.workspace, undefined, 'Backend must derive a secondary tile workspace from its own session');
});

test('composer contributions show controls only for their own live chat', async t => {
  const h = await createHermesHarness();
  t.after(() => h.dispose());
  h.exports.default.register(h.ctx);
  await until(() => h.calls.some(call => call.method === 'model.options'));
  await flush();
  h.sdk.useComposerSession = () => ({ sessionId: null, storedSessionId: null });
  const draft = h.mount('composer.top', 'studio');
  assert.equal(draft.node.textContent.includes('Check model'), false, 'Fresh drafts cannot target a different focused chat');
  h.sdk.useComposerSession = () => ({ sessionId: 'other', storedSessionId: 'other-stored' });
  const other = h.mount('composer.top', 'studio');
  assert.equal(other.node.textContent.includes('Check model'), false);
});

test('native Settings confirms history removal and cancellation preserves saved evidence', async t => {
  const h = await createHermesHarness();
  t.after(() => h.dispose());
  h.records['["p","x"]'] = { ref: '["p","x"]', providerID: 'p', modelID: 'x', label: null, probability: null,
    decision: 'failed', matches: [], free: false, source: 'manual', attempts: 1, checkedAt: Date.now() };
  h.exports.default.register(h.ctx);
  const shell = h.mount('titleBar.right', 'studio');
  await until(() => h.calls.some(call => call.method === 'model.options'));
  await flush();
  const settings = h.mountReact(h.settingsPages.get('model-studio').render());
  await until(() => !button(settings.node, 'Clear history').disabled);
  await click(button(settings.node, 'Clear history'));
  await until(() => h.document.body.textContent.includes('Clear verification history?'));
  await click(button(h.document.body, 'Cancel'));
  assert.equal(Object.keys(h.records).length, 1);
  assert.equal(h.calls.filter(call => call.params?.method === 'verificationClear').length, 0);
  await click(button(settings.node, 'Clear history'));
  await click(button(h.document.body, 'Clear all'));
  await until(() => Object.keys(h.records).length === 0);
  assert.equal(h.calls.filter(call => call.params?.method === 'verificationClear').length, 1);
});

test('reopening Model Studio reuses a fresh catalog and analysis while explicit refresh, invalidation and failed-load retry reload', async t => {
  const h = await createHermesHarness();
  t.after(() => h.dispose());
  h.exports.default.register(h.ctx);
  h.mount('titleBar.right', 'studio');
  await until(() => h.calls.some(call => call.method === 'model.options'));
  await flush();
  const catalogCalls = () => h.calls.filter(call => call.params?.method === 'catalog').length;
  const analysisCalls = () => h.calls.filter(call => call.params?.method === 'analysis').length;
  const dialog = () => elements(h.document).find(node => hasClass(node, 'ms-studio-dialog'));
  const reopen = async () => {
    h.registrations.get('palette:models-info').data.run();
    await until(() => dialog()?.textContent.includes('Fixture X'));
    await flush();
  };

  await reopen();
  assert.equal(catalogCalls(), 1);
  assert.equal(analysisCalls(), 1);

  await click(button(dialog(), 'Close Model Studio'));
  assert.equal(dialog(), undefined);
  await reopen();
  assert.equal(catalogCalls(), 1, 'Passive reopen inside the freshness window must not refetch the catalog');
  assert.equal(analysisCalls(), 1, 'Passive reopen inside the freshness window must not refetch analysis');

  await click(button(dialog(), 'Refresh'));
  await until(() => catalogCalls() === 2 && analysisCalls() === 2);
  await flush();
  assert.equal(catalogCalls(), 2, 'Explicit refresh always reloads the catalog');
  assert.equal(analysisCalls(), 2, 'Explicit refresh always reloads analysis');

  h.emit({ type: 'plugin.model-studio.catalogUpdated', connectionId: 'aws', profile: 'work', payload: {} });
  await until(() => catalogCalls() === 3);
  await flush();
  assert.equal(catalogCalls(), 3, 'A catalogUpdated event invalidates the cached catalog');

  const beforeFailure = catalogCalls();
  h.handlers.catalog = async () => { throw new Error('catalog down'); };
  h.emit({ type: 'plugin.model-studio.catalogUpdated', connectionId: 'aws', profile: 'work', payload: {} });
  await until(() => catalogCalls() === beforeFailure + 1);
  await flush();
  h.handlers.catalog = async () => plain(h.data);
  await click(button(dialog(), 'Close Model Studio'));
  await reopen();
  assert.equal(catalogCalls(), beforeFailure + 2, 'A failed catalog load must retry on the next passive open');

  await click(button(dialog(), 'Close Model Studio'));
  await reopen();
  assert.equal(catalogCalls(), beforeFailure + 2, 'The successful retry restarts the freshness window');
});

test('catalog-only endpoint refresh does not satisfy the next full catalog load', async t => {
  const h = await createHermesHarness({ now: 1_000_000 });
  const bridge = h.exports.createHermesHost(h.ctx);
  await until(() => bridge.current());
  const store = h.exports.getStudioStore(bridge.current().session);
  t.after(() => { store.dispose(); h.dispose(); });

  await store.loadCatalog(false, true, true);
  await store.loadCatalog(false);
  const catalogCalls = h.calls.filter(call => call.params?.method === 'catalog');
  assert.equal(catalogCalls.length, 2);
  assert.equal(catalogCalls[0].params.input.catalogOnly, true);
  assert.equal(catalogCalls[1].params.input.catalogOnly, undefined, 'The next passive load must fetch the full catalog');
});

test('passive catalog freshness expires at 5 minutes using the controllable clock', async t => {
  const h = await createHermesHarness({ now: 1_000_000 });
  const bridge = h.exports.createHermesHost(h.ctx);
  await until(() => bridge.current());
  const store = h.exports.getStudioStore(bridge.current().session);
  t.after(() => { store.dispose(); h.dispose(); });
  const catalogCalls = () => h.calls.filter(call => call.params?.method === 'catalog').length;

  await store.loadCatalog(false);
  h.setNow(1_299_999);
  await store.loadCatalog(false);
  assert.equal(catalogCalls(), 1, 'A fresh catalog remains reusable before expiry');
  h.setNow(1_300_000);
  await store.loadCatalog(false);
  assert.equal(catalogCalls(), 2, 'The catalog is fetched again at the 5-minute boundary');
});

test('only loaded, disconnected, or cached stale analysis responses remain fresh', async t => {
  const responses = [
    { status: 'Loaded', models: [] },
    { status: 'Not connected', models: [] },
    { status: 'Artificial Analysis HTTP 429', models: [{ id: 'cached' }], stale: true },
    { status: 'Artificial Analysis unavailable', models: [], stale: true },
    { status: 'Loaded', models: [] },
    { status: 'Could not resolve AA authentication', models: [] },
    { status: 'Not connected', models: [] },
    { status: 'Loaded', models: 'invalid' },
    { status: 'Not connected', models: [] },
  ];
  const h = await createHermesHarness({ rpc: { analysis: async () => responses.shift() }, now: 1_000_000 });
  const bridge = h.exports.createHermesHost(h.ctx);
  await until(() => bridge.current());
  const store = h.exports.getStudioStore(bridge.current().session);
  t.after(() => { store.dispose(); h.dispose(); });
  const analysisCalls = () => h.calls.filter(call => call.params?.method === 'analysis').length;
  const force = () => store.loadAnalysis(true);

  await store.loadAnalysis();
  await store.loadAnalysis();
  assert.equal(analysisCalls(), 1, 'Loaded results are fresh');
  await force();
  await store.loadAnalysis();
  assert.equal(analysisCalls(), 2, 'Not connected is a resolved, reusable state');
  await force();
  await store.loadAnalysis();
  assert.equal(analysisCalls(), 3, 'Cached stale models remain reusable');
  await force();
  await store.loadAnalysis();
  assert.equal(analysisCalls(), 5, 'Unavailable responses retry on the next passive load');
  await force();
  await store.loadAnalysis();
  assert.equal(analysisCalls(), 7, 'Unresolved credentials retry on the next passive load');
  await force();
  await store.loadAnalysis();
  assert.equal(analysisCalls(), 9, 'Malformed responses are not cached as fresh');
});

test('provider discovery setting changes reload the catalog locally and on settings events', async t => {
  const h = await createHermesHarness();
  const bridge = h.exports.createHermesHost(h.ctx);
  await until(() => bridge.current());
  const store = h.exports.getStudioStore(bridge.current().session);
  t.after(() => { store.dispose(); h.dispose(); });
  await store.loadSettings();
  const catalogCalls = () => h.calls.filter(call => call.params?.method === 'catalog');

  await store.updateSettings({ providerDiscoverOverrides: { p: false } });
  await until(() => catalogCalls().length === 1);
  assert.equal(catalogCalls()[0].params.input.refresh, false);

  h.settings.providerDiscoverOverrides = { p: true };
  h.emit({ type: 'plugin.model-studio.settingsUpdated', connectionId: 'aws', profile: 'work', payload: { updatedAt: 'now' } });
  await until(() => catalogCalls().length === 2);
  assert.equal(catalogCalls()[1].params.input.refresh, false);
});

test('refreshProviders refreshes only its requested provider and does not refresh every catalog endpoint again', async t => {
  const h = await createHermesHarness({ rpc: { providerRefresh: async () => ({ updatedProviderIds: ['p'] }) } });
  const bridge = h.exports.createHermesHost(h.ctx);
  await until(() => bridge.current());
  const store = h.exports.getStudioStore(bridge.current().session);
  t.after(() => { store.dispose(); h.dispose(); });

  await store.loadCatalog(false);
  await store.refreshProviders('p');
  const calls = h.calls.filter(call => call.method === 'plugin.model-studio.call');
  const refreshes = calls.filter(call => call.params.method === 'providerRefresh');
  const catalogs = calls.filter(call => call.params.method === 'catalog');
  assert.equal(refreshes.length, 1);
  assert.deepEqual(refreshes[0].params.input, { providerID: 'p', clearCache: true });
  assert.equal(catalogs.length, 2, 'The fresh frontend catalog cache must be bypassed after provider refresh');
  assert.equal(catalogs[1].params.input.refresh, false, 'The catalog RPC must reuse refreshed provider metadata');
});

test('providerSave uses its discovered catalog without a second all-provider metadata refresh', async t => {
  const h = await createHermesHarness({ rpc: { providerSave: async () => ({ ok: true }) } });
  const bridge = h.exports.createHermesHost(h.ctx);
  await until(() => bridge.current());
  const store = h.exports.getStudioStore(bridge.current().session);
  t.after(() => { store.dispose(); h.dispose(); });

  await store.loadCatalog(false);
  await store.saveProvider({ providerID: 'p', baseURL: 'https://fixture.invalid', discover: true });
  const calls = h.calls.filter(call => call.method === 'plugin.model-studio.call');
  assert.equal(calls.filter(call => call.params.method === 'providerSave').length, 1);
  assert.equal(calls.filter(call => call.params.method === 'providerRefresh').length, 0);
  const catalogs = calls.filter(call => call.params.method === 'catalog');
  assert.equal(catalogs.length, 2, 'The fresh frontend catalog cache must be bypassed after provider save');
  assert.equal(catalogs[1].params.input.refresh, false, 'The catalog RPC must reuse discovered provider metadata');
});

test('providerEndpointSet updates the provider wire protocol and refreshes providers and catalog', async t => {
  let endpoint = { mode: 'auto', effective: 'chat-completions', source: 'provider', editable: true };
  const h = await createHermesHarness({ rpc: {
    providerEndpointSet: async input => {
      endpoint = { ...endpoint, effective: input.apiMode, source: 'provider' };
      return { ok: true, message: `Provider endpoint set to ${input.apiMode}.`, apiMode: input.apiMode };
    },
    endpointResolve: async () => ({ ...endpoint }),
  } });
  const bridge = h.exports.createHermesHost(h.ctx);
  await until(() => bridge.current());
  const store = h.exports.getStudioStore(bridge.current().session);
  t.after(() => { store.dispose(); h.dispose(); });

  await store.loadCatalog(false);
  const model = { providerID: 'p', id: 'x' };
  assert.equal((await store.resolveEndpoint(model)).effective, 'chat-completions');
  const providersBefore = h.calls.filter(call => call.params?.method === 'providersList').length;
  const res = await store.setProviderEndpoint({ providerID: 'p', apiMode: 'responses' });
  assert.equal(res.ok, true);
  assert.equal(res.apiMode, 'responses');
  assert.equal((await store.resolveEndpoint(model)).effective, 'responses', 'Provider default changes must invalidate cached model endpoint results');
  const calls = h.calls.filter(call => call.method === 'plugin.model-studio.call');
  const sets = calls.filter(call => call.params.method === 'providerEndpointSet');
  assert.equal(sets.length, 1);
  assert.deepEqual(sets[0].params.input, { providerID: 'p', apiMode: 'responses' });
  assert.equal(h.calls.filter(call => call.params?.method === 'providersList').length, providersBefore + 1);
  assert.equal(calls.filter(call => call.params.method === 'catalog').length, 2, 'The fresh frontend catalog cache must be bypassed after endpoint change');
  assert.equal(calls.filter(call => call.params.method === 'endpointResolve').length, 2, 'Endpoint resolution must be repeated after the provider default changes');
  endpoint = { ...endpoint, effective: 'chat-completions' };
  h.emit({ type: 'plugin.model-studio.providersUpdated', connectionId: 'aws', profile: 'work', payload: {} });
  assert.equal((await store.resolveEndpoint(model)).effective, 'chat-completions', 'Provider updates from another store or host must also invalidate endpoint results');
  assert.equal(h.calls.filter(call => call.params?.method === 'endpointResolve').length, 3);
});

test('provider updates bypass an in-flight endpoint resolution request', async t => {
  let endpointCalls = 0;
  let releaseFirst;
  const h = await createHermesHarness({ rpc: {
    endpointResolve: async () => {
      endpointCalls += 1;
      if (endpointCalls === 1) return new Promise(resolve => { releaseFirst = resolve; });
      return { mode: 'auto', effective: 'responses', source: 'provider', editable: true };
    },
  } });
  const bridge = h.exports.createHermesHost(h.ctx);
  await until(() => bridge.current());
  const store = h.exports.getStudioStore(bridge.current().session);
  t.after(() => { store.dispose(); h.dispose(); });

  const model = { providerID: 'p', id: 'x' };
  const first = store.resolveEndpoint(model);
  await until(() => endpointCalls === 1);
  h.emit({ type: 'plugin.model-studio.providersUpdated', connectionId: 'aws', profile: 'work', payload: {} });
  const second = store.resolveEndpoint(model);
  await until(() => endpointCalls === 2, 'provider update must not reuse the old in-flight endpoint request');
  assert.equal((await second).effective, 'responses');
  releaseFirst({ mode: 'auto', effective: 'chat-completions', source: 'metadata', editable: true });
  assert.equal((await first).effective, 'chat-completions');
});

const AA_INDEX = 'artificial_analysis_intelligence_index';
function aaRecord(overrides = {}) {
  return { id: 'aa-one', slug: 'shared-a', name: 'Shared', creator: 'Fixture', version: '5',
    evaluations: { [AA_INDEX]: 42 }, costPerTask: 1, speed: 10, latency: 1, releaseDate: null,
    reasoning: false, openWeights: false, trustedAccess: false, openrouterID: null, ...overrides };
}
function catalogRow(base, providerID, id, name) {
  return { ...plain(base), providerID, provider: providerID, id, name, selectionKey: `${providerID}/${id}`,
    metadata: {}, endpoint: { mode: 'auto', effective: 'chat-completions', source: 'metadata', editable: true } };
}
const refOf = (providerID, id) => JSON.stringify([providerID, id]);
function enriched(store, providerID, id) {
  return store.enrichedModels().find(model => model.providerID === providerID && model.id === id);
}

test('manual AA pin resolves an ambiguous alias per provider, recomputes rank, and removal restores automatic matching', async t => {
  const h = await createHermesHarness();
  const bridge = h.exports.createHermesHost(h.ctx);
  await until(() => bridge.current());
  const store = h.exports.getStudioStore(bridge.current().session);
  t.after(() => { store.dispose(); h.dispose(); });
  h.data.models = [catalogRow(h.data.models[0], 'p', 'shared', 'Shared P'), catalogRow(h.data.models[0], 'q', 'shared', 'Shared Q')];
  h.data.providers = [{ id: 'p', status: 'Loaded', limits: null }, { id: 'q', status: 'Loaded', limits: null }];
  h.handlers.analysis = async () => ({ status: 'Loaded', models: [
    aaRecord({ id: 'aa-one', slug: 'shared-a', name: 'Shared', evaluations: { [AA_INDEX]: 42 } }),
    aaRecord({ id: 'aa-two', slug: 'shared-b', name: 'Shared', evaluations: { [AA_INDEX]: 0 } }),
    aaRecord({ id: 'aa-dup', slug: 'dup-a', name: 'Dup A' }),
    aaRecord({ id: 'aa-dup', slug: 'dup-b', name: 'Dup B' }),
  ] });
  await store.loadCatalog(false, false, true);
  await store.loadAnalysis(true);
  await store.loadSettings();
  // Ambiguous exact alias: no automatic match for either provider.
  assert.equal(enriched(store, 'p', 'shared').analysis, undefined);
  assert.equal(enriched(store, 'q', 'shared').analysis, undefined);

  await store.updateSettings({ aaMatch: { providerID: 'p', modelID: 'shared', id: 'aa-two' } });
  const update = h.calls.filter(call => call.params?.method === 'settingsUpdate').at(-1);
  assert.deepEqual(update.params.input, { aaMatch: { providerID: 'p', modelID: 'shared', id: 'aa-two' } });
  const pinned = enriched(store, 'p', 'shared');
  assert.equal(pinned.analysis.id, 'aa-two');
  assert.equal(pinned.matchMethod, 'Manual correction');
  assert.equal(store.rankedModels().find(model => modelRefOf(model) === refOf('p', 'shared')).rank, 1, 'A measured zero score ranks; it is not treated as missing');
  assert.equal(enriched(store, 'q', 'shared').analysis, undefined, 'Pinning one provider leaves the other automatic');

  // A fresh settings read keeps the pin.
  await store.loadSettings();
  assert.equal(store.settings().aaMatches[refOf('p', 'shared')], 'aa-two');

  // Stale and nonunique saved IDs resolve to nothing: no invented score or rank.
  await store.updateSettings({ aaMatch: { providerID: 'q', modelID: 'shared', id: 'aa-missing' } });
  assert.equal(enriched(store, 'q', 'shared').analysis, undefined);
  assert.equal(store.rankedModels().find(model => modelRefOf(model) === refOf('q', 'shared')).rank, null);
  await store.updateSettings({ aaMatch: { providerID: 'q', modelID: 'shared', id: 'aa-dup' } });
  assert.equal(enriched(store, 'q', 'shared').analysis, undefined, 'A nonunique AA ID must not resolve');
  assert.equal(store.rankedModels().find(model => modelRefOf(model) === refOf('q', 'shared')).rank, null);

  // Removal returns p to automatic (still ambiguous, so unmatched) without touching q.
  await store.updateSettings({ aaMatch: { providerID: 'p', modelID: 'shared', id: '' } });
  assert.equal(enriched(store, 'p', 'shared').analysis, undefined);
  assert.equal(store.settings().aaMatches[refOf('q', 'shared')], 'aa-dup');
});
function modelRefOf(model) { return JSON.stringify([model.providerID, model.id]); }

async function openDialogWith(h) {
  h.exports.default.register(h.ctx);
  h.mount('titleBar.right', 'studio');
  await until(() => h.calls.some(call => call.method === 'model.options'));
  await flush();
  h.registrations.get('palette:models-info').data.run();
  await until(() => elements(h.document).some(node => hasClass(node, 'ms-studio-dialog')));
  const dialog = elements(h.document).find(node => hasClass(node, 'ms-studio-dialog'));
  await until(() => dialog.textContent.includes('Fixture X') || elements(dialog).some(node => hasClass(node, 'ms-row')));
  await flush();
  return dialog;
}
const rowsOf = dialog => elements(dialog).filter(node => hasClass(node, 'ms-row'));
const rowFor = (dialog, slug) => rowsOf(dialog).find(row => row.textContent.includes(slug));

test('inspector pins an ambiguous AA entry through the filtered picker, keeps effort, and returns to automatic', async t => {
  const h = await createHermesHarness();
  t.after(() => h.dispose());
  h.data.models = [catalogRow(h.data.models[0], 'p', 'x', 'Fixture X'), catalogRow(h.data.models[0], 'p', 'y', 'Fixture Y')];
  h.handlers.analysis = async () => ({ status: 'Loaded', models: [
    aaRecord({ id: 'aa-x1', slug: 'x-one', name: 'X One', evaluations: { [AA_INDEX]: 42 } }),
    aaRecord({ id: 'aa-x2', slug: 'x-two', name: 'X Two', evaluations: { [AA_INDEX]: 7 } }),
  ] });
  const dialog = await openDialogWith(h);
  await until(() => h.calls.filter(call => call.params?.method === 'analysis').length >= 1);
  await flush();
  await click(rowFor(dialog, 'p/x'));
  await until(() => dialog.textContent.includes('No AA match'));
  assert.equal(dialog.textContent.split('No AA match').length - 1, 1, 'AA card shows the unmatched state exactly once');
  assert.equal(elements(dialog).some(node => node.getAttribute('aria-label') === 'Artificial Analysis model for Fixture X'), false, 'Picker stays hidden until requested');
  const analysisCalls = h.calls.filter(call => call.params?.method === 'analysis').length;

  await click(button(dialog, 'Correct AA match'));
  await input(field(dialog, 'Filter AA models for Fixture X'), 'x-two');
  const select = field(dialog, 'Artificial Analysis model for Fixture X');
  await until(() => elements(select).some(node => node.localName === 'option' && node.textContent.includes('x-two')));
  assert.equal(elements(select).filter(node => node.localName === 'option' && node.textContent.includes('X One')).length, 0, 'Filter narrows the AA list');
  await input(select, 'aa-x2');

  // Filtering the pending choice out of the list resets it; Save cannot use a hidden selection.
  await input(field(dialog, 'Filter AA models for Fixture X'), 'no-such-aa');
  await until(() => field(dialog, 'Artificial Analysis model for Fixture X').value === '');
  assert.equal(button(dialog, 'Save AA match').disabled, true, 'Save is disabled once the pending choice is filtered out');
  await input(field(dialog, 'Filter AA models for Fixture X'), 'x-two');
  await input(field(dialog, 'Artificial Analysis model for Fixture X'), 'aa-x2');

  // A pending effort choice survives the correction save (same drawer).
  await input(field(dialog, 'Reasoning effort for Fixture X'), '2');
  await click(button(dialog, 'Save AA match'));
  await until(() => h.calls.some(call => call.params?.method === 'settingsUpdate' && call.params.input.aaMatch?.id === 'aa-x2'));
  await until(() => dialog.textContent.includes('Manual correction'));
  assert.ok(dialog.textContent.includes('X Two'));
  assert.equal(field(dialog, 'Reasoning effort for Fixture X').value, '2', 'Chosen effort must survive the AA correction');
  assert.equal(h.calls.filter(call => call.params?.method === 'analysis').length, analysisCalls, 'A correction uses current AA records, no extra fetch');
  assert.equal(h.notices.filter(notice => notice.kind === 'success').length, 1);

  // Row change resets pending picker state.
  await click(button(dialog, 'Change AA match'));
  await input(field(dialog, 'Filter AA models for Fixture X'), 'zzz-no-match');
  await click(rowFor(dialog, 'p/y'));
  await until(() => elements(dialog).some(node => node.getAttribute('aria-label') === 'Reasoning effort for Fixture Y'));
  await click(rowFor(dialog, 'p/x'));
  await until(() => elements(dialog).some(node => node.getAttribute('aria-label') === 'Reasoning effort for Fixture X'));
  assert.equal(elements(dialog).some(node => node.getAttribute('aria-label') === 'Filter AA models for Fixture X'), false, 'Picker closes and pending filter resets on row change');

  await click(button(dialog, 'Use automatic matching'));
  await until(() => h.settings.aaMatches[refOf('p', 'x')] === undefined);
  await until(() => dialog.textContent.includes('No AA match'));
});

test('inspector treats a refused settings update as an error and preserves the saved choice', async t => {
  const h = await createHermesHarness();
  t.after(() => h.dispose());
  h.data.models = [catalogRow(h.data.models[0], 'p', 'x', 'Fixture X')];
  h.handlers.analysis = async () => ({ status: 'Loaded', models: [
    aaRecord({ id: 'aa-x2', slug: 'x-two', name: 'X Two', evaluations: { [AA_INDEX]: 7 } }),
  ] });
  h.handlers.settingsUpdate = async () => ({ ok: false, message: 'Hermes rejected the AA match.' });
  const dialog = await openDialogWith(h);
  await flush();
  await click(rowFor(dialog, 'p/x'));
  await until(() => dialog.textContent.includes('Artificial Analysis'));
  await click(button(dialog, 'Correct AA match'));
  await input(field(dialog, 'Artificial Analysis model for Fixture X'), 'aa-x2');
  await click(button(dialog, 'Save AA match'));
  await until(() => dialog.textContent.includes('Hermes rejected the AA match.'));
  assert.equal(h.notices.filter(notice => notice.kind === 'success').length, 0, 'No success toast for a refused update');
  assert.equal(h.settings.aaMatches[refOf('p', 'x')], undefined, 'Previous saved choice is preserved');
  assert.ok(dialog.textContent.includes('No AA match'));
});

test('inspector shows an unavailable saved AA ID safely and can clear it', async t => {
  const h = await createHermesHarness();
  t.after(() => h.dispose());
  h.settings.aaMatches[refOf('p', 'x')] = 'aa-gone';
  h.data.models = [catalogRow(h.data.models[0], 'p', 'x', 'Fixture X')];
  h.handlers.analysis = async () => ({ status: 'Loaded', models: [] });
  const dialog = await openDialogWith(h);
  await flush();
  await click(rowFor(dialog, 'p/x'));
  await until(() => dialog.textContent.includes('aa-gone'));
  assert.match(dialog.textContent, /not available/i);
  assert.ok(dialog.textContent.includes('No AA match'));
  await click(button(dialog, 'Use automatic matching'));
  await until(() => h.settings.aaMatches[refOf('p', 'x')] === undefined);
});

test('Models tab counts scored and matched rows separately, including zero and null scores', async t => {
  const h = await createHermesHarness();
  t.after(() => h.dispose());
  h.data.models = [
    catalogRow(h.data.models[0], 'p', 'one', 'Model One'),
    catalogRow(h.data.models[0], 'p', 'two', 'Model Two'),
    catalogRow(h.data.models[0], 'p', 'three', 'Model Three'),
  ];
  h.handlers.analysis = async () => ({ status: 'Loaded', models: [
    aaRecord({ id: 'aa-one', slug: 'one', name: 'One', evaluations: { [AA_INDEX]: 0 } }),
    aaRecord({ id: 'aa-two', slug: 'two', name: 'Two', evaluations: { [AA_INDEX]: null }, version: null }),
  ] });
  const dialog = await openDialogWith(h);
  await until(() => dialog.textContent.includes('with Intelligence Index score'));
  assert.match(dialog.textContent, /2 AA matched · 1 with Intelligence Index score/);
  await input(field(dialog, 'AA coverage'), 'yes');
  await flush();
  await until(() => rowsOf(dialog).length === 2);
  assert.equal(rowsOf(dialog).length, 2, 'Matched filter keeps matched rows even without a measurement');
});

test('inspector disables Save for a stale pending AA id but keeps automatic matching available', async t => {
  const h = await createHermesHarness();
  t.after(() => h.dispose());
  h.settings.aaMatches[refOf('p', 'x')] = 'aa-gone';
  h.data.models = [catalogRow(h.data.models[0], 'p', 'x', 'Fixture X')];
  h.handlers.analysis = async () => ({ status: 'Loaded', models: [
    aaRecord({ id: 'aa-x2', slug: 'x-two', name: 'X Two', evaluations: { [AA_INDEX]: 7 } }),
  ] });
  const dialog = await openDialogWith(h);
  await flush();
  await click(rowFor(dialog, 'p/x'));
  await until(() => dialog.textContent.includes('aa-gone'));
  await click(button(dialog, 'Change AA match'));
  await until(() => elements(dialog).some(node => node.getAttribute('aria-label') === 'Artificial Analysis model for Fixture X'));
  assert.equal(button(dialog, 'Save AA match').disabled, true, 'A pending ID missing from current AA records cannot be saved');
  assert.equal(button(dialog, 'Use automatic matching').disabled, false, 'Returning to automatic stays available');
  await click(button(dialog, 'Use automatic matching'));
  await until(() => h.settings.aaMatches[refOf('p', 'x')] === undefined);
});

test('a delayed AA save finishing after a row change cannot touch the new row picker', async t => {
  const h = await createHermesHarness();
  t.after(() => h.dispose());
  h.data.models = [catalogRow(h.data.models[0], 'p', 'x', 'Fixture X'), catalogRow(h.data.models[0], 'p', 'y', 'Fixture Y')];
  h.handlers.analysis = async () => ({ status: 'Loaded', models: [
    aaRecord({ id: 'aa-x2', slug: 'x-two', name: 'X Two', evaluations: { [AA_INDEX]: 7 } }),
  ] });
  let resolveUpdate;
  h.handlers.settingsUpdate = input => new Promise(resolve => {
    resolveUpdate = () => {
      h.settings.aaMatches[refOf(input.aaMatch.providerID, input.aaMatch.modelID)] = input.aaMatch.id;
      resolve(plain(h.settings));
    };
  });
  const dialog = await openDialogWith(h);
  await flush();
  await click(rowFor(dialog, 'p/x'));
  await until(() => dialog.textContent.includes('No AA match'));
  await click(button(dialog, 'Correct AA match'));
  await input(field(dialog, 'Artificial Analysis model for Fixture X'), 'aa-x2');
  await click(button(dialog, 'Save AA match'));
  // Change rows while the save is still in flight.
  await click(rowFor(dialog, 'p/y'));
  await until(() => elements(dialog).some(node => node.getAttribute('aria-label') === 'Reasoning effort for Fixture Y'));
  resolveUpdate();
  await until(() => h.settings.aaMatches[refOf('p', 'x')] === 'aa-x2');
  await flush(); await flush();
  assert.equal(elements(dialog).some(node => node.getAttribute('aria-label') === 'Filter AA models for Fixture Y'), false, 'Delayed save must not open or populate the new row picker');
  await click(button(dialog, 'Correct AA match'));
  const selectY = field(dialog, 'Artificial Analysis model for Fixture Y');
  assert.equal(selectY.value, '', 'Delayed save must not preselect the old row choice on the new row');
  assert.equal(button(dialog, 'Save AA match').disabled, true);
});

test('stale or failed settings reloads retain a newer successful update', async t => {
  const h = await createHermesHarness();
  const bridge = h.exports.createHermesHost(h.ctx);
  await until(() => bridge.current());
  const store = h.exports.getStudioStore(bridge.current().session);
  t.after(() => { store.dispose(); h.dispose(); });
  await store.loadSettings();
  assert.deepEqual(store.settings().aaMatches, {});
  const resolvers = [];
  h.handlers.settingsGet = () => new Promise(resolve => { resolvers.push(resolve); });
  const loading = store.loadSettings(true);
  await until(() => resolvers.length >= 1);
  await store.updateSettings({ aaMatch: { providerID: 'p', modelID: 'x', id: 'aa-x2' } });
  assert.equal(store.settings().aaMatches[refOf('p', 'x')], 'aa-x2');
  const stale = { ...plain(h.settings), aaMatches: {} };
  for (const resolve of resolvers.splice(0)) resolve(plain(stale));
  await loading;
  await flush(); await flush();
  assert.equal(store.settings().aaMatches[refOf('p', 'x')], 'aa-x2', 'A reload resolving after a successful update must not clobber it');
  h.handlers.settingsGet = async () => { throw new Error('settings down'); };
  await store.loadSettings(true);
  assert.equal(store.settings().aaMatches[refOf('p', 'x')], 'aa-x2', 'A failed reload retains current settings');
});

test('switching chats on the same profile keeps Model Studio open without refetching and applies selections to the new chat', async t => {
  const h = await createHermesHarness();
  t.after(() => h.dispose());
  const dialog = await openDialogWith(h);
  const catalogBefore = h.calls.filter(call => call.params?.method === 'catalog').length;
  const analysisBefore = h.calls.filter(call => call.params?.method === 'analysis').length;
  assert.equal(catalogBefore, 1);
  assert.equal(analysisBefore, 1);

  // Switch to another chat on the SAME connection/profile/workspace.
  h.changeSession('s2');
  await flush();
  await until(() => h.calls.some(call => call.method === 'model.options' && call.params.session_id === 's2'));
  await flush();

  const dialogAfter = elements(h.document).find(node => hasClass(node, 'ms-studio-dialog'));
  assert.equal(dialogAfter, dialog, 'Switching chats on the same profile must keep StudioDialog mounted and open');
  assert.equal(h.calls.filter(call => call.params?.method === 'catalog').length, catalogBefore, 'Chat switch must not refetch catalog');
  assert.equal(h.calls.filter(call => call.params?.method === 'analysis').length, analysisBefore, 'Chat switch must not refetch analysis');

  // Clicking Use must hit the cached model.list (0 extra catalog RPCs) and target chat s2.
  await click(button(dialogAfter, 'Use'));
  await until(() => h.calls.some(call => call.method === 'config.set' && call.params.session_id === 's2'));
  assert.equal(h.calls.filter(call => call.params?.method === 'catalog').length, catalogBefore, 'Using a model after catalog load must reuse cached model.list');
  const setCall = h.calls.find(call => call.method === 'config.set' && call.params.session_id === 's2');
  assert.match(setCall.params.value, /^x --provider p --session/);
});

test('selectModel falls back to session.mutate when config.set rejects with use_session_mutation_model', async t => {
  const h = await createHermesHarness({
    switchModel: async () => { throw new Error('use_session_mutation_model'); },
  });
  t.after(() => h.dispose());
  const origReq = h.native.requestProfile;
  h.native.requestProfile = async (route, method, params) => {
    if (method === 'session.mutate') {
      h.calls.push({ route: plain(route), method, params: plain(params) });
      return { ok: true, provider: params.provider, model: params.model };
    }
    return origReq(route, method, params);
  };
  const bridge = h.exports.createHermesHost(h.ctx);
  await until(() => bridge.current()?.screen.composer.model());
  const ok = await bridge.current().screen.composer.setModel({ providerID: 'p', modelID: 'x', variant: 'high' });
  assert.equal(ok, true);
  const mutate = h.calls.find(call => call.method === 'session.mutate');
  assert.ok(mutate, 'Must fall back to session.mutate');
  assert.equal(mutate.params.operation, 'model');
  assert.equal(mutate.params.model, 'x');
  assert.equal(mutate.params.provider, 'p');
  assert.equal(mutate.params.reasoning, 'high');
});

test('switching chats across transient empty workspace keeps Model Studio open without refetching or workspace errors', async t => {
  const h = await createHermesHarness();
  t.after(() => h.dispose());
  const dialog = await openDialogWith(h);
  const catalogBefore = h.calls.filter(call => call.params?.method === 'catalog').length;

  // Simulate real Hermes Desktop hydration: focusedSessionId changes before activeSessionId (workspace briefly empty),
  // then activeSessionId catches up with a different cwd on the same profile.
  h.state.focusedSessionId.set('s2');
  await flush();
  await until(() => h.calls.some(call => call.method === 'model.options' && call.params.session_id === 's2'));
  await flush();
  assert.equal(elements(h.document).find(node => hasClass(node, 'ms-studio-dialog')), dialog, 'Transient empty workspace must not close StudioDialog');

  h.state.activeSessionId.set('s2');
  h.state.cwd.set('/srv/other-project');
  await flush();
  await flush();
  assert.equal(elements(h.document).find(node => hasClass(node, 'ms-studio-dialog')), dialog, 'Different cwd on same profile must keep StudioDialog mounted');
  assert.equal(h.calls.filter(call => call.params?.method === 'catalog').length, catalogBefore, 'Transient/changed workspace on same profile must not refetch catalog');

  // Verify subsequent RPC calls succeed and use the new live workspace.
  await click(button(dialog, 'Providers'));
  await until(() => h.calls.some(call => call.params?.method === 'providersList'));
  const provCall = h.calls.find(call => call.params?.method === 'providersList');
  assert.equal(provCall.params.workspace, '/srv/other-project');

  // Verify quick-switch keybind avoids colliding with Hermes native Ctrl+K command palette.
  const qsBind = [...h.registrations.values()].find(entry => entry?.area === 'keybinds' && entry?.data?.id === 'model-studio.quick-switch');
  assert.deepEqual(plain(qsBind?.data?.defaults), ['mod+shift+k']);
});

test('transient sidebar focus drop retains cached store and restores StudioDialog on refocus without refetching', async t => {
  const h = await createHermesHarness();
  t.after(() => h.dispose());
  const dialog = await openDialogWith(h);
  const catalogBefore = h.calls.filter(call => call.params?.method === 'catalog').length;
  const analysisBefore = h.calls.filter(call => call.params?.method === 'analysis').length;
  assert.equal(catalogBefore, 1);
  assert.equal(analysisBefore, 1);

  // Simulate clicking a chat in the left sidebar: focusedSessionId drops to null briefly
  // while the new chat hydrates, then resolves to s2 on the same profile.
  h.state.focusedSessionId.set(null);
  await flush();
  assert.equal(elements(h.document).find(node => hasClass(node, 'ms-studio-dialog')), undefined, 'Unfocused state must fail closed and hide dialog');

  // Also simulate transient focusedSessionOwner drop before refocus.
  h.state.focusedSessionOwner.set(null);
  await flush();
  h.state.focusedSessionOwner.set({ connectionId: 'aws', profile: 'work' });
  h.changeSession('s2');
  await flush();
  await until(() => h.calls.some(call => call.method === 'model.options' && call.params.session_id === 's2'));
  await flush();

  const dialogAfter = elements(h.document).find(node => hasClass(node, 'ms-studio-dialog'));
  assert.ok(dialogAfter, 'Refocusing a chat on the same profile must restore StudioDialog');
  assert.equal(h.calls.filter(call => call.params?.method === 'catalog').length, catalogBefore, 'Transient focus drop must not dispose store or refetch catalog');
  assert.equal(h.calls.filter(call => call.params?.method === 'analysis').length, analysisBefore, 'Transient focus drop must not dispose store or refetch analysis');
});

test('MODEL_MENU_ROW_AREA registration is deduplicated across focus/session/metadata ticks and re-registers only on badge changes', async t => {
  const h = await createHermesHarness();
  t.after(() => h.dispose());
  let rowRegisterCount = 0;
  let rowDisposeCount = 0;
  const origRegister = h.ctx.register;
  h.ctx.register = contribution => {
    const dispose = origRegister(contribution);
    if (contribution.area === 'modelMenu.row') {
      rowRegisterCount += 1;
      return () => { rowDisposeCount += 1; dispose(); };
    }
    return dispose;
  };

  h.exports.default.register(h.ctx);
  assert.equal(rowRegisterCount, 1, 'Initial plugin registration must register modelMenu.row exactly once');
  assert.equal(rowDisposeCount, 0);

  h.mount('titleBar.right', 'studio');
  await until(() => h.calls.some(call => call.method === 'model.options'));
  await flush();
  const composer = h.mount('composer.top', 'studio');
  await until(() => composer.node.textContent.includes('Check model'));
  assert.equal(rowRegisterCount, 1, 'Hydrating an empty verification store must not churn modelMenu.row');
  assert.equal(rowDisposeCount, 0);

  // Unrelated session, workspace, focus drop/refocus, and archived OpenCode ticks must not re-register.
  h.changeSession('s2');
  h.state.cwd.set('/srv/other');
  await flush();
  h.state.focusedSessionId.set(null);
  await flush();
  h.state.focusedSessionId.set('s2');
  await until(() => h.calls.some(call => call.method === 'model.options' && call.params.session_id === 's2'));
  await flush();
  const ref = '["p","x"]';
  h.records[JSON.stringify(['opencode', ref])] = {
    ref, providerID: 'p', modelID: 'x', label: 'Archived X', probability: 0.9, mismatch: 'match',
    decision: 'match', matches: [], free: false, source: 'manual', attempts: 1, checkedAt: Date.now(), provenance: { host: 'opencode' },
  };
  h.emit({ type: 'plugin.model-studio.verificationUpdated', connectionId: 'aws', profile: 'remote-work', payload: { ref } });
  await flush();
  assert.equal(rowRegisterCount, 1, 'Unrelated focus/session/workspace/archived ticks must not churn modelMenu.row');
  assert.equal(rowDisposeCount, 0);

  // Adding a real Hermes verification badge must re-register once.
  h.records[ref] = {
    ref, providerID: 'p', modelID: 'x', label: 'Reference X', probability: 0.8, mismatch: 'match',
    decision: 'match', matches: [], free: false, source: 'manual', attempts: 1, checkedAt: 1000, provenance: { host: 'hermes' },
  };
  h.emit({ type: 'plugin.model-studio.verificationUpdated', connectionId: 'aws', profile: 'remote-work', payload: { ref } });
  await until(() => rowRegisterCount === 2);
  assert.equal(rowDisposeCount, 1);
  assert.match(h.registrations.get('modelMenu.row:verification').data.decorate({ provider: 'p', model: 'x' }).badge, /Reference X 80%/);

  // Same badge text with only checkedAt updated or same-profile chat switch must NOT churn.
  h.records[ref] = { ...h.records[ref], checkedAt: 2000 };
  h.emit({ type: 'plugin.model-studio.verificationUpdated', connectionId: 'aws', profile: 'remote-work', payload: { ref } });
  await flush();
  h.changeSession('s3');
  await until(() => h.calls.some(call => call.method === 'model.options' && call.params.session_id === 's3'));
  await flush();
  assert.equal(rowRegisterCount, 2, 'Identical badge metadata ticks and same-profile chat switches must not re-register modelMenu.row');
  assert.equal(rowDisposeCount, 1);

  // Actual badge value change must re-register once more.
  h.records[ref] = { ...h.records[ref], label: 'Reference Y', probability: 0.95 };
  h.emit({ type: 'plugin.model-studio.verificationUpdated', connectionId: 'aws', profile: 'remote-work', payload: { ref } });
  await until(() => rowRegisterCount === 3);
  assert.equal(rowDisposeCount, 2);
  assert.match(h.registrations.get('modelMenu.row:verification').data.decorate({ provider: 'p', model: 'x' }).badge, /Reference Y 95%/);
});

test('composer.top container uses pointer-events passthrough and keeps only its buttons interactive', async t => {
  const h = await createHermesHarness();
  t.after(() => h.dispose());
  h.exports.default.register(h.ctx);
  h.mount('titleBar.right', 'studio');
  await until(() => h.calls.some(call => call.method === 'model.options'));
  await flush();

  const contribution = h.registrations.get('composer.top:studio');
  assert.ok(contribution);
  let rendered = contribution.render();
  while (typeof rendered.type === 'function') rendered = rendered.type(rendered.props);
  assert.equal(rendered.props.style?.pointerEvents, 'none', 'Composer wrapper must not intercept pointer events over adjacent composer controls');
  assert.equal(rendered.props.style?.zIndex, 0, 'Composer wrapper must not stack above native composer popovers/pills');

  const styleText = elements(h.document).filter(node => node.tagName === 'STYLE').map(node => node.textContent).join('\n');
  assert.match(styleText, /\.ms-root\.ms-hermes-composer\s*\{[^}]*pointer-events:\s*none/, 'Composer strip must override .ms-root pointer-events: auto');
  assert.match(styleText, /\.ms-root\.ms-hermes-composer\s*>\s*button\s*\{[^}]*pointer-events:\s*auto/, 'Composer action buttons must remain clickable');
});

test('ProvidersTab and ModelInspector distinguish Offline / Unreachable (HTTP 503 loopback) from Auth required (HTTP 401/403)', async t => {
  const h = await createHermesHarness();
  t.after(() => h.dispose());
  h.data.models = [
    catalogRow(h.data.models[0], 'custom:colab-qwen4', 'qwen4-a3b', 'Colab Qwen4 A3B'),
    catalogRow(h.data.models[0], 'openrouter', 'claude-sonnet', 'Claude Sonnet'),
  ];
  h.data.providers = [
    { id: 'custom:colab-qwen4', status: 'offline', limits: null },
    { id: 'openrouter', status: 'Auth required', limits: null },
  ];
  h.handlers.providersList = async () => ({
    providers: [
      {
        id: 'custom:colab-qwen4',
        name: 'Colab Qwen4 Bridge',
        baseURL: 'http://127.0.0.1:8787/v1',
        authSource: 'env',
        hasKey: true,
        modelCount: 1,
        status: 'offline',
        lastError: 'HTTP 503 Service Unavailable (bridge tunnel down)',
        discoveryMode: 'auto',
        inGlobalConfig: true,
        inProjectConfig: false,
        apiKeys: [],
      },
      {
        id: 'openrouter',
        name: 'OpenRouter',
        baseURL: 'https://openrouter.ai/api/v1',
        authSource: 'none',
        hasKey: false,
        modelCount: 1,
        status: 'auth_required',
        lastError: 'HTTP 401 Unauthorized: missing API key',
        discoveryMode: 'auto',
        inGlobalConfig: true,
        inProjectConfig: false,
        apiKeys: [],
      },
      {
        id: 'local-ok',
        name: 'Local Ollama',
        baseURL: 'http://127.0.0.1:11434/v1',
        authSource: 'none',
        hasKey: false,
        modelCount: 2,
        status: 'online',
        lastError: null,
        discoveryMode: 'auto',
        inGlobalConfig: true,
        inProjectConfig: false,
        apiKeys: [],
      },
    ],
    defaultModel: 'openrouter/claude-sonnet',
  });
  h.handlers.bridgeHealth = async () => ({
    bridges: [
      {
        providerID: 'custom:colab-qwen4',
        name: 'Colab Qwen4 Bridge',
        baseURL: 'http://127.0.0.1:8787/v1',
        ok: false,
        status: 'offline',
        httpStatus: 503,
        latencyMs: 18,
        modelCount: 0,
        message: 'HTTP 503 Service Unavailable',
      },
      {
        providerID: 'local-ok',
        name: 'Local Ollama',
        baseURL: 'http://127.0.0.1:11434/v1',
        ok: true,
        status: 'online',
        httpStatus: 200,
        latencyMs: 9,
        modelCount: 2,
        message: 'OK',
      },
    ],
    checkedAt: '2026-12-16T06:00:00.000Z',
  });

  const dialog = await openDialogWith(h);
  // First inspect the offline loopback model in ModelInspector before opening Providers tab.
  await click(rowFor(dialog, 'custom:colab-qwen4/qwen4-a3b'));
  await until(() => elements(dialog).some(node => node.getAttribute('data-provider-health-alert') === 'offline_unreachable'));
  const inspectorOfflineAlert = elements(dialog).find(node => node.getAttribute('data-provider-health-alert') === 'offline_unreachable');
  assert.match(inspectorOfflineAlert.textContent, /Offline \/ Unreachable/);
  assert.match(inspectorOfflineAlert.textContent, /credentials are not/i);
  assert.doesNotMatch(inspectorOfflineAlert.textContent, /Auth required/);

  // Inspect the auth-required model in ModelInspector.
  await click(rowFor(dialog, 'openrouter/claude-sonnet'));
  await until(() => elements(dialog).some(node => node.getAttribute('data-provider-health-alert') === 'auth_required'));
  const inspectorAuthAlert = elements(dialog).find(node => node.getAttribute('data-provider-health-alert') === 'auth_required');
  assert.match(inspectorAuthAlert.textContent, /Auth required/);
  assert.match(inspectorAuthAlert.textContent, /401\/403/);
  assert.doesNotMatch(inspectorAuthAlert.textContent, /Offline \/ Unreachable/);

  // Switch to Providers tab and verify distinct bridge strip + table badges + guidance + edit drawer.
  const providersTabBtn = elements(dialog).find(node => node.localName === 'button' && node.getAttribute('role') === 'tab' && node.textContent.includes('Providers'));
  assert.ok(providersTabBtn, 'Providers tab button must exist');
  await click(providersTabBtn);
  await until(() => elements(dialog).some(node => node.getAttribute('data-provider-id') === 'custom:colab-qwen4'));
  await until(() => elements(dialog).some(node => node.getAttribute('data-bridge-status') === 'offline_unreachable'));
  await flush();

  const bridgeOfflineBadge = elements(dialog).find(node => node.getAttribute('data-bridge-status') === 'offline_unreachable');
  assert.ok(bridgeOfflineBadge, 'Bridge strip must render offline_unreachable badge');
  assert.match(bridgeOfflineBadge.textContent, /Offline \/ Unreachable/);
  assert.match(bridgeOfflineBadge.textContent, /HTTP 503/);
  assert.ok(hasClass(bridgeOfflineBadge, 'ms-badge-danger'));

  const bridgeGuidance = elements(dialog).find(node => node.getAttribute('data-bridge-guidance') === 'offline_unreachable');
  assert.ok(bridgeGuidance, 'Bridge strip must render bridge-down guidance');
  assert.match(bridgeGuidance.textContent, /credentials are not rejected/i);

  const colabRow = elements(dialog).find(node => node.getAttribute('data-provider-id') === 'custom:colab-qwen4');
  const colabBadge = elements(colabRow).find(node => node.getAttribute('data-provider-health') === 'offline_unreachable');
  assert.ok(colabBadge, 'custom:colab-qwen4 row must show Offline / Unreachable badge');
  assert.equal(colabBadge.textContent.trim(), 'Offline / Unreachable');
  assert.ok(hasClass(colabBadge, 'ms-badge-danger'));
  assert.doesNotMatch(colabRow.textContent, /Auth required/);
  assert.match(colabRow.textContent, /local bridge|upstream tunnel/i);

  const authRow = elements(dialog).find(node => node.getAttribute('data-provider-id') === 'openrouter');
  const authBadge = elements(authRow).find(node => node.getAttribute('data-provider-health') === 'auth_required');
  assert.ok(authBadge, 'openrouter row must show Auth required badge');
  assert.equal(authBadge.textContent.trim(), 'Auth required');
  assert.ok(hasClass(authBadge, 'ms-badge-warn'));
  assert.doesNotMatch(authRow.textContent, /Offline \/ Unreachable/);
  assert.match(authRow.textContent, /Missing API key|401\/403/i);

  // Open Edit drawer on custom:colab-qwen4 and verify Offline / Unreachable danger banner (not Auth required).
  const editColabBtn = elements(colabRow).find(node => node.localName === 'button' && node.textContent.trim() === 'Edit');
  assert.ok(editColabBtn);
  await click(editColabBtn);
  await until(() => elements(dialog).some(node => node.getAttribute('data-provider-health-alert') === 'offline_unreachable'));
  const drawerAlert = elements(dialog).find(node => node.getAttribute('data-provider-health-alert') === 'offline_unreachable');
  assert.ok(hasClass(drawerAlert, 'ms-alert-danger'));
  assert.match(drawerAlert.textContent, /Offline \/ Unreachable/);
  assert.doesNotMatch(drawerAlert.textContent, /Auth required/);
});
