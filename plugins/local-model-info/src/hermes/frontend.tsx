import { Show, createEffect, createRoot, createSignal, onCleanup, onMount, untrack } from "solid-js";
import { Portal, render } from "solid-js/web";
import type { Context, MountedSession } from "@opencode/plugin/gui";
import { host, pluginSettingsHref, writeClipboardText, type PluginContext } from "@hermes/plugin-sdk";
import { CheckModelPopover } from "../gui/components/CheckModelPopover.js";
import { QuickSwitcher } from "../gui/components/QuickSwitcher.js";
import { SettingsPageView } from "../gui/components/SettingsPage.js";
import { SidePanel } from "../gui/components/SidePanel.js";
import { StudioDialog, type StudioTabId } from "../gui/components/StudioDialog.js";
import { StudioRpc } from "../shared/rpc.js";
import { shortFailureReason } from "../gui/services/detector.js";
import { getStudioStore, type StudioClientState } from "../gui/services/studioStore.js";
import { createHermesHost, type HermesStudioTarget } from "./host.js";
import { hermesWidgets } from "./widgets.js";
import studioCss from "../gui/styles/studio.css?inline";

type ConfirmRequest = { title: string; description: string; confirm?: string; settle: (accepted: boolean) => void };
type OwnerStoreEntry = {
  readonly ownerKey: string;
  readonly state: StudioClientState;
  bind(target: HermesStudioTarget): void;
  dispose(): void;
};

export function createHermesStudio(plugin: PluginContext) {
  return createRoot(disposeRoot => {
    const bridge = createHermesHost(plugin);
    const [dialog, setDialog] = createSignal<{ readonly ownerKey: string; readonly tab: StudioTabId }>();
    const [quickSwitcher, setQuickSwitcher] = createSignal<{ readonly ownerKey: string }>();
    const [confirmation, setConfirmation] = createSignal<ConfirmRequest>();
    // Key stores by (connectionId, profile, targetProfile, workspace) so switching chats
    // on the same Hermes profile never disposes catalog/AA/verification state or refetches.
    const stores = new Map<string, OwnerStoreEntry>();
    const mounts = new Set<() => void>();
    const subscribers = new Set<() => void>();
    let disposed = false;
    let dock: (() => void) | undefined;
    let renderDock: (() => any) | undefined;

    function ensureStore(target: HermesStudioTarget): OwnerStoreEntry {
      const existing = stores.get(target.ownerKey);
      if (existing) return existing;

      const ownerKey = target.ownerKey;
      const listeners = new Map<string, Set<(data: unknown) => void>>();
      const targetUnsubs: Array<() => void> = [];
      const forwardEvent = (name: string, data: unknown) => {
        for (const fn of listeners.get(name) ?? []) fn(data);
      };
      const on = (name: string, fn: (data: unknown) => void) => {
        const set = listeners.get(name) ?? new Set();
        set.add(fn);
        listeners.set(name, set);
        return () => set.delete(fn);
      };
      let boundTarget: HermesStudioTarget = target;
      const liveTarget = () => {
        const current = bridge.current();
        if (!current || current.ownerKey !== ownerKey) {
          throw new Error("The active Hermes session changed. Re-open Model Studio in this chat.");
        }
        return current;
      };
      const EVENT_NAMES = ["catalogUpdated", "modelEndpointUpdated", "providersUpdated", "verificationUpdated", "settingsUpdated"] as const;
      const bind = (next: HermesStudioTarget) => {
        if (boundTarget === next && targetUnsubs.length > 0) return;
        for (const unsub of targetUnsubs.splice(0)) unsub();
        boundTarget = next;
        const nextRpc = (next.session.server.client as any).rpc();
        if (nextRpc?.events?.on) {
          for (const eventName of EVENT_NAMES) {
            targetUnsubs.push(nextRpc.events.on(eventName, (data: unknown) => forwardEvent(eventName, data)));
          }
        }
      };

      const proxyRpc = Object.fromEntries(
        Object.keys(StudioRpc.methods).map(method => [
          method,
          (input: unknown, options?: any) => {
            const active = liveTarget();
            const nextOptions = options?.location
              ? { ...options, location: { directory: active.session.directory } }
              : options;
            return active.call(method as any, input, nextOptions);
          },
        ]),
      );
      Object.assign(proxyRpc, { events: { on }, on });

      const proxyClient = {
        rpc: () => proxyRpc,
        studioPreferences: {
          get: () => liveTarget().call("preferencesGet", {}),
          set: (input: { favorites: string[] }) => liveTarget().call("preferencesUpdate", input),
        },
        studioVerification: (selected: any, signal: AbortSignal) =>
          (liveTarget().session.server.client as any).studioVerification(selected, signal),
        get studioSignal() {
          const cur = bridge.current();
          return cur?.ownerKey === ownerKey ? (cur.session.server.client as any).studioSignal : undefined;
        },
        model: {
          list: (input: unknown, options?: { signal?: AbortSignal }) =>
            (liveTarget().session.server.client as any).model.list(input, options),
        },
      };

      const ownerSession = {
        key: target.session.server.id,
        id: target.sessionID,
        visit: {},
        directory: target.session.directory,
        location: { directory: target.session.directory },
        server: { id: target.session.server.id, client: proxyClient },
      } as unknown as MountedSession;

      bind(target);
      const state = getStudioStore(ownerSession);
      const entry: OwnerStoreEntry = {
        ownerKey,
        state,
        bind,
        dispose() {
          for (const unsub of targetUnsubs.splice(0)) unsub();
          listeners.clear();
        },
      };
      stores.set(ownerKey, entry);
      return entry;
    }

    function store(target: HermesStudioTarget) {
      return ensureStore(target).state;
    }
    function changed() { for (const listener of subscribers) listener(); }
    function open(tab: StudioTabId = "models", expectedSessionID?: string) {
      const target = bridge.current();
      if (!target || (expectedSessionID && target.sessionID !== expectedSessionID)) {
        host.notify({ kind: "info", message: "Open and focus a live Hermes chat before using Model Studio." });
        return;
      }
      store(target);
      setDialog({ ownerKey: target.ownerKey, tab });
    }
    function openQuickSwitcher(expectedSessionID?: string) {
      const target = bridge.current();
      if (!target || (expectedSessionID && target.sessionID !== expectedSessionID)) {
        host.notify({ kind: "info", message: "Open and focus a live Hermes chat before switching models." });
        return;
      }
      store(target);
      setQuickSwitcher({ ownerKey: target.ownerKey });
    }
    function openDock() {
      if (!bridge.current()) { open(); return; }
      if (!renderDock) return;
      dock?.();
      dock = host.openWorkspace("model-studio:studio", { title: "Model Studio", render: renderDock, surface: "tool-panel" });
    }
    function context(ownerOrTarget: string | HermesStudioTarget): Context {
      const ownerKey = typeof ownerOrTarget === "string" ? ownerOrTarget : ownerOrTarget.ownerKey;
      // Only the host doors actually used by the shared Solid views are implemented here.
      return {
        id: "model-studio",
        sessions: { current: () => bridge.current()?.session, list: () => bridge.current() ? [bridge.current()!.session] : [] },
        screen: { current: () => bridge.current()?.screen },
        ui: hermesWidgets,
        system: { copy: writeClipboardText },
        layout: { open: openDock, settings: () => host.navigate(pluginSettingsHref("model-studio")) },
        toast: { show: (toast: { variant?: string; title: string; description?: string }) => {
          const cur = bridge.current();
          if (!cur || cur.ownerKey !== ownerKey || disposed) return;
          if (cur.confirmationHandled() && toast.title === "Could not select model") return;
          host.notify({ kind: toast.variant === "error" ? "error" : toast.variant === "success" ? "success" : "info",
            message: [toast.title, toast.description].filter(Boolean).join(" — ") });
        } },
        dialogs: { confirm: (input: { title: string; description: string; confirm?: string }) => new Promise<boolean>(resolve => {
          confirmation()?.settle(false);
          const request: ConfirmRequest = { ...input, settle: accepted => { resolve(accepted); if (confirmation() === request) setConfirmation(undefined); } };
          setConfirmation(request);
        }) },
      } as unknown as Context;
    }
    function track(dispose: () => void) {
      if (disposed) { dispose(); return () => {}; }
      const cleanup = () => { if (mounts.delete(cleanup)) dispose(); };
      mounts.add(cleanup);
      return cleanup;
    }

    let previousTarget: HermesStudioTarget | undefined;
    createEffect(() => {
      const target = bridge.current();
      untrack(() => {
        const prev = previousTarget;
        previousTarget = target;
        const sameOwner = Boolean(target && prev && target.ownerKey === prev.ownerKey);
        if (!sameOwner) {
          confirmation()?.settle(false);
          if (prev) prev.cancelChecks();
          if (target) {
            // Switched to a live session on a (potentially) different owner:
            // close modals belonging to another owner and dispose other owners' stores.
            setDialog(previous => (previous?.ownerKey === target.ownerKey) ? previous : undefined);
            setQuickSwitcher(previous => (previous?.ownerKey === target.ownerKey) ? previous : undefined);
            for (const [key, entry] of stores) {
              if (key === target.ownerKey) continue;
              entry.state.dispose();
              entry.dispose();
              stores.delete(key);
            }
          }
          // When target transiently becomes undefined (e.g. clicking a sidebar chat while
          // Hermes Desktop drops focusedSessionId / focusedSessionOwner before refocus),
          // keep the cached OwnerStoreEntry warm so refocusing the same profile does not
          // dispose and refetch the 8,844-model catalog. Open dialogs are already hidden
          // by <Show when={studio.current()?.ownerKey === dialog.ownerKey}> and liveTarget()
          // rejects any RPC while unfocused.
        } else if (prev && prev !== target) {
          // Chat changed within the same Hermes profile/workspace: cancel old chat's
          // in-flight checks and confirm prompts, but keep store & open dialog alive.
          prev.cancelChecks();
          confirmation()?.settle(false);
        }
        if (target) {
          const entry = ensureStore(target);
          entry.bind(target);
        }
      });
    });

    let lastRowSignature = "";
    const currentRowDecorationSignature = () => {
      const target = bridge.current();
      return target ? rowDecorationSignature(store(target)) : "";
    };

    createEffect(() => {
      // The native model menu re-runs pure row decorators only when their registration changes.
      // Compute the exact badge signature so unrelated focus/workspace/metadata ticks never churn
      // MODEL_MENU_ROW_AREA registrations.
      const nextSignature = currentRowDecorationSignature();
      if (nextSignature === lastRowSignature) return;
      lastRowSignature = nextSignature;
      changed();
    });

    const dispose = () => {
      if (disposed) return;
      disposed = true;
      confirmation()?.settle(false);
      dock?.();
      for (const fn of [...mounts]) fn();
      for (const entry of stores.values()) {
        entry.state.dispose();
        entry.dispose();
      }
      stores.clear();
      subscribers.clear();
      bridge.dispose();
      disposeRoot();
    };
    plugin.onDispose(dispose);

    return { bridge, current: bridge.current, store, context, dialog, quickSwitcher, confirmation, open, openQuickSwitcher, openDock,
      close: () => setDialog(undefined), closeQuickSwitcher: () => setQuickSwitcher(undefined), setDockRenderer: (render: () => any) => { renderDock = render; },
      rowDecorationSignature: currentRowDecorationSignature,
      subscribe: (listener: () => void) => { subscribers.add(listener); return () => subscribers.delete(listener); },
      track, dispose,
    };
  });
}

export type HermesStudio = ReturnType<typeof createHermesStudio>;

export function mountHermesShell(element: HTMLElement, studio: HermesStudio) {
  // Webapp keeps title-bar contributions in a hidden container.
  return studio.track(render(() => <Portal><div class="ms-hermes-shell">
    <style>{studioCss}{`
      .ms-root, dialog.ms-studio-dialog {
        color-scheme: inherit;
        /* Hermes primary/secondary fills are translucent overlays, not panel surfaces. */
        --ms-bg: var(--ui-bg-elevated, light-dark(#fff, #141619));
        --ms-bg-elevated: var(--ui-bg-elevated, light-dark(#f7f8fa, #1b1e23));
        --ms-bg-layer: var(--ui-bg-editor, light-dark(#eef0f4, #242830));
        --ms-border: var(--ui-stroke-tertiary, light-dark(#d4d4d8, #3f3f46));
        --ms-border-strong: var(--ui-stroke-secondary, light-dark(#a1a1aa, #52525b));
        --ms-text: var(--ui-text-primary, light-dark(#111827, #f3f4f6));
        --ms-muted: var(--ui-text-tertiary, light-dark(#4b5563, #9ca3af));
        --ms-faint: var(--ui-text-quaternary, light-dark(#6b7280, #a1a1aa));
      }
      .ms-root.ms-hermes-composer { position: relative; z-index: 0; display: inline-flex; flex-wrap: wrap; align-items: center; gap: 6px; padding: 4px 0; max-width: 100%; pointer-events: none; }
      .ms-root.ms-hermes-composer > button { pointer-events: auto; }
      .ms-hermes-check { position: fixed; z-index: 100; box-sizing: border-box; max-width: calc(100vw - 16px); overflow: auto; border: 1px solid var(--ms-border); border-radius: 10px; background: var(--ms-bg); box-shadow: 0 12px 32px #0005; }
      .ms-hermes-confirm { max-width: min(90vw, 480px); padding: 20px; border: 1px solid var(--ms-border); border-radius: 12px; color: var(--ms-text); background: var(--ms-bg); }
      .ms-hermes-confirm::backdrop { background: #0008; }
    `}</style>
    <Show when={studio.dialog()} keyed>{dialog => (
      <Show when={studio.current()?.ownerKey === dialog.ownerKey}>
        <StudioDialog
          ctx={studio.context(dialog.ownerKey)}
          session={studio.current()!.session}
          screen={studio.current()!.screen}
          initialTab={dialog.tab}
          hostDialog={{ close: studio.close } as any}
        />
      </Show>
    )}</Show>
    <Show when={studio.quickSwitcher()} keyed>{qs => (
      <Show when={studio.current()?.ownerKey === qs.ownerKey}>
        <QuickSwitcher
          ctx={studio.context(qs.ownerKey)}
          session={studio.current()!.session}
          screen={studio.current()!.screen}
          store={studio.store(studio.current()!)}
          onClose={studio.closeQuickSwitcher}
        />
      </Show>
    )}</Show>
    <Show when={studio.confirmation()} keyed>{request => <Confirmation request={request} />}</Show>
  </div></Portal>, element));
}

function Confirmation(props: { request: ConfirmRequest }) {
  let element!: HTMLDialogElement;
  onMount(() => element.showModal());
  onCleanup(() => { if (element.open) element.close(); props.request.settle(false); });
  return <dialog ref={element} class="ms-root ms-hermes-confirm" aria-label={props.request.title}
    onCancel={() => props.request.settle(false)} onClose={() => props.request.settle(false)}>
    <h2>{props.request.title}</h2><p>{props.request.description}</p>
    <div style={{ display: "flex", gap: "8px", "justify-content": "end" }}>
      <button type="button" class="ms-btn" onClick={() => props.request.settle(false)}>Cancel</button>
      <button type="button" class="ms-btn ms-btn-danger" onClick={() => props.request.settle(true)}>{props.request.confirm ?? "Confirm"}</button>
    </div>
  </dialog>;
}

export function mountHermesSurface(element: HTMLElement, studio: HermesStudio, surface: "settings" | "side" | "composer", sessionID?: string | null) {
  if (surface === "composer") {
    return studio.track(render(() => <Show when={studio.current()} keyed>
      {target => <Show when={target.sessionID === sessionID}><Composer studio={studio} target={target} /></Show>}
    </Show>, element));
  }
  const activeOwner = () => studio.current()?.ownerKey;
  return studio.track(render(() => <Show when={activeOwner()} keyed fallback={<div class="ms-root">Open and focus a live Hermes chat to use Model Studio.</div>}>
    {ownerKey => {
      const cur = studio.current();
      if (cur) studio.store(cur);
      return surface === "settings"
        ? <SettingsPageView ctx={studio.context(ownerKey)} onOpenStudio={studio.open} />
        : <SidePanel ctx={studio.context(ownerKey)} session={studio.current()!.session} screen={studio.current()!.screen} onExpandStudio={studio.open} />;
    }}
  </Show>, element));
}

function Composer(props: { studio: HermesStudio; target: HermesStudioTarget }) {
  const [expanded, setExpanded] = createSignal(false);
  const [anchor, setAnchor] = createSignal({ left: 8, edge: 0, below: false, height: 0 });
  let popover: HTMLDivElement | undefined;
  createEffect(() => {
    if (!expanded()) return;
    const close = () => setExpanded(false);
    const scroll = (event: Event) => { if (!popover?.contains(event.target as Node)) close(); };
    window.addEventListener("resize", close);
    document.addEventListener("scroll", scroll, true);
    onCleanup(() => {
      window.removeEventListener("resize", close);
      document.removeEventListener("scroll", scroll, true);
    });
  });
  const state = props.studio.store(props.target);
  const active = () => props.target.screen.composer.model();
  const ref = () => active() && JSON.stringify([active()!.providerID, active()!.modelID]);
  const progress = () => ref() ? state.activeChecks[ref()!] : undefined;
  const label = () => verificationLabel(state, ref()) ?? "Check model";
  return <div class="ms-root ms-hermes-composer" onKeyDown={event => { if (event.key === "Escape") { event.stopPropagation(); setExpanded(false); } }}>
    <button type="button" class="ms-btn ms-btn-sm" onClick={() => props.studio.open()}>Model Studio</button>
    <button type="button" class="ms-btn ms-btn-sm" title="Quick Switch Model (Ctrl+Shift+K)" onClick={() => props.studio.openQuickSwitcher(props.target.sessionID)}>Quick Switch</button>
    <Show when={active()}>
      <button type="button" class="ms-btn ms-btn-sm" aria-expanded={expanded()} aria-controls="ms-hermes-check-popover"
        title={active() ? `Verification for ${active()!.providerID}/${active()!.modelID}` : undefined} onClick={event => {
          const rect = event.currentTarget.getBoundingClientRect();
          const below = rect.top < window.innerHeight - rect.bottom;
          const edge = below ? rect.bottom + 6 : window.innerHeight - rect.top + 6;
          setAnchor({ left: rect.left, edge, below, height: Math.max(0, Math.min(window.innerHeight * .6, window.innerHeight - edge - 8)) });
          setExpanded(value => !value);
        }}>{label()}</button>
      <Show when={progress()}><button type="button" class="ms-btn ms-btn-sm" onClick={() => props.target.cancelChecks()}>Cancel check</button></Show>
    </Show>
    <Show when={expanded()}><Portal><div ref={popover} class="ms-root ms-hermes-check" id="ms-hermes-check-popover" role="region" aria-label="Model verification"
      style={{ left: `clamp(8px, ${anchor().left}px, max(8px, calc(100vw - 300px)))`, top: anchor().below ? `${anchor().edge}px` : undefined,
        bottom: anchor().below ? undefined : `${anchor().edge}px`, "max-height": `${anchor().height}px` }}
      onKeyDown={event => { if (event.key === "Escape") { event.stopPropagation(); setExpanded(false); } }}>
      <button type="button" class="ms-btn ms-btn-sm" aria-label="Close model check" onClick={() => setExpanded(false)}>Close</button>
      <CheckModelPopover ctx={props.studio.context(props.target)} session={props.target.session} screen={props.target.screen}
        close={() => setExpanded(false)} onOpenStudio={props.studio.open} />
    </div></Portal></Show>
  </div>;
}

export function rowDecorationSignature(state: StudioClientState | null | undefined): string {
  if (!state) return "";
  const keys = new Set<string>([...Object.keys(state.verifications), ...Object.keys(state.activeChecks)]);
  if (keys.size === 0) return "";
  const entries: string[] = [];
  for (const key of [...keys].sort()) {
    if (!state.activeChecks[key] && state.verifications[key]?.provenance?.host === "opencode") continue;
    const badge = verificationLabel(state, key);
    if (badge) entries.push(`${key}=${badge}`);
  }
  return entries.join("\n");
}

export function verificationLabel(state: StudioClientState, ref: string | null | undefined) {
  if (!ref) return;
  const check = state.activeChecks[ref];
  if (check) return `Checking…${check.samplesTotal > 0 ? ` ${check.samplesDone}/${check.samplesTotal}` : ""}`;
  const rec = state.verifications[ref];
  if (!rec) return;
  if (rec.mismatch === "mismatch" || rec.ccfp?.decision === "mismatch") return `Mismatch: ${rec.label ?? rec.ccfp?.declaredIdentity ?? "suspect"}`;
  if (rec.label) return `${rec.label}${rec.probability != null ? ` ${Math.round(rec.probability * 100)}%` : ""}`;
  if (rec.ccfp && rec.ccfp.decision !== "failed") return `CCFP ${rec.ccfp.capabilityScore != null ? `${Math.round(rec.ccfp.capabilityScore * 100)}%` : "OK"}`;
  if (rec.errorStage || rec.decision === "failed") return `Failed: ${shortFailureReason(rec.errorMessage, rec.errorStage)}`;
  if (rec.decision === "unscorable") return "Unscorable";
  if (rec.decision === "not_model") return "Unlisted model";
}
