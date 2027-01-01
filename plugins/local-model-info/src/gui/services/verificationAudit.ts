import { generateChallenges, parseNumbers, analyzeSharedOutputs } from '../../../dubias-detector.cjs';
import { BUNDLED_CCFP_DATASET, scoreCcfpResponses, selectCcfpProbes } from '../../shared/ccfingerprint.js';
import { classifyVerificationMismatch, normalizedSlug, validSamples, verificationBudget } from '../../shared/verification.js';
import type { CheckProgress, StyleTemplate, VerificationAudit, VerificationEvidence, VerificationMethod, VerificationOptions, VerificationRecord } from '../../shared/types.js';
import { extractFailureReason, loadCurrentDetector, type VerifiedDetector } from './detector.js';
import { runStyleCheck } from './styleDetector.js';

export type Route = { routeFingerprint:string; endpoint:string; diagnostics:boolean; credentialLabel?:string };
interface AuditOptions extends VerificationOptions {
  model:{providerID:string; id:string; variant?:string}; source:'manual'|'pill'; ref:string;
  method:VerificationMethod; route:Route; client:any; directory:string; signal:AbortSignal;
  previous?:VerificationRecord; free?:boolean; styleBank?:StyleTemplate[]; onProgress?:(progress:CheckProgress)=>void;
}
type Sample = NonNullable<VerificationEvidence['samples']>[number];
type Check = VerificationAudit['checks'][number];
type Metrics = { inputTokens?:number; completionTokens?:number; cachedTokens?:number; totalTokens?:number; modelMatches?:boolean; tool?:boolean; streamConsistent?:boolean };
type Reply = {text:string; metrics:Metrics};
const uid = () => Array.from(crypto.getRandomValues(new Uint32Array(4)),n=>n.toString(16)).join('-');

function score(samples:Sample[], current:VerifiedDetector) {
  const result = analyzeSharedOutputs(samples.map(s=>({text:s.numbers.join(', '),expected_count:s.expected_count})),current.bank,current.detector,{allowPartial:true});
  const matches = (result.results ?? []).filter(m=>current.detector.model_ids.includes(m.model))
    .sort((a,b)=>(b.probability ?? b.score ?? -Infinity)-(a.probability ?? a.score ?? -Infinity))
    .slice(0,5).map(m=>({model:m.model,label:m.display_name ?? m.model,family:m.family,
      probability:samples.length===3 && Number.isFinite(m.probability) ? m.probability : null}));
  return {matches,decision:samples.length===3 ? result.decision ?? null : 'partial',label:matches[0]?.label ?? null,probability:matches[0]?.probability ?? null};
}

// First three strings and relative input counts from Ikaleio/dubias tokenizer_bank.json.
// A difference cancels fixed chat wrapper overhead. Several tokenizers can share a delta.
const tokenizerStrings = ['语言模型的词表大小与分词压缩率直接影响推理吞吐量。','北京市海淀区中关村南大街五号','اللغة العربية جميلة جدا'];
const references = {o200k:[20,14,6],cl100k:[31,17,17],r50k:[55,26,21],llama3:[21,15,8]};
function tokenizerCheck(counts:(number|undefined)[]):Check {
  const name='Tokenizer deltas';
  if (counts.some(n=>n==null)) return {name,status:'unknown',detail:'Input usage missing'};
  const candidates = Object.entries(references).filter(([,row])=>counts.every((n,i)=>Number(n)-Number(counts[0]) === row[i]-row[0])).map(([key])=>key);
  return {name,status:candidates.length?'pass':'warn',detail:`Input counts ${counts.join('/')}. Compatible: ${candidates.join(', ') || 'none of four sampled tokenizers'}.`};
}

export async function runAudit(o:AuditOptions):Promise<VerificationRecord> {
  const {method,route,model,previous,signal,client,ref} = o;
  const {id,providerID,variant} = model;
  const replay = method==='resume' || method==='rescore';
  if (method==='resume' && (previous?.provenance?.routeFingerprint ?? previous?.provenance?.route)!==route.routeFingerprint) throw Error('Route changed. Start a new check.');
  const prior = previous?.evidence;
  if (replay && (!validSamples(prior?.samples) || previous?.ref!==ref || (method==='resume' && prior.samples.length===3))) throw Error('No suitable saved samples for this operation.');
  const startedAt=Date.now();
  const budget=verificationBudget(method,o.contextChars,o.contextSteps);
  const limit=Math.min(budget.requests,o.requestLimit ?? budget.requests);
  const audit:VerificationAudit={mode:method,requests:0,checks:[],probes:[],endpoint:route.endpoint,credentialLabel:route.credentialLabel};
  const record:VerificationRecord={ref,providerID,modelID:id,variant,source:o.source,free:!!o.free,attempts:(previous?.attempts ?? 0)+1,
    checkedAt:startedAt,decision:null,mismatch:'unknown',matches:[],label:null,probability:null,audit,
    provenance:method==='rescore' ? previous?.provenance : {host:'opencode',routeFingerprint:route.routeFingerprint,
      ...(route.endpoint==='responses'||route.endpoint==='chat-completions'?{endpoint:route.endpoint}:{})}};
  const progress = (stage:CheckProgress['stage'])=>o.onProgress?.({ref,startedAt,method,stage,samplesDone:audit.requests,samplesTotal:limit});
  const check=(name:string,status:Check['status'],detail:string)=>audit.checks.push({name,status,detail});
  const location={location:{directory:o.directory}};
  let inconsistentUsage=false, missingUsage=false, differentModel=false, stage='model';
  async function request(probe:string,prompt:string):Promise<Reply> {
    signal.throwIfAborted();
    if (audit.requests>=limit) throw Error('Probe budget reached');
    const requestID=uid(), probeStarted=Date.now();
    const cancel=()=>{void client.verificationCancel?.({requestID},location)?.catch(()=>{});};
    signal.addEventListener('abort',cancel,{once:true});
    try {
      audit.requests++;
      progress('sampling');
      const result=await client.generateText({model:{providerID,id,variant},prompt,verification:{probe,requestID,routeFingerprint:route.routeFingerprint}}, {...location,signal});
      signal.throwIfAborted();
      if (!result?.ok) {
        const {status,hint,retryAfterMs}=result?.error ?? {};
        throw Object.assign(Error('Verification request failed'),{status,hint,retryAfterMs});
      }
      const m:Metrics=result.metrics ?? {};
      if (m.inputTokens==null || m.completionTokens==null || m.totalTokens==null) missingUsage=true;
      if (m.inputTokens!=null && m.completionTokens!=null) {
        audit.inputTokens=(audit.inputTokens ?? 0)+m.inputTokens;
        audit.outputTokens=(audit.outputTokens ?? 0)+m.completionTokens;
        if ((m.totalTokens!=null && m.totalTokens!==m.inputTokens+m.completionTokens) || (m.cachedTokens ?? 0)>m.inputTokens) inconsistentUsage=true;
      }
      differentModel ||= m.modelMatches===false;
      audit.probes!.push({probe,status:'completed',...(m.inputTokens == null ? {} : {inputTokens:m.inputTokens}),
        ...(m.completionTokens == null ? {} : {outputTokens:m.completionTokens}),...(m.totalTokens == null ? {} : {totalTokens:m.totalTokens}),
        ...(m.cachedTokens == null ? {} : {cachedTokens:m.cachedTokens}),...(m.modelMatches == null ? {} : {modelMatches:m.modelMatches}),
        ...(m.streamConsistent == null ? {} : {streamConsistent:m.streamConsistent}),elapsedMs:Math.max(1,Date.now()-probeStarted)});
      return {text:result.text?.trim() ?? '',metrics:m};
    } catch (error) {
      missingUsage=true;
      audit.probes!.push({probe,status:'failed',elapsedMs:Math.max(1,Date.now()-probeStarted)});
      throw error;
    } finally { signal.removeEventListener('abort',cancel); }
  }
  async function optional(probe:string,prompt:string) {
    try {return await request(probe,prompt);} catch (err:any) {
      if (![400,404,415,422].includes(err.status)) throw err;
      check(probe,'warn',`Request rejected (HTTP ${err.status})`);
    }
  }
  async function fingerprint() {
    stage='detector'; progress('detector');
    const current=await loadCurrentDetector(signal);
    const evidence:VerificationEvidence={bankDate:current.bank.built_at,bankSize:current.bank.models.length,sha256:current.sha256,
      covered:current.bank.models.some(m=>normalizedSlug(m.id)===normalizedSlug(id)),valid:0,
      collectedAt:replay?prior?.collectedAt:startedAt,resumed:method==='resume',rescored:method==='rescore'};
    Object.assign(record,{evidence,staleDetector:current.stale});
    const seen=new Set<string>();
    const counts:number[]=[];
    for (let round=0;round<(method==='deep'?2:1);round++) {
      const samples:Sample[]=replay ? [...prior!.samples!] : [];
      for (const s of samples) {seen.add(s.numbers.join(','));counts.push(s.expected_count);}
      stage='model';
      try {
        while (method!=='rescore' && samples.length<3 && audit.requests<limit) {
          const [challenge]=generateChallenges(1,counts);
          counts.push(challenge.expected_count);
          const numbers=parseNumbers((await request('fingerprint',challenge.prompt)).text);
          const sample={expected_count:challenge.expected_count,numbers};
          if (!validSamples([sample]) || seen.has(numbers.join(','))) {
            check('Fingerprint','warn','Short, duplicate or invalid response discarded.');
            if (method==='deep'||method==='both') break;
            continue;
          }
          seen.add(numbers.join(',')); samples.push(sample);
        }
      } finally {
        if (!round) {
          evidence.valid=samples.length;
          if ((o.retainSamples || replay) && samples.length) evidence.samples=samples;
          if (samples.length) Object.assign(record,score(samples,current));
        }
      }
      if (samples.length!==3) {check('Fingerprint','fail',`${samples.length}/3 samples in round ${round+1}`);break;}
      if (round) {
        const second=score(samples,current);
        if (second.label && second.probability!=null) {evidence.secondLabel=second.label;evidence.secondProbability=second.probability;}
        else check('Second round','fail','Unscorable');
      }
    }
    Object.assign(record,{mismatch:classifyVerificationMismatch(model,record.matches[0],record.decision,evidence.covered)});
  }
  async function capabilities() {
    const dataset=BUNDLED_CCFP_DATASET;
    const probes=selectCcfpProbes(dataset,method==='deep');
    const answers:Record<string,string>={};
    try {for (const p of probes) answers[p.id]=(await request('capability',p.prompt)).text;}
    finally {Object.assign(record,{ccfp:scoreCcfpResponses(id,dataset,probes,answers)});}
  }
  async function diagnostics() {
    const counts=[];
    let impossibleCache=false;
    for (const s of tokenizerStrings.slice(0,method==='deep'?3:2)) {
      const reply=await request('tokenizer',`Reply with OK.\n<<<\n${s}\n>>>`);
      counts.push(reply.metrics.inputTokens);
      impossibleCache ||= reply.metrics.cachedTokens != null && reply.metrics.inputTokens != null && reply.metrics.cachedTokens > reply.metrics.inputTokens;
    }
    const tokenizer=tokenizerCheck(counts);
    audit.checks.push(impossibleCache ? {...tokenizer,status:'warn',detail:`${tokenizer.detail} Cached tokens exceeded input tokens.`} : tokenizer);
    if (method!=='deep') return;
    const prompt=`Reply only OK. Ignore this padding: ${'anchor '.repeat(1500)}`;
    const first=await request('cache',prompt),second=await request('cache',prompt);
    const cache=second.metrics.cachedTokens;
    const impossible=[first,second].some(({metrics:m})=>m.inputTokens!=null && (m.cachedTokens ?? 0)>m.inputTokens);
    check('Cache reporting',impossible?'warn':cache && second.metrics.inputTokens!=null?'pass':'unknown',`Identical inputs: ${first.metrics.cachedTokens ?? '—'} → ${cache ?? '—'} cached tokens. Billing unverified.`);
    const tool=await optional('tool','Call record_answer once with integer answer 17.');
    if (tool) check('Tool call',tool.metrics.tool?'pass':'fail','Checked function name and arguments only. No tool executed.');
    const json=await optional('structured','Output JSON with one integer field answer equal to 17.');
    if (json) {let valid=false;try {const obj=JSON.parse(json.text);valid=obj.answer===17 && Object.keys(obj).length===1;} catch {}
      check('Structured output',valid?'pass':'fail','Checked answer against the requested JSON schema.');}
    const image=await optional('image','What is the solid color of this image? Reply with one English color word.');
    if (image) check('Image',/^blue\.?$/i.test(image.text)?'pass':'fail','Solid-color PNG recognition.');
  }
  try {
    if (['both','deep','dubias','resume','rescore'].includes(method)) await fingerprint();
    if (['both','deep','ccfp'].includes(method)) await capabilities();
    if (method==='both'||method==='quick') {
      const reply=await request('protocol','Reply with exactly OK.');
      check('Protocol',/^ok\.?$/i.test(reply.text)?'pass':'warn',`${route.endpoint} · response completed`);
    }
    if (method==='quick'||method==='deep') {
      if (route.diagnostics) await diagnostics(); else check('Diagnostics','unknown','Host route does not expose direct diagnostics.');
    }
    if (method==='context') {
      if (!route.diagnostics) throw Object.assign(Error(),{hint:'unsupported'});
      const length=Math.max(1024,Math.min(32000,Math.floor(o.contextChars || 8192)));
      const steps=budget.requests;
      for (let step=1;step<=steps;step++) {
        const stepLength=Math.floor(length*step/steps);
        const marker=uid().slice(0,12);
        const reply=await request('context',`Remember this marker: ${marker}\n${'sample '.repeat(Math.ceil(stepLength/7)).slice(0,stepLength)}\nReturn only the marker from the beginning.`);
        const ok=reply.text===marker;
        check(`Context recall ${step}`,ok?'pass':'fail',`Marker before ${stepLength} padding characters; ${reply.metrics.inputTokens ?? 'unknown'} input tokens.`);
        if (!ok) break;
      }
    }
    if (method==='style') {
      const session={directory:o.directory,server:{client:{studioGenerateText:async({prompt}:{prompt:string})=>({ok:true,...await request('style',prompt)})}}};
      const style=await runStyleCheck({model,session,source:o.source,ref,signal,bank:o.styleBank ?? []});
      Object.assign(record,{style,...(style.decision==='failed'?{decision:'failed',errorMessage:style.errorMessage}:{})});
    }
  } catch (err:any) {
    signal.throwIfAborted();
    if (stage==='model' && !audit.requests && !err.hint && method!=='rescore') stage='preparation';
    const retry=err.retryAfterMs>0?` Retry after ${Math.ceil(err.retryAfterMs/1000)}s.`:'';
    Object.assign(record,{decision:'failed',errorStage:stage,errorMessage:extractFailureReason({hint:err.hint,status:err.status},stage)+retry});
  }
  if (audit.requests) check('Usage',inconsistentUsage?'warn':missingUsage||record.errorStage?'unknown':'pass',inconsistentUsage?'Totals disagree with component counts.':missingUsage||record.errorStage?'Partial or missing usage.':'Reported counts internally consistent. Invoiced cost unverified.');
  if (differentModel) check('Returned model','fail','Returned ID differs from selected upstream ID; check aliases.');
  const compared=audit.probes!.filter(p=>p.streamConsistent!=null);
  if (compared.length) {
    const disagreed=compared.some(p=>!p.streamConsistent);
    check('Stream consistency',disagreed?'fail':'pass',disagreed?'Streamed text or model identity changed before completion.':`Streamed text agreed with the final response on ${compared.length} probes.`);
  }
  signal.throwIfAborted(); progress('scoring');
  return {...record,checkedAt:Date.now()};
}
