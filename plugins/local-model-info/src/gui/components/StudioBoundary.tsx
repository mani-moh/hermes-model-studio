import { ErrorBoundary, Show, createSignal, type JSX } from "solid-js";

type Area = "Model Studio" | "Models" | "Providers" | "Verification" | "Settings"
  | "Inspector" | "Quick switch" | "Check model" | "Model comparison" | "Web tasks";

// Keep only line:column pairs from browser stack frames, never the exception
// text, function names, file paths or URLs. Even reading stack can throw.
function frameLocations(error: unknown): string[] {
  try {
    const stack = (error as { stack?: unknown } | null)?.stack;
    if (typeof stack !== "string") return [];
    const locations: string[] = [];
    for (const line of stack.split(/\r?\n/, 32)) {
      if (!/^\s*at\s/.test(line) && !/^[^\s@]*@/.test(line)) continue;
      const match = /:(\d{1,9}:\d{1,9})\)?$/.exec(line);
      if (match) locations.push(match[1]);
      if (locations.length === 5) break;
    }
    return locations;
  } catch {
    return [];
  }
}

export function StudioBoundary(props: {
  readonly area: Area;
  readonly children: JSX.Element;
  readonly copy: (text: string) => unknown;
  readonly onClose?: () => void;
  readonly backToModels?: () => void;
}) {
  return <ErrorBoundary fallback={(error, reset) => {
    const [status, setStatus] = createSignal("");
    const title = `${props.area} failed to render`;
    const diagnostics = ["Model Studio", title, ...frameLocations(error)].join("\n");
    async function copy() {
      try {
        const result = await props.copy(diagnostics);
        setStatus(result === false ? "Copy failed." : "Diagnostics copied.");
      } catch {
        setStatus("Copy failed.");
      }
    }

    const panel = (
      <div class="ms-pane-pad" style={{ "min-width": 0, overflow: "auto", "overflow-wrap": "anywhere" }} onKeyDown={(e) => e.stopPropagation()}>
        <strong role="alert">{title}</strong>
        <div style={{ display: "flex", "flex-wrap": "wrap", gap: "8px", "margin-top": "12px", "align-items": "center" }}>
          <button type="button" class="ms-btn ms-btn-primary" onClick={props.backToModels ?? reset}>
            {props.backToModels ? "Back to models" : "Retry"}
          </button>
          <button type="button" class="ms-btn" onClick={copy}>Copy diagnostics</button>
          <Show when={props.onClose}><button type="button" class="ms-btn" onClick={props.onClose}>Close</button></Show>
          <span role="status">{status()}</span>
        </div>
      </div>
    );
    if (props.area === "Model Studio") return <div class="ms-root">{panel}</div>;
    if (props.area === "Inspector") return <aside class="ms-drawer" aria-label="Model inspector error">{panel}</aside>;
    if (props.area === "Quick switch" || props.area === "Model comparison") {
      return <div class="ms-submodal-backdrop"><div class="ms-submodal">{panel}</div></div>;
    }
    return panel;
  }}>{props.children}</ErrorBoundary>;
}
