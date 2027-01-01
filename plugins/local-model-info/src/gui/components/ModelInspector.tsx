import { For, Show, createEffect, createMemo, createSignal, onCleanup } from "solid-js";
import type { Context, MountedSession, SessionScreen } from "@opencode/plugin/gui";
import { DEFAULT_BENCHMARK, benchmarkRatings, capabilities, formatBenchmarkLabel, metrics, modelRef } from "../../shared/explorer.js";
import { classifyProviderHealth } from "../../shared/provider-status.js";
import type { EnrichedModel, VerificationMethod } from "../../shared/types.js";
import { isCliEndpointMode, type ModelEndpointMode } from "../../shared/endpoints.js";
import { isConfigZeroUnverified,verificationVerdict } from "../../shared/verification.js";
import { stringArray, verificationMatches } from "../../shared/verification-arrays.js";
import { selectModelInComposer } from "../services/selection.js";
import { formatCount, formatPrice, formatRelativeTime, type StudioClientState } from "../services/studioStore.js";
import { CcfpBadge, StyleBadge, VerificationBadge } from "./VerificationBadge.js";
import { LimitEditor } from "./LimitEditor.js";

export function ModelInspector(props: {
  readonly ctx: Context;
  readonly session: MountedSession;
  readonly screen: SessionScreen;
  readonly store: StudioClientState;
  readonly model: EnrichedModel;
  readonly onClose: () => void;
  readonly onUsed: () => void;
  readonly onBeforeSelect?: () => void;
  readonly onSelectFailed?: () => void;
}) {
  const [effortIndex, setEffortIndex] = createSignal<string>("");
  const [rawOpen, setRawOpen] = createSignal(false);
  const [selecting, setSelecting] = createSignal(false);
  const [savingEndpoint, setSavingEndpoint] = createSignal(false);
  const [endpointError, setEndpointError] = createSignal("");
  const [aaPanelOpen, setAaPanelOpen] = createSignal(false);
  const [aaFilter, setAaFilter] = createSignal("");
  const [aaPending, setAaPending] = createSignal("");
  const [aaSaving, setAaSaving] = createSignal(false);
  const [aaError, setAaError] = createSignal("");
  const [switchingKey, setSwitchingKey] = createSignal(false);
  // Catalog rows no longer ship endpoint info; resolve lazily (memoized in store).
  // Falls back to a freshly-fetched catalog row (post-save refresh) when present.
  const [resolvedEndpoint, setResolvedEndpoint] = createSignal<import("../../shared/endpoints.js").ModelEndpointInfo | null>(null);
  createEffect(() => {
    props.store.endpointRevision();
    const m = props.model;
    let live = true;
    void props.store.resolveEndpoint(m).then((info) => { if (live && info) setResolvedEndpoint(info); });
    onCleanup(() => { live = false; });
  });
  const endpoint = createMemo(() => resolvedEndpoint() ?? props.model.endpoint ??
    props.store.enrichedModels().find(m => m.providerID === props.model.providerID && m.id === props.model.id)?.endpoint);
  const endpointName = (protocol: string | null | undefined) => protocol === "responses" ? "Responses" : protocol === "chat-completions" ? "Chat Completions" : protocol === "anthropic-messages" ? "Anthropic Messages" : protocol === "codex-cli" ? "Codex CLI" : protocol === "codex-acp" ? "Codex ACP" : protocol === "claude-cli" ? "Claude Code CLI" : "Unknown";

  const ref = () => modelRef(props.model);
  const hidden = () => props.store.settings().hiddenModelRefs?.includes(ref()) ?? false;
  const [visibilityBusy, setVisibilityBusy] = createSignal(false);
  async function toggleVisibility() {
    if (visibilityBusy() || props.model.missingFromProvider) return;
    const { providerID, id: modelID } = props.model;
    setVisibilityBusy(true);
    try {
      await props.store.updateSettings({ modelVisibility: { providerID, modelID, hidden: !hidden() } });
    } catch {
      props.ctx.toast.show({ variant: "error", title: "Could not save model visibility." });
    } finally {
      setVisibilityBusy(false);
    }
  }
  const verification = () => props.store.verifications[ref()];
  const variants = createMemo(() => stringArray(props.model.variants));
  const matches = createMemo(() => verificationMatches(verification()?.matches));
  const reasons = createMemo(() => stringArray(verification()?.ccfp?.reasons));
  const progress = () => props.store.activeChecks[ref()];
  const isFav = () => props.store.favorites().includes(ref());
  const isCompared = () => props.store.compared().includes(ref());

  // Reset per-row choices only when the row itself changes; a settings-driven
  // enrichment refresh creates a new model object for the same row and must
  // not discard the pending effort or AA choice in this drawer.
  let lastRef = "";
  createEffect(() => {
    const m = props.model;
    const currentRef = modelRef(m);
    if (currentRef === lastRef) return;
    lastRef = currentRef;
    const active = props.screen.composer.model();
    if (active?.providerID === m.providerID && active?.modelID === m.id && active.variant) {
      const idx = variants().indexOf(active.variant);
      setEffortIndex(idx >= 0 ? String(idx) : "");
    } else {
      const remembered = props.store.getModelEffort(currentRef);
      const idx = remembered ? variants().indexOf(remembered) : -1;
      setEffortIndex(idx >= 0 ? String(idx) : "");
    }
    setRawOpen(false);
    setAaPanelOpen(false);
    setAaFilter("");
    setAaError("");
    setAaPending(props.store.settings().aaMatches?.[currentRef] ?? "");
  });

  const filters = () => props.store.filters();
  const workload = () => props.store.workload();
  const currency = () => filters().currency || "USD";
  const benchmark = () => filters().benchmark || DEFAULT_BENCHMARK;
  const val = createMemo(() => metrics(props.model, { ...workload(), currency: currency() }, benchmark()));
  const intel = createMemo(() => metrics(props.model));
  const caps = createMemo(() => capabilities(props.model));
  const subRatings = createMemo(() => benchmarkRatings(props.model));
  const providerMeta = () => props.store.catalog()?.providers?.find((p) => p.id === props.model.providerID);
  const managedProvider = createMemo(() =>
    props.store.providersData()?.providers?.find((p) => p.id === props.model.providerID) ?? null,
  );
  const providerBridge = createMemo(() =>
    props.store.bridgeHealth()?.bridges?.find((b) => b.providerID === props.model.providerID) ?? null,
  );
  const providerHealth = createMemo(() => {
    const managed = managedProvider();
    const meta = providerMeta();
    return classifyProviderHealth(
      managed
        ? {
            id: managed.id,
            baseURL: managed.baseURL,
            status: managed.status || meta?.status,
            lastError: managed.lastError,
            authSource: managed.authSource,
          }
        : meta
          ? { id: meta.id, status: meta.status }
          : { id: props.model.providerID },
      providerBridge(),
    );
  });

  async function handleSwitchProviderKey(keyId: string) {
    setSwitchingKey(true);
    try {
      const res = await props.store.selectProviderKey({ providerID: props.model.providerID, keyId });
      if (!res?.ok) {
        props.ctx.toast.show({ variant: "error", title: "Could not switch API key", description: res?.message });
        return;
      }
      props.ctx.toast.show({ variant: "success", title: "Active API key updated", description: res.message });
    } catch (error: any) {
      props.ctx.toast.show({ variant: "error", title: "Could not switch API key", description: error?.message });
    } finally {
      setSwitchingKey(false);
    }
  }

  const savedAaId = createMemo(() => props.store.settings().aaMatches?.[ref()] ?? "");
  const savedAaRecords = createMemo(() => {
    const id = savedAaId();
    return id ? (props.store.aaIndex()?.byId.get(id) ?? []) : [];
  });
  const aaOptions = createMemo(() => {
    const byId = new Map<string, { id: string; name: string; slug: string; count: number }>();
    for (const record of props.store.analysis()?.models ?? []) {
      const existing = byId.get(record.id);
      if (existing) existing.count++;
      else byId.set(record.id, { id: record.id, name: record.name, slug: record.slug, count: 1 });
    }
    const needle = aaFilter().trim().toLowerCase();
    return [...byId.values()]
      .filter((option) => !needle || `${option.name} ${option.slug} ${option.id}`.toLowerCase().includes(needle))
      .sort((a, b) => a.name.localeCompare(b.name));
  });
  const pendingAmbiguous = createMemo(() => {
    const id = aaPending();
    return Boolean(id) && (props.store.aaIndex()?.byId.get(id)?.length ?? 0) > 1;
  });
  const pendingUnresolvable = createMemo(() => {
    const id = aaPending();
    if (!id) return false;
    const list = props.store.aaIndex()?.byId.get(id);
    return !list || list.length !== 1;
  });

  // A filter that hides the pending choice resets it, so Save can never use a hidden selection.
  createEffect(() => {
    const pending = aaPending();
    if (!pending || !aaFilter()) return;
    if (!aaOptions().some((option) => option.id === pending)) setAaPending("");
  });

  let aaSaveSeq = 0;
  async function handleAaSave(id: string) {
    const targetRef = ref();
    const target = { providerID: props.model.providerID, modelID: props.model.id };
    const stillCurrent = () => ref() === targetRef;
    const saveSeq = ++aaSaveSeq;
    setAaSaving(true);
    setAaError("");
    try {
      await props.store.updateSettings({ aaMatch: { providerID: target.providerID, modelID: target.modelID, id } });
      // A save finishing after a row change must not touch the new row's picker.
      if (!stillCurrent()) return;
      setAaPending(id);
      props.ctx.toast.show({
        variant: "success",
        title: id ? "AA match saved" : "Automatic AA matching restored",
        description: id
          ? `This model now uses the saved AA configuration. No extra AA requests were sent.`
          : "This model returns to automatic AA matching. No extra AA requests were sent.",
      });
      setAaPanelOpen(false);
    } catch (error: any) {
      if (!stillCurrent()) return;
      setAaError(error?.message || "Could not save the AA match.");
    } finally {
      // Only the latest started save clears the shared saving flag (even across rows).
      if (saveSeq === aaSaveSeq) setAaSaving(false);
    }
  }

  async function handleUseModel() {
    setSelecting(true);
    try {
      await selectModelInComposer({
        ctx: props.ctx,
        session: props.session,
        screen: props.screen,
        model: { ...props.model, variants: variants() },
        variantIndex: effortIndex() === "" ? "" : Number(effortIndex()),
        store: props.store,
        beforeSelect: props.onBeforeSelect ?? props.onUsed,
        onSelectFailed: props.onSelectFailed,
        onSelected: props.onUsed,
      });
    } finally {
      setSelecting(false);
    }
  }

  async function handleEndpointChange(mode: ModelEndpointMode) {
    setSavingEndpoint(true);
    setEndpointError("");
    try {
      await props.store.setModelEndpoint(props.model, mode);
      props.ctx.toast.show({ variant: "success", title: "Model endpoint saved", description: "Applies to this model's future requests. No detection requests were sent." });
    } catch (error: any) {
      setEndpointError(error?.message || "Could not save the endpoint preference.");
    } finally { setSavingEndpoint(false); }
  }

  async function handleVerify(method: VerificationMethod = "both") {
    try {
      const rec = await props.store.verifyModel(
        {
          ...props.model,
          ...(effortIndex() !== "" ? { variant: variants()[Number(effortIndex())] } : {}),
        },
        "manual",
        method,
      );
      if (rec) {
        const verdict = verificationVerdict(rec);
        props.ctx.toast.show({variant:verdict.tone === 'danger' ? 'error' : verdict.tone === 'warn' ? 'info' : 'success',title:verdict.label,
          description:rec.errorMessage ?? `Saved check for ${props.model.providerID}/${props.model.id}.`});
      }
    } catch (error: any) {
      props.ctx.toast.show({
        variant: "error",
        title: "Verification unavailable",
        description: error?.message ?? "Check failed.",
      });
    }
  }

  async function handleEnrollStyle() {
    try {
      const tpl = await props.store.enrollStyleReference(props.model, verification()?.style);
      if (tpl) {
        props.ctx.toast.show({
          variant: "success",
          title: "Saved to Style Bank",
          description: `${tpl.displayName} enrolled as a trusted style reference (${tpl.sampleCount} sample${tpl.sampleCount === 1 ? "" : "s"}).`,
        });
      }
    } catch (error: any) {
      props.ctx.toast.show({ variant: "error", title: "Enrollment failed", description: error?.message ?? "Could not enroll." });
    }
  }

  const rawJson = () => {
    const payload = {
      model: props.model,
      provider: providerMeta() ?? null,
      verification: verification() ?? null,
    };
    const text = JSON.stringify(payload, (key,value)=>key==='samples'?undefined:value, 2);
    return text.length > 63900 ? `${text.slice(0, 63900)}\n[Additional metadata omitted]` : text;
  };

  return (
    <aside class="ms-drawer" aria-label="Model inspector">
      <div class="ms-drawer-head">
        <div style={{ "min-width": 0, flex: "1" }}>
          <div style={{ "font-weight": 600, "font-size": "13.5px", "overflow-wrap": "anywhere" }}>
            {props.model.name}
          </div>
          <div
            style={{
              "font-family": "var(--ms-font-mono)",
              "font-size": "11px",
              color: "var(--ms-muted)",
              "overflow-wrap": "anywhere",
              "margin-top": "2px",
            }}
          >
            {props.model.providerID}/{props.model.id}
          </div>
        </div>
        <button type="button" class="ms-btn ms-btn-ghost ms-btn-icon" aria-label="Close inspector" onClick={props.onClose}>
          ✕
        </button>
      </div>

      <div class="ms-drawer-body">
        <Show when={providerHealth().isProblem}>
          <div
            class={`ms-alert ${providerHealth().kind === "offline_unreachable" ? "ms-alert-danger" : "ms-alert-warn"}`}
            role="status"
            data-provider-health-alert={providerHealth().kind}
          >
            <div style={{ display: "flex", "align-items": "center", gap: "6px", "flex-wrap": "wrap", "margin-bottom": "4px" }}>
              <Show when={providerHealth().badgeLabel}>
                <span class={`ms-badge ${providerHealth().badgeClass}`} data-provider-health={providerHealth().kind}>
                  {providerHealth().badgeLabel}
                </span>
              </Show>
              <strong style={{ "font-size": "12px" }}>{providerHealth().detail}</strong>
            </div>
            <Show when={providerHealth().guidance}>
              <div style={{ "font-size": "11.5px" }}>{providerHealth().guidance}</div>
            </Show>
          </div>
        </Show>
        {/* Action Bar */}
        <div class="ms-card">
          <Show when={props.model.missingFromProvider}>
            <div role="status" class="ms-alert ms-alert-warn">
              <strong>No longer listed.</strong> This model is unavailable until the provider lists it again.
              {hidden() ? " It will stay hidden until you restore it." : " It will then reappear automatically."}
            </div>
          </Show>
          <div style={{ display: "flex", gap: "8px", "align-items": "center" }}>
            <label class="ms-field-label" style={{ flex: "1" }}>
              <span>Reasoning effort</span>
              <select
                class="ms-select"
                aria-label={`Reasoning effort for ${props.model.name}`}
                value={effortIndex()}
                onChange={(e) => setEffortIndex(e.currentTarget.value)}
              >
                <option value="">Default</option>
                <For each={variants()}>
                  {(variant, idx) => <option value={String(idx())}>{variant}</option>}
                </For>
              </select>
            </label>
            <button
              type="button"
              class="ms-btn ms-btn-primary"
              style={{ "align-self": "flex-end" }}
              disabled={selecting() || Boolean(props.model.missingFromProvider)}
              onClick={() => void handleUseModel()}
            >
              {selecting() ? "Applying…" : "Use model"}
            </button>
          </div>
          <div style={{ display: "flex", gap: "6px", "flex-wrap": "wrap" }}>
            <button type="button" class="ms-btn ms-btn-sm" onClick={() => props.store.toggleFavorite(ref())}>
              {isFav() ? "★ Favorited" : "☆ Favorite"}
            </button>
            <button
              type="button"
              class="ms-btn ms-btn-sm"
              onClick={() => {
                const res = props.store.toggleCompare(ref());
                if (!res.ok) {
                  props.ctx.toast.show({ variant: "error", title: "Compare full", description: res.reason });
                }
              }}
            >
              {isCompared() ? "✓ Comparing" : "⇄ Compare"}
            </button>
            <button
              type="button"
              class="ms-btn ms-btn-sm"
              onClick={() => void props.ctx.system.copy(`${props.model.providerID}/${props.model.id}`)}
            >
              Copy ID
            </button>
            <Show when={!props.model.missingFromProvider}>
              <button type="button" class="ms-btn ms-btn-sm" disabled={visibilityBusy()} onClick={() => void toggleVisibility()}
                title={hidden() ? "Show in Studio again" : "Hide in Studio without deleting saved data. Find hidden models in Quick Views."}>
                {hidden() ? "Restore model" : "Hide model"}
              </button>
            </Show>
          </div>
          <Show when={props.store.quickTestResults[ref()]} keyed>
            {(result) => {
              const failures = createMemo(() => result.failures?.slice(0, 5) ?? []);
              const [copyStatus, setCopyStatus] = createSignal("");
              async function copyLog() {
                // Only include the store's diagnostic fields, never the raw response.
                const line = (value: string) => value.replace(/[\u0000-\u001f\u007f-\u009f\u2028-\u202e\u2066-\u2069]/g, " ").trim();
                const log = [
                  `Quick test error log: ${line(props.model.providerID)}/${line(props.model.id)}`,
                  ...failures().map((entry) => [
                    `${new Date(entry.checkedAt).toLocaleString()} — ${line(entry.title)}`,
                    line(entry.detail),
                    ...entry.facts.map(line),
                    `Next step: ${line(entry.action)}`,
                  ].join("\n")),
                ].join("\n\n");
                try {
                  const copied: unknown = await props.ctx.system.copy(log);
                  setCopyStatus(copied === false ? "Copy failed." : "Error log copied.");
                } catch {
                  setCopyStatus("Copy failed.");
                }
              }
              return (
                <section class="ms-quick-test-panel" aria-label="Quick test">
                  <strong>Quick test: {result.status === "running" ? "Running…" : result.status === "success" ? "Passed" : "Failed"}</strong>
                  <Show when={result.status !== "error" || !failures().length}>
                    <div>{result.text}</div>
                    <Show when={result.checkedAt}>
                      {(time) => <div class="ms-muted">Last checked: {new Date(time()).toLocaleString()}</div>}
                    </Show>
                  </Show>
                  <Show when={result.unsaved}><div class="ms-muted">Result not saved.</div></Show>
                  <Show when={failures().length > 0}>
                    <div class="ms-test-log-header">
                      <strong>{result.status === "error" ? "Error log" : "Previous failures"} ({failures().length})</strong>
                      <button type="button" class="ms-btn ms-btn-sm" onClick={copyLog}>Copy error log</button>
                    </div>
                    <div role="status" class="ms-muted">{copyStatus()}</div>
                    <For each={failures()}>{(entry, index) => (
                      <details class="ms-test-failure" open={index() === 0 && result.status === "error"}>
                        <summary>
                          {entry.title}
                          <span>{new Date(entry.checkedAt).toLocaleString()}</span>
                        </summary>
                        <p>{entry.detail}</p>
                        <ul><For each={entry.facts}>{(fact) => <li>{fact}</li>}</For></ul>
                        <p><strong>Next step:</strong> {entry.action}</p>
                      </details>
                    )}</For>
                  </Show>
                </section>
              );
            }}
          </Show>
          <Show when={(managedProvider()?.apiKeys?.length ?? 0) > 1}>
            <label class="ms-field-label" style={{ "margin-top": "4px" }}>
              <span>Active API Key ({managedProvider()!.name})</span>
              <select
                class="ms-select"
                aria-label={`Active API key for ${props.model.providerID}`}
                disabled={switchingKey()}
                value={managedProvider()!.activeApiKeyId ?? managedProvider()!.apiKeys!.find((k) => k.active)?.id ?? ""}
                onChange={(e) => void handleSwitchProviderKey(e.currentTarget.value)}
              >
                <For each={managedProvider()!.apiKeys}>
                  {(k) => (
                    <option value={k.id}>
                      {k.label} ({k.maskedKey})
                    </option>
                  )}
                </For>
              </select>
            </label>
          </Show>
        </div>

        <div class="ms-card">
          <div class="ms-card-title">API endpoint</div>
          <label class="ms-field-label">
            <span>Protocol for this model</span>
            <select
              class="ms-select"
              aria-label={`API endpoint for ${props.model.name}`}
              disabled={savingEndpoint() || !(endpoint()?.editable || endpoint()?.supportsCli || isCliEndpointMode(endpoint()?.mode))}
              value={endpoint()?.mode ?? "auto"}
              onChange={(e) => void handleEndpointChange(e.currentTarget.value as ModelEndpointMode)}
              title="Changes only this model. Automatic uses an explicit model/provider protocol before existing discovery metadata; no extra requests are sent."
            >
              <option value="auto">Automatic (configuration + metadata)</option>
              <Show when={endpoint()?.editable}>
                <option value="responses">Responses (/responses)</option>
                <option value="chat-completions">Chat Completions (/chat/completions)</option>
              </Show>
              <Show when={endpoint()?.supportsAnthropic}>
                <option value="anthropic-messages">Anthropic Messages (/messages)</option>
              </Show>
              <Show when={endpoint()?.editable}><option value="provider-default">Provider default</option></Show>
              <Show when={endpoint()?.supportsCli || isCliEndpointMode(endpoint()?.mode)}>
                <option value="codex-cli" disabled={!endpoint()?.supportsCodexCli}>Codex CLI (direct Responses)</option>
                <option value="codex-acp" disabled={!endpoint()?.supportsCodexAcp}>Codex ACP (tools + images)</option>
                <option value="claude-cli" disabled={!endpoint()?.supportsCli}>Claude Code CLI (host)</option>
              </Show>
            </select>
          </label>
          <div class="ms-muted" role="status" aria-live="polite">
            {savingEndpoint() ? "Saving endpoint…" : `Current: ${endpointName(endpoint()?.effective)} · ${endpoint()?.source === "manual" ? "Your choice" : endpoint()?.source === "configured" ? "Model configuration" : endpoint()?.source === "metadata" ? "Discovery metadata" : "Provider default"}`}
          </div>
          <div class="ms-muted">
            {endpoint()?.editable
              ? endpoint()?.detected
                ? `Metadata reports ${endpointName(endpoint()?.detected)}. No extra requests or generated tokens for detection.`
                : "Protocol unknown in discovery metadata. Automatic preserves your configuration. No extra requests or generated tokens for detection."
              : "Automatic keeps this provider’s own protocol."}
          </div>
          <Show when={endpoint()?.supportsCli}>
            <div class="ms-muted">Codex routes send Responses traffic directly to the selected provider. Codex ACP also supports OpenCode tool handoff and common image attachments; it starts a fresh provider session for each model call. Claude Code routes currently accept text only.</div>
            <Show when={(endpoint()?.effective === "codex-cli" || endpoint()?.effective === "codex-acp") && !endpoint()?.codexResponsesAdvertised}>
              <div class="ms-alert ms-alert-warn">The provider's Responses compatibility is unknown. The selected native Codex route will be tried directly; unsupported routes fail without translation or fallback.</div>
            </Show>
            <For each={["codex-cli", "codex-acp", "claude-cli"] as const}>{(mode) => {
              const status = () => endpoint()?.cli?.[mode]?.status;
               return <div class="ms-muted">{endpointName(mode)}: {status() === "ready" ? mode === "codex-cli" || mode === "codex-acp" ? "Ready for direct provider routing" : "Ready" : status() === "unavailable" ? "Not installed on host PATH" : status() === "unauthenticated" ? "Proxy/provider credential unavailable" : "Availability unknown"}</div>;
            }}</For>
          </Show>
          <Show when={endpointError()}><div class="ms-alert ms-alert-danger" role="alert">{endpointError()}</div></Show>
        </div>

        {/* Identity Verification Card (Dubias + CCFingerprint) */}
        <div class="ms-card">
          <div class="ms-card-title">
            <span>Identity Check (Dubias + CCFP)</span>
            <VerificationBadge
              record={verification()}
              progress={progress()}
              currentRouteFingerprint={verification()?.provenance?.host==='hermes' ? managedProvider()?.routeFingerprint : undefined}
              compact
            />
          </div>

          <Show when={verification()?.routeStale || (verification()?.provenance?.host==='hermes' && verification()?.provenance?.routeFingerprint && managedProvider()?.routeFingerprint && verification()!.provenance!.routeFingerprint !== managedProvider()!.routeFingerprint)}>
            <div class="ms-alert ms-alert-warn">
              <strong>Historical evidence:</strong> The original route changed or could not be confirmed. Run a fresh check on the current route.
            </div>
          </Show>

          <Show when={verification()?.errorMessage || verification()?.errorStage}>
            <div class={verification()?.decision === "failed" ? "ms-alert ms-alert-danger" : "ms-alert ms-alert-warn"}>
              <strong>{verification()?.decision === "failed" ? "Check failed: " : "Note: "}</strong>
              {verification()!.errorMessage || `Failed during ${verification()!.errorStage} stage.`}
            </div>
          </Show>

          <Show when={verification() && verificationVerdict(verification()!).kind === "mismatch"}>
            <div class="ms-alert ms-alert-danger">
              Advertised as <strong>{props.model.id}</strong>, but Dubias sampled outputs match{" "}
              <strong>{verification()!.label}</strong> ({Math.round((verification()!.probability ?? 0) * 100)}%).
            </div>
          </Show>

          <Show when={verification()?.ccfp}>
            {(cf) => (
              <div style={{ display: "flex", "flex-direction": "column", gap: "4px", "padding-bottom": "4px" }}>
                <div style={{ display: "flex", "justify-content": "space-between", "align-items": "center", gap: "6px" }}>
                  <span style={{ "font-size": "11.5px", color: "var(--ms-muted)" }}>CCFingerprint</span>
                  <CcfpBadge ccfp={cf()} compact />
                </div>
                <Show when={cf().errorMessage}>
                  <div style={{ "font-size": "11px", color: "var(--ms-danger-fg)" }}>{cf().errorMessage}</div>
                </Show>
                <Show when={!cf().errorMessage && reasons().length > 0}>
                  <div style={{ "font-size": "11px", color: "var(--ms-faint)" }}>{reasons().join(" · ")}</div>
                </Show>
              </div>
            )}
          </Show>

          <Show when={verification()?.style}>
            {(st) => (
              <div style={{ display: "flex", "flex-direction": "column", gap: "4px", "padding-bottom": "4px" }}>
                <div style={{ display: "flex", "justify-content": "space-between", "align-items": "center", gap: "6px" }}>
                  <span style={{ "font-size": "11.5px", color: "var(--ms-muted)" }}>Style classifier</span>
                  <StyleBadge style={st()} compact />
                </div>
                <Show when={st().errorMessage}>
                  <div style={{ "font-size": "11px", color: "var(--ms-warn-fg)" }}>{st().errorMessage}</div>
                </Show>
              </div>
            )}
          </Show>

          <Show when={progress()}>
            {(prog) => (
              <div style={{ "font-size": "12px", color: "var(--ms-muted)" }}>
                {prog().stage === "detector"
                  ? "Verifying Dubias detector bundle…"
                  : prog().stage === "sampling"
                    ? `Sampling model statelessly (${prog().samplesDone}/${prog().samplesTotal} challenges)…`
                    : "Scoring response fingerprint locally…"}
                {prog().staleDetector ? " (using cached offline detector)" : ""}
              </div>
            )}
          </Show>

          <Show when={matches().length}>
            <div class="ms-prob-list">
              <For each={matches()}>
                {(m, idx) => {
                  const pct = m.probability != null ? m.probability * 100 : 0;
                  const isMismatchTop = idx() === 0 && verification() && verificationVerdict(verification()!).kind === "mismatch";
                  return (
                    <div class="ms-prob-row">
                      <div class="ms-prob-label">
                        <span>{m.label}</span>
                        <span style={{ "font-weight": 600 }}>{m.probability == null ? 'Rank only' : `${pct.toFixed(1)}%`}</span>
                      </div>
                      <div class="ms-prob-track">
                        <div
                          class="ms-prob-fill"
                          data-top={idx() === 0 && verification() && verificationVerdict(verification()!).kind === 'exact' ? "true" : undefined}
                          data-mismatch={isMismatchTop ? "true" : undefined}
                          style={{ width: `${Math.max(2, Math.min(100, pct))}%` }}
                        />
                      </div>
                    </div>
                  );
                }}
              </For>
            </div>
          </Show>

          <Show when={!verification() && !progress()}>
            <div style={{ "font-size": "12px", color: "var(--ms-muted)" }}>
              Not checked yet. Verification runs separately from your chat.
            </div>
          </Show>

          <div style={{ display: "flex", "justify-content": "space-between", "align-items": "center", gap: "6px", "flex-wrap": "wrap" }}>
            <span style={{ "font-size": "11px", color: "var(--ms-faint)" }}>
              {verification() ? `Checked ${formatRelativeTime(verification()!.checkedAt)}` : "Dubias + CCFingerprint"}
            </span>
            <div style={{ display: "flex", gap: "4px", "flex-wrap": "wrap" }}>
              <button
                type="button"
                class="ms-btn ms-btn-sm"
                disabled={Boolean(progress()) || Boolean(props.model.missingFromProvider)}
                onClick={() => void handleVerify("ccfp")}
              >
                CCFP
              </button>
              <button
                type="button"
                class="ms-btn ms-btn-sm"
                disabled={Boolean(progress()) || Boolean(props.model.missingFromProvider)}
                onClick={() => void handleVerify("both")}
              >
                {progress() ? "Checking…" : verification() ? "Re-check" : "Verify"}
              </button>
              <button
                type="button"
                class="ms-btn ms-btn-sm ms-btn-ghost"
                disabled={Boolean(progress()) || Boolean(props.model.missingFromProvider)}
                onClick={() => void handleEnrollStyle()}
                title="Save this trusted endpoint's style fingerprint to your open-set reference bank"
              >
                Save ref
              </button>
            </div>
          </div>
        </div>

        {/* Pricing & Workload */}
        <div class="ms-card">
          <div class="ms-card-title">
            <span>Pricing &amp; Workload</span>
            <span style={{ "font-weight": 400, "text-transform": "none" }}>{props.model.price.source}</span>
          </div>
          <div class="ms-kv">
            <span class="ms-kv-k">Input / 1M tokens</span>
            <span class="ms-kv-v">{formatPrice(props.model.price.input, props.model.price.currency)}</span>
          </div>
          <div class="ms-kv">
            <span class="ms-kv-k">Output / 1M tokens</span>
            <span class="ms-kv-v">{formatPrice(props.model.price.output, props.model.price.currency)}</span>
          </div>
          <div class="ms-kv">
            <span class="ms-kv-k">Est. task cost</span>
            <span class="ms-kv-v">{formatPrice(val().taskCost, currency())}</span>
          </div>
          <div class="ms-kv">
            <span class="ms-kv-k">Est. total ({workload().tasks ?? 1}×)</span>
            <span class="ms-kv-v">{formatPrice(val().totalCost, currency())}</span>
          </div>
          <div class="ms-kv">
            <span class="ms-kv-k">Cost / benchmark point</span>
            <span class="ms-kv-v">{formatPrice(val().costPerPoint, currency())}</span>
          </div>
          <Show when={isConfigZeroUnverified(props.model)}>
            <div class="ms-alert ms-alert-warn">
              Catalog/config shows $0 default without API pricing — may not be free upstream.
            </div>
          </Show>
        </div>

        {/* Limits & Capabilities */}
        <div class="ms-card">
          <div class="ms-card-title">Limits &amp; Capabilities</div>
          <div class="ms-kv">
            <span class="ms-kv-k">Context window</span>
            <span class="ms-kv-v">{formatCount(props.model.limit.context)}</span>
          </div>
          <div class="ms-kv">
            <span class="ms-kv-k">Max input tokens</span>
            <span class="ms-kv-v">{formatCount(props.model.limit.input ?? null)}</span>
          </div>
          <div class="ms-kv">
            <span class="ms-kv-k">Max output tokens</span>
            <span class="ms-kv-v">{formatCount(props.model.limit.output)}</span>
          </div>
          <LimitEditor store={props.store} providerID={props.model.providerID} label={props.model.providerID} />
          <LimitEditor store={props.store} providerID={props.model.providerID} modelID={props.model.id} label={`${props.model.providerID}/${props.model.id}`} />
          <div class="ms-kv">
            <span class="ms-kv-k">Capabilities</span>
            <span class="ms-kv-v">
              {[caps().tools && "Tools", caps().image && "Vision", caps().reasoning && "Reasoning", caps().open && "Open weights"]
                .filter(Boolean)
                .join(" · ") || "Text"}
            </span>
          </div>
        </div>

        <div class="ms-card">
          <div class="ms-card-title">Selected benchmark</div>
          <div class="ms-kv">
            <span class="ms-kv-k">{formatBenchmarkLabel(benchmark())}</span>
            <span class="ms-kv-v" style={{ display: "flex", "align-items": "center", gap: "6px" }}>
              <span>
                {formatCount(val().score)}
                {props.model.rank != null ? ` (#${props.model.rank}/${props.model.rankTotal})` : ""}
              </span>
              <Show when={props.model.ratingTier}>
                <span class={`ms-badge ${props.model.ratingTier === "S" || props.model.ratingTier === "A" ? "ms-badge-success" : "ms-badge-info"}`}>
                  Tier {props.model.ratingTier}{props.model.percentile != null ? ` · P${props.model.percentile}` : ""}
                </span>
              </Show>
            </span>
          </div>
        </div>

        {/* Artificial Analysis */}
        <div class="ms-card">
          <div class="ms-card-title">
            <span>Artificial Analysis</span>
            <Show when={props.model.analysis?.version}>
              <span>v{props.model.analysis!.version}</span>
            </Show>
          </div>
          <Show
            when={props.model.analysis}
            fallback={(
              <>
                <div style={{ "font-size": "12px", color: "var(--ms-muted)" }}>No AA match.</div>
                <Show when={savedAaId()}>
                  <div class="ms-alert ms-alert-warn">
                    Saved AA ID <strong>{savedAaId()}</strong> is not available in current AA data
                    {savedAaRecords().length > 1 ? " (ambiguous)" : ""}. No AA score is shown.
                  </div>
                </Show>
              </>
            )}
          >
            {(aa) => (
              <>
                <div class="ms-kv">
                  <span class="ms-kv-k">Matched config</span>
                  <span class="ms-kv-v">
                    {aa().name}
                    {aa().slug ? <span style={{ color: "var(--ms-muted)" }}> ({aa().slug})</span> : null}
                  </span>
                </div>
                <div class="ms-kv">
                  <span class="ms-kv-k">Match source</span>
                  <span class="ms-kv-v">{props.model.matchMethod === "Manual correction" ? "Manual correction (saved)" : "Automatic match"}</span>
                </div>
                <div class="ms-kv">
                  <span class="ms-kv-k">Intelligence Index</span>
                  <span class="ms-kv-v">{formatCount(intel().score)}</span>
                </div>
                <Show when={intel().score == null}>
                  <div class="ms-muted">Matched, but AA has no Intelligence Index measurement for this config.</div>
                </Show>
                <Show when={subRatings().length > 1}>
                  <div style={{ display: "flex", "flex-wrap": "wrap", gap: "4px", "margin": "4px 0" }}>
                    <For each={subRatings().slice(0, 8)}>
                      {(item) => (
                        <span class="ms-badge" title={item.key}>
                          {item.label}: {formatCount(item.score)}
                        </span>
                      )}
                    </For>
                  </div>
                </Show>
                <div class="ms-kv">
                  <span class="ms-kv-k">Speed / TTFT</span>
                  <span class="ms-kv-v">
                    {aa().speed != null ? `${formatCount(aa().speed)} tok/s` : "—"} ·{" "}
                    {aa().latency != null ? `${formatCount(aa().latency)}s` : "—"}
                  </span>
                </div>
                <div class="ms-kv">
                  <span class="ms-kv-k">AA cost / task</span>
                  <span class="ms-kv-v">{formatPrice(aa().costPerTask, "USD")}</span>
                </div>
                <div class="ms-kv">
                  <span class="ms-kv-k">Match confidence</span>
                  <span class="ms-kv-v">{props.model.matchMethod ?? "—"}</span>
                </div>
              </>
            )}
          </Show>

          <div style={{ display: "flex", "justify-content": "space-between", "align-items": "center", gap: "6px", "flex-wrap": "wrap", "margin-top": "8px" }}>
            <Show when={savedAaId() || props.model.analysis}>
              <span class="ms-muted" role="status">
                {savedAaId()
                  ? props.model.analysis
                    ? `Manual correction saved: ${savedAaId()}`
                    : `Manual correction saved: ${savedAaId()} (unavailable)`
                  : "Automatic AA match"}
              </span>
            </Show>
            <Show when={savedAaId()}>
              <button
                type="button"
                class="ms-btn ms-btn-sm ms-btn-ghost"
                disabled={aaSaving()}
                onClick={() => void handleAaSave("")}
              >
                Use automatic matching
              </button>
            </Show>
          </div>

          <button
            type="button"
            class="ms-btn ms-btn-sm ms-btn-ghost"
            aria-expanded={aaPanelOpen()}
            onClick={() => setAaPanelOpen((v) => !v)}
            style={{ "margin-top": "6px" }}
          >
            {savedAaId() ? "Change AA match" : "Correct AA match"}
          </button>

          <Show when={aaPanelOpen()}>
            <div style={{ display: "flex", "flex-direction": "column", gap: "8px", "margin-top": "8px" }}>
              <label class="ms-field-label">
                <span>Filter AA models</span>
                <input
                  type="search"
                  class="ms-input"
                  aria-label={`Filter AA models for ${props.model.name}`}
                  placeholder="Filter by AA name, slug or ID…"
                  value={aaFilter()}
                  onInput={(e) => setAaFilter(e.currentTarget.value)}
                />
              </label>
              <label class="ms-field-label">
                <span>Artificial Analysis model</span>
                <select
                  class="ms-select"
                  aria-label={`Artificial Analysis model for ${props.model.name}`}
                  value={aaPending()}
                  onChange={(e) => setAaPending(e.currentTarget.value)}
                >
                  <option value="">Automatic matching</option>
                  <For each={aaOptions()}>
                    {(option) => (
                      <option value={option.id}>
                        {option.name} ({option.slug}){option.count > 1 ? " · ambiguous AA ID" : ""}
                      </option>
                    )}
                  </For>
                </select>
              </label>
              <Show when={pendingUnresolvable()}>
                <div class="ms-alert ms-alert-warn">
                  {pendingAmbiguous()
                    ? "That AA ID is used by multiple records in current AA data, so it cannot resolve to one config."
                    : "That AA ID is not in current AA data, so it cannot be saved. Use automatic matching to clear it."}
                </div>
              </Show>
              <div style={{ display: "flex", gap: "6px", "flex-wrap": "wrap" }}>
                <button
                  type="button"
                  class="ms-btn ms-btn-sm ms-btn-primary"
                  disabled={aaSaving() || !aaPending() || pendingUnresolvable()}
                  onClick={() => void handleAaSave(aaPending())}
                >
                  {aaSaving() ? "Saving…" : "Save AA match"}
                </button>
                <button
                  type="button"
                  class="ms-btn ms-btn-sm ms-btn-ghost"
                  disabled={aaSaving()}
                  onClick={() => { setAaPending(savedAaId()); setAaFilter(""); setAaError(""); }}
                >
                  Reset choice
                </button>
              </div>
              <div class="ms-muted">
                Uses the AA records already loaded. Saving sends no extra AA requests.
              </div>
            </div>
          </Show>
          <Show when={aaError()}>
            <div class="ms-alert ms-alert-danger" role="alert" style={{ "margin-top": "8px" }}>{aaError()}</div>
          </Show>
        </div>

        {/* Raw JSON (lazy) */}
        <div class="ms-card">
          <button
            type="button"
            class="ms-btn ms-btn-sm ms-btn-ghost"
            style={{ "justify-content": "space-between", padding: "0 2px" }}
            onClick={() => setRawOpen((v) => !v)}
          >
            <span>Provider Status &amp; Raw Metadata</span>
            <span>{rawOpen() ? "▲" : "▼"}</span>
          </button>
          <div style={{ display: "flex", "align-items": "center", gap: "6px", "flex-wrap": "wrap", "font-size": "11.5px", color: "var(--ms-muted)" }}>
            <Show when={providerHealth().badgeLabel}>
              <span class={`ms-badge ${providerHealth().badgeClass}`} data-provider-health={providerHealth().kind}>
                {providerHealth().badgeLabel}
              </span>
            </Show>
            <span>{providerHealth().isProblem ? providerHealth().detail : providerMeta()?.status ?? "Catalog data"}</span>
          </div>
          <Show when={rawOpen()}>
            <pre class="ms-raw-json">{rawJson()}</pre>
          </Show>
        </div>
      </div>
    </aside>
  );
}
