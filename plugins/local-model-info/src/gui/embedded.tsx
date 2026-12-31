import { For, Show, createSignal, onCleanup, onMount } from "solid-js";
import { render } from "solid-js/web";
import { getStudioStore } from "./services/studioStore.js";
import { ModelsTab } from "./components/ModelsTab.js";
import { StudioBoundary } from "./components/StudioBoundary.js";
import { ProvidersTab } from "./components/ProvidersTab.js";
import { VerificationTab } from "./components/VerificationTab.js";
import { WebTasksTab } from "./components/WebTasksTab.js";
import { QuickSwitcher } from "./components/QuickSwitcher.js";
import { CheckModelPopover } from "./components/CheckModelPopover.js";
import studioCss from "./styles/studio.css?inline";

declare global {
  interface Window {
    opencode?: { postMessage(payload: unknown): void };
    __MODEL_STUDIO_HOST__?: HostState;
  }
}

type HostState = {
  sessionId: string;
  directory: string;
  serverId: string;
  model?: { providerID: string; modelID: string; name?: string; variant?: string } | null;
};

type Message = { type?: string; id?: string; [key: string]: any };

function decodeCompactCatalog(payload: any): any {
  const dictionaries = payload?.dictionaries || {};
  const columns = payload?.columns || {};
  const providers: string[] = Array.isArray(dictionaries.providers) ? dictionaries.providers : [];
  const providerNames: string[] = Array.isArray(dictionaries.providerNames) ? dictionaries.providerNames : [];
  const variants: any[] = Array.isArray(dictionaries.variants) ? dictionaries.variants : [];
  const priceSources: string[] = Array.isArray(dictionaries.priceSources) ? dictionaries.priceSources : [];
  const limitSources: string[] = Array.isArray(dictionaries.limitSources) ? dictionaries.limitSources : [];
  // A missing id column is a broken response, not a valid empty catalog.
  if (!Array.isArray(columns.id)) throw new Error("Missing compact model IDs");
  const count = columns.id.length;
  const models = new Array(count);
  for (let index = 0; index < count; index++) {
    const providerID = providers[columns.provider?.[index]] || "";
    const id = columns.id[index];
    const name = columns.name?.[index] || id;
    const provider = providerNames[columns.providerName?.[index]] || providerID;
    const flags = columns.capabilities?.[index] || 0;
    const capabilities: Record<string, boolean> = {};
    if (flags & 1) capabilities.tools = true;
    if (flags & 2) capabilities.reasoning = true;
    if (flags & 4) capabilities.image = true;
    models[index] = {
      providerID, id, name, provider, capabilities,
      metadata: payload.metadata?.[index] ?? null,
      ...(columns.missingFromProvider?.[index] === true ? { missingFromProvider: true } : {}),
      price: {
        input: columns.priceInput?.[index] ?? null,
        output: columns.priceOutput?.[index] ?? null,
        currency: columns.priceCurrency?.[index] ?? null,
        source: priceSources[columns.priceSource?.[index]] || "Not reported",
        unit: "per 1M tokens",
      },
      limit: {
        context: columns.limitContext?.[index] ?? null,
        input: columns.limitInput?.[index] ?? null,
        output: columns.limitOutput?.[index] ?? null,
        contextSource: limitSources[columns.contextSource?.[index]] || "",
        inputSource: limitSources[columns.inputSource?.[index]] || "",
        outputSource: limitSources[columns.outputSource?.[index]] || "",
      },
      variants: Array.isArray(variants[columns.variants?.[index]]) ? variants[columns.variants[index]] : [],
    };
  }
  return { ...payload, models };
}

function bridge() {
  let next = 0;
  const pending = new Map<string, { resolve: (value: any) => void; reject: (error: Error) => void; catalog?: string }>();
  const listeners = new Set<(message: Message) => void>();

  function post(payload: Message, attempt = 0): void {
    const send = window.opencode?.postMessage;
    if (typeof send === "function") {
      try {
        send.call(window.opencode, payload);
        return;
      } catch (error) {
        const item = typeof payload.id === "string" ? pending.get(payload.id) : undefined;
        if (item) {
          pending.delete(payload.id!);
          item.reject(error instanceof Error ? error : new Error(String(error)));
        }
        return;
      }
    }
    if (attempt < 100) {
      window.setTimeout(() => post(payload, attempt + 1), 100);
      return;
    }
    const item = typeof payload.id === "string" ? pending.get(payload.id) : undefined;
    if (item) {
      pending.delete(payload.id!);
      item.reject(new Error("OpenCode embed bridge did not become available."));
    }
  }

  function request(method: string, input: any = {}): Promise<any> {
    const id = `studio-${++next}`;
    return new Promise((resolve, reject) => {
      const catalogChunks = method === "rpc" && ["catalog", "analysis", "quickTestList", "verificationList", "settingsGet", "settingsUpdate", "webTasks"].includes(input.method);
      pending.set(id, { resolve, reject, catalog: catalogChunks ? "" : undefined });
      post({ type: "studio-request", id, method, input, catalogChunks });
      // Catalog/provider RPC can take well over 15s on a cold server cache
      // (thousands of models); a short timeout made the embed show 0 models.
      window.setTimeout(() => {
        const item = pending.get(id);
        if (!item) return;
        pending.delete(id);
        item.reject(new Error(`OpenCode request '${method}' timed out.`));
      }, method === "rpc" ? (input.method === "generateText" ? 270_000 : 180_000) : 15_000);
    });
  }

  const onMessage = (event: Event) => {
    const message = (event as CustomEvent<Message>).detail;
    if (!message || typeof message !== "object") return;
    if (message.type === "studio-catalog" && typeof message.id === "string") {
      const item = pending.get(message.id);
      if (!item || item.catalog === undefined) return;
      if (message.offset !== item.catalog.length || typeof message.text !== "string" || item.catalog.length + message.text.length > 64 * 1024 * 1024) {
        pending.delete(message.id);
        item.reject(new Error("Incomplete catalog transfer."));
        return;
      }
      item.catalog += message.text;
      if (message.done) {
        pending.delete(message.id);
        try {
          const body = JSON.parse(item.catalog);
          item.resolve(body?.output ?? body);
        } catch { item.reject(new Error("Invalid catalog JSON.")); }
      }
      return;
    }
    if (message.type === "studio-response" && typeof message.id === "string") {
      const item = pending.get(message.id);
      if (!item) return;
      pending.delete(message.id);
      if (message.error) item.reject(new Error(String(message.error)));
      else item.resolve(message.result);
      return;
    }
    for (const listener of listeners) listener(message);
  };
  window.addEventListener("opencode:message", onMessage);
  return {
    request,
    listen(listener: (message: Message) => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    dispose() {
      window.removeEventListener("opencode:message", onMessage);
      for (const item of pending.values()) item.reject(new Error("Model Studio closed."));
      pending.clear();
      listeners.clear();
    },
  };
}

function App(props: { readonly host: HostState; readonly io: ReturnType<typeof bridge> }) {
  const host = props.host;
  const io = props.io;
  const [activeTab, setActiveTab] = createSignal<"models" | "providers" | "verification" | "settings" | "web tasks">("models");
  const [activeModel, setActiveModel] = createSignal(host.model ?? null);
  const [quickOpen, setQuickOpen] = createSignal(false);
  const [checkOpen, setCheckOpen] = createSignal(false);
  const [message, setMessage] = createSignal("");

  const session: any = {
    key: `${host.serverId}:${host.sessionId}`,
    visit: 1,
    directory: host.directory,
    server: {
      id: host.serverId,
      client: {
        confirmAudit:(options:any)=>io.request('confirm',options).catch(()=>false),
        rpc() {
          return new Proxy({}, {
            get: (_target, method: string) => async (input: any = {}) => {
              const result = await io.request("rpc", {
                method,
                input: method === "catalog" ? { ...input, compact: true, catalogOnly: !input.refresh } : input,
                directory: host.directory,
                server: host.serverId,
              });
              return method === "catalog" && result?.compact === 1 ? decodeCompactCatalog(result) : result;
            },
          });
        },
        model: {
          async list() {
            return { data: await io.request("modelList", { directory: host.directory }) };
          },
        },
      },
    },
  };

  const ctx: any = {
    sessions: { current: () => session },
    toast: {
      show: (options: any) => { void io.request("toast", options).catch(() => undefined); },
    },
    system: { copy: (text: string) => io.request("copy", { text }).catch(() => false) },
    dialogs: {
      confirm: async (options: any) => Boolean(await io.request("confirm", options).catch(() => false)),
    },
  };

  const screen: any = {
    composer: {
      model: () => activeModel(),
      setModel: async (model: any) => {
        const selected = await io.request("setModel", { ...model, directory: host.directory });
        if (selected) setActiveModel(model);
        return Boolean(selected);
      },
      setVariant: (variant?: string) => {
        const current = activeModel();
        if (current) setActiveModel({ ...current, variant });
      },
    },
  };

  const store = getStudioStore(session);
  const refresh = () => {
    void store.loadCatalog(true);
    void store.loadAnalysis(true);
    void store.loadProviders();
    void store.loadVerifications();
  };

  onMount(() => {
    void store.loadCatalog(false);
    void store.loadAnalysis(false);
    void store.loadSettings();
    void store.loadVerifications();
    const stop = io.listen((message) => {
      if (message.type === "studio-host-state" && message.model) setActiveModel(message.model);
      if (message.type === "studio-host-command" && message.command === "set-tab" && message.tab === "web tasks") setActiveTab("web tasks");
      if (message.type === "studio-event") {
        const eventType = String(message.event?.type || "");
        // Only catalog/provider changes justify a catalog reload, and even
        // then passive (freshness-guarded), not a full metadata refresh:
        // verification/settings events used to trigger loadCatalog(true),
        // which re-fetches every provider, times out behind the initial
        // load, and leaves a stale "Metadata request failed" status.
        if (/catalog|provider/i.test(eventType)) {
          void store.loadCatalog(false);
          void store.loadProviders();
        } else if (/verification/i.test(eventType)) {
          void store.loadVerifications();
        } else if (/settings/i.test(eventType)) {
          void store.loadSettings();
        }
      }
    });
    onCleanup(stop);
  });

  const openModel = () => {
    const model = activeModel();
    return model ? `${model.providerID}/${model.modelID}` : "No active model";
  };

  return (
    <div class="ms-root" style={{ height: "100vh", width: "100%", "max-width": "100vw", "min-width": 0, overflow: "hidden", display: "flex", "flex-direction": "column" }}>
      <header class="ms-header">
        <div class="ms-header-left">
          <h1 class="ms-title">Model Studio <span style={{ "font-size": "11px", color: "var(--ms-muted)" }}>OpenCode</span></h1>
          <div class="ms-tablist" role="tablist" aria-label="Model Studio sections">
            <For each={["models", "providers", "verification", "web tasks", "settings"] as const}>
              {(tab) => <button type="button" role="tab" class="ms-tab" aria-selected={activeTab() === tab} onClick={() => setActiveTab(tab)}>
                {tab[0].toUpperCase() + tab.slice(1)}
                <Show when={tab === "models"}><span class="ms-tab-count">{store.filteredModels().length.toLocaleString()}</span></Show>
                <Show when={tab === "providers" && store.providersData()?.providers}><span class="ms-tab-count">{store.providersData()?.providers?.length}</span></Show>
                <Show when={tab === "verification"}><span class="ms-tab-count">{Object.keys(store.verifications).length}</span></Show>
              </button>}
            </For>
          </div>
        </div>
        <div class="ms-header-right">
          <span class="ms-active-pill">Active: <strong>{openModel()}</strong></span>
          <button type="button" class="ms-btn ms-btn-sm" onClick={() => setQuickOpen(true)}>Quick switch</button>
          <button type="button" class="ms-btn ms-btn-sm" onClick={() => setCheckOpen((value) => !value)}>Check model</button>
          <button type="button" class="ms-btn ms-btn-sm" onClick={refresh}>Refresh</button>
        </div>
      </header>
      <main class="ms-body" style={{ flex: 1, "min-height": 0 }}>
        <Show when={activeTab() === "models"}>
          <StudioBoundary area="Models" copy={ctx.system.copy}>
            <ModelsTab ctx={ctx} session={session} screen={screen} store={store} onUsed={() => undefined} />
          </StudioBoundary>
        </Show>
        <Show when={activeTab() === "providers"}>
          {/* ProvidersTab forces discovery on mount; never remount it as a retry. */}
          <StudioBoundary area="Providers" copy={ctx.system.copy} backToModels={() => setActiveTab("models")}>
            <ProvidersTab ctx={ctx} store={store} />
          </StudioBoundary>
        </Show>
        <Show when={activeTab() === "verification"}>
          <StudioBoundary area="Verification" copy={ctx.system.copy}>
            <VerificationTab ctx={ctx} session={session} screen={screen} store={store} />
          </StudioBoundary>
        </Show>
        <Show when={activeTab() === "web tasks"}>
          <StudioBoundary area="Web tasks" copy={ctx.system.copy}>
            <WebTasksTab rpc={session.server.client.rpc().webTasks} request={io.request} directory={host.directory} sessionId={host.sessionId} />
          </StudioBoundary>
        </Show>
        <Show when={activeTab() === "settings"}>
          <StudioBoundary area="Settings" copy={ctx.system.copy}>
            <SettingsSurface ctx={ctx} store={store} onMessage={setMessage} />
          </StudioBoundary>
        </Show>
      </main>
      <Show when={message()}><div class="ms-status-strip">{message()}</div></Show>
      <Show when={quickOpen()}>
        <StudioBoundary area="Quick switch" copy={ctx.system.copy} onClose={() => setQuickOpen(false)}>
          <QuickSwitcher ctx={ctx} session={session} screen={screen} store={store} onClose={() => setQuickOpen(false)} />
        </StudioBoundary>
      </Show>
      <Show when={checkOpen()}>
        <div class="ms-submodal-backdrop" style={{ position: "fixed", inset: "0", "z-index": 200 }} onClick={(event) => { if (event.target === event.currentTarget) setCheckOpen(false); }}>
          <div class="ms-submodal" style={{ width: "min(520px, 92vw)" }}>
            <StudioBoundary area="Check model" copy={ctx.system.copy} onClose={() => setCheckOpen(false)}>
              <CheckModelPopover ctx={ctx} session={session} screen={screen} close={() => setCheckOpen(false)} onOpenStudio={(tab) => { setCheckOpen(false); if (tab && tab !== "models") setActiveTab(tab as "providers" | "verification"); }} />
            </StudioBoundary>
          </div>
        </div>
      </Show>
    </div>
  );
}

function SettingsSurface(props: { readonly ctx: any; readonly store: ReturnType<typeof getStudioStore>; readonly onMessage: (text: string) => void }) {
  const settings = () => props.store.settings();
  const patch = async (value: any) => {
    try { await props.store.updateSettings(value); props.onMessage("Settings saved."); }
    catch (error: any) { props.onMessage(error?.message || "Could not save settings."); }
  };
  return <div class="ms-pane-pad" style={{ overflow: "auto", height: "100%" }}>
    <h2>Model Studio settings</h2>
    <p style={{ color: "var(--ms-muted)" }}>Provider discovery, benchmark access, model labels, and verification storage.</p>
    <div class="ms-status-strip"><strong>Default provider scope</strong><select class="ms-select" value={settings().defaultProviderScope} onChange={(event) => void patch({ defaultProviderScope: event.currentTarget.value })}><option value="global">Global</option><option value="project">Project</option></select></div>
    <div class="ms-status-strip"><strong>Catalog labels</strong><select class="ms-select" value={settings().displayStyle} onChange={(event) => void patch({ displayStyle: event.currentTarget.value })}><option value="slug">Model IDs</option><option value="name">Display names</option></select></div>
    <div class="ms-status-strip"><strong>Universal reasoning efforts</strong><ButtonToggle value={settings().universalReasoningEfforts} onChange={(value) => void patch({ universalReasoningEfforts: value })} /></div>
    <div class="ms-status-strip"><strong>Artificial Analysis Pro</strong><ButtonToggle value={settings().aaUsePro} onChange={(value) => void patch({ aaUsePro: value })} /></div>
    <div class="ms-status-strip"><strong>Artificial Analysis key</strong><KeyConnect store={props.store} onMessage={props.onMessage} /></div>
    <div class="ms-status-strip"><strong>Verification history</strong><button type="button" class="ms-btn ms-btn-danger" onClick={async () => { if (await props.ctx.dialogs.confirm({ title: "Clear verification history?", confirm: "Clear all" })) { await props.store.clearVerifications(); props.onMessage("Verification history cleared."); } }}>Clear history</button></div>
  </div>;
}

function ButtonToggle(props: { readonly value: boolean; readonly onChange: (value: boolean) => void }) {
  return <button type="button" class="ms-btn ms-btn-sm" onClick={() => props.onChange(!props.value)}>{props.value ? "On" : "Off"}</button>;
}

function KeyConnect(props: { readonly store: ReturnType<typeof getStudioStore>; readonly onMessage: (text: string) => void }) {
  const [key, setKey] = createSignal("");
  return <div style={{ display: "flex", gap: "8px" }}><input class="ms-input" type="password" value={key()} placeholder="aa_…" onInput={(event) => setKey(event.currentTarget.value)} /><button type="button" class="ms-btn" disabled={!key().trim()} onClick={async () => { const result = await props.store.connectAnalysis(key().trim()); setKey(""); props.onMessage(result.status || (result.connected ? "Connected." : "Could not connect.")); }}>Connect</button></div>;
}

const css = document.createElement("style");
css.textContent = studioCss;
document.head.append(css);
const io = bridge();
const mount = (host: HostState) => {
  document.getElementById("model-studio-boot")?.remove();
  render(() => (
    <StudioBoundary area="Model Studio" copy={(text) => io.request("copy", { text })}>
      <App host={host} io={io} />
    </StudioBoundary>
  ), document.body);
};
const initialHost = window.__MODEL_STUDIO_HOST__;
if (initialHost) {
  mount(initialHost);
} else void io.request("hostState").then((host) => {
    mount(host as HostState);
}).catch(() => {
  document.body.textContent = "Model Studio could not connect to OpenCode.";
});
