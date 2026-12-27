import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = new URL('../plugins/local-model-info/', import.meta.url);
const { build } = createRequire(new URL('package.json', root))('esbuild');
const bundle = await build({
  entryPoints: [fileURLToPath(new URL('src/gui/services/leaderboards.ts', root))],
  bundle: true, write: false, platform: 'browser', format: 'esm',
});
const { parseLeaderboard, validateLeaderboard, sha256Hex } = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].contents).toString('base64')}`);
const parse = (text, name = 'Community.csv') => parseLeaderboard(new File([text], name));

test('SHA-256 verification falls back when Web Crypto is unavailable', async () => {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'crypto');
  try {
    Object.defineProperty(globalThis, 'crypto', { value: undefined, configurable: true });
    assert.equal(await sha256Hex(new TextEncoder().encode('abc')), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
    assert.equal(await sha256Hex(new Uint8Array()), 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
  } finally {
    Object.defineProperty(globalThis, 'crypto', descriptor);
  }
});

test('CSV preserves signed scores, zero and quoted fields, excluding missing scores and ambiguous IDs', async () => {
  const board = await parse('\ufeffmodel,math,writing,Flagged\r\n"A,B",0,-1.2e1,false\r\nb,,4,0\r\nC,1,2,TRUE\r\nd,4,5,\r\nD,1,2,\r\ne, ,NaN,');
  assert.deepEqual(board.rows, [
    { id: 'A,B', scores: { 'external:Community · Math': 0, 'external:Community · Writing': -12 } },
    { id: 'b', scores: { 'external:Community · Writing': 4 } },
  ]);
  assert.deepEqual(board.indexes.map(i => i.count), [1, 2]);
  assert.deepEqual(validateLeaderboard(JSON.parse(JSON.stringify(board))), board);
});

test('HF dataset rows prefer fullname over HTML, excluding flagged rows, raw and metadata fields', async () => {
  const row = { fullname: 'org/model', Model: '<a>link</a>', 'Average ⬆️': 12, IFEval: 25, 'IFEval Raw': 0.25, Generation: 3 };
  const board = await parse(JSON.stringify({ rows: [{ row }, { row: { ...row, fullname: 'skip', Flagged: true } }] }), 'dataset.json');
  assert.deepEqual(board.rows, [{ id: 'org/model', scores: { 'external:Open LLM · Average': 12, 'external:Open LLM · IFEval': 25 } }]);
});

test('JSON accepts flat rows without coercing nonnumeric values or missing scores', async () => {
  const board = await parse(JSON.stringify([{ model: 'test', valid: '.1', empty: '', missing: null, wrong: false, hex: '0x33', array: [1], bad: '1e999' }]), 'Other.json');
  assert.deepEqual(board.indexes, [{ key: 'external:Other · Valid', label: 'Other · Valid', count: 1 }]);
  assert.deepEqual((await parse('model,data_analysis\nx,4', 'livebench.csv')).indexes[0].label, 'LiveBench · Data analysis');
});

test('rejects malformed, oversized, ambiguous and unsafe imports', async () => {
  for (const text of ['model,x\na,', 'model,x\na,1,2', 'model,x\na,"2', 'model,x,X\na,1,2', 'model,__proto__\na,1', 'name,x\na,1', 'model,x\n' + 'a,1\n'.repeat(10001)]) {
    await assert.rejects(parse(text));
  }
  await assert.rejects(parse('[{"model":"a","constructor":5}]', 'bad.json'));
  await assert.rejects(parse(new Uint8Array(8 * 1024 * 1024 + 1)), /8 MiB/);
  for (const length of [4, 1_109_997]) await assert.rejects(parse(new Uint8Array(length), 'bad.parquet'), /snapshot/);
  const header = Array.from({ length: 10 }, (_, i) => 'x'.repeat(75) + i);
  const rows = Array.from({ length: 5000 }, (_, i) => i + ',1'.repeat(10));
  await assert.rejects(parse(`model,${header.join(',')}\n${rows.join('\n')}`), /too large to store/);
});

test('restoration checks identities and scores and rebuilds index metadata', async () => {
  const board = await parse('model,score\na,1');
  const [row] = board.rows;
  assert.deepEqual(validateLeaderboard({ ...board, indexes: [{ key: 'fake' }] }), board);
  assert.throws(() => validateLeaderboard({ ...board, rows: [row, row] }));
  for (const scores of [{ bad: 2 }, { 'external:Community · Score': null }, JSON.parse('{"__proto__":1}')]) {
    assert.throws(() => validateLeaderboard({ ...board, rows: [{ id: 'a', scores }] }));
  }
});

// Opt-in local smoke test: never download or redistribute third-party data.
test('official Open LLM and LiveBench files', { skip: !process.env.LEADERBOARD_FIXTURES }, async t => {
  for (const [name, label, minimum] of [['hf-leaderboard.parquet', 'Open LLM', 4000], ['livebench.csv', 'LiveBench', 30]]) {
    const data = await readFile(`${process.env.LEADERBOARD_FIXTURES}/${name}`);
    const board = await parse(data, name);
    const json = JSON.stringify(board);
    t.diagnostic(`${label}: ${data.length} input bytes, ${board.rows.length} unique models, ${board.indexes.length} indexes, ${Buffer.byteLength(json)} serialized bytes`);
    assert.equal(board.label, label);
    assert.ok(board.rows.length >= minimum);
    assert.equal(board.indexes.length, 7);
    assert.ok(Buffer.byteLength(json) < 4_000_000);
    assert.deepEqual(validateLeaderboard(JSON.parse(json)), board);
  }
});
