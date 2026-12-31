import {boundedText} from './verification-transport.js';

const origin = 'https://mozhenzhen.com';
const unknown = {status:'unknown',items:[]};
const text = (value:unknown) => typeof value === 'string' ? value.replace(/[\x00-\x1f]/g,' ').slice(0,160) : '';

/** Public information only. Neither provider settings nor model requests enter this client. */
export async function publicEvidence(input:{host?:string;free?:boolean}, parent?:AbortSignal) {
  const signal = AbortSignal.any([AbortSignal.timeout(15000),...(parent?[parent]:[])]);
  async function call(name:string,args:object) {
    const res = await fetch(`${origin}/api/mzz/mcp`,{method:'POST',redirect:'error',credentials:'omit',signal,
      headers:{'content-type':'application/json',accept:'application/json, text/event-stream'},
      body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:args}})});
    if (!res.ok) throw Error('Directory unavailable');
    return JSON.parse(await boundedText(res,500000)).result.structuredContent;
  }
  try {
    if (input.free === true) {
      const {items} = await call('list_free_relays',{limit:20,open_only:true});
      return {status:'directory',items:items.slice(0,20).filter((r:any)=>Number.isSafeInteger(r.id) && r.id > 0).map((r:any)=>({
        title:text(r.name),detail:text(Array.isArray(r.models)?r.models.slice(0,8).join(', '):r.registration_label),url:`${origin}/free-relays/${r.id}`}))};
    }
    const host = input.host?.toLowerCase() ?? '';
    if (host.length > 253 || !/^(?:[a-z0-9][a-z0-9-]{0,62}\.)+[a-z]{2,63}$/.test(host) || /\.(local|internal|localhost|lan|home|corp|test|invalid)$/.test(host)) return unknown;
    const query = host === 'api.12zx.net' ? '12zx-8222' : host;
    const detail = await call('get_provider_detail',{query});
    const provider = detail.provider;
    if (!detail.found || !/^[a-z0-9-]{1,90}$/.test(provider?.slug)) return unknown;
    const official = new URL(provider.official_url);
    if (official.protocol !== 'https:' || official.host !== host || official.username || official.password) return unknown;
    const reports = await call('check_provider_verification',{query:provider.slug});
    if (!reports.found || reports.provider?.slug !== provider.slug) return unknown;
    return {status:'matched',items:[{title:text(provider.name),detail:[text(provider.operating_status_label),text(provider.price_reference)].filter(Boolean).join(' · '),url:`${origin}/providers/${provider.slug}`},
      ...(reports.recent_reports ?? []).slice(0,12).filter((r:any)=>/^MZZ[A-Z0-9]{4,64}$/.test(r?.report_id)).map((r:any)=>({
        title:text(r.title),detail:`${text(r.published_at)} · ${text(r.conclusion)}`,url:`${origin}/reports/${r.report_id}`}))]};
  } catch { return unknown; }
}
