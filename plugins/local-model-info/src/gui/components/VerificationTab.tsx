import { For, Show, createMemo, createSignal, onMount, onCleanup, createEffect } from "solid-js";
import {sleep} from '../services/detector.js';
import type { Context, MountedSession, SessionScreen } from "@opencode/plugin/gui";
import { modelRef } from "../../shared/explorer.js";
import { monitorCanContinue, verificationVerdict } from '../../shared/verification.js';
import { stringArray, styleMatches, verificationMatches } from "../../shared/verification-arrays.js";
import type { VerificationMethod, VerificationRecord } from "../../shared/types.js";
import { formatRelativeTime, type StudioClientState } from "../services/studioStore.js";
import { CcfpBadge, StyleBadge, VerificationBadge } from "./VerificationBadge.js";

export function VerificationTab(props: {
  readonly ctx: Context;
  readonly session: MountedSession;
  readonly screen: SessionScreen;
  readonly store: StudioClientState;
}) {
  const [query, setQuery] = createSignal("");
  const [statusFilter, setStatusFilter] = createSignal<"all" | "matched" | "mismatch" | "not_model" | "failed">("all");
  const [selectedRef, setSelectedRef] = createSignal<string | null>(null);
  const [confirmClear, setConfirmClear] = createSignal(false);
  const [loadedVerifs, setLoadedVerifs] = createSignal(false);
  const [retain,setRetain] = createSignal(false);
  const [contextChars,setContextChars] = createSignal(8192);
  const [host,setHost] = createSignal('');
  const [directory,setDirectory] = createSignal<Awaited<ReturnType<StudioClientState['publicEvidence']>>>();
  const [looking,setLooking] = createSignal(false);
  const [monitor,setMonitor] = createSignal(false);
  const [intervalMinutes,setIntervalMinutes] = createSignal(60);
  const active = () => props.screen.composer.model();
  let monitoring:AbortController|undefined;
  let target='';
  const selection=()=>JSON.stringify([active()?.providerID,active()?.modelID,active()?.variant]);
  createEffect(()=>{if(selection()!==target) monitoring?.abort();});
  onCleanup(()=>monitoring?.abort());
  async function monitorActive() {
    const current=active();
    if (!current || monitoring) return;
    const model=props.store.catalog()?.models.find(m=>m.providerID===current.providerID && m.id===current.modelID);
    if (!model) return;
    target=selection();
    monitoring=new AbortController();
    const {signal}=monitoring;
    const minutes=intervalMinutes();
    setMonitor(true);
    try {
      let expectedRoute:string|undefined;
      for(let i=0;i<3;i++) {
        if(i) await sleep(minutes*60000,signal);
        if(signal.aborted || selection()!==target) break;
        const result=await props.store.verifyModel({...model,variant:current.variant},'manual','both',{signal,monitorMinutes:minutes,expectedRoute});
        if(!result) break;
        if(!monitorCanContinue(result)) {
          setSelectedRef(result.ref);
          props.ctx.toast.show({variant:'info',title:'Monitoring stopped',description:verificationVerdict(result).label});
          break;
        }
        expectedRoute=result.provenance?.routeFingerprint ?? result.provenance?.route;
      }
    } catch(err:any) { if(!signal.aborted) props.ctx.toast.show({variant:'error',title:'Monitoring stopped',description:err.message}); }
    finally {monitoring=undefined;setMonitor(false);}
  }
  async function lookup(free:boolean) {
    if (looking()) return;
    setLooking(true); setDirectory(undefined);
    try { setDirectory(await props.store.publicEvidence(free ? {free:true} : {host:host().trim()})); }
    catch {setDirectory({status:'unknown',items:[]});}
    finally {setLooking(false);}
  }
  onMount(() => { void props.store.loadVerifications().finally(() => setLoadedVerifs(true)); });

  const records = createMemo(() =>
    Object.values(props.store.verifications).sort((a, b) => (b.checkedAt ?? 0) - (a.checkedAt ?? 0)),
  );

  const summary = createMemo(() => {
    const list = records();
    return {
      total: list.length,
      matched: list.filter((r) => verificationVerdict(r).kind === 'exact').length,
      mismatch: list.filter((r) => verificationVerdict(r).kind === 'mismatch').length,
      notModel: list.filter((r) => r.decision === "not_model").length,
      failed: list.filter((r) => r.decision === "failed").length,
    };
  });

  const filtered = createMemo(() => {
    const q = query().toLowerCase().trim();
    const f = statusFilter();
    return records().filter((r) => {
      if (q && !`${r.providerID} ${r.modelID} ${r.label ?? ""}`.toLowerCase().includes(q)) return false;
      if (f === "matched" && verificationVerdict(r).kind !== 'exact') return false;
      if (f === "mismatch" && verificationVerdict(r).kind !== 'mismatch') return false;
      if (f === "not_model" && r.decision !== "not_model") return false;
      if (f === "failed" && r.decision !== "failed") return false;
      return true;
    });
  });

  const selectedRecord = createMemo<VerificationRecord | null>(() => {
    const ref = selectedRef();
    return ref ? props.store.verifications[ref] ?? null : null;
  });

  async function verifyActiveModel(method: VerificationMethod = "both", extra: {contextSteps?:number} = {}) {
    const active = props.screen.composer.model();
    if (!active) {
      props.ctx.toast.show({ variant: "error", title: "No active model", description: "Select a model first." });
      return;
    }
    const catModel = props.store
      .catalog()
      ?.models.find((m) => m.providerID === active.providerID && m.id === active.modelID);
    try {
      const rec = await props.store.verifyModel(
        {
          providerID: active.providerID,
          id: active.modelID,
          name: catModel?.name ?? active.modelID,
          price: catModel?.price ?? { input: null, output: null, currency: null, source: "Not reported", unit: "per 1M tokens" },
          metadata: catModel?.metadata ?? null,
          ...(active.variant ? { variant: active.variant } : {}),
        },
        "manual",
        method,
        {retainSamples:retain(),contextChars:contextChars(),...extra},
      );
      if (rec) setSelectedRef(rec.ref);
    } catch (error: any) {
      props.ctx.toast.show({ variant: "error", title: "Check failed", description: error?.message ?? "Could not verify model." });
    }
  }

  async function rerun(rec: VerificationRecord, method:VerificationMethod) {
    const catalog=props.store.catalog()?.models.find(m=>modelRef(m)===rec.ref);
    try {
      const result=await props.store.verifyModel({providerID:rec.providerID,id:rec.modelID,variant:rec.variant,
        name:catalog?.name ?? rec.modelID,metadata:catalog?.metadata ?? null,
        price:catalog?.price ?? {input:null,output:null,currency:null,source:'Unknown',unit:'per 1M tokens'}},'manual',method,{retainSamples:retain()});
      if(result) setSelectedRef(result.ref);
    } catch (e:any) { props.ctx.toast.show({variant:'error',title:'Verification unavailable',description:e.message}); }
  }

  async function enrollRecord(rec: VerificationRecord) {
    const catModel = props.store.catalog()?.models.find((m) => modelRef(m) === rec.ref);
    try {
      const tpl = await props.store.enrollStyleReference(
        catModel ?? {
          providerID: rec.providerID,
          id: rec.modelID,
          name: rec.modelID,
          price: { input: rec.free ? 0 : null, output: rec.free ? 0 : null, currency: null, source: "Catalog", unit: "per 1M tokens" },
          metadata: null,
        },
        rec.style,
      );
      if (tpl) {
        props.ctx.toast.show({
          variant: "success",
          title: "Saved to Style Bank",
          description: `${tpl.displayName} enrolled (${tpl.sampleCount} sample${tpl.sampleCount === 1 ? "" : "s"}, source: ${tpl.providerSource}).`,
        });
      }
    } catch (err: any) {
      props.ctx.toast.show({ variant: "error", title: "Enrollment failed", description: err?.message ?? "Could not enroll reference." });
    }
  }

  function exportJson() {
    const json = JSON.stringify(records(), (key,value)=>key==='samples'?undefined:value, 2);
    const url = URL.createObjectURL(new Blob([json], { type: "application/json;charset=utf-8" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = "dubias-verification-results.json";
    document.body.append(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
  }

  return (
    <div class="ms-models-layout">
      <div class="ms-pane-pad ms-verification-pane">
        <div class="ms-stats-row">
          <div class="ms-stat-box">
            <span class="ms-stat-val">{summary().total}</span>
            <span class="ms-stat-lbl">Models checked</span>
          </div>
          <div class="ms-stat-box">
            <span class="ms-stat-val" style={{ color: "var(--ms-success-fg)" }}>{summary().matched}</span>
            <span class="ms-stat-lbl">Identity matched</span>
          </div>
          <div class="ms-stat-box">
            <span class="ms-stat-val" style={{ color: summary().mismatch > 0 ? "var(--ms-danger-fg)" : "var(--ms-muted)" }}>
              {summary().mismatch}
            </span>
            <span class="ms-stat-lbl">Suspected mismatches</span>
          </div>
          <div class="ms-stat-box">
            <span class="ms-stat-val" style={{ color: "var(--ms-warn-fg)" }}>{summary().notModel}</span>
            <span class="ms-stat-lbl">No reference match</span>
          </div>
          <div class="ms-stat-box">
            <span class="ms-stat-val" style={{ color: "var(--ms-muted)" }}>{summary().failed}</span>
            <span class="ms-stat-lbl">Failed checks</span>
          </div>
          <div class="ms-stat-box">
            <span class="ms-stat-val" style={{ color: "var(--ms-info-fg, #5ea1ff)" }}>{props.store.styleBank().length}</span>
            <span class="ms-stat-lbl">Style bank refs</span>
          </div>
        </div>

        <Show when={props.store.supportsAudits}>
          <div class="ms-card ms-audit-controls">
            <strong>{active() ? `${active()!.providerID}/${active()!.modelID}` : 'Select a model in the composer'}</strong>
            <div class="ms-chip-wrap">
              <button class="ms-btn ms-btn-sm" onClick={()=>void verifyActiveModel('quick')}>Quick · 3</button>
              <button class="ms-btn ms-btn-sm ms-btn-primary" onClick={()=>void verifyActiveModel('both')}>Standard · 12</button>
              <button class="ms-btn ms-btn-sm" onClick={()=>void verifyActiveModel('deep')}>Deep · 50</button>
              <button class="ms-btn ms-btn-sm" onClick={()=>void verifyActiveModel('dubias')}>Dubias · up to 5</button>
              <button class="ms-btn ms-btn-sm" onClick={()=>void verifyActiveModel('style')}>Style · 6</button>
              <button class="ms-btn ms-btn-sm" onClick={()=>void verifyActiveModel('context')}>Context audit · 1</button>
              <button class="ms-btn ms-btn-sm" onClick={()=>void verifyActiveModel('context',{contextSteps:3})}>Progressive context · 3</button>
              <label>Padding characters <input type="number" min="1024" max="32000" value={contextChars()} onChange={e=>setContextChars(Math.min(32000,Math.max(1024,Number(e.currentTarget.value)||8192)))} /></label>
            </div>
            <small>Quick checks protocol and usage. Standard adds identity and capabilities. Deep repeats fingerprinting and checks the tokenizer, cache, schema, tools and an image. Counts are maximum requests.</small>
            <label><input type="checkbox" checked={retain()} onChange={e=>setRetain(e.currentTarget.checked)}/> Save numeric samples on this server for resume and rescoring. Only the latest run keeps samples.</label>
            <details><summary>Monitor consistency{monitor()?' · running':''}</summary>
              <p>Run Standard up to three times on this route. Stops on conflicting or incomplete evidence, a failed check, a route or model change, or leaving this tab. Numeric samples are discarded.</p>
              <label>Minutes between runs <input type="number" min="15" max="1440" value={intervalMinutes()} disabled={monitor()} onChange={e=>setIntervalMinutes(Math.min(1440,Math.max(15,Number(e.currentTarget.value)||60)))}/></label>
              <button class="ms-btn ms-btn-sm" disabled={!active() && !monitor()} onClick={()=>monitor()?monitoring?.abort():void monitorActive()}>{monitor()?'Stop monitoring':'Monitor · up to 36 requests'}</button>
            </details>
            <For each={Object.values(props.store.activeChecks).filter(Boolean)}>{p=><div role="status">{p.ref} · {p.stage} {p.samplesDone}/{p.samplesTotal} <button class="ms-btn ms-btn-sm" onClick={()=>props.store.cancelAudit(p.ref)}>Cancel check</button></div>}</For>
            <details><summary>Public reports</summary>
              <p>Look up a public hostname on Mozhenzhen. Only that hostname is shared. Reports can concern other models and never affect your local verdict.</p>
              <div class="ms-chip-wrap"><input class="ms-input" aria-label="Public provider hostname" placeholder="api.12zx.net" value={host()} onInput={e=>{setHost(e.currentTarget.value);setDirectory(undefined);}} disabled={looking()}/>
                <button class="ms-btn ms-btn-sm" disabled={!host()||looking()} onClick={()=>void lookup(false)}>Look up hostname</button>
                <button class="ms-btn ms-btn-sm" disabled={looking()} onClick={()=>void lookup(true)}>Free relay directory</button>
              </div>
              <Show when={directory()?.status==='unknown'}>No exact public match or service unavailable.</Show>
              <For each={directory()?.items}>{item=><p><strong>{item.title}</strong> · {item.detail} <button class="ms-btn ms-btn-sm" onClick={()=>void props.ctx.system.copy(item.url)}>Copy source URL</button></p>}</For>
              <div class="ms-chip-wrap"><For each={Object.entries({Veridrop:'https://veridrop.app/leaderboard',ModelBank:'https://modelbank.ai/verify',Ztest:'https://ztest.ai/rankings/',Hvoy:'https://hvoy.ai/sites/',Facto:'https://factoapi.com/model-swap-check',CCTest:'https://cctest.ai/'})}>{([name,url])=><button class="ms-btn ms-btn-sm" onClick={()=>void props.ctx.system.copy(url)}>Copy {name} link</button>}</For></div>
            </details>
          </div>
        </Show>
        <div class="ms-toolbar">
          <div class="ms-search-wrap">
            <input
              type="search"
              class="ms-input"
              aria-label="Filter verification results"
              placeholder="Search provider, model ID, or detected match…"
              value={query()}
              onInput={(e) => setQuery(e.currentTarget.value)}
            />
          </div>
          <div class="ms-chip-wrap">
            {(
              [
                ["all", "All"],
                ["matched", "✓ Matched"],
                ["mismatch", "⚠ Mismatches"],
                ["not_model", "✗ No match"],
                ["failed", "Failed"],
              ] as const
            ).map(([id, label]) => (
              <button
                type="button"
                class="ms-chip-btn"
                aria-pressed={statusFilter() === id}
                onClick={() => setStatusFilter(id)}
              >
                {label}
              </button>
            ))}
          </div>
          <Show when={!props.store.supportsAudits}><button type="button" class="ms-btn ms-btn-sm ms-btn-primary" onClick={() => void verifyActiveModel("both")}>
            Check active (Dubias + CCFP)
          </button></Show>
          <button type="button" class="ms-btn ms-btn-sm" onClick={() => void verifyActiveModel("ccfp")}>
            CCFP only
          </button>
          <button type="button" class="ms-btn ms-btn-sm" onClick={exportJson}>
            Export JSON
          </button>
          <Show
            when={confirmClear()}
            fallback={
              <button type="button" class="ms-btn ms-btn-ghost ms-btn-sm" onClick={() => setConfirmClear(true)}>
                Clear DB
              </button>
            }
          >
            <button
              type="button"
              class="ms-btn ms-btn-danger ms-btn-sm"
              onClick={() => {
                void props.store.clearVerifications();
                setConfirmClear(false);
                setSelectedRef(null);
              }}
            >
              Confirm clear
            </button>
            <button type="button" class="ms-btn ms-btn-ghost ms-btn-sm" onClick={() => setConfirmClear(false)}>
              Cancel
            </button>
          </Show>
        </div>

        <div class="ms-table-wrap" tabindex="0" role="region" aria-label="Dubias verification results">
          <table class="ms-table ms-table-verification">
            <thead>
              <tr>
                <th scope="col" style={{ width: "26%" }}>Advertised Model</th>
                <th scope="col" style={{ width: "24%" }}>Identity evidence</th>
                <th scope="col" style={{ width: "22%" }}>CCFingerprint (Cap / Cutoff)</th>
                <th scope="col" style={{ width: "8%" }}>Tier</th>
                <th scope="col" style={{ width: "10%" }}>Checked</th>
                <th scope="col" style={{ width: "10%", "text-align": "right" }}>Action</th>
              </tr>
            </thead>
            <tbody>
              <Show
                when={filtered().length > 0}
                fallback={
                  <tr>
                    <td colSpan={6} style={{ padding: "32px", "text-align": "center", color: "var(--ms-muted)" }}>
                      {loadedVerifs() ? "No verification records yet. Click “Check active” to verify the selected model." : "Loading…"}
                    </td>
                  </tr>
                }
              >
                <For each={filtered()}>
                  {(rec) => {
                    const prog = () => props.store.activeChecks[rec.ref];
                    return (
                      <tr
                        class="ms-row"
                        data-selected={selectedRef() === rec.ref}
                        onClick={() => setSelectedRef(rec.ref)}
                      >
                        <td>
                          <div style={{ display: "flex", "flex-direction": "column" }}>
                            <strong style={{ "font-weight": 500 }}>{rec.modelID}</strong>
                            <Show when={rec.provenance}>
                              <span class="ms-badge" title={rec.provenance?.route ?? "Historical evidence from the original host"}>
                                {rec.provenance?.host === "opencode" ? "OpenCode history" : "Hermes"}
                              </span>
                            </Show>
                            <span style={{ "font-size": "11px", color: "var(--ms-faint)", "font-family": "var(--ms-font-mono)" }}>
                              {rec.providerID}
                            </span>
                          </div>
                        </td>
                        <td>
                          <div style={{ display: "flex", "flex-direction": "column", gap: "3px" }}>
                            <VerificationBadge record={rec} progress={prog()} />
                            <Show when={rec.label}><small>Closest: {rec.label}{rec.probability == null ? '' : ` · ${Math.round(rec.probability*100)}%`}</small></Show>
                            <Show when={rec.errorMessage && (rec.decision === "failed" || rec.decision === "unscorable" || rec.errorStage)}>
                              <span
                                style={{
                                  "font-size": "11px",
                                  color: rec.decision === "failed" ? "var(--ms-danger-fg)" : "var(--ms-warn-fg)",
                                  "line-height": "1.3",
                                }}
                              >
                                {rec.errorMessage}
                              </span>
                            </Show>
                          </div>
                        </td>
                        <td>
                          <div style={{ display: "flex", "flex-direction": "column", gap: "3px" }}>
                            <Show when={rec.ccfp} fallback={<span style={{ color: "var(--ms-faint)", "font-size": "11.5px" }}>—</span>}>
                              {(cf) => (
                                <>
                                  <CcfpBadge ccfp={cf()} compact />
                                  <Show when={cf().errorMessage}>
                                    <span style={{ "font-size": "11px", color: "var(--ms-danger-fg)", "line-height": "1.3" }}>
                                      {cf().errorMessage}
                                    </span>
                                  </Show>
                                </>
                              )}
                            </Show>
                          </div>
                        </td>
                        <td>
                          <span class="ms-badge">{rec.free ? "Free" : "Paid"}</span>
                        </td>
                        <td style={{ "font-size": "11.5px", color: "var(--ms-muted)" }}>
                          {formatRelativeTime(rec.checkedAt)}
                        </td>
                        <td style={{ "text-align": "right" }} onClick={(e) => e.stopPropagation()}>
                          <button
                            type="button"
                            class="ms-btn ms-btn-sm"
                            disabled={Boolean(prog())}
                            onClick={() => void rerun(rec,'both')}
                          >
                            {prog() ? "…" : "Re-check"}
                          </button>
                        </td>
                      </tr>
                    );
                  }}
                </For>
              </Show>
            </tbody>
          </table>
        </div>
      </div>

      <Show when={selectedRecord()}>
        {(rec) => (
          <aside class="ms-drawer" aria-label="Verification detail">
            <div class="ms-drawer-head">
              <div>
                <div style={{ "font-weight": 600 }}>{rec().modelID}</div>
                <div style={{ "font-size": "11px", color: "var(--ms-muted)", "font-family": "var(--ms-font-mono)" }}>
                  {rec().providerID}
                </div>
              </div>
              <button type="button" class="ms-btn ms-btn-ghost ms-btn-icon" onClick={() => setSelectedRef(null)}>
                ✕
              </button>
            </div>
            <div class="ms-drawer-body">
              <VerificationBadge record={rec()} />
              <Show when={rec().audit}>{a=><div class="ms-card ms-audit-controls">
                <strong>{a().mode==='both'?'Standard':a().mode} · {a().requests} requests</strong>
                <span>{a().endpoint} · {a().credentialLabel} · {rec().variant ?? 'default effort'}</span>
                <span>Reported tokens: {a().inputTokens ?? '—'} in / {a().outputTokens ?? '—'} out</span>
                <For each={a().checks}>{c=><div><strong>{c.name} · {c.status}</strong> {c.detail}</div>}</For>
                <Show when={a().probes?.length}><details><summary>Probe details</summary>
                  <For each={a().probes}>{(p,i)=><div>{i()+1}. {p.probe} · {p.status} · {p.elapsedMs ?? '—'} ms · {p.inputTokens ?? '—'} in / {p.outputTokens ?? '—'} out · {p.cachedTokens ?? '—'} cached{p.modelMatches===false?' · model changed':''}{p.streamConsistent===false?' · inconsistent stream':''}</div>}</For>
                </details></Show>
              </div>}</Show>
              <Show when={rec().evidence}>{e=><div class="ms-card ms-audit-controls">
                <strong>Dubias · {e().bankSize} references · {e().bankDate.slice(0,10)} {rec().staleDetector?'(fallback)':''}</strong>
                <span>{e().valid}/3 valid samples · {e().covered?'Advertised reference present':'Reference unavailable'}</span>
                <small>SHA-256 {e().sha256}</small>
                <Show when={e().secondLabel}>Round two: {e().secondLabel} ({Math.round((e().secondProbability ?? 0)*100)}%)</Show>
                <Show when={e().samples?.length && props.store.supportsAudits}>
                  <button class="ms-btn ms-btn-sm" onClick={()=>void rerun(rec(),'rescore')}>Rescore · no inference</button>
                  <Show when={e().valid<3}><button class="ms-btn ms-btn-sm" onClick={()=>void rerun(rec(),'resume')}>Resume missing samples</button></Show>
                </Show>
              </div>}</Show>
              <Show when={rec().ccfp?.outcomes?.length}><details><summary>Capability and knowledge results</summary>
                <For each={rec().ccfp?.outcomes}>{p=><div>{p.id}: {p.passed==null?'unscored':p.passed?'pass':'fail'}</div>}</For>
              </details></Show>
              <Show when={rec().errorMessage || rec().errorStage}>
                <div class={rec().decision === "failed" ? "ms-alert ms-alert-danger" : "ms-alert ms-alert-warn"}>
                  <strong>{rec().decision === "failed" ? "Check failed: " : "Note: "}</strong>
                  {rec().errorMessage || `Failed during ${rec().errorStage} stage.`}
                </div>
              </Show>
              <div class="ms-card">
                <div class="ms-card-title">
                  <span>CCFingerprint (Capability &amp; Cutoff)</span>
                  <CcfpBadge ccfp={rec().ccfp} compact />
                </div>
                <Show
                  when={rec().ccfp}
                  fallback={
                    <div style={{ color: "var(--ms-muted)", "font-size": "12px" }}>
                      Click “Re-check” to run CCFingerprint and Dubias.
                    </div>
                  }
                >
                  {(cf) => (
                    <>
                       <Show when={cf().errorMessage}>
                         <div class="ms-alert ms-alert-danger">{cf().errorMessage}</div>
                       </Show>
                       <Show when={cf().decision === "unknown"}>
                         <div class="ms-alert ms-alert-warn">Capabilities inconclusive; this result does not establish model identity.</div>
                       </Show>
                      <div class="ms-kv" style={{ "font-size": "11.5px" }}>
                        <span class="ms-kv-k">Database</span>
                        <span class="ms-kv-v">v{cf().datasetVersion} ({cf().datasetUpdated})</span>
                      </div>
                      <div class="ms-kv" style={{ "font-size": "11.5px" }}>
                        <span class="ms-kv-k">Capability (Tier 1–3)</span>
                        <span class="ms-kv-v">
                          {cf().capabilityScore != null ? `${Math.round(cf().capabilityScore! * 100)}%` : "—"} ({cf().capabilityPassed}/{cf().capabilityTotal})
                        </span>
                      </div>
                      <div class="ms-kv" style={{ "font-size": "11.5px" }}>
                        <span class="ms-kv-k">Latest correct dated answer</span>
                        <span class="ms-kv-v">
                          {cf().estimatedCutoff ?? `${cf().knowledgePassed}/${cf().knowledgeTotal} dated`}
                        </span>
                      </div>
                      <Show when={cf().declaredIdentity}>
                        <div class="ms-kv" style={{ "font-size": "11.5px" }}>
                          <span class="ms-kv-k">Self-declared</span>
                          <span class="ms-kv-v">{cf().declaredIdentity}</span>
                        </div>
                      </Show>
                      <Show when={stringArray(cf().reasons).length > 0}>
                        <div style={{ "font-size": "11.5px", color: "var(--ms-muted)", "padding-top": "2px" }}>
                          {stringArray(cf().reasons).join(" · ")}
                        </div>
                      </Show>
                    </>
                  )}
                </Show>
              </div>
              <div class="ms-card">
                <div class="ms-card-title">
                  <span>Style / Behavioural Classifier (Optional)</span>
                  <StyleBadge style={rec().style} compact />
                </div>
                <Show
                  when={rec().style}
                  fallback={<div style={{ color: "var(--ms-muted)", "font-size": "12px" }}>No style check in this record.</div>}
                >
                  {(st) => (
                    <>
                      <Show when={st().errorMessage}>
                        <div class="ms-alert ms-alert-warn">{st().errorMessage}</div>
                      </Show>
                      <div class="ms-kv" style={{ "font-size": "11.5px" }}>
                        <span class="ms-kv-k">Probes / Duration</span>
                        <span class="ms-kv-v">
                          {st().probesAnswered}/{st().probesTotal}
                          {st().durationMs != null ? ` · ${(st().durationMs! / 1000).toFixed(1)}s` : ""}
                        </span>
                      </div>
                      <Show when={st().claimedSimilarity != null}>
                        <div class="ms-kv" style={{ "font-size": "11.5px" }}>
                          <span class="ms-kv-k">Claimed template similarity</span>
                          <span class="ms-kv-v">{(st().claimedSimilarity! * 100).toFixed(1)}%</span>
                        </div>
                      </Show>
                      <Show when={styleMatches(st().matches).length > 0}>
                        <div class="ms-prob-list">
                          <For each={styleMatches(st().matches)}>
                            {(m, idx) => {
                              const pct = Math.max(0, Math.min(100, m.similarity * 100));
                              return (
                                <div class="ms-prob-row">
                                  <div class="ms-prob-label">
                                    <span>{m.displayName}</span>
                                    <strong>{pct.toFixed(1)}%</strong>
                                  </div>
                                  <div class="ms-prob-track">
                                    <div
                                      class="ms-prob-fill"
                                      data-top={idx() === 0 && st().decision !== "mismatch" ? "true" : undefined}
                                      data-mismatch={idx() === 0 && st().decision === "mismatch" ? "true" : undefined}
                                      style={{ width: `${Math.max(2, pct)}%` }}
                                    />
                                  </div>
                                </div>
                              );
                            }}
                          </For>
                        </div>
                      </Show>
                    </>
                  )}
                </Show>
                <div style={{ display: "flex", gap: "6px", "margin-top": "6px" }}>
                  <button type="button" class="ms-btn ms-btn-sm" onClick={() => void enrollRecord(rec())}>
                    Save as Style reference
                  </button>
                </div>
              </div>
              <div class="ms-card">
                <div class="ms-card-title">Dubias Top-5 Reference Matches</div>
                <Show when={verificationMatches(rec().matches).length > 0} fallback={<div style={{ color: "var(--ms-muted)", "font-size": "12px" }}>No match scores recorded ({rec().decision}).</div>}>
                  <div class="ms-prob-list">
                    <For each={verificationMatches(rec().matches)}>
                      {(m, idx) => {
                        const pct = m.probability != null ? m.probability * 100 : 0;
                        return (
                          <div class="ms-prob-row">
                            <div class="ms-prob-label">
                              <span>{m.label}</span>
                              <strong>{m.probability == null ? 'Rank only' : `${pct.toFixed(1)}%`}</strong>
                            </div>
                            <div class="ms-prob-track">
                              <div
                                class="ms-prob-fill"
                                data-top={idx() === 0 && verificationVerdict(rec()).kind === 'exact' ? "true" : undefined}
                                data-mismatch={idx() === 0 && verificationVerdict(rec()).kind === 'mismatch' ? "true" : undefined}
                                style={{ width: `${Math.max(2, Math.min(100, pct))}%` }}
                              />
                            </div>
                          </div>
                        );
                      }}
                    </For>
                  </div>
                </Show>
              </div>
              <Show when={rec().history?.length}>
                <div class="ms-card">
                  <div class="ms-card-title">Recent History</div>
                  <For each={rec().history}>
                    {(h) => (
                      <div class="ms-kv" style={{ "font-size": "11.5px" }}>
                        <span class="ms-kv-k">{new Date(h.checkedAt).toLocaleString()}</span>
                        <span class="ms-kv-v">
                          {h.label ? `${h.label} (${h.probability == null ? 'rank only' : `${Math.round(h.probability*100)}%`})` : h.decision ?? h.audit?.mode ?? "—"}
                        </span>
                      </div>
                    )}
                  </For>
                </div>
              </Show>
            </div>
          </aside>
        )}
      </Show>
    </div>
  );
}
