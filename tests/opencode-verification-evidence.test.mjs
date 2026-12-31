import test from 'node:test';
import assert from 'node:assert/strict';
import * as v from '../plugins/local-model-info/dist/shared/verification.js';
import * as cc from '../plugins/local-model-info/dist/shared/ccfingerprint.js';

const claim = {id:'gpt-6.3-astra'};
const candidate = (model, probability = .89) => ({model, label:model, probability});
test('same-family and prefix lookalikes never establish the advertised version', () => {
  for (const name of ['gpt-4o', 'gpt-6.2-astra', 'gpt-6.3-astra-mini', 'gpt-6.3']) {
    assert.equal(v.classifyVerificationMismatch(claim, candidate(name), null), 'family');
  }
  assert.equal(v.classifyVerificationMismatch(claim, candidate(claim.id), 'partial'), 'low_confidence');
  assert.equal(v.classifyVerificationMismatch(claim, candidate(claim.id), null, false), 'unavailable');
});

test('a conflicting GPT version, missing probes and unknown identity do not verify Astra', () => {
  const dataset = {...cc.BUNDLED_CCFP_DATASET, identities:[{label:'GPT-6.3',pattern:'gpt-6\\.3',released:'2026-12'}, {label:'GPT-6.2',pattern:'gpt-6\\.2'}, ...cc.BUNDLED_CCFP_DATASET.identities]};
  const probes = cc.selectCcfpProbes(dataset);
  const answers = Object.fromEntries(probes.map(p=>[p.id,p.kind==='self_declare'?'GPT-6.2 Astra':p.kind==='knowledge'?'unknown':String(p.check.numeric??p.check.exact??p.check.contains??p.check.any?.[0])]));
  const score = () => cc.scoreCcfpResponses(claim.id,dataset,probes,answers);
  assert.equal(score().capabilityPassed,4);
  assert.equal(score().decision,'unknown');
  answers[probes[0].id]='Unknown';
  assert.equal(score().decision,'unknown');
  delete answers[probes.at(-1).id];
  assert.equal(score().outcomes.at(-1).passed,null);
  assert.equal(score().decision,'unknown');
  assert.equal(cc.evaluateCcfpCheck('7 was my guess. Final answer: 2',{numeric:7}),false);
});

test('conflicting rounds and missing references are explicit and conservative', () => {
  const current = {modelID:claim.id, label:claim.id, matches:[candidate(claim.id)], probability:.89, mismatch:'match', decision:null};
  assert.equal(v.verificationVerdict(current).kind,'insufficient');
  const evidence = {covered:true,valid:3,bankSize:90,bankDate:'2026-12-30',sha256:'a'.repeat(64)};
  assert.equal(v.verificationVerdict({...current,evidence:{...evidence,covered:false}}).kind,'unavailable');
  assert.equal(v.verificationVerdict({...current,evidence:{...evidence,secondLabel:'gpt-4o'}}).kind,'inconsistent');
  assert.equal(v.verificationVerdict({...current,evidence,decision:'failed'}).kind,'failed');
});
