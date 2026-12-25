import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createRequire } from 'node:module';
import { importHermesProviders } from '../scripts/import-hermes-providers.mjs';

const require = createRequire(import.meta.url);
const { parse: parseJsonc } = require('../plugins/local-model-info/node_modules/jsonc-parser');

async function fixture() {
  const base = '/home/ubuntu/.hermes/cache/scratch/opencode';
  const root = await fs.mkdtemp(path.join(await fs.access(base).then(() => base).catch(() => os.tmpdir()), 'provider-import-'));
  const source = path.join(root, 'hermes.yaml');
  const target = path.join(root, 'opencode.jsonc');
  const secretsDir = path.join(root, 'secrets');
  await fs.writeFile(source, [
    'providers:',
    '  chat-one:',
    '    api: https://chat.example/v1',
    '    api_key: "fixture-chat-secret"',
    '    discover_models: true',
    '    models:',
    '      coder:',
    '        context_length: 64000',
    '        max_output_tokens: 4000',
    '        capabilities:',
    '          tools: true',
    '          input: [text, image]',
    '          output: [text]',
    '        studio_cost:',
    '          input: 0.2',
    '          output: 0.8',
    '  response-two:',
    '    api: https://responses.example/v1',
    '    api_key: "{env:RESPONSES_KEY}"',
    '    api_mode: codex_responses',
    '    discover_models: true',
    '    models: {}',
    '  keyless:',
    '    api: https://keyless.example/v1',
    '    discover_models: false',
    '    models: {}',
  ].join('\n'));
  await fs.writeFile(target, [
    '{',
    '  "$schema": "https://opencode.ai/config.json",',
    '  // Keep unrelated user configuration.',
    '  "providers": {',
    '    "unrelated": { "name": "Keep me", "models": { "existing": {} } },',
    '    "chat-one": { "settings": { "timeout": 42000 }, "models": { "local-alias": { "modelID": "upstream" } } }',
    '  }',
    '}',
  ].join('\n'));
  return { root, source, target, secretsDir };
}

test('Hermes provider import preserves config, maps transports and keeps credentials private', async () => {
  const f = await fixture();
  try {
    const result = await importHermesProviders(f);
    assert.equal(result.providers, 3);
    assert.equal(result.models, 1);
    assert.equal(result.credentialFiles, 1);
    assert.equal(result.discoveryEnabled, 2);
    const text = await fs.readFile(f.target, 'utf8');
    assert.match(text, /Keep unrelated user configuration/);
    const config = parseJsonc(text);
    assert.equal(config.providers.unrelated.models.existing !== undefined, true);
    assert.equal(config.providers['chat-one'].settings.timeout, 42000);
    assert.equal(config.providers['chat-one'].settings.baseURL, 'https://chat.example/v1');
    assert.equal(config.providers['chat-one'].models.coder.limit.context, 64000);
    assert.equal(config.providers['chat-one'].models.coder.limit.output, 4000);
    assert.equal(config.providers['chat-one'].models.coder.capabilities.tools, true);
    assert.deepEqual(config.providers['chat-one'].models.coder.capabilities.input, ['text', 'image']);
    assert.deepEqual(config.providers['chat-one'].models.coder.cost, { input: 0.2, output: 0.8 });
    assert.equal(config.providers['chat-one'].models['local-alias'].modelID, 'upstream');
    assert.equal(config.providers['chat-one'].discovery.format, 'openai');
    assert.equal(config.providers['response-two'].package, '@opencode/ai/providers/openai-compatible/responses');
    assert.equal(config.providers['response-two'].settings.apiKey, '{env:RESPONSES_KEY}');
    assert.equal(config.providers.keyless.package, '@opencode/ai/providers/openai-compatible');
    assert.equal(config.providers.keyless.settings.apiKey, undefined);

    const keyFile = path.join(f.secretsDir, 'hermes-chat-one.api-key');
    assert.equal(await fs.readFile(keyFile, 'utf8'), 'fixture-chat-secret');
    assert.equal((await fs.stat(keyFile)).mode & 0o777, 0o600);
    assert.equal((await fs.stat(f.secretsDir)).mode & 0o777, 0o700);
    assert.equal(config.providers['chat-one'].settings.apiKey, `{file:${keyFile}}`);
    assert.doesNotMatch(text, /fixture-chat-secret/);
  } finally {
    await fs.rm(f.root, { recursive: true, force: true });
  }
});

test('Hermes provider import is idempotent for existing credentials and supports dry runs', async () => {
  const f = await fixture();
  try {
    const existingKey = path.join(f.secretsDir, 'existing.api-key');
    await fs.mkdir(f.secretsDir, { recursive: true });
    await fs.writeFile(existingKey, 'keep-existing-key', { mode: 0o600 });
    const original = parseJsonc(await fs.readFile(f.target, 'utf8'));
    original.providers['chat-one'].settings.apiKey = `{file:${existingKey}}`;
    await fs.writeFile(f.target, JSON.stringify(original, null, 2));

    const dry = await importHermesProviders({ ...f, dryRun: true });
    assert.equal(dry.dryRun, true);
    assert.equal(dry.credentialFiles, 0);
    assert.equal(await fs.readFile(existingKey, 'utf8'), 'keep-existing-key');
    await assert.rejects(fs.access(path.join(f.secretsDir, 'hermes-chat-one.api-key')));

    const first = await importHermesProviders(f);
    assert.equal(first.preservedConfiguredCredentials, 1);
    assert.equal(first.credentialFiles, 0);
    const afterFirst = await fs.readFile(f.target, 'utf8');
    const second = await importHermesProviders(f);
    assert.equal(second.credentialFiles, 0);
    assert.equal(await fs.readFile(f.target, 'utf8'), afterFirst);
  } finally {
    await fs.rm(f.root, { recursive: true, force: true });
  }
});
