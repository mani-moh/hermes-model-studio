import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import { test } from 'node:test';

const require = createRequire(import.meta.url);

const root = path.join(import.meta.dirname, '..');
const guiDir = path.join(root, 'plugins/local-model-info/gui');

function read(relative) {
  return fs.readFileSync(path.join(root, relative), 'utf8');
}

function parseStringFields(manifest) {
  return Object.fromEntries(
    [...manifest.matchAll(/^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*"([^"]*)"$/gm)]
      .map(([, key, value]) => [key, value]),
  );
}

test('Model Studio exports a current OpenCode Desktop GUI contract', () => {
  const manifestExport = JSON.parse(read('plugins/local-model-info/package.json')).exports['./gui-experimental'];
  assert.equal(manifestExport, './gui/plugin.toml');

  const manifest = read('plugins/local-model-info/gui/plugin.toml');
  const fields = parseStringFields(manifest);
  const schema = JSON.parse(read('tests/fixtures/opencode-plugin-2.6.4-entry.schema.json'));
  assert.equal(schema.source, '@opencode/plugin@2.6.4/gui-experimental/plugin.schema.json');
  assert.equal(schema.properties.entry.default, 'init.js');
  for (const key of schema.required) {
    assert.equal(typeof fields[key], 'string', `manifest must define schema field ${key}`);
  }
  for (const [key, value] of Object.entries(fields)) {
    const property = schema.properties[key];
    assert.ok(property, `manifest field ${key} must be declared by the contract schema`);
    assert.equal(property.type, 'string', `manifest field ${key} must be a string`);
    if (property.pattern) assert.match(value, new RegExp(property.pattern));
  }
  assert.equal(fields.id, 'local-model-info');
  assert.equal(fields.contract, '1.22');
  assert.equal(fields.entry, 'init.js');
  assert.ok(fs.statSync(path.join(guiDir, fields.entry)).isFile());
  const entry = read(`plugins/local-model-info/gui/${fields.entry}`);
  assert.match(entry, /plugin\.defineWindow\(/);
  assert.match(entry, /ctx\.AddCommand\(/);
  assert.match(entry, /ctx\.AddComposerPill\(/);
  assert.match(entry, /scrollY: true/);
  assert.doesNotMatch(entry, /Plugin\.define\(/);
  assert.doesNotMatch(entry, /ctx\.add\(/);
  assert.doesNotMatch(entry, /scroll:/);
});

test('current OpenCode GUI entry registers the bounded catalog surfaces', () => {
  const entry = path.join(guiDir, 'init.js');
  const registrations = { commands: [], panels: [], pills: [] };
  const ui = new Proxy({}, { get: (_target, name) => (...args) => ({ kind: name, args }) });
  let setup;
  const plugin = {
    defineWindow(fn) {
      setup = fn;
      return { current: true };
    },
  };
  const module = { exports: {} };
  const localRequire = (request) => {
    if (request === '@opencode/plugin') return plugin;
    if (request === '@opencode/ui') return ui;
    return require(request);
  };
  const source = fs.readFileSync(entry, 'utf8');
  vm.runInNewContext(`(function (require, module, exports) {\n${source}\n})(require, module, module.exports);`, {
    require: localRequire,
    module,
    console,
  }, { filename: entry });
  const session = { id: 's', serverId: 'server-a', directory: '/fixture', providerId: 'p', modelId: 'm', variant: 'high' };
  const ctx = {
    CreateEditor(initial = '') { return { Text: () => initial, Version: () => 0 }; },
    GetService(name) {
      if (name === 'Layout') return { OpenPanel(id) { return id; }, PanelState: () => 'visible' };
      if (name === 'Models') return { List: () => [{ providerId: 'p', modelId: 'm', name: 'Model', providerName: 'Provider', paid: false }] };
      if (name === 'Sessions') return { Get: id => id === 's' ? session : null, Routed: () => session, RoutedChanged: { Connect() {} } };
      if (name === 'Composer') return { Active: () => true, Model: () => ({ providerId: 'p', modelId: 'm', variant: 'high' }), SetModel() {} };
      throw new Error(`Unexpected service: ${name}`);
    },
    AddCommand(value) { registrations.commands.push(value); },
    AddPanel(value) { registrations.panels.push(value); },
    AddComposerPill(value) { registrations.pills.push(value); },
  };
  setup(ctx);
  assert.deepEqual(registrations.commands.map(item => item.id), ['open', 'web-tasks']);
  assert.deepEqual(registrations.panels.map(item => item.id), ['catalog']);
  assert.deepEqual(registrations.pills.map(item => item.id), ['model-status']);
  const view = { Memo: (_key, _version, build) => build() };
  assert.equal(registrations.panels[0].render(view, { sessionId: 's', directory: '/fixture' }).kind, 'col');
});

test('native model catalog filters models, selects only the routed composer, and reports empty and stale states', () => {
  const entry = path.join(guiDir, 'init.js');
  const registrations = { commands: [], panels: [], pills: [] };
  const editors = [];
  const models = [
    { providerId: 'p', modelId: 'm', name: 'Model One', providerName: 'Provider', free: false, paid: true },
    { providerId: 'q', modelId: 'other', name: 'Other Model', providerName: 'Another Provider', free: true, paid: false },
  ];
  let routed = { id: 's', serverId: 'server-a', directory: '/fixture', providerId: 'p', modelId: 'm', variant: 'high' };
  const sessions = new Map([['s', routed]]);
  let selected = { providerId: 'p', modelId: 'm', name: 'Model One', variant: 'high' };
  let panelState = 'visible';
  const setModelCalls = [];
  const ui = new Proxy({}, { get: (_target, name) => (...args) => ({ kind: name, args }) });
  let setup;
  const plugin = { defineWindow(fn) { setup = fn; return { current: true }; } };
  const module = { exports: {} };
  const localRequire = request => request === '@opencode/plugin' ? plugin : request === '@opencode/ui' ? ui : require(request);
  const source = fs.readFileSync(entry, 'utf8');
  vm.runInNewContext(`(function (require, module, exports) {\n${source}\n})(require, module, module.exports);`, { require: localRequire, module, console }, { filename: entry });
  const ctx = {
    CreateEditor(initial = '') {
      let value = initial, version = 0;
      const editor = { Text: () => value, SetText: next => { value = next; version++; }, Version: () => version, Focus() {} };
      editors.push(editor);
      return editor;
    },
    GetService(name) {
      if (name === 'Layout') return { OpenPanel() {}, PanelState: () => panelState };
      if (name === 'Models') return { List: () => models };
      if (name === 'Sessions') return { Get: id => sessions.get(id) ?? null, Routed: () => routed, RoutedChanged: { Connect() {} } };
      if (name === 'Composer') return { Active: () => true, Model: () => selected, SetModel: (...args) => { setModelCalls.push(args); selected = { providerId: args[0], modelId: args[1], name: 'Other Model' }; } };
      throw new Error(`Unexpected service: ${name}`);
    },
    AddCommand(value) { registrations.commands.push(value); },
    AddPanel(value) { registrations.panels.push(value); },
    AddComposerPill(value) { registrations.pills.push(value); },
  };
  setup(ctx);
  const panel = registrations.panels[0];
  const view = { Memo: (_key, _version, build) => build(), Handler: handler => handler };
  const props = { sessionId: 's', directory: '/fixture', active: true, placement: 'side', width: 300, height: 600 };
  const flatten = node => Array.isArray(node) ? node.flatMap(flatten) : node && typeof node === 'object' ? [node, ...(Array.isArray(node.args) ? node.args.flatMap(flatten) : [])] : [];
  const render = () => panel.render(view, props);
  let tree = render();
  const search = flatten(tree).find(node => node.kind === 'field');
  assert.ok(search, 'catalog must expose a native searchable field');
  assert.equal(search.args[0].placeholder, 'Search models and providers');
  assert.match(JSON.stringify(tree), /Routed model: p\/m/);

  editors[0].SetText('another provider');
  tree = render();
  assert.match(JSON.stringify(tree), /Other Model/);
  assert.doesNotMatch(JSON.stringify(tree), /Model One/);
  const useOther = flatten(tree).find(node => node.kind === 'button' && node.args[0].text === 'Use model');
  assert.ok(useOther, 'filtered model must have a native selection action');
  useOther.args[0].onPress({ kind: 'press' });
  assert.deepEqual(setModelCalls, [['q', 'other']]);

  tree = render();
  assert.match(JSON.stringify(tree), /Selected/);
  assert.match(JSON.stringify(tree), /q\/other/);
  editors[0].SetText('no such model');
  tree = render();
  assert.match(JSON.stringify(tree), /No models match your search/);

  editors[0].SetText('model');
  render();
  panelState = 'closed';
  const closedPanelTree = render();
  const closedPanelUse = flatten(closedPanelTree).find(node => node.kind === 'button' && node.args[0].text === 'Use model');
  assert.equal(closedPanelUse.args[0].disabled, true, 'a non-visible panel must not offer model changes');
  closedPanelUse.args[0].onPress({ kind: 'press' });
  assert.deepEqual(setModelCalls, [['q', 'other']], 'closed panel callback must not change the composer');
  panelState = 'visible';
  routed = { id: 'different-session', serverId: 'server-b', directory: '/elsewhere', providerId: 'p', modelId: 'm' };
  const staleTree = render();
  const staleUse = flatten(staleTree).find(node => node.kind === 'button' && node.args[0].text === 'Use model');
  assert.ok(staleUse);
  staleUse.args[0].onPress({ kind: 'press' });
  assert.deepEqual(setModelCalls, [['q', 'other']], 'stale panel callback must not mutate a different routed session');
  routed = { ...sessions.get('s'), serverId: 'server-b' };
  const wrongServer = render();
  const wrongServerUse = flatten(wrongServer).find(node => node.kind === 'button' && node.args[0].text === 'Use model');
  wrongServerUse.args[0].onPress({ kind: 'press' });
  assert.deepEqual(setModelCalls, [['q', 'other']], 'same session id on a different server must also be rejected');
  routed = null;
  assert.match(JSON.stringify(render()), /No active session/);
  routed = sessions.get('s');
  selected = null;
  editors[0].SetText('');
  tree = render();
  assert.match(JSON.stringify(tree), /Routed model: p\/m/);
  assert.ok(flatten(tree).some(node => node.kind === 'button' && node.args[0].text === 'Selected'), 'session state should supply selection when composer state is unavailable');
  models.length = 0;
  tree = render();
  assert.match(JSON.stringify(tree), /No models are available from the active server/);
});

function createCatalogHarness() {
  const entry = path.join(guiDir, 'init.js');
  const registrations = { commands: [], panels: [], pills: [] };
  const editors = [];
  const models = [
    { providerId: 'p', modelId: 'm', name: 'Model One', providerName: 'Provider', free: false, paid: true },
    { providerId: 'q', modelId: 'other', name: 'Other Model', providerName: 'Another Provider', free: true, paid: false },
  ];
  const routeA = { id: 's', serverId: 'server-a', directory: '/fixture', providerId: 'p', modelId: 'm', variant: 'high' };
  let routed = routeA;
  const sessions = new Map([['s', routeA]]);
  let composerModel = { providerId: 'p', modelId: 'm', name: 'Model One' };
  let modelInfo = {
    providerName: 'Provider Display',
    modelName: 'Model Display',
    contextLimit: 128000,
    outputLimit: 8192,
    paid: true,
  };
  let composerActive = true;
  let panelState = 'visible';
  const routedListeners = [];
  const setModelCalls = [];
  const modelInfoCalls = [];
  const ui = new Proxy({}, { get: (_target, name) => (...args) => ({ kind: name, args }) });
  let setup;
  const plugin = { defineWindow(fn) { setup = fn; return { current: true }; } };
  const module = { exports: {} };
  const localRequire = request => request === '@opencode/plugin' ? plugin : request === '@opencode/ui' ? ui : require(request);
  const source = fs.readFileSync(entry, 'utf8');
  vm.runInNewContext(`(function (require, module, exports) {\n${source}\n})(require, module, module.exports);`, { require: localRequire, module, console }, { filename: entry });
  const ctx = {
    CreateSignal() { return { Fire() {}, Version: () => 0 }; },
    CreateEditor(initial = '') {
      let value = initial, version = 0;
      const editor = { Text: () => value, SetText: next => { value = next; version++; }, Version: () => version, Focus() {} };
      editors.push(editor);
      return editor;
    },
    GetService(name) {
      if (name === 'Layout') return { OpenPanel() {}, PanelState: () => panelState };
      if (name === 'Models') return {
        List: () => models,
        Get: (...args) => {
          modelInfoCalls.push(args);
          if (modelInfo instanceof Error) throw modelInfo;
          return modelInfo;
        },
      };
      if (name === 'Sessions') return {
        Get: id => sessions.get(id) ?? null,
        Routed: () => routed,
        RoutedChanged: { Connect: listener => routedListeners.push(listener) },
      };
      if (name === 'Composer') return { Active: () => composerActive, Model: () => composerModel, SetModel: (...args) => setModelCalls.push(args) };
      throw new Error(`Unexpected service: ${name}`);
    },
    AddCommand(value) { registrations.commands.push(value); },
    AddPanel(value) { registrations.panels.push(value); },
    AddComposerPill(value) { registrations.pills.push(value); },
  };
  setup(ctx);
  const panel = registrations.panels[0];
  const props = { sessionId: 's', directory: '/fixture', active: true, placement: 'side', width: 300, height: 600 };
  const flatten = node => Array.isArray(node) ? node.flatMap(flatten) : node && typeof node === 'object' ? [node, ...(Array.isArray(node.args) ? node.args.flatMap(flatten) : [])] : [];
  const memoCache = new Map();
  const view = {
    Memo(key, version, build) {
      const cached = memoCache.get(key);
      if (cached && Object.is(cached.version, version)) return cached.node;
      const node = build();
      memoCache.set(key, { version, node });
      return node;
    },
    Handler: handler => handler,
  };
  const render = () => panel.render(view, props);
  const useButton = tree => {
    let found = flatten(tree).find(node => node.kind === 'button' && node.args[0].text === 'Use model');
    if (!found) {
      const list = flatten(tree).find(node => node.kind === 'virtualList');
      for (let index = 0; !found && list && index < list.args[0].count; index++) {
        found = flatten(list.args[0].renderRow(index)).find(node => node.kind === 'button' && node.args[0].text === 'Use model');
      }
    }
    assert.ok(found, 'model list must expose a Use model action');
    return found.args[0];
  };
  return {
    render, useButton, flatten, routeA, sessions, setModelCalls, modelInfoCalls, props,
    setPanelState: next => { panelState = next; },
    setModelInfo: next => { modelInfo = next; },
    setComposerActive: next => { composerActive = next; },
    setComposerModel: next => { composerModel = next; },
    setRoute: next => { routed = next; routedListeners.forEach(listener => listener(next ?? undefined)); },
    replaceReadSnapshots() {
      // Contract values need not have stable JS object identity across reads.
      routed = routed && { ...routed };
      for (const [id, session] of sessions) sessions.set(id, { ...session });
    },
  };
}

test('native model catalog gives the list its own growing virtual viewport and bounded row actions', () => {
  const harness = createCatalogHarness();
  const tree = harness.render();
  const nodes = harness.flatten(tree);
  const list = nodes.find(node => node.kind === 'virtualList');
  assert.ok(list, 'models must use a virtual list');
  assert.equal(list.args[0].grow, 1);
  assert.equal(list.args[0].minH, 0);
  assert.equal(list.args[0].scrollY, true);
  assert.equal(list.args[0].count, 2);
  const row = list.args[0].renderRow(0);
  const rowButtons = harness.flatten(row).filter(node => node.kind === 'button').map(node => node.args[0].text);
  for (const action of ['☆', 'Compare', 'Details', 'Test', 'Check', 'Selected']) assert.ok(rowButtons.includes(action), `row should expose ${action}`);
});

test('native model catalog honors the default variant of an authoritative composer model', () => {
  const harness = createCatalogHarness();
  const defaultVariantText = JSON.stringify(harness.render());
  assert.match(defaultVariantText, /Routed model: p\/m/);
  assert.doesNotMatch(defaultVariantText, /Routed model: p\/m \(high\)/, 'an active composer without a variant must use the model default');
  harness.setComposerModel(null);
  assert.match(JSON.stringify(harness.render()), /Routed model: p\/m \(high\)/, 'a missing composer model still falls back to the session');
});

test('native model catalog invalidates cached content when host context changes', () => {
  const harness = createCatalogHarness();
  const { render, useButton } = harness;
  const listOf = tree => harness.flatten(tree).find(node => node.kind === 'virtualList');
  let tree = render();
  const unchangedList = listOf(tree);
  assert.equal(listOf(render()), unchangedList, 'unchanged context should reuse the memo');
  harness.setComposerActive(false);
  tree = render();
  assert.equal(useButton(tree).disabled, true, 'memoized content must reflect an inactive composer');
  harness.setComposerActive(true);
  assert.equal(useButton(render()).disabled, false, 'reactivating the composer must enable selection');
  harness.props.active = false;
  assert.equal(useButton(render()).disabled, true, 'memoized content must reflect an inactive panel');
  harness.props.active = true;
  assert.equal(useButton(render()).disabled, false, 'activating the panel must enable selection');
  harness.setPanelState('closed');
  assert.equal(useButton(render()).disabled, true, 'memoized content must reflect a closed panel');
  harness.setPanelState('visible');
  assert.equal(useButton(render()).disabled, false, 'reopening the panel must enable selection');
  harness.setRoute(null);
  tree = render();
  assert.match(JSON.stringify(tree), /No active session/, 'memoized content must clear a stale routed session');
  assert.equal(useButton(tree).disabled, true);
  harness.setRoute(harness.routeA);
  assert.match(JSON.stringify(render()), /Routed model: p\/m/);
  harness.sessions.delete('s');
  assert.match(JSON.stringify(render()), /No active session/, 'losing the panel session must invalidate the memo');
});

test('native model catalog rejects callbacks from a replaced route even with the same session identity', () => {
  const harness = createCatalogHarness();
  const { render, useButton, routeA, sessions, setRoute, setModelCalls } = harness;
  const staleUse = useButton(render());
  const routeB = { ...routeA };
  sessions.set('s', routeB);
  setRoute(routeB);
  staleUse.onPress({ kind: 'press' });
  assert.deepEqual(setModelCalls, [], 'a callback from a replaced route must not mutate the replacement session');
  const currentUse = useButton(render());
  assert.notEqual(currentUse, staleUse, 'replacement route must rebuild even when selected model and session IDs are unchanged');
  currentUse.onPress({ kind: 'press' });
  assert.deepEqual(setModelCalls, [['q', 'other']], 'a fresh callback may change the replacement session');
  setRoute(null);
  setRoute(routeB);
  currentUse.onPress({ kind: 'press' });
  assert.equal(setModelCalls.length, 1, 'routing away and back must also invalidate old callbacks');
});

test('native model catalog accepts equivalent fresh host snapshots without a route change', () => {
  const harness = createCatalogHarness();
  const use = harness.useButton(harness.render());
  harness.replaceReadSnapshots();
  use.onPress({ kind: 'press' });
  assert.deepEqual(harness.setModelCalls, [['q', 'other']], 'host value snapshots must not require stable JS object identity');
});

test('native model inspector renders trusted Models.Get metadata and omits unavailable fields', () => {
  const harness = createCatalogHarness();
  let treeText = JSON.stringify(harness.render());
  assert.match(treeText, /Model details/, 'selected catalog model must expose an accessible metadata inspector');
  assert.deepEqual(harness.modelInfoCalls[0], ['p', 'm'], 'metadata lookup must use the selected catalog IDs');
  assert.match(treeText, /Catalog identity: p\/m/);
  assert.match(treeText, /Provider:/);
  assert.match(treeText, /Provider Display/);
  assert.match(treeText, /Model:/);
  assert.match(treeText, /Model Display/);
  assert.match(treeText, /Context limit:/);
  assert.match(treeText, /128000/);
  assert.match(treeText, /Output limit:/);
  assert.match(treeText, /8192/);
  assert.match(treeText, /Billing:/);
  assert.match(treeText, /Paid/);

  harness.setModelInfo({ providerName: 'Provider Only', paid: false });
  treeText = JSON.stringify(harness.render());
  assert.match(treeText, /Provider Only/);
  assert.match(treeText, /Free/);
  assert.doesNotMatch(treeText, /Model Display/);
  assert.doesNotMatch(treeText, /Context limit:/);
  assert.doesNotMatch(treeText, /Output limit:/);

  harness.setModelInfo(undefined);
  treeText = JSON.stringify(harness.render());
  assert.match(treeText, /No model metadata available/);
  assert.doesNotMatch(treeText, /undefined|Error|failed/i);

  harness.setModelInfo(new Error('private raw metadata failure'));
  treeText = JSON.stringify(harness.render());
  assert.match(treeText, /No model metadata available/);
  assert.doesNotMatch(treeText, /private raw metadata failure|Error|failed/i);
});
