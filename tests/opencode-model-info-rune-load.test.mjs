import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import { test } from 'node:test';

const require = createRequire(import.meta.url);
const root = path.join(import.meta.dirname, '..');
const entry = path.join(root, 'plugins/local-model-info/gui/init.js');

// Regression: the Rune/PsychoScript VM has no Intl global, and the host reads
// __half directly off module.exports (no .default unwrap). The previous build
// died at load with "ReferenceError: Unknown identifier 'Intl'" (top-level
// Intl.Collator in shared/explorer) and exported { default: <half> }, so the
// Model Studio panel never registered while server RPC worked.
test('Rune GUI entry loads without Intl and exports the defineWindow half directly', () => {
  const ui = new Proxy({}, { get: (_t, name) => (...args) => ({ kind: name, args }) });
  const plugin = {
    defineWindow(fn) {
      return { __half: 'window', __setup: fn };
    },
  };
  const module = { exports: {} };
  const localRequire = (request) => {
    if (request === '@opencode/plugin') return plugin;
    if (request === '@opencode/ui') return ui;
    return require(request);
  };
  const source = fs.readFileSync(entry, 'utf8');
  vm.runInNewContext(
    `(function (require, module, exports) {\n${source}\n})(require, module, module.exports);`,
    { require: localRequire, module, console, Intl: undefined },
    { filename: entry },
  );
  assert.equal(module.exports.__half, 'window');
  assert.equal(typeof module.exports.__setup, 'function');
  assert.equal(module.exports.default, undefined);
});
