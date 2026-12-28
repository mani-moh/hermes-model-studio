import { For, Show, createMemo, createSignal, onMount } from "solid-js";
import type { Context } from "@opencode/plugin/gui";
import { classifyBridgeStatus, classifyProviderHealth } from "../../shared/provider-status.js";
import type { ConfigScope, LoopbackBridgeStatus, ManagedProviderInfo, ProviderApiKeyHealth, ProviderApiMode, ProviderKeyRotationMode, ProviderTestResult } from "../../shared/types.js";
import { formatRelativeTime, type StudioClientState } from "../services/studioStore.js";
import { LimitEditor } from "./LimitEditor.js";

function keyHealthBadge(health: ProviderApiKeyHealth | undefined): { readonly label: string; readonly cls: string } | null {
  if (!health) return null;
  const now = Date.now();
  if (health.cooldownUntil && health.cooldownUntil > now) {
    const secs = Math.max(1, Math.ceil((health.cooldownUntil - now) / 1000));
    return { label: `Cooldown ${secs}s`, cls: "ms-badge-warn" };
  }
  switch (health.status) {
    case "ok":
      return { label: health.latencyMs != null ? `OK ${health.latencyMs}ms` : "OK", cls: "ms-badge-success" };
    case "rate_limited":
      return { label: "429 Rate limited", cls: "ms-badge-warn" };
    case "billing_required":
      return { label: "402 Quota", cls: "ms-badge-danger" };
    case "auth_failed":
      return { label: "401 Auth", cls: "ms-badge-danger" };
    case "error":
      return { label: "Error", cls: "ms-badge-danger" };
    default:
      return null;
  }
}

function parseBulkKeyLines(raw: string): Array<{ readonly label: string; readonly apiKey: string }> {
  const entries: Array<{ label: string; apiKey: string }> = [];
  const lines = raw.split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eqIdx = trimmed.indexOf("=");
    if (eqIdx > 0 && eqIdx < trimmed.length - 1) {
      entries.push({ label: trimmed.slice(0, eqIdx).trim(), apiKey: trimmed.slice(eqIdx + 1).trim() });
    } else {
      entries.push({ label: `Key ${entries.length + 1}`, apiKey: trimmed });
    }
  }
  return entries;
}

export function ProvidersTab(props: {
  readonly ctx: Context;
  readonly store: StudioClientState;
}) {
  const [query, setQuery] = createSignal("");
  const [filterKind, setFilterKind] = createSignal<"all" | "dynamic" | "global" | "project" | "builtin" | "errors">("all");
  const [drawerMode, setDrawerMode] = createSignal<"closed" | "add" | "edit">("closed");

  const [formId, setFormId] = createSignal("");
  const [formName, setFormName] = createSignal("");
  const [formUrl, setFormUrl] = createSignal("");
  const [formKey, setFormKey] = createSignal("");
  const [showKey, setShowKey] = createSignal(false);
  const [formScope, setFormScope] = createSignal<ConfigScope>("global");
  const [formDiscover, setFormDiscover] = createSignal<boolean>(true);
  const [formApiMode, setFormApiMode] = createSignal<ProviderApiMode>("auto");
  const [endpointBusy, setEndpointBusy] = createSignal<string | null>(null);
  const [testing, setTesting] = createSignal(false);
  const [testResult, setTestResult] = createSignal<ProviderTestResult | null>(null);
  const [saving, setSaving] = createSignal(false);
  const [saveError, setSaveError] = createSignal<string | null>(null);
  const [reloadingAll, setReloadingAll] = createSignal(false);
  const [reloadingId, setReloadingId] = createSignal<string | null>(null);
  const [removingId, setRemovingId] = createSignal<string | null>(null);
  const [confirmRemoveId, setConfirmRemoveId] = createSignal<string | null>(null);
  const [switchingKeyProvider, setSwitchingKeyProvider] = createSignal<string | null>(null);
  const [newKeyLabel, setNewKeyLabel] = createSignal("");
  const [newKeyValue, setNewKeyValue] = createSignal("");
  const [showNewKey, setShowNewKey] = createSignal(false);
  const [newKeyActivate, setNewKeyActivate] = createSignal(true);
  const [keyBusy, setKeyBusy] = createSignal(false);
  const [keyNotice, setKeyNotice] = createSignal<{ readonly ok: boolean; readonly text: string } | null>(null);
  const [showBulkImport, setShowBulkImport] = createSignal(false);
  const [bulkText, setBulkText] = createSignal("");

  onMount(() => {
    void props.store.loadProviders(true);
    void props.store.loadBridgeHealth();
  });

  const providers = () => props.store.providersData()?.providers ?? [];
  const [showHidden, setShowHidden] = createSignal(false);
  const [savingVisibility, setSavingVisibility] = createSignal(false);
  const hidden = createMemo(() => new Set(props.store.settings().hiddenProviderIDs ?? []));
  const otherProviders = createMemo(() => {
    // The catalog can include routes absent from the provider manager. Keep
    // saved IDs restorable even when they disappear from both responses.
    const ids = new Set(hidden());
    for (const m of props.store.catalog()?.models ?? []) ids.add(m.providerID);
    for (const p of providers()) ids.delete(p.id);
    return [...ids].filter((id) => (showHidden() || !hidden().has(id)) && id.toLowerCase().includes(query().trim().toLowerCase()));
  });
  async function toggleVisibility(providerID: string) {
    if (savingVisibility()) return;
    setSavingVisibility(true);
    try {
      await props.store.updateSettings({ providerVisibility: { providerID, hidden: !hidden().has(providerID) } });
    } catch {
      props.ctx.toast.show({ variant: "error", title: "Could not save provider visibility." });
    } finally {
      setSavingVisibility(false);
    }
  }
  const VisibilityButton = (p: { id: string }) => (
    <button type="button" class="ms-btn ms-btn-sm" disabled={savingVisibility()}
      aria-label={`${hidden().has(p.id) ? "Restore" : "Hide"} ${p.id} in Studio`}
      onClick={() => void toggleVisibility(p.id)}>
      {hidden().has(p.id) ? "Restore" : "Hide"}
    </button>
  );
  const bridgeById = createMemo(() => {
    const map = new Map<string, LoopbackBridgeStatus>();
    for (const b of props.store.bridgeHealth()?.bridges ?? []) map.set(b.providerID, b);
    return map;
  });
  const bridgeSummaries = createMemo(() =>
    (props.store.bridgeHealth()?.bridges ?? []).map((bridge) => ({
      bridge,
      health: classifyBridgeStatus(bridge),
    })),
  );
  const hasOfflineBridge = createMemo(() =>
    bridgeSummaries().some((entry) => entry.health.kind === "offline_unreachable"),
  );
  const hasAuthBridge = createMemo(() =>
    bridgeSummaries().some((entry) => entry.health.kind === "auth_required"),
  );
  const editingProvider = createMemo(() => {
    if (drawerMode() !== "edit") return null;
    const id = formId();
    return providers().find((p) => p.id === id) ?? null;
  });
  const editingHealth = createMemo(() => {
    const p = editingProvider();
    return p ? classifyProviderHealth(p, bridgeById().get(p.id)) : null;
  });
  const defaultModel = () => props.store.providersData()?.defaultModel;

  const stats = createMemo(() => {
    const list = providers();
    const bridges = bridgeById();
    return {
      total: list.length,
      dynamic: list.filter((p) => p.discoveryMode === "auto" || p.discoveryMode === "opt-in").length,
      errors: list.filter((p) => classifyProviderHealth(p, bridges.get(p.id)).isProblem).length,
      models: list.reduce((acc, p) => acc + p.modelCount, 0),
    };
  });

  const filteredProviders = createMemo(() => {
    const q = query().toLowerCase().trim();
    const kind = filterKind();
    const bridges = bridgeById();
    return providers().filter((p) => {
      if (!showHidden() && hidden().has(p.id)) return false;
      if (q && !`${p.id} ${p.name} ${p.baseURL}`.toLowerCase().includes(q)) return false;
      if (kind === "dynamic" && p.discoveryMode !== "auto" && p.discoveryMode !== "opt-in") return false;
      if (kind === "global" && !p.inGlobalConfig) return false;
      if (kind === "project" && !p.inProjectConfig) return false;
      if (kind === "builtin" && (p.inGlobalConfig || p.inProjectConfig)) return false;
      if (kind === "errors" && !classifyProviderHealth(p, bridges.get(p.id)).isProblem) return false;
      return true;
    });
  });

  function openAdd() {
    setFormId("");
    setFormName("");
    setFormUrl("");
    setFormKey("");
    setShowKey(false);
    setFormScope(props.store.settings().defaultProviderScope || "global");
    setFormDiscover(true);
    setFormApiMode("auto");
    setTestResult(null);
    setSaveError(null);
    setDrawerMode("add");
  }

  function openEdit(p: ManagedProviderInfo) {
    setFormId(p.id);
    setFormName(p.name === p.id ? "" : p.name);
    setFormUrl(p.baseURL);
    setFormKey("");
    setShowKey(false);
    setFormScope(p.inProjectConfig ? "project" : "global");
    setFormDiscover(p.discoveryMode === "auto" || p.discoveryMode === "opt-in");
    setFormApiMode(p.apiMode ?? "auto");
    setTestResult(null);
    setSaveError(null);
    setNewKeyLabel("");
    setNewKeyValue("");
    setShowNewKey(false);
    setNewKeyActivate(true);
    setKeyNotice(null);
    setDrawerMode("edit");
  }

  async function handleSelectKey(providerID: string, keyId: string) {
    setSwitchingKeyProvider(providerID);
    setKeyNotice(null);
    try {
      const res = await props.store.selectProviderKey({ providerID, keyId });
      if (!res?.ok) {
        const msg = res?.message || "Could not switch API key.";
        setKeyNotice({ ok: false, text: msg });
        props.ctx.toast.show({ variant: "error", title: "API key switch failed", description: msg });
        return;
      }
      setKeyNotice({ ok: true, text: res.message || "Active API key updated." });
      props.ctx.toast.show({ variant: "success", title: "Active API key switched", description: res.message });
    } catch (err: any) {
      const msg = err?.message || "Could not switch API key.";
      setKeyNotice({ ok: false, text: msg });
      props.ctx.toast.show({ variant: "error", title: "API key switch failed", description: msg });
    } finally {
      setSwitchingKeyProvider(null);
    }
  }

  async function handleAddKey() {
    const providerID = formId().trim();
    const label = newKeyLabel().trim();
    const apiKey = newKeyValue().trim();
    if (!providerID || !label || !apiKey) return;
    setKeyBusy(true);
    setKeyNotice(null);
    try {
      const res = await props.store.addProviderKey({
        providerID,
        label,
        apiKey,
        activate: newKeyActivate(),
      });
      if (!res?.ok) {
        setKeyNotice({ ok: false, text: res?.message || "Could not save API key." });
        return;
      }
      setNewKeyLabel("");
      setNewKeyValue("");
      setShowNewKey(false);
      setKeyNotice({ ok: true, text: res.message || "API key added." });
      props.ctx.toast.show({ variant: "success", title: "API key saved", description: res.message });
    } catch (err: any) {
      setKeyNotice({ ok: false, text: err?.message || "Could not save API key." });
    } finally {
      setKeyBusy(false);
    }
  }

  async function handleTestKey(providerID: string, baseURL: string, keyId: string, label: string) {
    setKeyBusy(true);
    setKeyNotice(null);
    try {
      const res = await props.store.testProvider({ providerID, baseURL, keyId });
      setKeyNotice({ ok: Boolean(res?.ok), text: `[${label}] ${res?.message || (res?.ok ? "OK" : "Failed")}` });
    } catch (err: any) {
      setKeyNotice({ ok: false, text: `[${label}] ${err?.message || "Test failed."}` });
    } finally {
      setKeyBusy(false);
    }
  }

  async function handleRemoveKey(providerID: string, keyId: string) {
    setKeyBusy(true);
    setKeyNotice(null);
    try {
      const res = await props.store.removeProviderKey({ providerID, keyId });
      if (!res?.ok) {
        setKeyNotice({ ok: false, text: res?.message || "Could not remove API key." });
        return;
      }
      setKeyNotice({ ok: true, text: res.message || "API key removed." });
      props.ctx.toast.show({ variant: "success", title: "API key removed", description: res.message });
    } catch (err: any) {
      setKeyNotice({ ok: false, text: err?.message || "Could not remove API key." });
    } finally {
      setKeyBusy(false);
    }
  }

  async function handleTestAllKeys(providerID: string) {
    setKeyBusy(true);
    setKeyNotice(null);
    try {
      const res = await props.store.testAllProviderKeys({ providerID });
      setKeyNotice({ ok: Boolean(res?.ok), text: res?.message || (res?.ok ? "All keys tested." : "Key test failed.") });
    } catch (err: any) {
      setKeyNotice({ ok: false, text: err?.message || "Could not test keys." });
    } finally {
      setKeyBusy(false);
    }
  }

  async function handleRotateKey(providerID: string) {
    setKeyBusy(true);
    setKeyNotice(null);
    try {
      const res = await props.store.rotateProviderKey({ providerID, reason: "manual" });
      setKeyNotice({ ok: Boolean(res?.ok), text: res?.message || (res?.ok ? "Rotated active key." : "Rotation failed.") });
      if (res?.ok) props.ctx.toast.show({ variant: "success", title: "API key rotated", description: res.message });
    } catch (err: any) {
      setKeyNotice({ ok: false, text: err?.message || "Could not rotate key." });
    } finally {
      setKeyBusy(false);
    }
  }

  async function handleKeyPolicyChange(providerID: string, rotation: ProviderKeyRotationMode) {
    setKeyBusy(true);
    setKeyNotice(null);
    try {
      const res = await props.store.setProviderKeyPolicy({ providerID, rotation });
      setKeyNotice({ ok: Boolean(res?.ok), text: res?.message || "Policy updated." });
    } catch (err: any) {
      setKeyNotice({ ok: false, text: err?.message || "Could not update rotation policy." });
    } finally {
      setKeyBusy(false);
    }
  }

  async function handleBulkImport(providerID: string) {
    const entries = parseBulkKeyLines(bulkText());
    if (!entries.length) {
      setKeyNotice({ ok: false, text: "Paste one or more lines: Label=sk-... or Label=$ENV_VAR" });
      return;
    }
    setKeyBusy(true);
    setKeyNotice(null);
    try {
      const res = await props.store.importProviderKeys({ providerID, entries, activateFirst: false });
      setKeyNotice({ ok: Boolean(res?.ok), text: res?.message || "Import finished." });
      if (res?.ok) {
        setBulkText("");
        setShowBulkImport(false);
        props.ctx.toast.show({ variant: "success", title: "API keys imported", description: res.message });
      }
    } catch (err: any) {
      setKeyNotice({ ok: false, text: err?.message || "Bulk import failed." });
    } finally {
      setKeyBusy(false);
    }
  }

  async function handleTest() {
    setTesting(true);
    setTestResult(null);
    try {
      const res = await props.store.testProvider({
        ...(formId().trim() ? { providerID: formId().trim() } : {}),
        baseURL: formUrl().trim(),
        ...(formKey() ? { apiKey: formKey() } : {}),
      });
      setTestResult(res);
    } finally {
      setTesting(false);
    }
  }

  async function handleEndpointChange(p: ManagedProviderInfo, mode: ProviderApiMode) {
    setEndpointBusy(p.id);
    try {
      const res = await props.store.setProviderEndpoint({
        providerID: p.id,
        apiMode: mode,
        scope: p.inProjectConfig ? "project" : "global",
      });
      if (!res?.ok) {
        props.ctx.toast.show({ variant: "error", title: "Could not update endpoint", description: res?.message || "Endpoint update failed." });
        return;
      }
      props.ctx.toast.show({ variant: "success", title: "Provider endpoint updated", description: res.message });
    } catch (err: any) {
      props.ctx.toast.show({ variant: "error", title: "Could not update endpoint", description: err?.message || "Endpoint update failed." });
    } finally {
      setEndpointBusy(null);
    }
  }

  async function handleSave(e: Event) {
    e.preventDefault();
    setSaving(true);
    setSaveError(null);
    try {
      const res = await props.store.saveProvider({
        providerID: formId().trim(),
        baseURL: formUrl().trim(),
        ...(formName().trim() ? { name: formName().trim() } : {}),
        ...(formKey() ? { apiKey: formKey() } : {}),
        scope: formScope(),
        overwrite: drawerMode() === "edit",
        discover: formDiscover(),
        apiMode: formApiMode(),
      });
      if (!res.ok) {
        if (res.code === "duplicate" && drawerMode() === "add") {
          setSaveError(`${res.message} Switch to Edit on the existing provider or change the ID.`);
        } else {
          setSaveError(res.message);
        }
        return;
      }
      props.ctx.toast.show({
        variant: "success",
        title: drawerMode() === "edit" ? "Provider updated" : "Provider added",
        description: [res.message, ...(res.warnings ?? [])].join("\n"),
      });
      setDrawerMode("closed");
    } finally {
      setSaving(false);
    }
  }

  async function handleReloadAll() {
    setReloadingAll(true);
    try {
      const res = await props.store.refreshProviders();
      props.ctx.toast.show({
        variant: res.failures > 0 ? "error" : "success",
        title: res.failures > 0 ? "Reload completed with errors" : "Providers reloaded",
        description: `${res.totalModels} model(s) across ${res.updatedProviderIds.length} provider(s)${res.failures ? ` · ${res.failures} failed` : ""}`,
      });
    } finally {
      setReloadingAll(false);
    }
  }

  async function handleReloadOne(id: string) {
    setReloadingId(id);
    try {
      const res = await props.store.refreshProviders(id);
      props.ctx.toast.show({
        variant: res.failures > 0 ? "error" : "success",
        title: res.failures > 0 ? `Failed to refresh ${id}` : `Refreshed ${id}`,
        description: res.errors[0] ?? `${res.totalModels} model(s) loaded.`,
      });
    } finally {
      setReloadingId(null);
    }
  }

  async function handleRemove(p: ManagedProviderInfo) {
    setRemovingId(p.id);
    try {
      const res = await props.store.removeProvider({
        providerID: p.id,
        scope: p.inProjectConfig ? "project" : "global",
      });
      setConfirmRemoveId(null);
      if (!res.ok) {
        props.ctx.toast.show({ variant: "error", title: "Could not remove provider", description: res.message });
        return;
      }
      props.ctx.toast.show({ variant: "success", title: "Provider removed", description: res.message });
    } finally {
      setRemovingId(null);
    }
  }

  return (
    <div class="ms-models-layout">
      <div class="ms-pane-pad">
        <div class="ms-stats-row">
          <div class="ms-stat-box">
            <span class="ms-stat-val">{stats().total}</span>
            <span class="ms-stat-lbl">Total providers</span>
          </div>
          <div class="ms-stat-box">
            <span class="ms-stat-val">{stats().dynamic}</span>
            <span class="ms-stat-lbl">Dynamic discovery</span>
          </div>
          <div class="ms-stat-box">
            <span class="ms-stat-val">{stats().models.toLocaleString()}</span>
            <span class="ms-stat-lbl">Total models</span>
          </div>
          <div class="ms-stat-box">
            <span class="ms-stat-val" style={{ color: stats().errors > 0 ? "var(--ms-danger-fg)" : "var(--ms-success-fg)" }}>
              {stats().errors}
            </span>
            <span class="ms-stat-lbl">Discovery errors</span>
          </div>
        </div>

        <div class="ms-toolbar">
          <div class="ms-search-wrap">
            <input
              type="search"
              class="ms-input"
              aria-label="Filter providers"
              placeholder="Filter providers by ID, name, or URL…"
              value={query()}
              onInput={(e) => setQuery(e.currentTarget.value)}
            />
          </div>
          <div class="ms-chip-wrap">
            {(
              [
                ["all", "All"],
                ["dynamic", "Dynamic"],
                ["global", "Global"],
                ["project", "Project"],
                ["builtin", "Built-in"],
                ["errors", "Errors"],
              ] as const
            ).map(([id, label]) => (
              <button
                type="button"
                class="ms-chip-btn"
                aria-pressed={filterKind() === id}
                onClick={() => setFilterKind(id)}
              >
                {label}
              </button>
            ))}
          </div>
          <button
            type="button"
            class="ms-btn ms-btn-sm"
            disabled={reloadingAll()}
            onClick={() => void handleReloadAll()}
          >
            {reloadingAll() ? "Reloading…" : "Reload all dynamic"}
          </button>
          <button type="button" class="ms-btn ms-btn-sm ms-btn-primary" onClick={openAdd}>
            + Add provider
          </button>
        </div>

        <div class="ms-provider-visibility">
          <label class="ms-visibility-toggle">
            <input type="checkbox" checked={showHidden()} onChange={(e) => setShowHidden(e.currentTarget.checked)} />
            Show hidden providers ({hidden().size})
          </label>
          <span>Hiding only affects Studio. It keeps saved data and does not block requests.</span>
        </div>
        <Show when={defaultModel()}>
          <div class="ms-status-strip">
            <span>
              Default model: <strong style={{ "font-family": "var(--ms-font-mono)" }}>{defaultModel()}</strong>
            </span>
            <span>Global config: {props.store.providersData()?.globalConfigPath || "~/.config/opencode/opencode.jsonc"}</span>
          </div>
        </Show>

        <Show when={bridgeSummaries().length > 0}>
          <div
            class="ms-status-strip"
            style={{ "flex-direction": "column", "align-items": "stretch", gap: "6px" }}
          >
            <div style={{ display: "flex", "flex-wrap": "wrap", gap: "8px", "align-items": "center" }}>
              <strong style={{ "font-size": "11.5px" }}>Local bridges:</strong>
              <For each={bridgeSummaries()}>
                {({ bridge: b, health }) => {
                  const suffix =
                    health.kind === "online"
                      ? `Online ${health.detail}`
                      : `${health.badgeLabel}${health.detail && health.detail.toLowerCase() !== (health.badgeLabel ?? "").toLowerCase() ? ` (${health.detail})` : ""}`;
                  return (
                    <span
                      class={`ms-badge ${health.badgeClass}`}
                      data-bridge-status={health.kind}
                      title={`${b.baseURL}${health.detail ? ` — ${health.detail}` : ""}${health.guidance ? ` · ${health.guidance}` : ""}`}
                    >
                      {b.name}: {suffix}
                    </span>
                  );
                }}
              </For>
              <button
                type="button"
                class="ms-btn ms-btn-ghost ms-btn-sm"
                style={{ "margin-left": "auto" }}
                disabled={props.store.bridgeHealthLoading()}
                onClick={() => void props.store.loadBridgeHealth()}
              >
                {props.store.bridgeHealthLoading() ? "Checking…" : "Check bridges"}
              </button>
            </div>
            <Show when={hasOfflineBridge()}>
              <div
                data-bridge-guidance="offline_unreachable"
                style={{ "font-size": "11px", color: "var(--ms-danger-fg)" }}
              >
                Bridge offline / unreachable (e.g. HTTP 503 or connection refused) — credentials are not rejected. Start or restart your local bridge/tunnel, then click Check bridges or Refresh.
              </div>
            </Show>
            <Show when={hasAuthBridge()}>
              <div
                data-bridge-guidance="auth_required"
                style={{ "font-size": "11px", color: "var(--ms-warn-fg)" }}
              >
                Bridge reported Auth required (missing key or HTTP 401/403). Open Edit on the provider to update credentials, $ENV_VAR, or complete OAuth login.
              </div>
            </Show>
          </div>
        </Show>

        <div class="ms-table-wrap" tabindex="0" role="region" aria-label="Configured providers">
          <table class="ms-table ms-table-providers">
            <thead>
              <tr>
                <th scope="col" style={{ width: "23%" }}>Provider</th>
                <th scope="col" class="ms-col-hide-sm">Base URL</th>
                <th scope="col" style={{ width: "92px" }}>Discovery</th>
                <th scope="col" data-num="true" style={{ width: "68px" }}>Models</th>
                <th scope="col" class="ms-col-hide-sm" style={{ width: "168px" }}>Status</th>
                <th scope="col" style={{ width: "205px", "text-align": "right" }}>Actions</th>
              </tr>
            </thead>
            <tbody>
              <Show
                when={filteredProviders().length > 0 || (filterKind() === "all" && otherProviders().length > 0)}
                fallback={
                  <tr>
                    <td colSpan={6} style={{ padding: "32px", "text-align": "center", color: "var(--ms-muted)" }}>
                      {props.store.providersLoading() ? "Loading providers…" : "No matching providers."}
                    </td>
                  </tr>
                }
              >
                <For each={filteredProviders()}>
                  {(p) => {
                    const editable = p.inGlobalConfig || p.inProjectConfig;
                    const isConfirming = () => confirmRemoveId() === p.id;
                    const health = () => classifyProviderHealth(p, bridgeById().get(p.id));
                    return (
                      <tr class="ms-row" data-provider-id={p.id}>
                        <td>
                          <Show when={hidden().has(p.id)}><span class="ms-badge ms-badge-warn">Hidden in Studio</span></Show>
                          <div style={{ display: "flex", "flex-direction": "column", gap: "1px" }}>
                            <div style={{ display: "flex", "align-items": "center", gap: "6px" }}>
                              <strong style={{ "font-weight": 500 }}>{p.name}</strong>
                              <Show when={p.isDefaultModelProvider}>
                                <span class="ms-badge ms-badge-success" title="Active default model provider">default</span>
                              </Show>
                              <span class="ms-badge">{p.scope}</span>
                              <Show when={p.authSource !== "none"}>
                                <span class="ms-badge">{p.authSource}</span>
                              </Show>
                              <Show when={(p.apiKeys?.length ?? 0) > 1}>
                                <span class="ms-badge ms-badge-info" title={`${p.apiKeys!.length} saved API keys`}>
                                  {p.apiKeys!.length} keys
                                </span>
                              </Show>
                              <Show when={(p.apiMode ?? "auto") !== "auto"}>
                                <span class="ms-badge ms-badge-info" title="Configured provider endpoint protocol">
                                  {p.apiMode === "responses" ? "Responses" : p.apiMode === "chat-completions" ? "Chat" : "Anthropic"}
                                </span>
                              </Show>
                            </div>
                            <span style={{ "font-size": "11px", color: "var(--ms-faint)", "font-family": "var(--ms-font-mono)" }}>
                              {p.id}
                            </span>
                            <LimitEditor store={props.store} providerID={p.id} label={p.name} />
                            <Show when={(p.apiKeys?.length ?? 0) > 1}>
                              <div style={{ display: "flex", "align-items": "center", gap: "6px", "margin-top": "4px" }}>
                                <select
                                  class="ms-select"
                                  style={{ "font-size": "11px", padding: "2px 6px", "max-width": "220px" }}
                                  aria-label={`Active API key for ${p.name}`}
                                  disabled={switchingKeyProvider() === p.id}
                                  value={p.activeApiKeyId ?? p.apiKeys!.find((k) => k.active)?.id ?? ""}
                                  onChange={(e) => void handleSelectKey(p.id, e.currentTarget.value)}
                                >
                                  <For each={p.apiKeys}>
                                    {(k) => (
                                      <option value={k.id}>
                                        {k.label} ({k.maskedKey})
                                      </option>
                                    )}
                                  </For>
                                </select>
                              </div>
                            </Show>
                            <Show when={editable}>
                              <div style={{ display: "flex", "align-items": "center", gap: "6px", "margin-top": "4px" }}>
                                <select
                                  class="ms-select"
                                  style={{ "font-size": "11px", padding: "2px 6px", "max-width": "220px" }}
                                  aria-label={`Endpoint API for ${p.name}`}
                                  title="Per-provider wire protocol written to Hermes config (api_mode)."
                                  disabled={endpointBusy() === p.id}
                                  value={p.apiMode ?? "auto"}
                                  onChange={(e) => void handleEndpointChange(p, e.currentTarget.value as ProviderApiMode)}
                                >
                                  <option value="auto">Endpoint: Auto</option>
                                  <option value="responses">Endpoint: Responses</option>
                                  <option value="chat-completions">Endpoint: Chat Completions</option>
                                  <option value="anthropic-messages">Endpoint: Anthropic Messages</option>
                                </select>
                              </div>
                            </Show>
                          </div>
                        </td>
                        <td class="ms-col-hide-sm" style={{ "font-family": "var(--ms-font-mono)", "font-size": "11.5px", color: "var(--ms-muted)" }} title={p.baseURL}>
                          {p.baseURL || "—"}
                        </td>
                        <td>
                          <span
                            class={`ms-badge ${
                              p.discoveryMode === "auto" || p.discoveryMode === "opt-in"
                                ? "ms-badge-info"
                                : p.discoveryMode === "disabled"
                                  ? "ms-badge-danger"
                                  : ""
                            }`}
                          >
                            {p.discoveryMode}
                          </span>
                        </td>
                        <td data-num="true">{p.modelCount.toLocaleString()}</td>
                        <td class="ms-col-hide-sm">
                          <div style={{ display: "flex", "flex-direction": "column", gap: "3px" }}>
                            <Show when={health().badgeLabel}>
                              <div>
                                <span
                                  class={`ms-badge ${health().badgeClass}`}
                                  data-provider-health={health().kind}
                                  title={health().guidance ?? health().detail}
                                >
                                  {health().badgeLabel}
                                </span>
                              </div>
                            </Show>
                            <span
                              style={{
                                "font-size": "11.5px",
                                color:
                                  health().kind === "offline_unreachable" || p.lastError
                                    ? "var(--ms-danger-fg)"
                                    : health().kind === "auth_required" || health().kind === "quota_exhausted"
                                      ? "var(--ms-warn-fg)"
                                      : "var(--ms-muted)",
                                overflow: "hidden",
                                "text-overflow": "ellipsis",
                              }}
                              title={health().detail}
                            >
                              {health().detail}
                            </span>
                            <Show when={health().guidance}>
                              <span
                                data-provider-guidance={health().kind}
                                style={{
                                  "font-size": "10.5px",
                                  color: "var(--ms-muted)",
                                  "line-height": 1.35,
                                }}
                              >
                                {health().guidance}
                              </span>
                            </Show>
                            <Show when={p.refreshedAt}>
                              <span style={{ "font-size": "10.5px", color: "var(--ms-faint)" }}>
                                {formatRelativeTime(p.refreshedAt)}
                              </span>
                            </Show>
                          </div>
                        </td>
                        <td style={{ "text-align": "right" }}>
                          <div class="ms-row-actions">
                            <VisibilityButton id={p.id} />
                            <Show when={p.discoveryMode === "auto" || p.discoveryMode === "opt-in"}>
                              <button
                                type="button"
                                class="ms-btn ms-btn-ghost ms-btn-sm"
                                disabled={reloadingId() === p.id}
                                onClick={() => void handleReloadOne(p.id)}
                              >
                                {reloadingId() === p.id ? "…" : "Refresh"}
                              </button>
                            </Show>
                            <Show when={editable}>
                              <button type="button" class="ms-btn ms-btn-sm" onClick={() => openEdit(p)}>
                                Edit
                              </button>
                              <Show
                                when={isConfirming()}
                                fallback={
                                  <button
                                    type="button"
                                    class="ms-btn ms-btn-ghost ms-btn-ghost-danger ms-btn-sm"
                                    disabled={p.isDefaultModelProvider}
                                    title={p.isDefaultModelProvider ? "Change default model before removing" : "Remove provider"}
                                    onClick={() => setConfirmRemoveId(p.id)}
                                  >
                                    Remove
                                  </button>
                                }
                              >
                                <button
                                  type="button"
                                  class="ms-btn ms-btn-danger ms-btn-sm"
                                  disabled={removingId() === p.id}
                                  onClick={() => void handleRemove(p)}
                                >
                                  {removingId() === p.id ? "…" : "Confirm"}
                                </button>
                                <button
                                  type="button"
                                  class="ms-btn ms-btn-ghost ms-btn-sm"
                                  onClick={() => setConfirmRemoveId(null)}
                                >
                                  Cancel
                                </button>
                              </Show>
                            </Show>
                          </div>
                        </td>
                      </tr>
                    );
                  }}
                </For>
                <Show when={filterKind() === "all"}>
                  <For each={otherProviders()}>{(id) => (
                    <tr class="ms-row" data-provider-id={id}>
                      <td title={id}>{id}<LimitEditor store={props.store} providerID={id} label={id} /></td>
                      <td class="ms-col-hide-sm" />
                      <td colSpan={2}>{hidden().has(id) ? "Hidden in Studio" : "Catalog only"}</td>
                      <td class="ms-col-hide-sm" />
                      <td style={{ "text-align": "right" }}><VisibilityButton id={id} /></td>
                    </tr>
                  )}</For>
                </Show>
              </Show>
            </tbody>
          </table>
        </div>
      </div>

      {/* Add / Edit Provider Drawer */}
      <Show when={drawerMode() !== "closed"}>
        <aside class="ms-drawer" aria-label={drawerMode() === "add" ? "Add provider" : "Edit provider"}>
          <div class="ms-drawer-head">
            <strong style={{ "font-size": "13.5px" }}>
              {drawerMode() === "add" ? "Add OpenAI-Compatible Provider" : `Edit ${formId()}`}
            </strong>
            <button
              type="button"
              class="ms-btn ms-btn-ghost ms-btn-icon"
              aria-label="Close provider form"
              onClick={() => setDrawerMode("closed")}
            >
              ✕
            </button>
          </div>
          <form class="ms-drawer-body" onSubmit={(e) => void handleSave(e)}>
            <Show when={editingHealth()?.isProblem ? editingHealth() : null}>
              {(eh) => (
                <div
                  class={`ms-alert ${eh().kind === "offline_unreachable" ? "ms-alert-danger" : "ms-alert-warn"}`}
                  data-provider-health-alert={eh().kind}
                >
                  <div style={{ display: "flex", "align-items": "center", gap: "6px", "flex-wrap": "wrap", "margin-bottom": "4px" }}>
                    <Show when={eh().badgeLabel}>
                      <span class={`ms-badge ${eh().badgeClass}`}>{eh().badgeLabel}</span>
                    </Show>
                    <strong style={{ "font-size": "12px" }}>{eh().detail}</strong>
                  </div>
                  <Show when={eh().guidance}>
                    <div style={{ "font-size": "11.5px" }}>{eh().guidance}</div>
                  </Show>
                </div>
              )}
            </Show>
            <label class="ms-field-label">
              <span>Provider ID</span>
              <input
                type="text"
                class="ms-input"
                required
                disabled={drawerMode() === "edit"}
                placeholder="e.g. tokenharbor"
                value={formId()}
                onInput={(e) => setFormId(e.currentTarget.value)}
              />
            </label>

            <label class="ms-field-label">
              <span>Display Name (optional)</span>
              <input
                type="text"
                class="ms-input"
                placeholder="e.g. Token Harbor"
                value={formName()}
                onInput={(e) => setFormName(e.currentTarget.value)}
              />
            </label>

            <label class="ms-field-label">
              <span>Base URL (OpenAI-compatible /v1)</span>
              <input
                type="url"
                inputmode="url"
                class="ms-input"
                required
                placeholder="https://api.example.com/v1"
                value={formUrl()}
                onInput={(e) => setFormUrl(e.currentTarget.value)}
              />
            </label>

            <label class="ms-field-label">
              <span>Endpoint API (per provider)</span>
              <select
                class="ms-select"
                aria-label="Provider endpoint API"
                value={formApiMode()}
                onChange={(e) => setFormApiMode(e.currentTarget.value as ProviderApiMode)}
              >
                <option value="auto">Auto (provider default)</option>
                <option value="responses">Responses (/v1/responses)</option>
                <option value="chat-completions">Chat Completions (/v1/chat/completions)</option>
                <option value="anthropic-messages">Anthropic Messages (/v1/messages)</option>
              </select>
            </label>

            <label class="ms-field-label">
              <span>API Key (optional — stored in OpenCode credential store, never config)</span>
              <div style={{ display: "flex", gap: "6px" }}>
                <input
                  type={showKey() ? "text" : "password"}
                  class="ms-input"
                  style={{ flex: "1" }}
                  autocomplete="off"
                  placeholder={drawerMode() === "edit" ? "Leave blank to keep existing credential" : "sk-..."}
                  value={formKey()}
                  onInput={(e) => setFormKey(e.currentTarget.value)}
                />
                <button type="button" class="ms-btn ms-btn-sm" onClick={() => setShowKey((v) => !v)}>
                  {showKey() ? "Hide" : "Show"}
                </button>
              </div>
            </label>

            <div class="ms-field-row">
              <label class="ms-field-label">
                <span>Config scope</span>
                <select
                  class="ms-select"
                  value={formScope()}
                  onChange={(e) => setFormScope(e.currentTarget.value as ConfigScope)}
                >
                  <option value="global">Global (~/.config/opencode)</option>
                  <option value="project">Project (this workspace)</option>
                </select>
              </label>
              <label class="ms-field-label">
                <span>Dynamic /models discovery</span>
                <select
                  class="ms-select"
                  value={formDiscover() ? "true" : "false"}
                  onChange={(e) => setFormDiscover(e.currentTarget.value === "true")}
                >
                  <option value="true">Enabled</option>
                  <option value="false">Disabled</option>
                </select>
              </label>
            </div>

            <div style={{ display: "flex", gap: "8px" }}>
              <button
                type="button"
                class="ms-btn"
                disabled={testing() || !formUrl().trim()}
                onClick={() => void handleTest()}
              >
                {testing() ? "Testing…" : "Test connection"}
              </button>
              <button type="submit" class="ms-btn ms-btn-primary" style={{ flex: "1" }} disabled={saving()}>
                {saving() ? "Saving…" : drawerMode() === "edit" ? "Update provider" : "Discover & save"}
              </button>
            </div>

            <Show when={testResult()}>
              {(res) => (
                <div class={`ms-alert ${res().ok ? "ms-alert-success" : "ms-alert-danger"}`}>
                  <div>{res().message}</div>
                  <Show when={res().sampleModels?.length}>
                    <div style={{ "margin-top": "6px", "font-family": "var(--ms-font-mono)", "font-size": "11px" }}>
                      Sample: {res().sampleModels!.join(", ")}
                    </div>
                  </Show>
                </div>
              )}
            </Show>

            <Show when={saveError()}>
              <div class="ms-alert ms-alert-danger">{saveError()}</div>
            </Show>

            <Show when={drawerMode() === "edit" && formId().trim()}>
              <div class="ms-card" style={{ "margin-top": "12px" }}>
                <div class="ms-card-title" style={{ "flex-wrap": "wrap", gap: "6px" }}>
                  <span>API Keys ({editingProvider()?.apiKeys?.length ?? 0})</span>
                  <div style={{ display: "flex", gap: "4px", "align-items": "center", "flex-wrap": "wrap" }}>
                    <Show when={(editingProvider()?.apiKeys?.length ?? 0) >= 1}>
                      <button
                        type="button"
                        class="ms-btn ms-btn-sm ms-btn-ghost"
                        disabled={keyBusy()}
                        onClick={() => void handleTestAllKeys(formId())}
                      >
                        Test all
                      </button>
                    </Show>
                    <Show when={(editingProvider()?.apiKeys?.length ?? 0) >= 2}>
                      <button
                        type="button"
                        class="ms-btn ms-btn-sm ms-btn-ghost"
                        disabled={keyBusy()}
                        onClick={() => void handleRotateKey(formId())}
                      >
                        Rotate now
                      </button>
                    </Show>
                    <button
                      type="button"
                      class="ms-btn ms-btn-sm ms-btn-ghost"
                      onClick={() => setShowBulkImport((v) => !v)}
                    >
                      {showBulkImport() ? "Hide import" : "Bulk import"}
                    </button>
                  </div>
                </div>
                <Show when={(editingProvider()?.apiKeys?.length ?? 0) >= 2}>
                  <div style={{ display: "flex", "align-items": "center", "justify-content": "space-between", gap: "8px", "margin-bottom": "8px", "font-size": "11.5px" }}>
                    <span style={{ color: "var(--ms-muted)" }}>Key rotation policy</span>
                    <select
                      class="ms-select"
                      style={{ "font-size": "11.5px", padding: "3px 6px", width: "auto" }}
                      aria-label="Key rotation policy"
                      disabled={keyBusy()}
                      value={editingProvider()?.keyRotation ?? "manual"}
                      onChange={(e) => void handleKeyPolicyChange(formId(), e.currentTarget.value as ProviderKeyRotationMode)}
                    >
                      <option value="manual">Manual</option>
                      <option value="failover">Auto-failover (401/402/429)</option>
                      <option value="round-robin">Round-robin + failover</option>
                    </select>
                  </div>
                </Show>
                <Show
                  when={(editingProvider()?.apiKeys?.length ?? 0) > 0}
                  fallback={
                    <div style={{ "font-size": "11.5px", color: "var(--ms-muted)" }}>
                      No named keys saved yet. Add literal keys or $ENV_VAR references below to switch or rotate between credentials.
                    </div>
                  }
                >
                  <div style={{ display: "flex", "flex-direction": "column", gap: "6px" }}>
                    <For each={editingProvider()?.apiKeys ?? []}>
                      {(k) => {
                        const hb = keyHealthBadge(k.health);
                        return (
                          <div
                            style={{
                              display: "flex",
                              "align-items": "center",
                              "justify-content": "space-between",
                              gap: "6px",
                              padding: "6px 8px",
                              border: "1px solid var(--ms-border)",
                              "border-radius": "6px",
                            }}
                          >
                            <div style={{ "min-width": 0, flex: "1" }}>
                              <div style={{ display: "flex", "align-items": "center", gap: "5px", "flex-wrap": "wrap" }}>
                                <strong style={{ "font-size": "12px" }}>{k.label}</strong>
                                <Show when={k.active}>
                                  <span class="ms-badge ms-badge-success">active</span>
                                </Show>
                                <Show when={k.source === "env"}>
                                  <span class="ms-badge ms-badge-info" title="Environment variable reference">$ENV</span>
                                </Show>
                                <Show when={hb}>
                                  {(badge) => (
                                    <span class={`ms-badge ${badge().cls}`} title={k.health?.message ?? badge().label}>
                                      {badge().label}
                                    </span>
                                  )}
                                </Show>
                              </div>
                              <div style={{ "font-size": "11px", "font-family": "var(--ms-font-mono)", color: "var(--ms-muted)" }}>
                                {k.maskedKey}
                              </div>
                            </div>
                            <div style={{ display: "flex", gap: "4px", "flex-shrink": 0 }}>
                              <Show when={!k.active}>
                                <button
                                  type="button"
                                  class="ms-btn ms-btn-sm ms-btn-primary"
                                  disabled={keyBusy() || switchingKeyProvider() === formId()}
                                  onClick={() => void handleSelectKey(formId(), k.id)}
                                >
                                  Use
                                </button>
                              </Show>
                              <Show when={formUrl().trim()}>
                                <button
                                  type="button"
                                  class="ms-btn ms-btn-sm ms-btn-ghost"
                                  disabled={keyBusy()}
                                  onClick={() => void handleTestKey(formId(), formUrl().trim(), k.id, k.label)}
                                >
                                  Test
                                </button>
                              </Show>
                              <button
                                type="button"
                                class="ms-btn ms-btn-sm ms-btn-ghost ms-btn-ghost-danger"
                                disabled={keyBusy() || k.id === "host-active"}
                                title={k.id === "host-active" ? "Managed by OpenCode" : undefined}
                                onClick={() => void handleRemoveKey(formId(), k.id)}
                              >
                                Remove
                              </button>
                            </div>
                          </div>
                        );
                      }}
                    </For>
                  </div>
                </Show>

                <Show when={showBulkImport()}>
                  <div style={{ display: "flex", "flex-direction": "column", gap: "6px", "margin-top": "8px", "padding-top": "8px", "border-top": "1px solid var(--ms-border)" }}>
                    <div style={{ "font-size": "11.5px", "font-weight": 600 }}>Bulk import keys (one per line)</div>
                    <textarea
                      class="ms-input"
                      rows={4}
                      style={{ "font-family": "var(--ms-font-mono)", "font-size": "11px", resize: "vertical" }}
                      placeholder={"Primary=sk-...\nBackup=$MY_PROVIDER_KEY_2"}
                      value={bulkText()}
                      onInput={(e) => setBulkText(e.currentTarget.value)}
                    />
                    <div style={{ display: "flex", "justify-content": "flex-end", gap: "6px" }}>
                      <button
                        type="button"
                        class="ms-btn ms-btn-sm ms-btn-primary"
                        disabled={keyBusy() || !bulkText().trim()}
                        onClick={() => void handleBulkImport(formId())}
                      >
                        {keyBusy() ? "Importing…" : "Import keys"}
                      </button>
                    </div>
                  </div>
                </Show>

                <div style={{ display: "flex", "flex-direction": "column", gap: "6px", "margin-top": "8px", "padding-top": "8px", "border-top": "1px solid var(--ms-border)" }}>
                  <div style={{ "font-size": "11.5px", "font-weight": 600 }}>Add another API key or $ENV_VAR</div>
                  <input
                    type="text"
                    class="ms-input"
                    aria-label="New API key label"
                    placeholder="Label (e.g. Primary, Backup, Team)"
                    value={newKeyLabel()}
                    onInput={(e) => setNewKeyLabel(e.currentTarget.value)}
                  />
                  <div style={{ display: "flex", gap: "6px" }}>
                    <input
                      type={showNewKey() ? "text" : "password"}
                      class="ms-input"
                      style={{ flex: "1" }}
                      autocomplete="off"
                      aria-label="New API key value"
                      placeholder="sk-... or $ENV_VAR_NAME"
                      value={newKeyValue()}
                      onInput={(e) => setNewKeyValue(e.currentTarget.value)}
                    />
                    <button type="button" class="ms-btn ms-btn-sm" onClick={() => setShowNewKey((v) => !v)}>
                      {showNewKey() ? "Hide" : "Show"}
                    </button>
                  </div>
                  <div style={{ display: "flex", "align-items": "center", "justify-content": "space-between", gap: "8px" }}>
                    <label style={{ display: "flex", "align-items": "center", gap: "6px", "font-size": "11.5px", color: "var(--ms-muted)" }}>
                      <input
                        type="checkbox"
                        checked={newKeyActivate()}
                        onChange={(e) => setNewKeyActivate(e.currentTarget.checked)}
                      />
                      <span>Set active immediately</span>
                    </label>
                    <button
                      type="button"
                      class="ms-btn ms-btn-sm ms-btn-primary"
                      disabled={keyBusy() || !newKeyLabel().trim() || !newKeyValue().trim()}
                      onClick={() => void handleAddKey()}
                    >
                      {keyBusy() ? "Saving…" : "+ Add key"}
                    </button>
                  </div>
                </div>

                <Show when={keyNotice()}>
                  {(notice) => (
                    <div class={`ms-alert ${notice().ok ? "ms-alert-success" : "ms-alert-danger"}`} style={{ "margin-top": "6px" }}>
                      {notice().text}
                    </div>
                  )}
                </Show>
              </div>
            </Show>
          </form>
        </aside>
      </Show>
    </div>
  );
}
