import { For, Show, createEffect, createMemo, createSignal, onMount } from "solid-js";
import type { Context, MountedSession, SessionScreen } from "@opencode/plugin/gui";
import { modelRef } from "../../shared/explorer.js";
import type { EnrichedModel } from "../../shared/types.js";
import { isConfirmedFreeModel } from "../../shared/verification.js";
import { stringArray } from "../../shared/verification-arrays.js";
import { selectModelInComposer } from "../services/selection.js";
import { formatPrice, type StudioClientState } from "../services/studioStore.js";

interface QuickItem {
  readonly section: "Favorites" | "Recent" | "Top S-Tier" | "Free" | "Results";
  readonly model: EnrichedModel;
  readonly ref: string;
}

export function QuickSwitcher(props: {
  readonly ctx: Context;
  readonly session: MountedSession;
  readonly screen: SessionScreen;
  readonly store: StudioClientState;
  readonly onClose: () => void;
}) {
  const [query, setQuery] = createSignal("");
  const [cursor, setCursor] = createSignal(0);
  const [effort, setEffort] = createSignal<string>("");
  const [applyingRef, setApplyingRef] = createSignal<string | null>(null);
  const [suspendedForHostConfirm, setSuspendedForHostConfirm] = createSignal(false);
  const applying = () => applyingRef() !== null;
  let inputEl: HTMLInputElement | undefined;

  onMount(() => {
    void props.store.loadCatalog();
    void props.store.loadAnalysis();
    inputEl?.focus();
  });

  const items = createMemo<QuickItem[]>(() => {
    const all = props.store.selectableModels();
    const byRef = new Map(all.map((m) => [modelRef(m), m]));
    const q = query().trim().toLowerCase();
    if (q) {
      const terms = q.split(/\s+/).filter(Boolean);
      return all
        .filter((m) => {
          const hay = `${m.name} ${m.id} ${m.providerID} ${m.provider} ${m.analysis?.creator ?? ""}`.toLowerCase();
          return terms.every((t) => hay.includes(t));
        })
        .slice(0, 24)
        .map((model) => ({ section: "Results" as const, model, ref: modelRef(model) }));
    }
    const seen = new Set<string>();
    const out: QuickItem[] = [];
    const push = (section: QuickItem["section"], model: EnrichedModel | undefined) => {
      if (!model) return;
      const ref = modelRef(model);
      if (seen.has(ref)) return;
      seen.add(ref);
      out.push({ section, model, ref });
    };
    for (const ref of props.store.favorites().slice(0, 8)) push("Favorites", byRef.get(ref));
    for (const ref of props.store.recentModels().slice(0, 6)) push("Recent", byRef.get(ref));
    const sTier = all.filter((m) => m.ratingTier === "S").sort((a, b) => (a.rank ?? 9999) - (b.rank ?? 9999)).slice(0, 6);
    for (const m of sTier) push("Top S-Tier", m);
    const free = all.filter((m) => isConfirmedFreeModel(m)).slice(0, 6);
    for (const m of free) push("Free", m);
    return out.slice(0, 24);
  });

  createEffect(() => {
    const list = items();
    if (cursor() >= list.length) setCursor(0);
  });

  const focusedItem = createMemo(() => items()[cursor()] ?? null);
  const focusedVariants = createMemo(() => stringArray(focusedItem()?.model.variants));

  createEffect(() => {
    const cur = focusedItem();
    if (!cur) return;
    const saved = props.store.getModelEffort(cur.ref);
    setEffort(saved && focusedVariants().includes(saved) ? saved : "");
  });

  async function applyItem(item: QuickItem) {
    if (applying()) return;
    setApplyingRef(item.ref);
    try {
      const variants = stringArray(item.model.variants);
      const idx = effort() ? variants.indexOf(effort()) : -1;
      const ok = await selectModelInComposer({
        ctx: props.ctx,
        session: props.session,
        screen: props.screen,
        model: { ...item.model, variants },
        variantIndex: idx >= 0 ? idx : "",
        store: props.store,
        beforeSelect: () => setSuspendedForHostConfirm(true),
        onSelectFailed: () => setSuspendedForHostConfirm(false),
        onSelected: props.onClose,
      });
      if (ok) props.onClose();
    } finally {
      setApplyingRef(null);
    }
  }

  function onKeyDown(e: KeyboardEvent) {
    const list = items();
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      props.onClose();
      return;
    }
    if (e.key === "ArrowDown") {
      e.preventDefault();
      if (list.length) setCursor((c) => (c + 1) % list.length);
      return;
    }
    if (e.key === "ArrowUp") {
      e.preventDefault();
      if (list.length) setCursor((c) => (c - 1 + list.length) % list.length);
      return;
    }
    if (e.key === "Enter" && focusedItem()) {
      e.preventDefault();
      void applyItem(focusedItem()!);
    }
  }

  const active = () => props.screen.composer.model();

  return (
    <div
      class="ms-root ms-submodal-backdrop"
      style={{ position: "fixed", inset: "0", "z-index": 200, display: suspendedForHostConfirm() ? "none" : undefined }}
      onClick={(e) => e.target === e.currentTarget && props.onClose()}
      onKeyDown={onKeyDown}
    >
      <div class="ms-submodal" role="dialog" aria-label="Quick Model Switcher" style={{ "max-width": "600px", width: "92vw" }}>
        <div class="ms-header" style={{ gap: "8px" }}>
          <input
            ref={inputEl}
            type="search"
            class="ms-input"
            style={{ flex: "1" }}
            aria-label="Quick switch model"
            placeholder="Quick switch model… (↑/↓ navigate, Enter apply, Esc close)"
            value={query()}
            onInput={(e) => { setQuery(e.currentTarget.value); setCursor(0); }}
          />
          <Show when={focusedVariants().length > 0}>
            <select
              class="ms-select"
              style={{ width: "auto", "font-size": "11.5px" }}
              aria-label="Reasoning effort"
              value={effort()}
              onChange={(e) => setEffort(e.currentTarget.value)}
            >
              <option value="">Default effort</option>
              <For each={focusedVariants()}>
                {(v) => <option value={v}>{v}</option>}
              </For>
            </select>
          </Show>
          <Show when={applying()}>
            <span class="ms-badge ms-badge-info" role="status" aria-live="polite">Applying…</span>
          </Show>
          <button type="button" class="ms-btn ms-btn-ghost ms-btn-sm" onClick={props.onClose}>
            Esc
          </button>
        </div>

        <div style={{ "max-height": "55vh", overflow: "auto", padding: "6px 10px 10px" }}>
          <Show
            when={items().length > 0}
            fallback={
              <div style={{ padding: "24px", "text-align": "center", color: "var(--ms-muted)", "font-size": "12px" }}>
                {props.store.catalogLoading() ? "Loading models…" : "No matching models."}
              </div>
            }
          >
            <For each={items()}>
              {(item, idx) => {
                const showHeading = () => idx() === 0 || items()[idx() - 1]?.section !== item.section;
                const isSelected = () => idx() === cursor();
                const isActive = () =>
                  active()?.providerID === item.model.providerID && active()?.modelID === item.model.id;
                return (
                  <>
                    <Show when={showHeading()}>
                      <div style={{ "font-size": "10.5px", "font-weight": 600, color: "var(--ms-muted)", padding: "6px 4px 2px", "text-transform": "uppercase" }}>
                        {item.section}
                      </div>
                    </Show>
                    <button
                      type="button"
                      class="ms-row"
                      data-selected={isSelected()}
                      data-active-model={isActive()}
                      disabled={applying()}
                      style={{
                        width: "100%",
                        display: "flex",
                        "align-items": "center",
                        "justify-content": "space-between",
                        gap: "8px",
                        padding: "7px 10px",
                        border: isSelected() ? "1px solid var(--ms-accent, #3b82f6)" : "1px solid transparent",
                        "border-radius": "6px",
                        background: isSelected() ? "var(--ms-bg-layer)" : "transparent",
                        color: "inherit",
                        cursor: "pointer",
                        "text-align": "left",
                      }}
                      onMouseEnter={() => setCursor(idx())}
                      onClick={() => void applyItem(item)}
                    >
                      <div style={{ "min-width": 0, flex: "1" }}>
                        <div style={{ display: "flex", "align-items": "center", gap: "6px" }}>
                          <strong style={{ "font-size": "12.5px", overflow: "hidden", "text-overflow": "ellipsis", "white-space": "nowrap" }}>
                            {item.model.name}
                          </strong>
                          <Show when={item.model.ratingTier}>
                            <span class={`ms-badge ${item.model.ratingTier === "S" || item.model.ratingTier === "A" ? "ms-badge-success" : "ms-badge-info"}`}>
                              {item.model.ratingTier}
                            </span>
                          </Show>
                          <Show when={isConfirmedFreeModel(item.model)}>
                            <span class="ms-badge ms-badge-success">Free</span>
                          </Show>
                          <Show when={applyingRef() === item.ref}>
                            <span class="ms-badge ms-badge-info">Applying…</span>
                          </Show>
                          <Show when={isActive()}>
                            <span class="ms-badge ms-badge-info">Active</span>
                          </Show>
                        </div>
                        <div style={{ "font-size": "11px", "font-family": "var(--ms-font-mono)", color: "var(--ms-muted)" }}>
                          {item.model.providerID}/{item.model.id}
                        </div>
                      </div>
                      <div style={{ "font-size": "11px", color: "var(--ms-muted)", "white-space": "nowrap" }}>
                        {formatPrice(item.model.price.input, item.model.price.currency)}
                      </div>
                    </button>
                  </>
                );
              }}
            </For>
          </Show>
        </div>
      </div>
    </div>
  );
}
