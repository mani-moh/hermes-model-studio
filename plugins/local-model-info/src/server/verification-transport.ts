import {createHash} from 'node:crypto';
import {packageProtocol} from '../shared/endpoints.js';
import {resolveProviderSecret} from './cli-provider.js';
import {checkBaseURL} from './secure.js';
import type {VerificationRecord} from '../shared/types.js';

const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const blue = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAIAAAAlC+aJAAAAb0lEQVR4nO3PAQkAAAyEwO9feoshgnABdNvJ8QUNyPEFDcjxBQ3I8QUNyPEFDcjxBQ3I8QUNyPEFDcjxBQ3I8QUNyPEFDcjxBQ3I8QUNyPEFDcjxBQ3I8QUNyPEFDcjxBQ3I8QUNyPEFDcjxBQ2oPcf88OIhvJ6vAAAAAElFTkSuQmCC';
const schema = {type:'object',properties:{answer:{type:'integer'}},required:['answer'],additionalProperties:false};
const failure = (hint:string, status?:number, retryAfterMs?:number) => ({ok:false as const,error:{hint,
  ...(status == null ? {} : {status}), ...(retryAfterMs == null ? {} : {retryAfterMs})}});
const count = (n:unknown) => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0 ? n : undefined;

export async function boundedText(response:Response, limit=2_000_000) {
  const reader = response.body?.getReader();
  if (!reader) throw Error('Missing response');
  const decoder = new TextDecoder();
  let text = '';
  for (;;) {
    const {done,value} = await reader.read();
    if (done) return text + decoder.decode();
    limit -= value.length;
    if (limit < 0) { await reader.cancel(); throw Error('Response too large'); }
    text += decoder.decode(value,{stream:true});
  }
}

function decode(raw:string, responses:boolean, model:string, probe:string) {
  let text = '', usage:any, toolName = '', args = '', completed = false;
  const reportedModels = new Set<string>();
  const toolCalls = new Set<number>();
  let streamConsistent:boolean|undefined;
  const sse = /^data:/m.test(raw);
  const frames = sse ? raw.split(/\r?\n/).filter(l=>l.startsWith('data:')).map(l=>l.slice(5).trim()) : [raw];
  for (const line of frames) {
    if (!line || line === '[DONE]') continue;
    const frame = JSON.parse(line);
    if (frame.error || ['response.failed','response.incomplete','error'].includes(frame.type)) return failure('incomplete');
    const data = frame.response ?? frame;
    if (typeof data.model === 'string') reportedModels.add(data.model);
    usage = data.usage ?? usage;
    if (responses) {
      if (frame.type === 'response.output_text.delta') text += frame.delta;
      if (frame.type !== 'response.completed' && sse) continue;
      completed = data.status === 'completed';
      const output = data.output ?? [];
      const finalText = output.flatMap((item:any)=>item.content ?? []).filter((c:any)=>c.type === 'output_text').map((c:any)=>c.text).join('');
      if (sse && text) streamConsistent = text === finalText;
      text = finalText || text;
      for (const call of output.filter((item:any)=>item.type === 'function_call')) {
        toolCalls.add(toolCalls.size);
        if (!toolName) {toolName = call.name; args = call.arguments;}
      }
    } else {
      const choice = data.choices?.[0];
      const msg = choice?.delta ?? choice?.message;
      if (typeof msg?.content === 'string') text += msg.content;
      for (const [index,item] of (msg?.tool_calls ?? []).entries()) {
        toolCalls.add(sse ? item.index ?? index : index);
        toolName += item.function?.name ?? ''; args += item.function?.arguments ?? '';
      }
      if (choice?.finish_reason) completed = ['stop','tool_calls'].includes(choice.finish_reason);
    }
  }
  if (!completed || (!text && !toolName)) return failure('incomplete');
  let tool = false;
  if (probe === 'tool' && toolCalls.size === 1 && toolName === 'record_answer') {
    try { const obj = JSON.parse(args); tool = obj.answer === 17 && Object.keys(obj).length === 1; } catch { /* malformed call */ }
  }
  const modelMatches=reportedModels.size ? reportedModels.size === 1 && reportedModels.has(model) : undefined;
  if (sse && reportedModels.size > 1) streamConsistent=false;
  return {ok:true as const,text,metrics:{tool,modelMatches,streamConsistent,
    inputTokens:count(usage?.input_tokens ?? usage?.prompt_tokens),completionTokens:count(usage?.output_tokens ?? usage?.completion_tokens),
    cachedTokens:count(usage?.input_tokens_details?.cached_tokens ?? usage?.prompt_tokens_details?.cached_tokens),
    totalTokens:count(usage?.total_tokens),outputLimitApplied:true}};
}

type Target = {providerID:string; id?:string; modelID?:string; variant?:string};
type Request = {model:Target; prompt:string; verification?:{routeFingerprint:string; probe:string; requestID?:string};maxOutputTokens?:number};
// Serialize across locations as a provider's quota can be shared by several projects.
const tails = new Map<string,Promise<void>>();
const cooldown = new Map<string,number>();
export function verificationTransport(ctx:any, lifetime:AbortSignal) {
  const pending = new Map<string,AbortController>();
  async function snapshot() {
    const [models,providers] = await Promise.all([ctx.model.list(),ctx.provider.list()]);
    const byModel = new Map<string,any>();
    for (const m of models.data) byModel.set(JSON.stringify([m.providerID,m.id]),m);
    const credentials = new Map<string,Promise<{connection:any;key:string|undefined}>>();
    return {byModel, providers:providers.data, credentials};
  }
  async function resolve(target:Target, snapshotData?:Awaited<ReturnType<typeof snapshot>>) {
    const {providerID,variant} = target;
    const id = target.id ?? target.modelID;
    const {byModel,providers,credentials}=snapshotData ?? await snapshot();
    const m = byModel.get(JSON.stringify([providerID,id]));
    const p = providers.find((row:any)=>row.id === providerID);
    if (!m || !p || !id) throw Error('Route unavailable');
    const settings = p.settings ?? p.options ?? {};
    if (!credentials.has(providerID)) credentials.set(providerID,(async()=>{
      const connection = await ctx.integration?.connection?.active?.(p.integrationID ?? providerID);
      const resolved = connection ? await ctx.integration.connection.resolve(connection) : undefined;
      const key = connection ? (resolved?.type === 'key' ? resolved.key : undefined) : resolveProviderSecret(settings.apiKey);
      return {connection,key};
    })());
    const {connection,key}=await credentials.get(providerID)!;
    const pkg = m.package ?? p.package;
    const protocol = packageProtocol(pkg);
    const base = settings.baseURL;
    const overlay = variant ? m.variants?.find((v:any)=>v.id===variant) : undefined;
    const headers = {...settings.headers,...m.headers,...overlay?.headers};
    const body = {...settings.body,...m.body,...overlay?.body};
    const safeBody = Object.keys(body).every(k=>['reasoning','reasoning_effort','temperature','top_p','verbosity'].includes(k));
    const direct = (protocol === 'responses' || protocol === 'chat-completions') && typeof base === 'string' && checkBaseURL(base).ok &&
      !/[?#]/.test(base) && key && safeBody && !Object.keys(headers).some(k=>/^(authorization|cookie|host|proxy-authorization|content-length|transfer-encoding)$/i.test(k)) &&
      (!variant || overlay?.body || /^(none|minimal|low|medium|high|xhigh|max)$/.test(variant)) && !m.options?.baseURL && !m.options?.apiKey;
    const endpoint = direct ? protocol : 'host';
    const model = m.modelID || id;
    const routeFingerprint = digest([providerID,id,model,variant,pkg,endpoint,base,connection?.id,connection?.name,key,headers,body,m.options,m.variants,settings]);
    return {base,key,headers,body,model,info:{ok:true as const,endpoint,routeFingerprint,diagnostics:!!direct,
      credentialLabel:key ? `key ${digest([providerID,key]).slice(0,8)}` : 'host'}};
  }
  async function route(target:Target) {
    try { return (await resolve(target)).info; } catch {return {ok:false as const,message:'Selected provider route unavailable. Refresh the catalog.'};}
  }
  async function reviewRoutes(records:Record<string,VerificationRecord>) {
    const reviewed={...records};
    let catalog:ReturnType<typeof snapshot>|undefined;
    for (const [ref,record] of Object.entries(records)) {
      const savedRoute=record.provenance?.routeFingerprint ?? record.provenance?.route;
      if (!savedRoute) continue;
      let routeStale=true;
      if (record.provenance?.host==='opencode' && ref===JSON.stringify([record.providerID,record.modelID])) {
        try {
          catalog ??= snapshot();
          const current=await resolve({providerID:record.providerID,modelID:record.modelID,variant:record.variant},await catalog);
          routeStale=current.info.routeFingerprint!==savedRoute;
        } catch { /* Keep unavailable routes historical. */ }
      }
      reviewed[ref]={...record,routeStale};
    }
    return reviewed;
  }
  async function dispatch(input:Request, signal:AbortSignal) {
    const {model:target,verification:binding,prompt} = input;
    const probe = binding?.probe ?? 'quickTest';
    const selected = await resolve(target);
    const {info,base,model,key,headers} = selected;
    if (binding && info.routeFingerprint !== binding.routeFingerprint) return failure('route_changed');
    signal.throwIfAborted();
    const remaining = (cooldown.get(target.providerID) ?? 0) - Date.now();
    if (remaining > 0) return failure('rate_limited',429,remaining);
    const cap = binding ? (probe === 'fingerprint' ? 4096 : ['capability','style'].includes(probe) ? 512 : 256) : Math.min(32,input.maxOutputTokens ?? 12);
    if (!info.diagnostics) {
      if (!['quickTest','fingerprint','capability','style','protocol'].includes(probe)) return failure('unsupported');
      const generate = ctx.experimental?.generate?.text ?? ctx.generate?.text;
      if (!generate) return failure('unsupported');
      const result = await generate({model:target,prompt,system:'Follow the user request directly.',maxOutputTokens:cap},{signal});
      const text = result?.data?.text ?? result?.text;
      return typeof text === 'string' && text ? {ok:true,text,metrics:{outputLimitApplied:false}} : failure('incomplete');
    }
    const responses = info.endpoint === 'responses';
    const content = probe !== 'image' ? prompt : responses ? [{type:'input_text',text:prompt},{type:'input_image',image_url:blue}] :
      [{type:'text',text:prompt},{type:'image_url',image_url:{url:blue}}];
    const messages = [{role:'user',content}];
    const body:any = responses ? {model,input:messages,store:false,stream:true,max_output_tokens:cap,instructions:'Follow the user request directly.'} :
      {model,messages,stream:false,max_tokens:cap};
    if (target.variant && !selected.body.reasoning && !selected.body.reasoning_effort) Object.assign(body,responses ? {reasoning:{effort:target.variant}} : {reasoning_effort:target.variant});
    Object.assign(body, selected.body);
    if (probe === 'tool') {
      const fn = {name:'record_answer',parameters:schema,strict:true};
      body.tools = [responses ? {type:'function',...fn} : {type:'function',function:fn}];
      body.tool_choice = 'required';
    }
    if (probe === 'structured') {
      const format = {name:'answer',schema,strict:true};
      if (responses) body.text = {format:{type:'json_schema',...format}};
      else body.response_format = {type:'json_schema',json_schema:format};
    }
    const started = Date.now();
    const response = await fetch(`${base.replace(/\/+$/,'')}/${responses?'responses':'chat/completions'}`,{
      method:'POST',headers:{...headers,'content-type':'application/json',authorization:`Bearer ${key}`},body:JSON.stringify(body),
      redirect:'error',credentials:'omit',signal});
    if (!response.ok) {
      await response.body?.cancel();
      if (response.status === 429) {
        const retry = response.headers.get('retry-after') ?? '';
        const ms = /^\d+$/.test(retry) ? Number(retry)*1000 : Date.parse(retry)-Date.now();
        const wait = Number.isFinite(ms) && ms > 0 ? ms : 30000;
        cooldown.set(target.providerID,Date.now()+wait);
        return failure('rate_limited',429,wait);
      }
      return failure(response.status === 402 ? 'billing_required' : [401,403].includes(response.status) ? 'auth_failed' : 'provider_error',response.status);
    }
    const result = decode(await boundedText(response),responses,model,probe);
    if (!result.ok) return result;
    const elapsedMs = Math.max(1,Date.now()-started);
    // OpenCode validates every value before JSON serialization, including absent optional fields.
    const reported = Object.fromEntries(Object.entries(result.metrics).filter(([,value])=>value!==undefined));
    return {...result,metrics:{...reported,elapsedMs,tokenCountSource:'provider',
      ...(result.metrics.completionTokens == null ? {} : {tokensPerSecond:result.metrics.completionTokens*1000/elapsedMs})}};
  }
  function generate(input:Request, parent?:AbortSignal) {
    const id = input.verification?.requestID;
    const controller = new AbortController();
    if (id && pending.has(id)) return Promise.resolve(failure('duplicate'));
    if (id) pending.set(id,controller);
    const signal = AbortSignal.any([lifetime,controller.signal,AbortSignal.timeout(150000),...(parent?[parent]:[])]);
    const provider = input.model.providerID;
    const job = (tails.get(provider) ?? Promise.resolve()).then(()=>dispatch(input,signal)).catch((err)=>{
      const status = err?.status ?? err?.statusCode ?? err?.reason?.http?.status;
      return failure(signal.aborted?'timeout':status===429?'rate_limited':'transport',Number.isInteger(status)?status:undefined);
    })
      .finally(()=>{if(id) pending.delete(id);});
    const tail = job.then(()=>{if(tails.get(provider)===tail) tails.delete(provider);});
    tails.set(provider,tail);
    return job;
  }
  return {route,reviewRoutes,generate,cancel:(id:string)=>{pending.get(id)?.abort();return {ok:true};}};
}
