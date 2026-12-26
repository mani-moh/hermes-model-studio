import { For, Show, createSignal } from "solid-js";
import type { StudioClientState } from "../services/studioStore.js";
import type { TokenLimits } from "../../shared/types.js";

const fields = { context: "Context window", input: "Input tokens", output: "Output tokens" } as const;
const names = Object.keys(fields) as (keyof TokenLimits)[];

export function LimitEditor(props: { store: StudioClientState; providerID: string; modelID?: string; label: string }) {
  const key = () => JSON.stringify(props.modelID ? [props.providerID, props.modelID] : [props.providerID]);
  const existing = () => props.store.settings().limitOverrides?.[key()] ?? {};
  const [editing, setEditing] = createSignal("");
  const open = () => editing() === key();
  const inherited = (field: keyof TokenLimits) => props.modelID
    ? props.store.settings().limitOverrides?.[JSON.stringify([props.providerID])]?.[field] : undefined;
  const [values, setValues] = createSignal({ context: "", input: "", output: "" });
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal("");
  function begin() {
    const current = existing();
    setValues({ context: current.context?.toString() ?? "", input: current.input?.toString() ?? "", output: current.output?.toString() ?? "" });
    setError("");
    setEditing(open() ? "" : key());
  }
  async function save(clear = false) {
    if (busy() || !open()) return;
    const limits: Partial<Record<keyof TokenLimits, number>> = {};
    if (!clear) for (const field of names) {
      const text = values()[field].trim();
      if (!text) continue;
      const n = Number(text);
      if (!/^\d+$/.test(text) || n < 1 || n > 100_000_000) {
        setError("Enter whole numbers from 1 to 100,000,000.");
        return;
      }
      limits[field] = n;
    }
    if (!clear && limits.context !== undefined && ((limits.input ?? 0) > limits.context || (limits.output ?? 0) > limits.context)) {
      setError("Input and output must not exceed the context window."); return;
    }
    setBusy(true); setError("");
    try {
      await props.store.updateSettings({ limitOverride: { providerID: props.providerID, ...(props.modelID ? { modelID: props.modelID } : {}), limits } });
      setEditing("");
    } catch { setError("Could not save token limits."); }
    finally { setBusy(false); }
  }
  return <div class="ms-limit-editor">
    <button type="button" class="ms-btn ms-btn-sm" disabled={busy()} aria-expanded={open()} onClick={begin}>{open() ? "Cancel" : names.some(name => existing()[name]) ? "Edit limits" : "Set limits"}</button>
    <Show when={open()}>
      <div class="ms-limit-popover" role="group" aria-label={`${props.label} token limits`}>
        <div class="ms-limit-title">{props.modelID ? "Model-specific" : "Provider default"} token limits</div>
        <For each={names}>{field => <label class="ms-limit-field">
          <span>{fields[field]}</span>
          <input class="ms-input" type="text" inputmode="numeric" disabled={busy()} placeholder={inherited(field)?.toString() ?? "Automatic"}
            value={values()[field]} onInput={event => setValues({ ...values(), [field]: event.currentTarget.value })} />
        </label>}</For>
        <div class="ms-limit-note">{props.modelID ? "Leave a field blank to use the provider default or automatic value." : "Applies to all models unless overridden. Leave a field blank for automatic limits."} Route caps still apply. OpenCode uses these limits at runtime. Hermes only displays them in Studio.</div>
        <Show when={error()}><div role="alert" class="ms-error">{error()}</div></Show>
        <div class="ms-actions">
          <button type="button" class="ms-btn ms-btn-primary ms-btn-sm" disabled={busy()} onClick={() => void save()}>Save limits</button>
          <button type="button" class="ms-btn ms-btn-sm" disabled={busy()} onClick={() => void save(true)}>Reset to inherited</button>
        </div>
      </div>
    </Show>
  </div>;
}
