import test from 'node:test';
import assert from 'node:assert/strict';
import * as explorer from '../plugins/local-model-info/dist/shared/explorer.js';

const key = 'external:Fixture · Accuracy';
const record = { id: 'aa', slug: 'gpt-5-2', name: 'GPT-5.2', version: '1', evaluations: {} };

test('LiteRouter billing and context routes inherit only the unambiguous base identity', () => {
  const match = (id, providerID = 'literouter', records = [record]) => explorer.matchAnalysis({ id, providerID }, records);
  for (const suffix of [':metered:32k-context', ':payg', '-cheap:full-context', '-official:128k-context', '-flatcost:free']) {
    assert.equal(match('gpt-5.2' + suffix)?.record, record, suffix);
  }
  for (const suffix of ['-thinking:payg', '-code:32k-context', '-high:metered', ':unknown', '-20261203:full-context']) {
    assert.equal(match('gpt-5.2' + suffix), null, suffix);
  }
  assert.equal(match('gpt-5.2:payg', 'unrelated'), null);
  assert.equal(match('gpt-5.2:payg', 'literouter', [record, { ...record, id: 'duplicate' }]), null);
});

test('imported scores rank distinct identities independently of AA version, trust and coverage', () => {
  const rows = [['a', 10], ['b', 20], ['b', 20], ['c', 0], ['d', null]].map(([id, score], i) => ({
    providerID: `p${i}`, id, name: id, price: { input: 2, output: 2, currency: 'USD' },
    analysis: i === 0 ? record : undefined,
    externalBenchmark: score == null ? undefined : { id, scores: { [key]: score } },
  }));
  const ranked = explorer.rankModels(rows, key);
  assert.deepEqual(ranked.map(m => m.rank), [2, 1, 1, 3, null]);
  assert.equal(ranked[1].rankTotal, 3);
  const sorted = explorer.filterModels(ranked, { sort: 'score', benchmark: key, matched: 'scored' });
  assert.deepEqual(sorted.map(m => m.id), ['b', 'b', 'a', 'c']);
  assert.deepEqual(explorer.filterModels(ranked, { benchmark: key, matched: 'unscored' }).map(m => m.id), ['d']);
  assert.equal(explorer.metrics(rows[1], {}, key).costPerPoint, 0.003 / 20);
  assert.equal(explorer.metrics(rows[1]).score, null);
  assert.equal(explorer.formatBenchmarkLabel(key), 'Fixture · Accuracy');
});

test('imported model IDs prefer explicit namespaces and reject ambiguous bare IDs', () => {
  const a = { id: 'maker/a-1', scores: { [key]: 50 } };
  const match = explorer.indexBenchmarkRows([a, { ...a, id: 'other/a-1' }, { ...a, id: 'maker/gpt-5.2' }]);
  const find = id => match({ id, providerID: 'literouter' })?.id;
  assert.equal(find('maker/a-1'), a.id);
  assert.equal(find('a-1'), undefined);
  assert.equal(find('gpt-5.2:32k-context'), 'maker/gpt-5.2');
  assert.equal(find('other/gpt-5.2'), undefined);
  assert.equal(find('gpt-5.2-thinking'), undefined);
});
