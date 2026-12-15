import assert from 'node:assert/strict';
import fs from 'node:fs';
import pkg from '../plugins/local-model-info/explorer.cjs';
const { DEFAULT_BENCHMARK, matchAnalysis } = pkg;

const aliasTable = JSON.parse(
  fs.readFileSync(new URL('../plugins/local-model-info/src/shared/aa-aliases.json', import.meta.url), 'utf8'),
);
const aliasKeys = Object.keys(aliasTable);
assert.ok(aliasKeys.length >= 25, 'aa-aliases.json should contain verified aliases');
for (const [k, v] of Object.entries(aliasTable)) {
  assert.equal(typeof k, 'string');
  assert.equal(typeof v, 'string');
  assert.ok(k.trim().length > 0 && v.trim().length > 0, `empty alias entry: ${k}`);
  assert.notEqual(k, v, `self-alias: ${k}`);
  assert.ok(!(v in aliasTable), `chained alias not allowed: ${k} -> ${v}`);
}

const record = (id, overrides = {}) => ({
  id,
  slug: id,
  name: id,
  version: '2026-01',
  evaluations: { [DEFAULT_BENCHMARK]: 80 },
  speed: 100,
  latency: 1,
  costPerTask: 0.04,
  ...overrides,
});

const records = [
  record('gpt-5-2', { slug: 'gpt-5.2', name: 'GPT-5.2' }),
  record('deepseek-v3-1', { slug: 'deepseek-v3.1', name: 'DeepSeek V3.1' }),
  record('claude-sonnet-4-5', { slug: 'claude-4-5-sonnet', name: 'Claude 4.5 Sonnet' }),
  record('qwen3-32b-chat', { name: 'Qwen3 32B Chat' }),
  record('qwen3-32b-instruct', { name: 'Qwen3 32B Instruct' }),
  record('gpt-5-5-pro', { name: 'GPT-5.5 Pro' }),
  record('mistral-large', { name: 'Mistral Large' }),
  record('qwen4-35b-a3b', { openrouterID: 'qwen/qwen4-35b-a3b' }),
  record('claude-sonnet-4-5-thinking', { name: 'Claude 4.5 Sonnet Thinking' }),
  record('llama-3-3-70b', { name: 'Llama 3.3 70B' }),
];

const cases = [
  ['exact provider alias', { id: 'openai/gpt-5.2' }, 'gpt-5-2'],
  ['decimal punctuation variant', { id: 'deepseek-v3-1' }, 'deepseek-v3-1'],
  ['provider prefix and routing suffix', { id: 'gateway/gpt-5.2:batch', metadata: { canonical_slug: 'openai/gpt-5.2:batch' } }, 'gpt-5-2'],
  ['reordered family/version name', { id: 'anthropic/claude-sonnet-4.5', name: 'Claude Sonnet 4.5' }, 'claude-sonnet-4-5'],
  ['routing suffix without changing model', { id: 'mistral-large:batch' }, 'mistral-large'],
  ['floating latest is not the plain edition', { id: 'mistral-large-latest' }, null],
  ['bare release does not absorb dated snapshot', { id: 'deepseek-v4-pro' }, null, [record('deepseek-v4-pro', { name: 'DeepSeek V4 Pro 0813 (Max)', releaseDate: '2026-08-13' })]],
  ['dated snapshot spelling matches its release', { id: 'deepseek-v4-pro-0813' }, 'deepseek-v4-pro', [record('deepseek-v4-pro', { name: 'DeepSeek V4 Pro 0813 (Max)', releaseDate: '2026-08-13' })]],
  ['provider free suffix', { id: 'qwen/qwen4-35b-a3b:free' }, 'qwen4-35b-a3b'],
  ['record OpenRouter alias', { id: 'gateway/qwen4-35b-a3b' }, 'qwen4-35b-a3b'],
  ['explicit provider AA ID', { id: 'unrelated-name', metadata: { artificial_analysis_id: 'gpt-5-5-pro' } }, 'gpt-5-5-pro'],
  ['effort mismatch rejected', { id: 'deepseek-v3.1' }, null, [record('deepseek-v3-1-thinking', { slug: 'deepseek-v3.1-thinking', name: 'DeepSeek V3.1 Thinking' })]],
  ['ambiguous effort candidates rejected', { id: 'qwen3-32b-preview' }, null],
  ['different family rejected', { id: 'llama-3.3-70b' }, null, [record('qwen3-70b', { name: 'Qwen3 70B' })]],
  ['numeric version mismatch rejected', { id: 'gateway/gpt-5-pro-latest' }, null, [record('gpt-5-5-pro', { name: 'GPT-5.5 Pro' })]],
  ['base model does not absorb thinking variant', { id: 'claude-sonnet-4-5' }, null, [record('claude-sonnet-4-5-thinking', { slug: 'claude-4-5-sonnet-thinking', name: 'Claude 4.5 Sonnet Thinking' })]],
  ['unknown model remains unmatched', { id: 'vendor/unknown-v9' }, null],
  ['wrong size remains unmatched', { id: 'qwen3-14b' }, null, [record('qwen3-32b-chat', { slug: 'qwen3-32b-chat', name: 'Qwen3 32B Chat' })]],
  ['variant preserved in matching', { id: 'claude-sonnet-4-5-thinking' }, 'claude-sonnet-4-5-thinking'],
];

const rows = cases.map(([label, model, expected, alternativeRecords]) => {
  const result = matchAnalysis(model, alternativeRecords ?? records);
  assert.equal(result?.record?.id ?? null, expected, label);
  if (result) assert.ok(result.confidence >= 0.86, `${label}: confidence below threshold`);
  return {
    case: label,
    model: model.id,
    selected: result?.record.slug ?? null,
    method: result?.method ?? 'Rejected / not reported',
    confidence: result?.confidence ?? null,
    expected: expected ?? 'no match',
    status: 'PASS',
  };
});

const matched = rows.filter(row => row.selected).length;
const rejected = rows.length - matched;
console.log(JSON.stringify({ sampleSize: rows.length, matched, rejected, rows }, null, 2));
