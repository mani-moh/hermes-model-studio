import type { MountedSession, SessionScreen } from "@opencode/plugin/gui";
import { modelRef } from "../../shared/explorer.js";
import type { CatalogModel } from "../../shared/types.js";
import type { StudioClientState } from "./studioStore.js";

async function computeSelectionKey(model: {
  readonly providerID: string;
  readonly id: string;
  readonly variants?: ReadonlyArray<{ readonly id: string } | string>;
}): Promise<string> {
  const variantIds = (model.variants ?? []).map((v) => (typeof v === "string" ? v : v.id));
  const bytes = new TextEncoder().encode(JSON.stringify([model.providerID, model.id, variantIds]));
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export async function selectModelInComposer(options: {
  readonly ctx: { readonly sessions: { readonly current: () => MountedSession | undefined }; readonly toast: { readonly show: (opts: any) => void } };
  readonly session: MountedSession;
  readonly screen: SessionScreen;
  readonly model: CatalogModel;
  readonly variantIndex?: number | "";
  readonly signal?: AbortSignal;
  readonly store?: Pick<StudioClientState, "recordRecentModel" | "setModelEffort">;
  /** Close plugin overlays before Hermes opens its own model/context confirmation UI. */
  readonly beforeSelect?: () => void;
  /** Restore a temporarily hidden overlay when the host rejects/cancels the switch. */
  readonly onSelectFailed?: () => void;
  readonly onSelected?: () => void;
}): Promise<boolean> {
  const { ctx, session, screen, model, variantIndex = "", signal, store, beforeSelect, onSelectFailed, onSelected } = options;
  if (model.missingFromProvider) return false;
  const currentSession = ctx.sessions.current();
  if (currentSession && (currentSession.key !== session.key || currentSession.visit !== session.visit)) {
    ctx.toast.show({
      variant: "error",
      title: "Session changed",
      description: "Re-open Model Studio in the active session before selecting a model.",
    });
    return false;
  }

  const requestedVariantId =
    variantIndex === "" ? undefined : model.variants?.[Number(variantIndex)];

  let overlaySuspended = false;
  try {
    let trusted: { readonly id: string; readonly providerID: string; readonly variants: ReadonlyArray<{ readonly id: string }> } | undefined;
    try {
      const { data: native } = await session.server.client.model.list(
        { location: { directory: session.directory } },
        ...(signal ? [{ signal }] : []),
      );
      const after = ctx.sessions.current();
      if (after && (after.key !== session.key || after.visit !== session.visit)) return false;

      const list = Array.isArray(native)
        ? (native as Array<{ id: string; providerID: string; variants?: Array<{ id: string }> }>)
        : [];
      // Hash only exact (providerID, id) candidates — never every model when the cheap match hits.
      // Display IDs can be redacted (providerID '[redacted]') while selectionKey was hashed from the
      // true IDs, so hash the full list as a fallback only when no exact candidate exists.
      // Duplicates with the same ids but different variants stay disambiguated by the selection key.
      const exactCandidates = list.filter((item) => item.providerID === model.providerID && item.id === model.id);
      const candidates = exactCandidates.length ? exactCandidates : list;
      const hashed = await Promise.all(
        candidates.map(async (item) => ({
          key: await computeSelectionKey(item),
          id: item.id,
          providerID: item.providerID,
          variants: item.variants ?? [],
        })),
      );
      trusted =
        hashed.find((item) => item.key === model.selectionKey) ??
        (exactCandidates.length ? hashed[0] : undefined);
    } catch {
      // Transient model.list() failure: try direct composer selection below.
      trusted = {
        id: model.id,
        providerID: model.providerID,
        variants: (model.variants ?? []).map((id) => ({ id })),
      };
    }

    if (!trusted) {
      throw new Error(`${model.providerID}/${model.id} is not currently loaded in this session.`);
    }

    const variant =
      requestedVariantId && trusted.variants.some((v) => v.id === requestedVariantId)
        ? requestedVariantId
        : undefined;

    // Hermes may open its own context/guard confirmation during setModel(). Plugin
    // dialogs are native top-layer surfaces, so close them first or the host prompt
    // is rendered underneath Model Studio / Quick Switcher.
    if (beforeSelect) {
      overlaySuspended = true;
      beforeSelect();
    }
    const selected = await screen.composer.setModel({
      providerID: trusted.providerID,
      modelID: trusted.id,
      ...(variant === undefined ? {} : { variant }),
    });
    if (!selected) {
      throw new Error(`Model switch to ${trusted.providerID}/${trusted.id} was rejected or cancelled by the host session. If a run is active, wait for it to finish or confirm the switch prompt.`);
    }
    if (variant === undefined) {
      try {
        screen.composer.setVariant(undefined);
      } catch {
        // best-effort when model has no variants
      }
    }
    const ref = modelRef(model);
    store?.recordRecentModel(ref);
    store?.setModelEffort(ref, variant);
    onSelected?.();
    return true;
  } catch (err: any) {
    if (overlaySuspended) onSelectFailed?.();
    ctx.toast.show({
      variant: "error",
      title: "Could not select model",
      description: err?.message || "Refresh models and try again.",
    });
    return false;
  }
}
