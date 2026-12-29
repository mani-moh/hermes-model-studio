import plugin from "@opencode/plugin";
import ui from "@opencode/ui";
import { EMBED_SCRIPT } from "./embed.js";
import { webApps } from "../src/shared/web-tasks.js";
import { summarizeQuickTest } from "../src/shared/quick-test.js";
import { DEFAULT_BENCHMARK, buildAAIndex, matchAnalysis, metrics, modelRef, toCSV } from "../src/shared/explorer.js";
import { extractFailureReason, runVerificationCheck } from "../src/gui/services/detector.js";
import { runCcfpCheck } from "../src/gui/services/ccfpDetector.js";
import { runStyleCheck } from "../src/gui/services/styleDetector.js";

/*! plugin.defineWindow( ctx.AddCommand( ctx.AddComposerPill( scrollY: true */
// Host contract: module.exports must BE the defineWindow result (verify_module_half
// reads __half directly off the module value; there is no .default unwrap).
declare const module: { exports: unknown };

type AnyRecord = Record<string, any>;

type CatalogModel = {
  missingFromProvider?: boolean;
  providerID: string;
  id: string;
  name?: string;
  provider?: string;
  price?: { input?: number | null; output?: number | null; source?: string };
  limit?: { context?: number | null; output?: number | null };
  capabilities?: { tools?: boolean; reasoning?: boolean; image?: boolean };
  variants?: string[];
  metadata?: AnyRecord | null;
  analysis?: AnyRecord | null;
  /** Lowercase searchable identity cached once when the catalog is normalized. */
  searchText?: string;
};

type Provider = {
  id: string;
  name?: string;
  baseURL?: string;
  package?: string;
  scope?: string;
  status?: string;
  modelCount?: number;
  dynamicModelCount?: number;
  discoveryMode?: string;
  authSource?: string;
  apiMode?: string;
  lastError?: string;
  refreshedAt?: number;
  apiKeys?: Array<{ id: string; label: string; maskedKey: string; active: boolean }>;
  activeApiKeyId?: string | null;
  keyRotation?: "manual" | "failover" | "round-robin";
};

const RPC_ID = "local-model-info";
const MAX_SEARCH_RESULTS = 20_000;
const METHODS = ["both", "dubias", "ccfp", "style"] as const;
// Prefer the richer embedded surface when the Desktop host exposes embeds.
// The native Rune panel below remains the fallback for hosts without support.
const USE_EMBED = true;

// Rune VM has no Intl; toLocaleString/localeCompare are not guaranteed there.
function fmtInt(value: number): string {
  const neg = value < 0;
  const digits = String(Math.round(Math.abs(value)));
  let out = "";
  for (let i = 0; i < digits.length; i++) {
    if (i > 0 && (digits.length - i) % 3 === 0) out += ",";
    out += digits[i];
  }
  return (neg ? "-" : "") + out;
}
function fmtNum(value: number, maxFrac = 4): string {
  if (Number.isInteger(value)) return fmtInt(value);
  const fixed = value.toFixed(maxFrac).replace(/0+$/, "").replace(/\.$/, "");
  const [int, frac] = fixed.split(".");
  return fmtInt(Number(int)) + (frac ? "." + frac : "");
}
function cmpStr(a: string, b: string): number {
  const al = String(a).toLowerCase();
  const bl = String(b).toLowerCase();
  return al < bl ? -1 : al > bl ? 1 : 0;
}
function fmtDate(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function safeService(ctx: any, name: string): any | null {
  try {
    return ctx.GetService(name);
  } catch {
    return null;
  }
}

function displayNumber(value: unknown): string {
  return typeof value === "number" && Number.isFinite(value) ? fmtInt(value) : "—";
}

function displayPrice(value: unknown): string {
  return typeof value === "number" && Number.isFinite(value)
    ? `$${fmtNum(value)}`
    : "—";
}

function normalizeModel(raw: any): CatalogModel | null {
  const providerID = typeof raw?.providerID === "string" ? raw.providerID : raw?.providerId;
  const id = typeof raw?.id === "string" ? raw.id : raw?.modelId;
  if (!providerID || !id) return null;
  const name = typeof raw?.name === "string" ? raw.name : undefined;
  const provider = typeof raw?.provider === "string" ? raw.provider : typeof raw?.providerName === "string" ? raw.providerName : undefined;
  const normalized: CatalogModel = {
    ...(raw.missingFromProvider === true ? { missingFromProvider: true } : {}),
    providerID,
    id,
    ...(name ? { name } : {}),
    ...(provider ? { provider } : {}),
    ...(raw?.price && typeof raw.price === "object" ? { price: raw.price } : {}),
    ...(raw?.limit && typeof raw.limit === "object" ? { limit: raw.limit } : {}),
    ...(raw?.capabilities && typeof raw.capabilities === "object" ? { capabilities: raw.capabilities } : {}),
    ...(Array.isArray(raw?.variants) ? { variants: raw.variants } : {}),
    ...(raw?.metadata && typeof raw.metadata === "object" ? { metadata: raw.metadata } : {}),
  };
  normalized.searchText = `${name || ""} ${id} ${provider || ""} ${providerID}`.toLowerCase();
  return normalized;
}

// Rune normally supplies parsed JSON. A text-only response must not pass
// through as the HTTP envelope, even when the server returned status 200.
function rpcOutput(response: AnyRecord): any {
  let body = response.json ?? response;
  if (response.json == null && typeof response.text === "string" && response.text.trim()) {
    try { body = JSON.parse(response.text); }
    catch { throw new Error("Model Studio received an invalid server response."); }
  }
  return body?.output && typeof body.output === "object" ? body.output : body;
}

function decodeCompactCatalog(payload: any): AnyRecord {
  const dictionaries = payload?.dictionaries || {};
  const columns = payload?.columns || {};
  const providerIDs: string[] = Array.isArray(dictionaries.providers) ? dictionaries.providers : [];
  const providerNames: string[] = Array.isArray(dictionaries.providerNames) ? dictionaries.providerNames : [];
  const variantsDict: any[] = Array.isArray(dictionaries.variants) ? dictionaries.variants : [];
  const priceSources: string[] = Array.isArray(dictionaries.priceSources) ? dictionaries.priceSources : [];
  const limitSources: string[] = Array.isArray(dictionaries.limitSources) ? dictionaries.limitSources : [];
  const metadataRows: any[] | null = Array.isArray(payload?.metadata) ? payload.metadata : null;
  if (!Array.isArray(columns.id)) throw new Error("Missing compact model IDs");
  const count = columns.id.length;
  const models: CatalogModel[] = new Array(count);
  for (let index = 0; index < count; index++) {
    const providerID = providerIDs[columns.provider?.[index]] || "";
    const id = columns.id[index];
    if (typeof id !== "string" || !id || typeof providerID !== "string" || !providerID) throw new Error("Invalid catalog identity");
    const name = columns.name?.[index] || id;
    const provider = providerNames[columns.providerName?.[index]] || providerID;
    const flags = columns.capabilities?.[index] || 0;
    const capabilities: AnyRecord = {};
    if (flags & 1) capabilities.tools = true;
    if (flags & 2) capabilities.reasoning = true;
    if (flags & 4) capabilities.image = true;
    const variantList = variantsDict[columns.variants?.[index]];
    const price = {
      input: columns.priceInput?.[index] ?? null,
      output: columns.priceOutput?.[index] ?? null,
      currency: columns.priceCurrency?.[index] ?? null,
      source: priceSources[columns.priceSource?.[index]] || "Not reported",
      unit: "per 1M tokens",
    };
    const limit = {
      context: columns.limitContext?.[index] ?? null,
      input: columns.limitInput?.[index] ?? null,
      output: columns.limitOutput?.[index] ?? null,
      contextSource: limitSources[columns.contextSource?.[index]] || "",
      inputSource: limitSources[columns.inputSource?.[index]] || "",
      outputSource: limitSources[columns.outputSource?.[index]] || "",
    };
    const metadata = metadataRows ? metadataRows[index] ?? null : null;
    const model: CatalogModel = {
      ...(columns.missingFromProvider?.[index] === true ? { missingFromProvider: true } : {}),
      providerID,
      id,
      name,
      provider,
      price,
      limit,
      capabilities,
      ...(Array.isArray(variantList) ? { variants: variantList } : {}),
      ...(metadata && typeof metadata === "object" ? { metadata } : {}),
    };
    model.searchText = `${name} ${id} ${provider} ${providerID}`.toLowerCase();
    models[index] = model;
  }
  return {
    models,
    providers: Array.isArray(payload?.providers) ? payload.providers : [],
    updatedAt: payload?.updatedAt || new Date().toISOString(),
    usage: payload?.usage ?? null,
  };
}

function sessionIdentity(session: any): string {
  return JSON.stringify([session?.id ?? "", session?.serverId ?? "", session?.directory ?? "", session?.version ?? null]);
}

function errorText(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  return typeof error === "string" ? error : "The request failed.";
}

module.exports = plugin.defineWindow((ctx) => {
  const Layout = safeService(ctx, "Layout");
  const Models = safeService(ctx, "Models");
  const Sessions = safeService(ctx, "Sessions");
  const Servers = safeService(ctx, "Servers");
  const Composer = safeService(ctx, "Composer");
  const Server = safeService(ctx, "Server");
  const Embeds = safeService(ctx, "Embeds");
  const Dialog = safeService(ctx, "Dialog");
  const Contracts = safeService(ctx, "Contracts");
  const Browser = safeService(ctx, "Browser");
  const changed = typeof ctx.CreateSignal === "function" ? ctx.CreateSignal() : { Fire() {}, Version: () => 0 };
  const searchEditor = ctx.CreateEditor("");
  const maxInputEditor = ctx.CreateEditor("");
  const maxOutputEditor = ctx.CreateEditor("");
  const minContextEditor = ctx.CreateEditor("");
  const providerSearchEditor = ctx.CreateEditor("");
  const providerIdEditor = ctx.CreateEditor("");
  const providerNameEditor = ctx.CreateEditor("");
  const providerUrlEditor = ctx.CreateEditor("");
  const providerKeyEditor = ctx.CreateEditor("");
  const providerKeyLabelEditor = ctx.CreateEditor("Model Studio key");
  const analysisKeyEditor = ctx.CreateEditor("");
  const verificationPromptEditor = ctx.CreateEditor("Reply with a short sentence that identifies the model family you represent.");

  let routeGeneration = 0;
  let activeTab = "models";
  let modelProviderFilter = "";
  let modelCapabilityFilter = "all";
  let modelSort = "name";
  let modelQuickView = "all";
  let modelMaxInput = "";
  let modelMaxOutput = "";
  let modelMinContext = "";
  let focusedModelRef = "";
  let favoriteRefs = new Set<string>();
  let comparedRefs = new Set<string>();
  let recentRefs: string[] = [];
  let quickTestRef = "";
  let quickTestMessage = "";
  const quickSummaries = new Map<string, string>();
  function quickLabel(row: AnyRecord): string {
    if (row.status === "error") return row.httpStatus ? `HTTP ${row.httpStatus}` : "Failed";
    return typeof row.tokensPerSecond === "number" ? `${row.estimated ? "~" : ""}${Math.round(row.tokensPerSecond)} t/s` : "OK";
  }
  let modelRowActionVersion = 0;
  let providerScope = "global";
  let providerMode = "auto";
  let selectedProvider = "";
  let selectedModelRef = "";
  let hostCatalogVersion = 0;
  let normalizedCatalogKey = "";
  let normalizedCatalog: CatalogModel[] = [];
  let normalizedCatalogNameSorted: CatalogModel[] = [];
  let normalizedCatalogIndex = new Map<string, CatalogModel>();
  let filteredCatalogKey = "";
  let filteredCatalog: CatalogModel[] = [];
  let catalogLoadPromise: Promise<void> | null = null;
  let catalogReloadQueued = false;
  let catalogReloadSilent = true;
  let catalogRefreshTimer: ReturnType<typeof setTimeout> | undefined;
  let catalogRefreshFirstAt = 0;
  let providersLoadPromise: Promise<void> | null = null;
  let providersReloadQueued = false;
  let providersRefreshTimer: ReturnType<typeof setTimeout> | undefined;
  let providersRefreshFirstAt = 0;
  let embedID = "";
  let embedDirectory = "";
  let embedSession = "";
  let embedServer = "";
  let embedCreating = false;
  const nativeRuntime = typeof ctx.CreateSignal === "function";
  const preferenceKey = (name: string) => `local-model-info:native:${name}:${Servers?.Current?.() || "default"}`;
  const readPreference = (name: string, fallback: any): any => {
    try {
      const value = JSON.parse(globalThis.localStorage?.getItem(preferenceKey(name)) || "null");
      return value ?? fallback;
    } catch {
      return fallback;
    }
  };
  const writePreference = (name: string, value: any): void => {
    try { globalThis.localStorage?.setItem(preferenceKey(name), JSON.stringify(value)); } catch { /* storage is optional */ }
  };
  favoriteRefs = new Set(Array.isArray(readPreference("favorites", [])) ? readPreference("favorites", []).filter((value: unknown): value is string => typeof value === "string") : []);
  recentRefs = Array.isArray(readPreference("recent", [])) ? readPreference("recent", []).filter((value: unknown): value is string => typeof value === "string").slice(0, 20) : [];
  let state: AnyRecord = {
    catalog: null,
    analysis: null,
    providers: null,
    settings: null,
    verifications: {},
    verificationsLoaded: false,
    loading: false,
    providersLoading: false,
    analysisLoading: false,
    saving: false,
    checking: false,
    message: "",
    error: "",
    catalogVersion: 0,
    providersVersion: 0,
    verificationVersion: 0,
    analysisVersion: 0,
    loadedDirectory: "",
    endpointByModel: {},
    endpointLoading: {},
    styleBank: [],
    verificationMethod: "both",
    verificationProgress: null,
  };

  const notify = (title: string, description?: string, variant: "default" | "success" | "error" | "loading" = "default") => {
    try { ctx.GetService("Toast")?.Show?.({ title, description, variant }); } catch {}
  };

  async function serverRpcCall(method: string, input: AnyRecord, options: AnyRecord): Promise<any> {
    if (Server?.RequestAsync) {
      return Server.RequestAsync("POST", `/api/rpc/${RPC_ID}/${encodeURIComponent(method)}`, { input }, options);
    }
    if (Server?.RpcAsync) return Server.RpcAsync(RPC_ID, method, input, options);
    throw new Error("The Model Studio server service is unavailable.");
  }

  function serverAvailable(): boolean {
    return Boolean(Server?.RpcAsync || Server?.RequestAsync);
  }

  function currentHostState(directory: string, sessionId: string): AnyRecord {
    const session = Sessions?.Get?.(sessionId) || Sessions?.Routed?.();
    const model = Composer?.Model?.();
    return {
      sessionId,
      directory,
      serverId: Servers?.Current?.() || session?.serverId || "opencode",
      model: model
        ? { providerID: model.providerId, modelID: model.modelId, name: model.name, ...(model.variant ? { variant: model.variant } : {}) }
        : session?.modelId
          ? { providerID: session.providerId, modelID: session.modelId, ...(session.variant ? { variant: session.variant } : {}) }
          : null,
    };
  }

  function postEmbed(embed: string, payload: AnyRecord): boolean {
    try { return Embeds?.PostMessage?.(embed, payload) !== false; } catch { return false; }
  }

  // Rune rejects individual posts above 1 MiB. Forward the original JSON text
  // instead of walking thousands of model rows through the host VM twice.
  function postCatalog(embed: string, id: string, json: string): void {
    const size = 96 * 1024; // room for JSON escaping and the message envelope
    let offset = 0;
    while (offset < json.length) {
      let end = Math.min(offset + size, json.length);
      const last = json.charCodeAt(end - 1);
      if (last >= 0xd800 && last <= 0xdbff && end < json.length) end--;
      if (!postEmbed(embed, { type: "studio-catalog", id, offset, text: json.slice(offset, end), done: end === json.length })) {
        throw new Error("Catalog transfer failed.");
      }
      offset = end;
    }
  }

  async function handleEmbedRequest(embed: string, payload: AnyRecord): Promise<void> {
    const message = typeof payload === "string"
      ? (() => { try { return JSON.parse(payload); } catch { return null; } })()
      : payload?.data && typeof payload.data === "object" ? payload.data : payload;
    if (!message || message.type !== "studio-request" || typeof message.id !== "string") return;
    const requestID = message.id;
    const method = message.method;
    try {
      let result: any;
      const taskRpc = method === "rpc" && message.input?.method === "webTasks";
      if (taskRpc || method === "openWebPane" || method === "openWebApp") {
        const routed = Sessions?.Routed?.();
        if (!embedID || embed !== embedID || !routed || routed.id !== embedSession || routed.directory !== embedDirectory
          || (routed.serverId || Servers?.Current?.()) !== embedServer
          || (method === "openWebPane" && message.input?.sessionId !== embedSession)
          || (taskRpc && (message.input.directory !== embedDirectory || message.input.server !== embedServer))) {
          throw new Error("The active project or session changed. Reopen Model Studio.");
        }
      }
      if (method === "hostState") {
        result = currentHostState(String(message.input?.directory || directoryFor()), String(message.input?.sessionId || Sessions?.Routed?.()?.id || ""));
      } else if (method === "modelList") {
        result = typeof Models?.List === "function" ? Models.List() : [];
      } else if (method === "setModel") {
        const input = message.input || {};
        Composer?.SetModel?.(input.providerID, input.modelID, input.variant);
        result = true;
      } else if (method === "toast") {
        notify(String(message.input?.title || "Model Studio"), message.input?.description, message.input?.variant || "default");
        result = true;
      } else if (method === "openWebApp") {
        const url = webApps.find(app => app.site === message.input?.site)?.url;
        const system = safeService(ctx, "System");
        if (!url || typeof system?.OpenExternal !== "function") throw new Error("Open the official site manually.");
        system.OpenExternal(url);
        result = true;
      } else if (method === "openWebPane") {
        const url = webApps.find(app => app.site === message.input?.site)?.url;
        const session = { id: embedSession, server: embedServer, key: `${embedServer}\n${embedSession}` };
        const browser = Contracts?.Use?.("browser")?.Get?.();
        if (!url || !session.id || !browser?.canOpen?.(session)) throw new Error("OpenCode cannot open an in-app browser pane for this session.");
        if (await browser.open(session, url) === false) throw new Error("OpenCode could not open the browser pane.");
        result = true;
      } else if (method === "automateWebPane") {
        const app = webApps.find(app => app.site === message.input?.site);
        const sessionId = String(message.input?.sessionId || "");
        const prompt = typeof message.input?.prompt === "string" ? message.input.prompt : "";
        if (!app?.url || !sessionId || !prompt || !embedID || embed !== embedID) throw new Error("Experimental website automation requires an active official site task.");
        const routed = Sessions?.Routed?.();
        if (!routed || routed.id !== embedSession || routed.directory !== embedDirectory || (routed.serverId || Servers?.Current?.()) !== embedServer) throw new Error("The active project or session changed. Reopen Model Studio.");
        const tab = await Browser?.OpenAsync?.({ url: app.url, sessionId, pane: "side" });
        if (!tab?.DevtoolsAsync) throw new Error("This OpenCode host supports opening the site but not experimental prompt filling. Use Copy and open in OpenCode.");
        const expression = `(function(value){const visible=e=>{const r=e.getBoundingClientRect();return r.width>0&&r.height>0};const list=[...document.querySelectorAll('textarea,[contenteditable="true"],[role="textbox"],input[type="text"]')].filter(e=>visible(e)&&!e.disabled&&!e.readOnly);const el=list[0];if(!el)return {ok:false,reason:"No visible editable text box found."};el.focus();if(el.isContentEditable){el.textContent=value}else{const p=Object.getPrototypeOf(el);const d=Object.getOwnPropertyDescriptor(p,"value");if(d&&d.set)d.set.call(el,value);else el.value=value}el.dispatchEvent(new Event("input",{bubbles:true}));el.dispatchEvent(new Event("change",{bubbles:true}));return {ok:true}})(${JSON.stringify(prompt)})`;
        const submit = message.input?.submit === true;
        const submitScript = submit ? `;const buttons=[...document.querySelectorAll('button,[role="button"],input[type="submit"]')].filter(e=>{const r=e.getBoundingClientRect();const t=(e.innerText||e.getAttribute("aria-label")||e.value||"").toLowerCase();return r.width>0&&r.height>0&&!e.disabled&&!/sign in|log in|login/.test(t)&&/send|submit|generate|ask|run|search|go/.test(t)});if(!buttons[0])return {ok:false,reason:"No visible send or submit button found."};buttons[0].click();return {ok:true,submitted:true,button:(buttons[0].innerText||buttons[0].getAttribute("aria-label")||buttons[0].value||"").slice(0,80)}` : `;return {ok:true,submitted:false}`;
        const filled = await tab.DevtoolsAsync("Runtime.evaluate", { expression: expression.replace('return {ok:true}', submitScript), returnByValue: true, awaitPromise: true });
        if (!filled?.result?.value?.ok) throw new Error(filled?.result?.value?.reason || "No visible editable text box found.");
        result = filled.result.value.submitted ? `Prompt placed and ${filled.result.value.button || 'submit'} clicked. Review the result in the site.` : "Prompt placed in the visible text box. No submit button was clicked.";
      } else if (method === "hostCommand") {
        const command = String(message.input?.command || "");
        if (command !== "web-tasks") throw new Error("Unknown Model Studio command.");
        postEmbed(embed, { type: "studio-host-command", command: "set-tab", tab: "web tasks" });
        result = true;
      } else if (method === "copy") {
        const system = safeService(ctx, "System");
        result = typeof system?.CopyText === "function" && system.CopyText(String(message.input?.text || "")) !== false;
      } else if (method === "confirm") {
        result = await Dialog?.ConfirmAsync?.({
          title: message.input?.title || "Confirm",
          body: message.input?.description || message.input?.body || "",
          confirmLabel: message.input?.confirm || message.input?.confirmLabel || "Confirm",
          destructive: Boolean(message.input?.destructive),
        });
      } else if (method === "rpc") {
        if (!Server?.RpcAsync && !Server?.RequestAsync) throw new Error("The Model Studio server plugin is unavailable.");
        const input = message.input || {};
        const requestOptions = {
          directory: input.directory || directoryFor(),
          ...(input.server ? { server: String(input.server) } : {}),
          timeout: 300,
        };
        let response = await serverRpcCall(String(input.method), input.input || {}, requestOptions);
        if (!response?.ok && response.status === 400 && input.server && input.method !== "webTasks") {
          response = await serverRpcCall(String(input.method), input.input || {}, {
            directory: input.directory || directoryFor(),
            timeout: 300,
          });
        }
        if (!response?.ok) throw new Error(response?.error || response?.text || `Model Studio request '${input.method}' failed.`);
        if (message.catalogChunks === true && ["catalog", "analysis", "quickTestList", "settingsGet", "settingsUpdate", "webTasks"].includes(input.method)) {
          const text = typeof response.text === "string" && response.text.length
            ? response.text : JSON.stringify(response.json ?? response);
          postCatalog(embed, requestID, text);
          return;
        }
        // HTTP RPC wraps the handler result in { output: ... }; the embed
        // expects the handler result itself (same unwrap as native rpc()).
        result = rpcOutput(response);
      } else {
        throw new Error(`Unknown Model Studio bridge request '${String(method)}'.`);
      }
      if (!postEmbed(embed, { type: "studio-response", id: requestID, result })) throw new Error("Response could not be delivered.");
    } catch (error) {
      postEmbed(embed, { type: "studio-response", id: requestID, error: errorText(error) });
    }
  }

  if (Embeds?.Message?.Connect) {
    Embeds.Message.Connect((embed: string, payload: AnyRecord) => { void handleEmbedRequest(embed, payload); });
  }

  function ensureEmbed(directory: string, sessionId: string): void {
    if (!Embeds?.Available?.() || !directory || !sessionId || embedCreating) return;
    const host = currentHostState(directory, sessionId);
    if (embedID && embedDirectory === directory && embedSession === sessionId && embedServer === host.serverId) return;
    if (embedID) {
      try { Embeds.Close?.(embedID); } catch { /* stale embed */ }
      embedID = "";
    }
    embedCreating = true;
    const initialHost = JSON.stringify(host).replace(/</g, "\\u003c");
    void Embeds.CreateAsync?.({
      title: "Model Studio",
      width: 1180,
      height: 820,
      html: `<!doctype html><html><head><meta charset="utf-8"><meta name="color-scheme" content="light dark"></head><body style="margin:0;background:#141619;color:#d7dbe0;font:14px system-ui,sans-serif"><div id="model-studio-boot" style="padding:24px">Loading Model Studio…</div><script>window.__MODEL_STUDIO_HOST__=${initialHost};</script><script>${EMBED_SCRIPT}</script></body></html>`,
    }).then((id: string) => {
      embedID = id;
      embedDirectory = directory;
      embedSession = sessionId;
      embedServer = host.serverId;
      changed.Fire();
    }).catch((error: unknown) => {
      state.error = errorText(error);
      changed.Fire();
    }).finally(() => { embedCreating = false; });
  }

  function embedFailure(): string | null {
    if (!embedID || !Embeds?.State) return null;
    try {
      const current = Embeds.State(embedID);
      if (current?.status === "error" || current?.status === "unavailable") {
        return current.error || `Embedded Model Studio ${current.status}.`;
      }
    } catch { /* host may remove an embed between renders */ }
    return null;
  }

  function retryEmbed(): void {
    if (embedID) {
      try { Embeds?.Close?.(embedID); } catch { /* stale embed */ }
    }
    embedID = "";
    embedDirectory = "";
    state.error = "";
    changed.Fire();
  }

  async function rpc(method: string, input: AnyRecord, directory: string): Promise<any> {
    if (!Server?.RpcAsync && !Server?.RequestAsync) throw new Error("The Model Studio server plugin is not available. Build and enable the server plugin first.");
    const response = await serverRpcCall(method, input, { directory, timeout: 300 });
    if (!response?.ok) throw new Error(response?.error || response?.text || `Model Studio request '${method}' failed.`);
    return rpcOutput(response);
  }

  function directoryFor(props?: any): string {
    return props?.directory || Composer?.Directory?.() || Sessions?.Routed?.()?.directory || "";
  }

  function hostModels(): CatalogModel[] {
    const rows = typeof Models?.List === "function" ? Models.List() : [];
    return Array.isArray(rows) ? rows.map(normalizeModel).filter(Boolean) as CatalogModel[] : [];
  }

  function visibleRows(rows: CatalogModel[]): CatalogModel[] {
    const providers = new Set(state.settings?.hiddenProviderIDs || []);
    const refs = new Set(state.settings?.hiddenModelRefs || []);
    return rows.filter(row => !row.missingFromProvider && !providers.has(row.providerID) && (!refs.size || !refs.has(modelRef(row))));
  }

  function catalogModels(): CatalogModel[] {
    const remoteRows = Array.isArray(state.catalog?.models) ? state.catalog.models : null;
    const hostRows = remoteRows ? null : typeof Models?.List === "function" ? Models.List() : [];
    const key = remoteRows
      ? `rpc:${state.catalogVersion}:aa:${state.analysisVersion}`
      : `host:${hostCatalogVersion}:${Array.isArray(hostRows) ? hostRows.length : 0}`;
    if (key === normalizedCatalogKey) return normalizedCatalog;
    const rows = remoteRows ?? hostRows;
    normalizedCatalog = Array.isArray(rows) ? visibleRows(rows.map(normalizeModel).filter(Boolean) as CatalogModel[]) : [];
    const analysisRows = Array.isArray(state.analysis?.models) ? state.analysis.models : [];
    if (analysisRows.length && normalizedCatalog.length) {
      const index = buildAAIndex(analysisRows as any);
      normalizedCatalog = normalizedCatalog.map((model) => {
        try {
          const match = matchAnalysis(model as any, analysisRows as any, index);
          return match ? { ...model, analysis: match.record } : model;
        } catch {
          return model;
        }
      });
    }
    normalizedCatalogIndex = new Map(normalizedCatalog.map((model) => [`${model.providerID}\0${model.id}`, model]));
    normalizedCatalogNameSorted = [...normalizedCatalog].sort((a, b) => cmpStr(a.name || a.id, b.name || b.id));
    normalizedCatalogKey = key;
    filteredCatalogKey = "";
    return normalizedCatalog;
  }

  function findCatalogModel(providerID: string, modelID: string): CatalogModel | undefined {
    catalogModels();
    return normalizedCatalogIndex.get(`${providerID}\0${modelID}`);
  }

  function filteredModels(query: string): CatalogModel[] {
    const normalizedQuery = query.toLowerCase();
    const key = `${normalizedCatalogKey}:${normalizedQuery}:${modelProviderFilter}:${modelCapabilityFilter}:${modelSort}:${modelQuickView}:${modelMaxInput}:${modelMaxOutput}:${modelMinContext}:${favoriteRefs.size}:${comparedRefs.size}:${recentRefs.join(",")}:${state.verificationVersion}`;
    if (key === filteredCatalogKey) return filteredCatalog;
    const models = catalogModels();
    const orderedModels = modelSort === "name" ? normalizedCatalogNameSorted : models;
    const recentIndex = new Map(recentRefs.map((ref, index) => [ref, index]));
    const maxInput = Number(modelMaxInput);
    const maxOutput = Number(modelMaxOutput);
    const minContext = Number(modelMinContext);
    filteredCatalog = [];
    for (const model of orderedModels) {
      const ref = modelRef(model);
      const text = model.searchText ?? `${model.name || ""} ${model.id} ${model.provider || ""} ${model.providerID}`.toLowerCase();
      const record = state.verifications?.[ref];
      const free = model.price?.input === 0 && model.price?.output === 0;
      const verified = Boolean(record?.label && Number.isFinite(record?.probability));
      const suspect = record?.mismatch === "mismatch" || record?.decision === "failed" || record?.decision === "not_model";
      const matchesQuickView = modelQuickView === "all" ||
        (modelQuickView === "favorites" && favoriteRefs.has(ref)) ||
        (modelQuickView === "free" && free) ||
        (modelQuickView === "verified" && verified) ||
        (modelQuickView === "suspect" && suspect) ||
        (modelQuickView === "compared" && comparedRefs.has(ref)) ||
        (modelQuickView === "recent" && recentIndex.has(ref));
      const matchesProvider = !modelProviderFilter || model.providerID === modelProviderFilter;
      const matchesCapability = modelCapabilityFilter === "all" ||
        (modelCapabilityFilter === "reasoning" && model.capabilities?.reasoning) ||
        (modelCapabilityFilter === "tools" && model.capabilities?.tools) ||
        (modelCapabilityFilter === "image" && model.capabilities?.image) ||
        (modelCapabilityFilter === "open" && model.analysis?.openWeights === true);
      const matchesPrices = (!modelMaxInput || (Number.isFinite(maxInput) && Number(model.price?.input) <= maxInput)) &&
        (!modelMaxOutput || (Number.isFinite(maxOutput) && Number(model.price?.output) <= maxOutput));
      const matchesContext = !modelMinContext || (Number.isFinite(minContext) && Number(model.limit?.context) >= minContext);
      if (matchesQuickView && matchesProvider && matchesCapability && matchesPrices && matchesContext && (!normalizedQuery || text.includes(normalizedQuery))) {
        filteredCatalog.push(model);
        if (filteredCatalog.length >= MAX_SEARCH_RESULTS) break;
      }
    }
    if (modelSort !== "name") {
      const value = (model: CatalogModel): number => modelSort === "context"
        ? Number(model.limit?.context ?? -1)
        : modelSort === "speed"
          ? Number(model.analysis?.speed ?? -1)
          : modelSort === "score"
            ? Number(model.analysis?.evaluations?.[DEFAULT_BENCHMARK] ?? -1)
            : modelSort === "input"
          ? Number(model.price?.input ?? Number.POSITIVE_INFINITY)
          : Number(model.price?.output ?? Number.POSITIVE_INFINITY);
      filteredCatalog = [...filteredCatalog].sort((a, b) => value(a) - value(b) || cmpStr(a.name || a.id, b.name || b.id));
    }
    filteredCatalogKey = key;
    return filteredCatalog;
  }

  async function loadCatalog(directory: string, refresh = false, silent = false): Promise<void> {
    if (!serverAvailable()) return;
    if (catalogLoadPromise) {
      if (refresh) {
        catalogReloadSilent = catalogReloadQueued ? (catalogReloadSilent && silent) : silent;
        catalogReloadQueued = true;
      }
      return catalogLoadPromise;
    }
    const background = silent && Boolean(state.catalog);
    const run = (async () => {
      if (!background) {
        state.loading = true;
        state.error = "";
        changed.Fire();
      }
      try {
        const payload = await rpc("catalog", { catalogOnly: true, compact: true, ...(refresh ? { refresh: true } : {}) }, directory);
        const compact = payload?.compact === 1;
        const catalog = compact ? decodeCompactCatalog(payload) : payload;
        if (!Array.isArray(catalog?.models)) throw new Error("Missing catalog rows");
        state.catalog = catalog;
        state.catalogVersion++;
        state.loadedDirectory = directory;
        state.error = "";
        if (compact) {
          // The compact payload is already normalized and search-indexed; adopt
          // it directly instead of materializing a second copy of every row.
          normalizedCatalog = visibleRows(catalog.models);
          normalizedCatalogNameSorted = [...normalizedCatalog].sort((a, b) => cmpStr(a.name || a.id, b.name || b.id));
          normalizedCatalogIndex = new Map(normalizedCatalog.map((model) => [`${model.providerID}\0${model.id}`, model]));
           normalizedCatalogKey = `rpc:${state.catalogVersion}:aa:${state.analysisVersion}`;
          filteredCatalogKey = "";
        }
      } catch (error) {
        state.error = errorText(error);
        if (!state.catalog) state.catalog = { models: hostModels(), providers: [], updatedAt: new Date().toISOString() };
      } finally {
        if (!background) state.loading = false;
        changed.Fire();
      }
    })();
    catalogLoadPromise = run;
    try {
      await run;
    } finally {
      if (catalogLoadPromise === run) catalogLoadPromise = null;
    }
    if (catalogReloadQueued) {
      const queuedSilent = catalogReloadSilent;
      catalogReloadQueued = false;
      catalogReloadSilent = true;
      await loadCatalog(directory, false, queuedSilent);
    }
  }

  // Host model/provider events can arrive in long bursts (for example while
  // another workspace refreshes its catalog). Debounce trailing refreshes with
  // a maximum wait so the panel stays responsive instead of repeatedly
  // downloading and decoding the full catalog on every event.
  function scheduleCatalogRefresh(directory: string, delay: number): void {
    if (!directory || !serverAvailable()) return;
    const now = Date.now();
    if (!catalogRefreshTimer) catalogRefreshFirstAt = now;
    if (catalogRefreshTimer) clearTimeout(catalogRefreshTimer);
    const overdue = now - catalogRefreshFirstAt >= 10_000;
    catalogRefreshTimer = setTimeout(() => {
      catalogRefreshTimer = undefined;
      catalogRefreshFirstAt = 0;
      const currentDirectory = directoryFor();
      if (!currentDirectory || !serverAvailable()) return;
      void loadCatalog(currentDirectory, false, true);
    }, overdue ? 0 : delay);
  }

  function scheduleProvidersRefresh(directory: string, delay: number): void {
    if (!directory || !serverAvailable()) return;
    const now = Date.now();
    if (!providersRefreshTimer) providersRefreshFirstAt = now;
    if (providersRefreshTimer) clearTimeout(providersRefreshTimer);
    const overdue = now - providersRefreshFirstAt >= 5_000;
    providersRefreshTimer = setTimeout(() => {
      providersRefreshTimer = undefined;
      providersRefreshFirstAt = 0;
      const currentDirectory = directoryFor();
      if (!currentDirectory || !serverAvailable()) return;
      void loadProviders(currentDirectory, false);
    }, overdue ? 0 : delay);
  }

  async function loadProviders(directory: string, refresh = false): Promise<void> {
    if (!serverAvailable()) return;
    if (providersLoadPromise) {
      if (refresh) providersReloadQueued = true;
      return providersLoadPromise;
    }
    const run = (async () => {
      state.providersLoading = true;
      changed.Fire();
      try {
        const result = await rpc("providersList", refresh ? { refresh: true } : {}, directory);
        const providers = Array.isArray(result?.providers)
          ? result.providers
          : Array.isArray(result?.data?.providers)
            ? result.data.providers
            : [];
        state.providers = {
          ...(result && typeof result === "object" ? result : {}),
          providers,
        };
        if (!providers.length && result?.error) throw new Error(String(result.error));
        state.providersVersion++;
      } catch (error) {
        state.error = errorText(error);
      } finally {
        state.providersLoading = false;
        changed.Fire();
      }
    })();
    providersLoadPromise = run;
    try {
      await run;
    } finally {
      if (providersLoadPromise === run) providersLoadPromise = null;
    }
    if (providersReloadQueued) {
      providersReloadQueued = false;
      await loadProviders(directory, false);
    }
  }

  async function loadSettings(directory: string): Promise<void> {
    if (!serverAvailable()) return;
    try {
      state.settings = await rpc("settingsGet", {}, directory);
      normalizedCatalogKey = "";
      filteredCatalogKey = "";
      modelRowActionVersion++;
      changed.Fire();
      if (state.settings?.defaultProviderScope === "project" || state.settings?.defaultProviderScope === "global") providerScope = state.settings.defaultProviderScope;
    } catch (error) {
      state.error = errorText(error);
      changed.Fire();
    }
  }

  async function loadVerifications(directory: string): Promise<void> {
    if (serverAvailable()) void rpc("quickTestList", {}, directory).then(result => {
      for (const [ref, row] of Object.entries(result?.records || {})) {
        if (!quickSummaries.has(ref) && row) quickSummaries.set(ref, quickLabel(row as AnyRecord));
      }
      modelRowActionVersion++;
      changed.Fire();
    }).catch(() => {});
    if (!serverAvailable()) return;
    try {
      const [response, bank] = await Promise.all([
        rpc("verificationList", {}, directory),
        rpc("styleBankList", {}, directory).catch(() => ({ templates: [] })),
      ]);
      state.verifications = response?.records && typeof response.records === "object" ? response.records : {};
      state.styleBank = Array.isArray(bank?.templates) ? bank.templates : [];
      state.verificationsLoaded = true;
      state.verificationVersion++;
      changed.Fire();
    } catch (error) {
      state.verificationsLoaded = true;
      state.error = errorText(error);
      changed.Fire();
    }
  }

  async function loadAnalysis(directory: string, refresh = false): Promise<void> {
    if (!serverAvailable()) return;
    state.analysisLoading = true;
    state.error = "";
    changed.Fire();
    try {
      state.analysis = await rpc("analysis", { catalogOnly: true, ...(refresh ? { refresh: true } : {}) }, directory);
      state.analysisVersion++;
    } catch (error) {
      state.error = errorText(error);
    } finally {
      state.analysisLoading = false;
      changed.Fire();
    }
  }

  function setProviderForm(provider: Provider): void {
    providerIdEditor.SetText?.(provider.id || "");
    providerNameEditor.SetText?.(provider.name || "");
    providerUrlEditor.SetText?.(provider.baseURL || "");
    providerKeyEditor.SetText?.("");
    providerKeyLabelEditor.SetText?.("Model Studio key");
    providerMode = provider.apiMode || (provider.package?.endsWith("/responses") ? "responses" : "auto");
    if (provider.scope === "global" || provider.scope === "project") providerScope = provider.scope;
    selectedProvider = provider.id;
    changed.Fire();
  }

  function selectedModel(props: any): CatalogModel | null {
    const routed = Sessions?.Routed?.();
    const session = props?.sessionId ? Sessions?.Get?.(props.sessionId) : null;
    const routeMatches = !!routed && !!session && routed.id === props.sessionId && routed.serverId === session.serverId && routed.directory === props.directory && session.directory === props.directory;
    if (!routeMatches) return null;
    const composerModel = routeMatches && Composer?.Active?.() ? Composer.Model?.() : null;
    const providerID = composerModel?.providerId || session?.providerId || routed?.providerId;
    const id = composerModel?.modelId || session?.modelId || routed?.modelId;
    if (!providerID || !id) return null;
    const variant = composerModel ? composerModel.variant : session?.variant || routed?.variant;
    const catalogModel = findCatalogModel(providerID, id);
    return { ...(catalogModel || { providerID, id, name: id }), ...(variant ? { variant } : {}) } as CatalogModel;
  }

  async function loadModelEndpoint(model: CatalogModel, directory: string): Promise<void> {
    const ref = JSON.stringify([model.providerID, model.id]);
    if (state.endpointLoading[ref] || state.endpointByModel[ref]) return;
    state.endpointLoading[ref] = true;
    changed.Fire();
    try {
      state.endpointByModel[ref] = await rpc("endpointResolve", { providerID: model.providerID, modelID: model.id }, directory);
    } catch (error) {
      state.error = errorText(error);
    } finally {
      state.endpointLoading[ref] = false;
      changed.Fire();
    }
  }

  async function setModelEndpoint(model: CatalogModel, mode: string, directory: string): Promise<void> {
    const ref = JSON.stringify([model.providerID, model.id]);
    try {
      const result = await rpc("modelEndpointSet", { providerID: model.providerID, modelID: model.id, mode }, directory);
      if (!result?.ok) throw new Error(result?.message || "Endpoint preference could not be saved.");
      state.endpointByModel[ref] = await rpc("endpointResolve", { providerID: model.providerID, modelID: model.id }, directory);
      state.message = result.message || "Endpoint preference saved.";
    } catch (error) {
      state.error = errorText(error);
    }
    changed.Fire();
  }

  async function addProviderKey(directory: string): Promise<void> {
    const apiKey = providerKeyEditor.Text();
    if (!selectedProvider || !apiKey) {
      state.error = "Choose a provider and enter an API key first.";
      changed.Fire();
      return;
    }
    try {
      const result = await rpc("providerKeyAdd", {
        providerID: selectedProvider,
        label: providerKeyLabelEditor.Text().trim() || "Model Studio key",
        apiKey,
        activate: true,
      }, directory);
      if (!result?.ok) throw new Error(result?.message || "API key could not be saved.");
      providerKeyEditor.SetText?.("");
      state.message = result.message || "API key saved securely.";
      await Promise.all([loadCatalog(directory), loadProviders(directory)]);
    } catch (error) {
      state.error = errorText(error);
    }
    changed.Fire();
  }

  async function mutateProviderKey(method: "providerKeySelect" | "providerKeyRemove", input: AnyRecord, directory: string): Promise<void> {
    if (method === "providerKeyRemove") {
      if (!Dialog?.ConfirmAsync) return;
      const confirmed = await Dialog.ConfirmAsync({
        title: "Remove this API key?",
        body: "Requests can no longer use this key after it is removed.",
        confirmLabel: "Remove key",
        destructive: true,
      });
      if (!confirmed) return;
    }
    try {
      const result = await rpc(method, { providerID: selectedProvider, ...input }, directory);
      if (!result?.ok) throw new Error(result?.message || "API key update failed.");
      state.message = result.message || "API key update complete.";
      await Promise.all([loadCatalog(directory), loadProviders(directory)]);
    } catch (error) {
      state.error = errorText(error);
    }
    changed.Fire();
  }

  async function connectAnalysis(directory: string): Promise<void> {
    const key = analysisKeyEditor.Text();
    if (!key) {
      state.error = "Enter an Artificial Analysis API key.";
      changed.Fire();
      return;
    }
    try {
      const result = await rpc("connectAnalysis", { key }, directory);
      analysisKeyEditor.SetText?.("");
      if (!result?.connected) throw new Error(result?.status || "Artificial Analysis could not connect.");
      state.message = result.status || "Artificial Analysis connected.";
      await loadAnalysis(directory, true);
    } catch (error) {
      state.error = errorText(error);
    }
    changed.Fire();
  }

  function selectModel(model: CatalogModel, props: any, renderedRoute: string, renderedSession: string, renderedGeneration: number): void {
    const currentRoute = Sessions?.Routed?.();
    const currentSession = Sessions?.Get?.(props.sessionId);
    const panelState = Layout?.PanelState?.("catalog", props.sessionId);
    const active = props?.active !== false;
    const routeStillMatches = currentRoute && currentSession && currentRoute.serverId === currentSession.serverId && sessionIdentity(currentRoute) === renderedRoute && sessionIdentity(currentSession) === renderedSession &&
      currentRoute.id === props.sessionId && currentRoute.directory === props.directory && currentSession.directory === props.directory;
    if (!active || routeGeneration !== renderedGeneration || !routeStillMatches || (panelState !== "selected" && panelState !== "visible") || !Composer?.Active?.()) return;
    if (!catalogModels().some((entry) => entry.providerID === model.providerID && entry.id === model.id)) return;
    Composer.SetModel(model.providerID, model.id);
    selectedModelRef = `${model.providerID}/${model.id}`;
    changed.Fire();
  }

  function toggleFavorite(model: CatalogModel): void {
    const ref = modelRef(model);
    if (favoriteRefs.has(ref)) favoriteRefs.delete(ref);
    else favoriteRefs.add(ref);
    writePreference("favorites", [...favoriteRefs].slice(0, 2000));
    modelRowActionVersion++;
    changed.Fire();
  }

  function toggleCompare(model: CatalogModel): void {
    const ref = modelRef(model);
    if (comparedRefs.has(ref)) comparedRefs.delete(ref);
    else if (comparedRefs.size >= 4) {
      state.error = "Compare is limited to four models. Remove one before adding another.";
      changed.Fire();
      return;
    } else comparedRefs.add(ref);
    modelRowActionVersion++;
    changed.Fire();
  }

  function focusModel(model: CatalogModel): void {
    focusedModelRef = modelRef(model);
    recentRefs = [focusedModelRef, ...recentRefs.filter((ref) => ref !== focusedModelRef)].slice(0, 20);
    writePreference("recent", recentRefs);
    modelRowActionVersion++;
    changed.Fire();
  }

  async function quickTestModel(model: CatalogModel, directory: string): Promise<void> {
    if (quickTestRef || model.missingFromProvider) return;
    quickTestRef = modelRef(model);
    quickTestMessage = "Testing…";
    changed.Fire();
    const started = Date.now();
    const result = await rpc("generateText", { prompt: "Reply with exactly OK.", maxOutputTokens: 12, model: { providerID: model.providerID, id: model.id } }, directory).catch(() => null);
    const summary = summarizeQuickTest({ providerID: model.providerID, modelID: model.id }, result, started);
    let label = quickLabel(summary);
    try {
      const saved = await rpc("quickTestSave", summary, directory);
      if (!saved?.record) label += " (not saved)";
    } catch {
      label += " (not saved)";
    } finally {
      quickSummaries.set(quickTestRef, label);
      quickTestMessage = `Quick test ${summary.status === "error" ? "failed" : "complete"}: ${label}`;
      quickTestRef = "";
      modelRowActionVersion++;
      changed.Fire();
    }
  }

  function copyCatalogCsv(): void {
    try {
      const csv = toCSV(catalogModels() as any, { input: 1000, output: 500, tasks: 1, currency: "USD" }, DEFAULT_BENCHMARK);
      safeService(ctx, "System")?.CopyText?.(csv);
      state.message = `Copied ${fmtInt(catalogModels().length)} models as CSV.`;
    } catch (error) {
      state.error = `CSV export failed: ${errorText(error)}`;
    }
    changed.Fire();
  }

  async function saveProvider(directory: string): Promise<void> {
    const providerID = providerIdEditor.Text().trim();
    const baseURL = providerUrlEditor.Text().trim();
    if (!providerID || !baseURL) {
      state.error = "Provider ID and base URL are required.";
      changed.Fire();
      return;
    }
    state.saving = true;
    state.error = "";
    changed.Fire();
    try {
      const result = await rpc("providerSave", {
        providerID,
        baseURL,
        name: providerNameEditor.Text().trim() || undefined,
        apiKey: providerKeyEditor.Text() || undefined,
        scope: providerScope,
        overwrite: Boolean(selectedProvider && selectedProvider === providerID),
        discover: true,
        apiMode: providerMode,
      }, directory);
      if (!result?.ok) throw new Error(result?.message || "Provider could not be saved.");
      state.message = result.message || "Provider saved.";
      providerKeyEditor.SetText?.("");
      await Promise.all([loadCatalog(directory, true), loadProviders(directory, true)]);
      notify("Provider saved", result.message, "success");
    } catch (error) {
      state.error = errorText(error);
      notify("Provider save failed", state.error, "error");
    } finally {
      state.saving = false;
      changed.Fire();
    }
  }

  async function removeSelectedProvider(directory: string): Promise<void> {
    if (!selectedProvider) return;
    if (!Dialog?.ConfirmAsync) return;
    const confirmed = await Dialog.ConfirmAsync({
      title: `Remove ${selectedProvider}?`,
      body: "This removes the provider from its OpenCode config. Stored credentials remain available to other providers.",
      confirmLabel: "Remove provider",
      destructive: true,
    });
    if (!confirmed) return;
    state.saving = true;
    try {
      const result = await rpc("providerRemove", { providerID: selectedProvider }, directory);
      if (!result?.ok) throw new Error(result?.message || "Provider could not be removed.");
      state.message = result.message || "Provider removed.";
      selectedProvider = "";
      await Promise.all([loadCatalog(directory, true), loadProviders(directory, true)]);
      notify("Provider removed", result.message, "success");
    } catch (error) {
      state.error = errorText(error);
      notify("Provider removal failed", state.error, "error");
    } finally {
      state.saving = false;
      changed.Fire();
    }
  }

  async function refreshProviders(directory: string): Promise<void> {
    state.loading = true;
    state.error = "";
    changed.Fire();
    try {
      const result = await rpc("providerRefresh", { clearCache: true }, directory);
      state.message = `${result?.totalModels ?? 0} model(s) loaded from ${result?.updatedProviderIds?.length ?? 0} provider(s).`;
      await Promise.all([loadCatalog(directory, false), loadProviders(directory, false)]);
    } catch (error) {
      state.error = errorText(error);
    } finally {
      state.loading = false;
      changed.Fire();
    }
  }

  async function updateSettings(directory: string, patch: AnyRecord): Promise<void> {
    try {
      state.settings = await rpc("settingsUpdate", patch, directory);
      state.message = "Settings updated.";
      changed.Fire();
    } catch (error) {
      state.error = errorText(error);
      changed.Fire();
    }
  }

  async function verifySelected(directory: string, model: CatalogModel | null): Promise<void> {
    if (!model) {
      state.error = "Select a model before running a check.";
      changed.Fire();
      return;
    }
    state.checking = true;
    state.verificationProgress = { samplesDone: 0, samplesTotal: 0, stage: "starting" };
    state.error = "";
    changed.Fire();
    try {
      const ref = JSON.stringify([model.providerID, model.id]);
      const previous = state.verifications?.[ref] || {};
      const base = {
        ...previous,
        ref,
        providerID: model.providerID,
        modelID: model.id,
        label: previous.label ?? null,
        probability: previous.probability ?? null,
        decision: previous.decision ?? null,
        matches: previous.matches ?? [],
        mismatch: previous.mismatch ?? "unknown",
        free: typeof model.price?.input === "number" && model.price.input === 0 && model.price.output === 0,
        source: "manual",
        attempts: Number(previous.attempts || 0),
        checkedAt: Date.now(),
      };
      const checkSession = {
        key: `${Sessions?.Routed?.()?.serverId || "local"}\n${Sessions?.Routed?.()?.id || ""}`,
        directory,
        server: {
          client: {
            studioGenerateText: (input: AnyRecord) => rpc("generateText", input, directory),
            rpc: () => ({
              verificationSave: (input: AnyRecord) => rpc("verificationSave", input, directory),
            }),
          },
        },
      };
      const onProgress = (progress: AnyRecord) => {
        state.verificationProgress = { samplesDone: progress.samplesDone || 0, samplesTotal: progress.samplesTotal || 0, stage: progress.stage || "sampling" };
        changed.Fire();
      };
      const method = (METHODS as readonly string[]).includes(state.verificationMethod) ? state.verificationMethod : "both";
      let record = base;
      if (method === "both" || method === "ccfp") {
        try {
          const ccfp = await runCcfpCheck({
            session: checkSession,
            model: { providerID: model.providerID, id: model.id, name: model.name },
            ref,
            source: "manual",
            onProgress,
          });
          record = { ...record, ccfp, attempts: Number(record.attempts || 0) + 1, checkedAt: Date.now() };
          if (method === "ccfp") {
            await rpc("verificationSave", { ref, entry: record }, directory);
            state.verifications[ref] = record;
            state.verificationVersion++;
          }
        } catch (error: any) {
          if (method === "ccfp") throw error;
          state.message = `CCFingerprint was unavailable. Continuing with Dubias: ${extractFailureReason(error, error?.checkStage || "model")}`;
        }
      }
      if (method === "style") {
        const style = await runStyleCheck({
          session: checkSession,
          model: { providerID: model.providerID, id: model.id, name: model.name },
          ref,
          bank: state.styleBank || [],
          source: "manual",
          onProgress,
        });
        record = { ...record, style, attempts: Number(record.attempts || 0) + 1, checkedAt: Date.now() };
        await rpc("verificationSave", { ref, entry: record }, directory);
        state.verifications[ref] = record;
        state.verificationVersion++;
      } else if (method === "both" || method === "dubias") {
        const dubias = await runVerificationCheck({
          session: checkSession,
          model: { providerID: model.providerID, id: model.id, name: model.name },
          ref,
          free: base.free,
          source: "manual",
          prevAttempts: record.attempts,
          onProgress,
        });
        record = { ...dubias, ...(record.ccfp ? { ccfp: record.ccfp } : {}), ...(record.style ? { style: record.style } : {}) };
        await rpc("verificationSave", { ref, entry: record }, directory);
        state.verifications[ref] = record;
        state.verificationVersion++;
      }
      state.message = method === "both" ? "Dubias and CCFingerprint checks saved." : `${method.toUpperCase()} check saved.`;
      notify("Model check complete", state.message, "success");
    } catch (error: any) {
      state.error = extractFailureReason(error, error?.checkStage || "model");
      await loadVerifications(directory);
      notify("Model check failed", state.error, "error");
    } finally {
      state.checking = false;
      state.verificationProgress = null;
      changed.Fire();
    }
  }

  function renderModelRow(model: CatalogModel, props: any, renderedRoute: string, renderedSession: string, renderedGeneration: number, selectedKey: string, canSelect: boolean, directory: string): any {
    const ref = modelRef(model);
    const isSelected = selectedKey === `${model.providerID}\0${model.id}`;
    const isFavorite = favoriteRefs.has(ref);
    const isCompared = comparedRefs.has(ref);
    const verification = state.verifications?.[ref];
    const value = metrics(model as any, { input: 1000, output: 500, tasks: 1, currency: "USD" }, DEFAULT_BENCHMARK);
    return ui.row({ key: `${model.providerID}/${model.id}`, gap: 8, py: 6, align: "center", minH: 70 }, [
      ui.col({ gap: 2, grow: 1, minW: 0 }, [
        ui.text(model.name || model.id, { color: "text-strong", truncate: true }),
        ui.text(`${model.provider || model.providerID} · ${model.id}`, { color: "text-weak", mono: true, truncate: true }),
        ui.text(`Context ${displayNumber(model.limit?.context)} · Output ${displayNumber(model.limit?.output)} · In ${displayPrice(model.price?.input)} · Out ${displayPrice(model.price?.output)}${value.score != null ? ` · AI ${value.score.toFixed(1)}` : ""}`, { color: "text-weak", size: 11, truncate: true }),
      ]),
      model.price?.input === 0 && model.price?.output === 0 ? ui.badge({ text: "free", variant: "success" }) : null,
      verification?.label ? ui.badge({ text: "verified", variant: "success" }) : null,
      verification?.mismatch === "mismatch" ? ui.badge({ text: "suspect", variant: "danger" }) : null,
      model.capabilities?.reasoning ? ui.badge({ text: "reasoning", variant: "accent" }) : null,
      model.capabilities?.tools ? ui.badge({ text: "tools", variant: "subtle" }) : null,
      ui.button({ text: isFavorite ? "★" : "☆", variant: isFavorite ? "primary" : "ghost", help: isFavorite ? "Remove favorite" : "Add favorite", onPress: () => toggleFavorite(model) }),
      ui.button({ text: isCompared ? "Compared" : "Compare", variant: isCompared ? "neutral" : "ghost", disabled: !isCompared && comparedRefs.size >= 4, onPress: () => toggleCompare(model) }),
      ui.button({ text: "Details", variant: "ghost", onPress: () => focusModel(model) }),
      ui.button({ text: quickTestRef === ref ? "Testing…" : "Test", variant: "ghost", loading: quickTestRef === ref, disabled: Boolean(quickTestRef), onPress: () => void quickTestModel(model, directory) }),
      quickSummaries.has(ref) ? ui.text(quickSummaries.get(ref)!, { size: 11, color: "text-weak" }) : null,
      ui.button({ text: "Check", variant: "ghost", disabled: state.checking, onPress: () => void verifySelected(directory, model) }),
      ui.button({
        text: isSelected ? "Selected" : "Use model",
        variant: isSelected ? "neutral" : "outline",
        disabled: isSelected || !canSelect,
        onPress: () => selectModel(model, props, renderedRoute, renderedSession, renderedGeneration),
      }),
    ]);
  }

  function renderModels(view: any, props: any): any {
    const models = catalogModels();
    const query = searchEditor.Text().trim().toLowerCase();
    modelMaxInput = maxInputEditor.Text().trim();
    modelMaxOutput = maxOutputEditor.Text().trim();
    modelMinContext = minContextEditor.Text().trim();
    const filtered = filteredModels(query);
    const providerOptions = [...new Map(models.map((model) => [model.providerID, model.provider || model.providerID])).entries()]
      .sort((a, b) => cmpStr(a[1], b[1]));
    const routed = Sessions?.Routed?.();
    const session = Sessions?.Get?.(props.sessionId);
    const renderedRoute = sessionIdentity(routed);
    const renderedSession = sessionIdentity(session);
    const renderedGeneration = routeGeneration;
    const selected = selectedModel(props);
    const comparedModels = models.filter((model) => comparedRefs.has(modelRef(model)));
    const inspected = focusedModelRef === "__closed__"
      ? null
      : focusedModelRef
        ? catalogModels().find((model) => modelRef(model) === focusedModelRef) || selected
        : selected;
    const selectedKey = selected ? `${selected.providerID}\0${selected.id}` : "";
    const endpointRef = inspected ? JSON.stringify([inspected.providerID, inspected.id]) : "";
    const endpoint = endpointRef ? state.endpointByModel[endpointRef] : null;
    if (inspected && !state.endpointByModel[endpointRef] && !state.endpointLoading[endpointRef]) {
      void loadModelEndpoint(inspected, directoryFor(props));
    }
    const panelState = Layout?.PanelState?.("catalog", props.sessionId) || "";
    const composerActive = Boolean(Composer?.Active?.());
    const routeMatches = !!routed && !!session && routed.id === props.sessionId && routed.serverId === session.serverId && routed.directory === props.directory && session.directory === props.directory;
    const canSelect = props?.active !== false && routeMatches && (panelState === "selected" || panelState === "visible") && composerActive;
    const modelInfo = inspected && Models?.Get ? (() => {
      try {
        const info = Models.Get(inspected.providerID, inspected.id);
        return info && typeof info === "object" ? info : null;
      } catch {
        return null;
      }
    })() : null;
    const version = [
      state.catalogVersion, state.analysisVersion, state.verificationVersion, searchEditor.Version?.() ?? 0,
      maxInputEditor.Version?.() ?? 0, maxOutputEditor.Version?.() ?? 0, minContextEditor.Version?.() ?? 0, routeGeneration,
      filtered.length, models.length, panelState, composerActive, props?.active !== false,
      renderedRoute, renderedSession, selected?.providerID || "", selected?.id || "", (selected as any)?.variant || "", focusedModelRef,
      modelInfo?.providerName || "", modelInfo?.modelName || "", modelInfo?.contextLimit ?? "", modelInfo?.outputLimit ?? "", modelInfo?.paid ?? "",
      state.loading, state.analysisLoading, state.error, state.message, quickTestMessage, endpointRef, endpoint ? JSON.stringify(endpoint) : "", Boolean(state.endpointLoading[endpointRef]),
      modelProviderFilter, modelCapabilityFilter, modelSort, modelQuickView, modelMaxInput, modelMaxOutput, modelMinContext, modelRowActionVersion,
    ].join(":");
    const metadataValue = (key: string, value: unknown): any => value === undefined || value === null || value === ""
      ? null
      : ui.row({ key, gap: 8 }, [ui.text(`${key}:`, { color: "text-weak" }), ui.text(String(value), { color: "text-strong" })]);
    return view.Memo("models-view", version, () => ui.col({ w: "full", h: "full", minH: 0, grow: 1, gap: 8 }, [
      ui.row({ gap: 8, align: "center" }, [
        ui.text("Model catalog", { size: 15, weight: "semibold", color: "text-strong" }),
        ui.badge({ text: `${fmtInt(filtered.length)} / ${fmtInt(models.length)} models`, variant: "subtle" }),
        ui.spacer({ grow: 1 }),
        ui.button({ text: "Copy CSV", variant: "ghost", onPress: copyCatalogCsv }),
        ui.button({ text: state.analysis?.models?.length ? "Intelligence loaded" : "Load intelligence", variant: state.analysis?.models?.length ? "neutral" : "ghost", loading: state.analysisLoading, onPress: () => void loadAnalysis(directoryFor(props), true) }),
        ui.button({ text: "Refresh", icon: "refresh", variant: "outline", loading: state.loading, onPress: () => { void loadCatalog(directoryFor(props), true); if (state.analysis?.models?.length) void loadAnalysis(directoryFor(props), true); } }),
      ]),
      ui.text(selected ? `Routed model: ${selected.providerID}/${selected.id}${(selected as any).variant ? ` (${(selected as any).variant})` : ""}` : "No active session", { color: "text-weak" }),
      ui.field({ editor: searchEditor, placeholder: "Search models and providers", icon: "magnifying-glass", clearable: true }),
      ui.row({ gap: 5, align: "center", wrap: true }, [
        ...(["all", "favorites", "free", "verified", "suspect", "compared", "recent"] as const).map((viewName) => ui.button({
          text: viewName === "all" ? "All" : viewName[0].toUpperCase() + viewName.slice(1),
          variant: modelQuickView === viewName ? "primary" : "ghost",
          onPress: () => { modelQuickView = viewName; filteredCatalogKey = ""; changed.Fire(); },
        })),
      ]),
      ui.row({ gap: 8, align: "center", wrap: true }, [
        ui.select({
          value: modelProviderFilter,
          options: [{ value: "", label: `All providers (${providerOptions.length})` }, ...providerOptions.map(([value, label]) => ({ value, label }))],
          onChange: (event: any) => { modelProviderFilter = event.value || ""; filteredCatalogKey = ""; changed.Fire(); },
        }),
        ui.select({
          value: modelCapabilityFilter,
          options: [
            { value: "all", label: "All capabilities" },
            { value: "reasoning", label: "Reasoning" },
            { value: "tools", label: "Tools" },
            { value: "image", label: "Vision" },
            { value: "open", label: "Open weights" },
          ],
          onChange: (event: any) => { modelCapabilityFilter = event.value || "all"; filteredCatalogKey = ""; changed.Fire(); },
        }),
        ui.select({
          value: modelSort,
          options: [
            { value: "name", label: "Sort by name" },
            { value: "context", label: "Sort by context" },
            { value: "input", label: "Sort by input price" },
            { value: "output", label: "Sort by output price" },
            { value: "score", label: "Sort by intelligence" },
            { value: "speed", label: "Sort by speed" },
          ],
          onChange: (event: any) => { modelSort = event.value || "name"; filteredCatalogKey = ""; changed.Fire(); },
        }),
      ]),
      ui.row({ gap: 8, align: "center", wrap: true }, [
        ui.field({ editor: maxInputEditor, placeholder: "Max input $/1M" }),
        ui.field({ editor: maxOutputEditor, placeholder: "Max output $/1M" }),
        ui.field({ editor: minContextEditor, placeholder: "Min context" }),
        ui.text(quickTestMessage, { color: /failed/i.test(quickTestMessage) ? "status-danger" : "text-weak", size: 11, truncate: true }),
      ]),
      inspected ? ui.col({ gap: 4, role: "group", label: "Model metadata", fill: "surface-1", pad: 8, minH: 0 }, [
        ui.row({ gap: 8, align: "center" }, [
          ui.text("Model details", { role: "heading", size: 13, weight: "semibold", color: "text-strong" }),
          ui.spacer({ grow: 1 }),
          ui.button({ text: "Close details", variant: "ghost", onPress: () => { focusedModelRef = "__closed__"; changed.Fire(); } }),
        ]),
        ui.text(`Catalog identity: ${inspected.providerID}/${inspected.id}`, { color: "text-weak", mono: true }),
        metadataValue("Provider", modelInfo?.providerName),
        metadataValue("Model", modelInfo?.modelName),
        metadataValue("Context limit", modelInfo?.contextLimit),
        metadataValue("Output limit", modelInfo?.outputLimit),
        metadataValue("Billing", typeof modelInfo?.paid === "boolean" ? (modelInfo.paid ? "Paid" : "Free") : undefined),
        inspected.analysis ? metadataValue("Intelligence", inspected.analysis.evaluations?.[DEFAULT_BENCHMARK]) : null,
        inspected.analysis ? metadataValue("Speed", inspected.analysis.speed != null ? `${inspected.analysis.speed} tokens/s` : undefined) : null,
        !modelInfo ? ui.text("No model metadata available.", { color: "text-weak" }) : null,
        ui.row({ gap: 8, align: "center" }, [
          ui.text("Inference endpoint", { color: "text-strong" }),
          ui.spacer({ grow: 1 }),
          endpoint ? ui.badge({ text: endpoint.effective || "unresolved", variant: "subtle" }) : null,
          ui.button({ text: state.endpointLoading[endpointRef] ? "Loading…" : "Inspect", variant: "outline", loading: Boolean(state.endpointLoading[endpointRef]), onPress: () => void loadModelEndpoint(inspected, directoryFor(props)) }),
        ]),
        endpoint ? ui.row({ gap: 8, align: "center" }, [
          ui.select({
            value: endpoint.mode || "auto",
            disabled: !endpoint.editable && !endpoint.supportsCli && endpoint.mode !== "codex-cli" && endpoint.mode !== "codex-acp" && endpoint.mode !== "claude-cli",
            options: [
              { value: "auto", label: "Automatic (metadata)" },
              ...(endpoint.editable ? [
                { value: "provider-default", label: "Provider default" },
                { value: "responses", label: "Responses API" },
                { value: "chat-completions", label: "Chat Completions" },
              ] : []),
              ...(endpoint.supportsCodexCli ? [
                { value: "codex-cli", label: "Codex CLI (direct Responses, images)" },
                { value: "codex-acp", label: "Codex ACP (direct Responses, images + tools)" },
              ] : []),
              ...(endpoint.supportsCli ? [
                { value: "claude-cli", label: "Claude Code CLI (host, text only)" },
              ] : []),
            ],
             onChange: (event: any) => { if (inspected && event.value) void setModelEndpoint(inspected, event.value, directoryFor(props)); },
          }),
          ui.text(`${endpoint.source || "provider"}${endpoint.detected ? ` · detected ${endpoint.detected}` : ""}`, { color: "text-weak", size: 11 }),
        ]) : null,
      ]) : null,
      comparedModels.length ? ui.frame({ direction: "col", gap: 4, pad: 8, fill: "surface-1", border: "border-weak", borderWidth: 1, minH: 0 }, [
        ui.row({ gap: 8, align: "center" }, [
          ui.text(`Compare (${comparedModels.length}/4)`, { weight: "semibold", color: "text-strong" }),
          ui.spacer({ grow: 1 }),
          ui.button({ text: "Clear compare", variant: "ghost", onPress: () => { comparedRefs.clear(); modelRowActionVersion++; changed.Fire(); } }),
        ]),
        ...comparedModels.map((model) => ui.row({ key: `compare:${modelRef(model)}`, gap: 8, align: "center" }, [
          ui.text(`${model.name || model.id} · ${model.providerID}`, { color: "text-weak", truncate: true }),
          ui.spacer({ grow: 1 }),
          ui.text(`In ${displayPrice(model.price?.input)} · Out ${displayPrice(model.price?.output)} · Context ${displayNumber(model.limit?.context)}`, { color: "text-weak", size: 11, truncate: true }),
          ui.button({ text: "Remove", variant: "ghost", onPress: () => toggleCompare(model) }),
        ])),
      ]) : null,
      state.error ? ui.text(state.error, { color: "status-danger", wrap: true }) : null,
      state.message ? ui.text(state.message, { color: "status-success", wrap: true }) : null,
      filtered.length && nativeRuntime
        ? ui.virtualList({ count: filtered.length, estimatedRowHeight: 82, grow: 1, minH: 0, version, scrollY: true, gap: 2, rowKey: (index: number) => `${filtered[index].providerID}\0${filtered[index].id}`, renderRow: (index: number) => renderModelRow(filtered[index], props, renderedRoute, renderedSession, renderedGeneration, selectedKey, canSelect, directoryFor(props)) })
        : filtered.length
          ? ui.col({ gap: 2, grow: 1, minH: 0, scrollY: true }, filtered.slice(0, 200).map((model) => renderModelRow(model, props, renderedRoute, renderedSession, renderedGeneration, selectedKey, canSelect, directoryFor(props))))
        : ui.col({ grow: 1, minH: 0, align: "center", justify: "center" }, [ui.text(models.length ? "No models match your search (or filters)." : "No models are available from the active server.", { color: "text-weak" }), modelQuickView !== "all" ? ui.button({ text: "Show all models", variant: "ghost", onPress: () => { modelQuickView = "all"; changed.Fire(); } }) : null]),
    ]));
  }

  function renderProviderRow(provider: Provider, directory: string): any {
    const isSelected = provider.id === selectedProvider;
    return ui.row({ key: provider.id, gap: 8, py: 6, align: "center" }, [
      ui.col({ grow: 1, gap: 2, minW: 0 }, [
        ui.text(provider.name || provider.id, { color: "text-strong", truncate: true }),
        ui.text(`${provider.id} · ${provider.baseURL || "no endpoint"}`, { color: "text-weak", mono: true, truncate: true }),
        ui.text(`${provider.modelCount ?? 0} models · ${provider.discoveryMode || "unknown"} discovery · ${provider.authSource || "no credentials"}`, { color: "text-weak", size: 11, truncate: true }),
      ]),
      provider.status ? ui.badge({ text: provider.status, variant: /error|fail|offline/i.test(provider.status) ? "danger" : "success" }) : null,
      ui.button({ text: isSelected ? "Editing" : "Edit", variant: isSelected ? "neutral" : "outline", onPress: () => setProviderForm(provider) }),
      ui.button({ text: "Test", variant: "ghost", onPress: () => void (async () => {
        try {
          const result = await rpc("providerTest", { providerID: provider.id, baseURL: provider.baseURL || "" }, directory);
          state.message = result?.message || "Provider test complete.";
        } catch (error) { state.error = errorText(error); }
        changed.Fire();
      })() }),
    ]);
  }

  function renderProviders(view: any, props: any): any {
    const directory = directoryFor(props);
    const providers: Provider[] = Array.isArray(state.providers?.providers) ? state.providers.providers : [];
    const selectedInfo = providers.find((provider) => provider.id === selectedProvider);
    const query = providerSearchEditor.Text().trim().toLowerCase();
    const visible = query
      ? providers.filter((provider) => `${provider.name || ""} ${provider.id} ${provider.baseURL || ""} ${provider.package || ""} ${provider.status || ""} ${provider.scope || ""}`.toLowerCase().includes(query))
      : providers;
    const version = [
      state.providersVersion, state.catalogVersion, state.loading, state.providersLoading, state.saving,
      state.error, state.message, selectedProvider, providerScope, providerMode, providerSearchEditor.Version?.() ?? 0,
      visible.length, providers.length,
    ].join(":");
    return view.Memo("providers-view", version, () => ui.col({ w: "full", h: "full", gap: 10, scrollY: true }, [
      ui.row({ gap: 8, align: "center" }, [
        ui.text("Providers", { size: 15, weight: "semibold", color: "text-strong" }),
        ui.badge({ text: state.providersLoading ? "Loading…" : query ? `${fmtInt(visible.length)} of ${fmtInt(providers.length)} providers` : `${providers.length} configured`, variant: state.providersLoading ? "accent" : "subtle" }),
        ui.spacer({ grow: 1 }),
        ui.button({ text: "Reload list", icon: "refresh", variant: "ghost", loading: state.providersLoading, onPress: () => void loadProviders(directory, true) }),
        ui.button({ text: "Refresh all", icon: "refresh", variant: "outline", loading: state.loading, onPress: () => void refreshProviders(directory) }),
      ]),
      ui.text("Credentials are handled by the OpenCode server and are never shown in this panel.", { color: "text-weak", wrap: true }),
      ui.field({ editor: providerSearchEditor, placeholder: "Search providers and endpoints", icon: "magnifying-glass", clearable: true }),
      ui.frame({ direction: "col", gap: 8, pad: 10, fill: "surface-1", border: "border-weak", borderWidth: 1 }, [
        ui.text(selectedProvider ? `Edit provider: ${selectedProvider}` : "Add provider", { weight: "semibold", color: "text-strong" }),
        ui.row({ gap: 8 }, [
          ui.field({ editor: providerIdEditor, placeholder: "Provider ID" }),
          ui.field({ editor: providerNameEditor, placeholder: "Display name" }),
        ]),
        ui.field({ editor: providerUrlEditor, placeholder: "https://gateway.example/v1" }),
        ui.field({ editor: providerKeyEditor, placeholder: "API key (optional; stored securely)", secure: true }),
        selectedProvider ? ui.row({ gap: 8 }, [
          ui.field({ editor: providerKeyLabelEditor, placeholder: "Key label" }),
          ui.button({ text: "Add key", variant: "outline", disabled: state.saving, onPress: () => void addProviderKey(directory) }),
        ]) : null,
        ui.row({ gap: 8, align: "center" }, [
          ui.select({ value: providerScope, options: [{ value: "global", label: "Global config" }, { value: "project", label: "Project config" }], onChange: (event: any) => { providerScope = event.value || "global"; changed.Fire(); } }),
          ui.select({ value: providerMode, options: [{ value: "auto", label: "Automatic endpoint" }, { value: "responses", label: "Responses API" }, { value: "chat-completions", label: "Chat Completions" }], onChange: (event: any) => { providerMode = event.value || "auto"; changed.Fire(); } }),
          ui.spacer({ grow: 1 }),
          ui.button({ text: "Save and discover", icon: "check", variant: "primary", loading: state.saving, onPress: () => void saveProvider(directory) }),
          selectedProvider ? ui.button({ text: "Remove", icon: "trash", variant: "danger", disabled: state.saving, onPress: () => void removeSelectedProvider(directory) }) : null,
        ]),
      ]),
      selectedInfo?.apiKeys?.length ? ui.frame({ direction: "col", gap: 6, pad: 10, fill: "surface-1", border: "border-weak", borderWidth: 1 }, [
        ui.text("Managed API keys", { weight: "semibold", color: "text-strong" }),
        ...selectedInfo.apiKeys.map((key) => ui.row({ key: key.id, gap: 8, align: "center" }, [
          ui.text(key.label, { color: "text-strong" }),
          ui.text(key.maskedKey, { color: "text-weak", mono: true }),
          key.active ? ui.badge({ text: "active", variant: "success" }) : null,
          ui.spacer({ grow: 1 }),
          !key.active ? ui.button({ text: "Activate", variant: "outline", onPress: () => void mutateProviderKey("providerKeySelect", { keyId: key.id }, directory) }) : null,
          ui.button({ text: "Remove", variant: "ghost", onPress: () => void mutateProviderKey("providerKeyRemove", { keyId: key.id }, directory) }),
        ])),
        ui.row({ gap: 8, align: "center" }, [
          ui.text("Rotation", { color: "text-weak" }),
          ui.select({
            value: selectedInfo.keyRotation || "manual",
            options: [
              { value: "manual", label: "Manual" },
              { value: "failover", label: "Failover" },
              { value: "round-robin", label: "Round robin" },
            ],
            onChange: (event: any) => void rpc("providerKeyPolicySet", { providerID: selectedProvider, rotation: event.value }, directory).then(() => Promise.all([loadCatalog(directory), loadProviders(directory)])).catch((error) => { state.error = errorText(error); changed.Fire(); }),
          }),
          ui.button({ text: "Test all", variant: "outline", onPress: () => void rpc("providerKeysTestAll", { providerID: selectedProvider }, directory).then((result) => { state.message = result.message || "Key tests complete."; return Promise.all([loadCatalog(directory), loadProviders(directory)]); }).catch((error) => { state.error = errorText(error); changed.Fire(); }) }),
        ]),
      ]) : null,
      state.error ? ui.text(state.error, { color: "status-danger", wrap: true }) : null,
      state.message ? ui.text(state.message, { color: "status-success", wrap: true }) : null,
      visible.length && nativeRuntime
        ? ui.virtualList({ count: visible.length, estimatedRowHeight: 74, version, scrollY: false, gap: 2, rowKey: (index: number) => visible[index].id, renderRow: (index: number) => renderProviderRow(visible[index], directory) })
        : visible.length
          ? ui.col({ gap: 2 }, visible.slice(0, 200).map((provider) => renderProviderRow(provider, directory)))
          : ui.text(state.providersLoading ? "Loading providers…" : providers.length ? "No providers match your search." : "No managed providers were returned by the server.", { color: "text-weak" }),
    ]));
  }

  function renderVerification(view: any, props: any): any {
    const directory = directoryFor(props);
    const model = selectedModel(props);
    const records = Object.values(state.verifications || {}) as AnyRecord[];
    const version = [
      state.verificationVersion, state.catalogVersion, state.verificationMethod, state.checking,
      state.verificationProgress?.stage || "", state.verificationProgress?.samplesDone || 0, state.verificationProgress?.samplesTotal || 0,
      records.length, model?.providerID || "", model?.id || "", state.styleBank?.length || 0,
    ].join(":");
    return view.Memo("verification-view", version, () => ui.col({ w: "full", h: "full", gap: 10, scrollY: true }, [
      ui.text("Manual model verification", { size: 15, weight: "semibold", color: "text-strong" }),
      ui.text("Run Dubias, CCFingerprint, or style checks against the selected model. Results are stored in server-backed history.", { color: "text-weak", wrap: true }),
      ui.frame({ direction: "col", gap: 8, pad: 10, fill: "surface-1", border: "border-weak", borderWidth: 1 }, [
        ui.text(model ? `Active model: ${model.providerID}/${model.id}` : "No active model selected", { color: model ? "text-strong" : "status-warning" }),
        ui.select({
          value: METHODS.includes(state.verificationMethod) ? state.verificationMethod : "both",
          options: [
            { value: "both", label: "Dubias + CCFingerprint" },
            { value: "dubias", label: "Dubias" },
            { value: "ccfp", label: "CCFingerprint" },
            { value: "style", label: "Experimental style check" },
          ],
          onChange: (event: any) => { if (METHODS.includes(event.value)) state.verificationMethod = event.value; changed.Fire(); },
        }),
        state.verificationMethod === "style" ? ui.badge({ text: `${state.styleBank?.length || 0} style references`, variant: "subtle" }) : null,
        ui.row({ gap: 8 }, [
          ui.button({ text: state.checking ? `Checking ${state.verificationProgress?.samplesDone || 0}/${state.verificationProgress?.samplesTotal || "…"}` : "Run check", icon: "flask", variant: "primary", loading: state.checking, disabled: !model, onPress: () => void verifySelected(directory, model) }),
          ui.button({ text: "Reload history", variant: "outline", onPress: () => void loadVerifications(directory) }),
        ]),
      ]),
      records.length && nativeRuntime ? ui.virtualList({
        count: records.length,
        estimatedRowHeight: 80,
        version,
        scrollY: true,
        gap: 6,
        rowKey: (index: number) => records[index].ref || `${records[index].providerID}/${records[index].modelID}`,
        renderRow: (index: number) => {
          const record = records[index];
          return ui.frame({ direction: "col", gap: 3, pad: 8, fill: "surface-1", border: "border-weak", borderWidth: 1 }, [
            ui.row({ gap: 8 }, [ui.text(`${record.providerID}/${record.modelID}`, { color: "text-strong", mono: true }), ui.spacer({ grow: 1 }), ui.badge({ text: record.decision || "unknown", variant: record.mismatch === "mismatch" ? "danger" : "subtle" })]),
            ui.text(fmtDate(record.checkedAt || Date.now()), { color: "text-weak", size: 11 }),
            record.ccfp ? ui.text(`CCFingerprint: ${record.ccfp.decision} · ${record.ccfp.probesAnswered}/${record.ccfp.probesTotal} probes`, { color: "text-weak", wrap: true }) : null,
            record.style ? ui.text(`Style: ${record.style.decision} · ${record.style.probesAnswered}/${record.style.probesTotal} probes`, { color: "text-weak", wrap: true }) : null,
            record.errorMessage ? ui.text(record.errorMessage, { color: "text-weak", wrap: true, selectable: true }) : null,
          ]);
        },
      }) : records.length ? ui.col({ gap: 6 }, records.slice(0, 100).map((record) => ui.frame({ direction: "col", gap: 3, pad: 8, fill: "surface-1", border: "border-weak", borderWidth: 1 }, [
        ui.row({ gap: 8 }, [ui.text(`${record.providerID}/${record.modelID}`, { color: "text-strong", mono: true }), ui.spacer({ grow: 1 }), ui.badge({ text: record.decision || "unknown", variant: record.mismatch === "mismatch" ? "danger" : "subtle" })]),
        ui.text(fmtDate(record.checkedAt || Date.now()), { color: "text-weak", size: 11 }),
        record.errorMessage ? ui.text(record.errorMessage, { color: "text-weak", wrap: true, selectable: true }) : null,
      ]))) : ui.text("No verification records yet.", { color: "text-weak" }),
    ]));
  }

  function renderBenchmarkRow(record: AnyRecord): any {
    const metrics = Object.entries(record.evaluations || {}).filter(([, value]) => typeof value === "number").slice(0, 4)
      .map(([key, value]) => `${key}: ${fmtInt(Number(value))}`).join(" · ");
    return ui.frame({ direction: "col", gap: 3, pad: 8, fill: "surface-1", border: "border-weak", borderWidth: 1 }, [
      ui.row({ gap: 8, align: "center" }, [ui.text(record.name || record.slug || record.id || "Model", { color: "text-strong", truncate: true }), ui.spacer({ grow: 1 }), record.openWeights ? ui.badge({ text: "open weights", variant: "subtle" }) : null]),
      ui.text([record.creator, record.releaseDate, record.reasoning ? "reasoning" : null].filter(Boolean).join(" · "), { color: "text-weak", size: 11 }),
      ui.text(metrics || "No benchmark scores", { color: "text-weak", wrap: true }),
      ui.text(`Speed ${displayNumber(record.speed)} tokens/s · Latency ${displayNumber(record.latency)}s · Context ${displayNumber(record.context)} · Cost/task ${displayPrice(record.costPerTask)}`, { color: "text-weak", size: 11, wrap: true }),
    ]);
  }

  function renderBenchmarks(view: any, props: any): any {
    const directory = directoryFor(props);
    const records: AnyRecord[] = Array.isArray(state.analysis?.models) ? state.analysis.models : [];
    const version = [state.analysisVersion, records.length, state.analysis?.updatedAt || "", state.analysis?.status || "", Boolean(state.analysisLoading)].join(":");
    return view.Memo("benchmarks-view", version, () => ui.col({ w: "full", h: "full", gap: 10 }, [
      ui.row({ gap: 8, align: "center" }, [
        ui.text("Artificial Analysis benchmarks", { size: 15, weight: "semibold", color: "text-strong" }),
        ui.badge({ text: state.analysis?.status || "Not connected", variant: state.analysis?.status === "Loaded" ? "success" : "subtle" }),
        ui.spacer({ grow: 1 }),
        ui.button({ text: "Refresh", icon: "refresh", variant: "outline", loading: Boolean(state.analysisLoading), onPress: () => void loadAnalysis(directory, true) }),
      ]),
      state.analysis?.status && state.analysis.status !== "Loaded" ? ui.text(state.analysis.status, { color: "text-weak", wrap: true }) : null,
      records.length && nativeRuntime ? ui.virtualList({ count: records.length, estimatedRowHeight: 90, version, scrollY: true, gap: 6, rowKey: (index: number) => records[index].id || records[index].slug || String(index), renderRow: (index: number) => renderBenchmarkRow(records[index]) }) :
        records.length ? ui.col({ gap: 6, scrollY: true }, records.slice(0, 100).map(renderBenchmarkRow)) : ui.text("Connect Artificial Analysis in Settings to load benchmark records.", { color: "text-weak", wrap: true }),
    ]));
  }

  function renderSettings(view: any, props: any): any {
    const directory = directoryFor(props);
    const settings = state.settings || {};
    return view.Memo("settings-view", JSON.stringify(settings), () => ui.col({ w: "full", h: "full", gap: 10, scrollY: true }, [
      ui.text("Studio settings", { size: 15, weight: "semibold", color: "text-strong" }),
      ui.text("These preferences are stored by the Model Studio server for this OpenCode location.", { color: "text-weak", wrap: true }),
      ui.frame({ direction: "col", gap: 8, pad: 10, fill: "surface-1", border: "border-weak", borderWidth: 1 }, [
        ui.row({ gap: 8, align: "center" }, [
          ui.text("Universal reasoning efforts", { color: "text-strong" }),
          ui.spacer({ grow: 1 }),
          ui.badge({ text: settings.universalReasoningEfforts === false ? "off" : "on", variant: settings.universalReasoningEfforts === false ? "subtle" : "success" }),
          ui.button({ text: settings.universalReasoningEfforts === false ? "Enable" : "Disable", variant: "outline", onPress: () => void updateSettings(directory, { universalReasoningEfforts: settings.universalReasoningEfforts === false }) }),
        ]),
        ui.row({ gap: 8, align: "center" }, [ui.text("Default provider scope", { color: "text-strong" }), ui.spacer({ grow: 1 }), ui.select({ value: settings.defaultProviderScope || "global", options: [{ value: "global", label: "Global" }, { value: "project", label: "Project" }], onChange: (event: any) => void updateSettings(directory, { defaultProviderScope: event.value || "global" }) })]),
        ui.row({ gap: 8, align: "center" }, [ui.text("Catalog labels", { color: "text-strong" }), ui.spacer({ grow: 1 }), ui.select({ value: settings.displayStyle || "slug", options: [{ value: "slug", label: "Model IDs" }, { value: "name", label: "Display names" }], onChange: (event: any) => void updateSettings(directory, { displayStyle: event.value || "slug" }) })]),
      ]),
      ui.frame({ direction: "col", gap: 8, pad: 10, fill: "surface-1", border: "border-weak", borderWidth: 1 }, [
        ui.text("Artificial Analysis", { weight: "semibold", color: "text-strong" }),
        ui.text("The key is stored by the server and kept separate from provider credentials.", { color: "text-weak", wrap: true }),
        ui.field({ editor: analysisKeyEditor, placeholder: "Artificial Analysis API key", secure: true }),
        ui.row({ gap: 8 }, [
          ui.button({ text: "Connect", variant: "primary", onPress: () => void connectAnalysis(directory) }),
          ui.button({ text: "Reload benchmarks", variant: "outline", onPress: () => void loadAnalysis(directory, true) }),
        ]),
      ]),
    ]));
  }

  function scheduleServerRefresh(event?: any): void {
    const type = String(event?.type || "").toLowerCase();
    const directory = directoryFor();
    if (!directory || !serverAvailable()) return;
    if (embedID) postEmbed(embedID, { type: "studio-event", event });
    if (type.includes("verificationupdated")) {
      void loadVerifications(directory);
      return;
    }
    if (type.includes("modelendpointupdated")) {
      const data = event?.data || {};
      if (data.providerID && data.modelID) {
        delete state.endpointByModel[JSON.stringify([data.providerID, data.modelID])];
      } else {
        state.endpointByModel = {};
      }
      changed.Fire();
      return;
    }
    if (type.includes("settingsupdated")) {
      void loadSettings(directory);
      return;
    }
    if (type.includes("providersupdated")) {
      if (state.providers || activeTab === "providers") scheduleProvidersRefresh(directory, 200);
      return;
    }
    if (type.includes("catalogupdated")) {
      scheduleCatalogRefresh(directory, 250);
    }
  }

  if (Sessions?.RoutedChanged?.Connect) Sessions.RoutedChanged.Connect(() => {
    routeGeneration++;
    state.endpointByModel = {};
    state.endpointLoading = {};
    state.providers = null;
    state.providersVersion++;
    selectedModelRef = "";
    changed.Fire();
    const directory = directoryFor();
    if (directory && directory !== state.loadedDirectory) void loadCatalog(directory);
  });
  if (Models?.Changed?.Connect) Models.Changed.Connect(() => {
    hostCatalogVersion++;
    // Only update the host fallback immediately; the RPC catalog is refreshed
    // after the event burst settles so host events cannot stall the window.
    if (!state.catalog) changed.Fire();
    scheduleCatalogRefresh(directoryFor(), 1_500);
  });
  if (Server?.OnEvent) {
    Server.OnEvent("local-model-info", {}).Connect((event: any) => scheduleServerRefresh(event));
  }

  ctx.AddCommand({
    id: "open",
    title: "Open Model Studio",
    description: "Explore models, providers, endpoints, and verification history",
    keywords: "model provider catalog verify",
    bind: "mod+shift+m",
    requiresSession: true,
    run: () => Layout?.OpenPanel?.("catalog"),
  });
  ctx.AddCommand({
    id: "web-tasks",
    title: "Open Web Tasks",
    description: "Prepare reviewed prompts and inspect shared web-task replies",
    keywords: "web tasks Gemini Muse prompt handoff",
    requiresSession: true,
    run: () => { if (embedID) postEmbed(embedID, { type: "studio-host-command", command: "set-tab", tab: "web tasks" }); else Layout?.OpenPanel?.("catalog"); },
  });

  ctx.AddPanel({
    id: "catalog",
    title: "Model Studio",
    description: "Models, providers, endpoint controls and verification",
    icon: "server",
    order: 40,
    wide: true,
    mobile: { title: "Model Studio", order: 40, kind: "tab", icon: "server" },
    render: (view: any, props: any) => {
      const directory = directoryFor(props);
      if (USE_EMBED && Embeds?.Available?.()) {
        ensureEmbed(directory, String(props?.sessionId || Sessions?.Routed?.()?.id || ""));
        const embedError = embedFailure();
        if (embedID && embedDirectory === directory && !embedError) return ui.embed({ embed: embedID, radius: 8 });
        return ui.col({ w: "full", h: "full", gap: 8, pad: 16, fill: "bg-base", align: "center", justify: "center" }, [
          ui.icon("models", { size: 20, spin: embedCreating }),
          ui.text(embedCreating ? "Loading Model Studio…" : embedError ? "Model Studio could not load." : "Embedded Model Studio is unavailable on this host.", { color: "text-weak" }),
          embedError ? ui.text(embedError, { color: "status-danger", wrap: true }) : state.error ? ui.text(state.error, { color: "status-danger", wrap: true }) : null,
          embedError ? ui.button({ text: "Retry", variant: "outline", onPress: retryEmbed }) : null,
        ]);
      }
      if (!state.catalog && !state.loading) void loadCatalog(directory);
      else if (state.catalog && directory && state.loadedDirectory && directory !== state.loadedDirectory && !state.loading) void loadCatalog(directory);
      if (!state.settings && !state.loading) void loadSettings(directory);
      if (!state.verificationsLoaded) void loadVerifications(directory);
      if (activeTab === "providers" && !state.providers && !state.providersLoading) void loadProviders(directory);
      if (activeTab === "benchmarks" && !state.analysis && !state.analysisLoading) void loadAnalysis(directory);
      const tabs = [
        { id: "models", label: "Models" },
        { id: "providers", label: "Providers" },
        { id: "benchmarks", label: "Benchmarks" },
        { id: "verification", label: "Verification" },
        { id: "settings", label: "Settings" },
      ];
      const body = activeTab === "providers" ? renderProviders(view, props) : activeTab === "benchmarks" ? renderBenchmarks(view, props) : activeTab === "verification" ? renderVerification(view, props) : activeTab === "settings" ? renderSettings(view, props) : renderModels(view, props);
      return ui.col({ w: "full", h: "full", minH: 0, grow: 1, gap: 12, pad: 16, fill: "bg-base" }, [
        ui.row({ gap: 8, align: "center" }, [ui.text("Model Studio", { size: 17, weight: "semibold", color: "text-strong" }), ui.spacer({ grow: 1 }), ui.text(directory || "No workspace", { color: "text-weak", mono: true, truncate: true })]),
        ui.tabs({ value: activeTab, items: tabs, variant: "underline", onChange: (event: any) => { activeTab = event.value || "models"; changed.Fire(); } }),
        body,
      ]);
    },
  });

  ctx.AddComposerPill({
    id: "model-status",
    order: 40,
    show: ({ sessionId }: any) => {
      const session = Sessions?.Get?.(sessionId);
      if (!session?.modelId) return null;
      return { label: session.modelId, title: "Open Model Studio", rows: [{ id: "open", label: "Browse models and providers", run: () => Layout?.OpenPanel?.("catalog") }] };
    },
  });
});
