import { For, Show, createSignal } from "solid-js";
import type { MountedSession } from "@opencode/plugin/gui";
import { DEFAULT_BENCHMARK, formatBenchmarkLabel, metrics, modelRef, toCSV } from "../../shared/explorer.js";
import { StudioRpc } from "../../shared/rpc.js";
import type { EnrichedModel } from "../../shared/types.js";
import { formatCount, formatPrice, type StudioClientState } from "../services/studioStore.js";
import { VerificationBadge } from "./VerificationBadge.js";

interface ArenaEntry {
  readonly status: "running" | "done" | "error";
  readonly text?: string;
  readonly latencyMs?: number;
  readonly approxTokPerSec?: number;
  readonly error?: string;
}

export function CompareModal(props: {
  readonly session?: MountedSession;
  readonly store: StudioClientState;
  readonly models: readonly EnrichedModel[];
  readonly onClose: () => void;
}) {
  const [arenaPrompt, setArenaPrompt] = createSignal("");
  const [arenaRunning, setArenaRunning] = createSignal(false);
  const [arenaResults, setArenaResults] = createSignal<Record<string, ArenaEntry>>({});

  async function runArena() {
    const prompt = arenaPrompt().trim();
    if (!prompt || !props.session || !props.models.length) return;
    setArenaRunning(true);
    const rpcClient = props.session.server.client.rpc(StudioRpc) as any;
    const loc = { location: { directory: props.session.directory } };
    const initial: Record<string, ArenaEntry> = {};
    for (const m of props.models) initial[modelRef(m)] = { status: "running" };
    setArenaResults(initial);
    await Promise.all(
      props.models.map(async (m) => {
        const ref = modelRef(m);
        const started = performance.now();
        try {
          const res = await rpcClient.generateText({ prompt, model: { providerID: m.providerID, id: m.id } }, loc);
          const latencyMs = Math.max(1, Math.round(performance.now() - started));
          if (res?.ok && typeof res.text === "string") {
            const approxTokens = Math.max(1, Math.round(res.text.length / 4));
            const approxTokPerSec = Math.round((approxTokens / (latencyMs / 1000)) * 10) / 10;
            setArenaResults((prev) => ({ ...prev, [ref]: { status: "done", text: res.text, latencyMs, approxTokPerSec } }));
          } else {
            const msg = res?.error?.detail || res?.message || "Generation failed.";
            setArenaResults((prev) => ({ ...prev, [ref]: { status: "error", latencyMs, error: msg } }));
          }
        } catch (err: any) {
          const latencyMs = Math.max(1, Math.round(performance.now() - started));
          setArenaResults((prev) => ({ ...prev, [ref]: { status: "error", latencyMs, error: err?.message || "Request failed." } }));
        }
      }),
    );
    setArenaRunning(false);
  }
  const filters = () => props.store.filters();
  const workload = () => props.store.workload();
  const currency = () => filters().currency || "USD";
  const benchmark = () => filters().benchmark || DEFAULT_BENCHMARK;

  const bestInput = () => {
    const nums = props.models.map((m) => (m.price.currency === currency() ? m.price.input : null)).filter((v): v is number => v != null);
    return nums.length ? Math.min(...nums) : null;
  };
  const bestOutput = () => {
    const nums = props.models.map((m) => (m.price.currency === currency() ? m.price.output : null)).filter((v): v is number => v != null);
    return nums.length ? Math.min(...nums) : null;
  };
  const bestContext = () => {
    const nums = props.models.map((m) => m.limit.context).filter((v): v is number => v != null);
    return nums.length ? Math.max(...nums) : null;
  };
  const bestIntel = () => {
    const nums = props.models.map((m) => metrics(m, undefined, benchmark()).score).filter((v): v is number => v != null);
    return nums.length ? Math.max(...nums) : null;
  };
  const bestSpeed = () => {
    const nums = props.models.map((m) => m.analysis?.speed).filter((v): v is number => v != null);
    return nums.length ? Math.max(...nums) : null;
  };
  const bestCostPerPoint = () => {
    const nums = props.models
      .map((m) => metrics(m, { ...workload(), currency: currency() }, benchmark()).costPerPoint)
      .filter((v): v is number => v != null);
    return nums.length ? Math.min(...nums) : null;
  };

  function exportComparison() {
    const csv = toCSV(props.models, { ...workload(), currency: currency() }, benchmark());
    const url = URL.createObjectURL(new Blob([csv], { type: "text/csv;charset=utf-8" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = "model-comparison.csv";
    document.body.append(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
  }

  const rows: ReadonlyArray<{
    readonly label: string;
    readonly render: (m: EnrichedModel) => any;
  }> = [
    { label: "Provider", render: (m) => m.provider },
    {
      label: "Verification",
      render: (m) => <VerificationBadge record={props.store.verifications[modelRef(m)]} compact />,
    },
    {
      label: "Input / 1M",
      render: (m) => (
        <span style={{ color: m.price.input != null && m.price.input === bestInput() ? "var(--ms-success-fg)" : undefined, "font-weight": m.price.input != null && m.price.input === bestInput() ? 600 : undefined }}>
          {formatPrice(m.price.input, m.price.currency)}
        </span>
      ),
    },
    {
      label: "Output / 1M",
      render: (m) => (
        <span style={{ color: m.price.output != null && m.price.output === bestOutput() ? "var(--ms-success-fg)" : undefined, "font-weight": m.price.output != null && m.price.output === bestOutput() ? 600 : undefined }}>
          {formatPrice(m.price.output, m.price.currency)}
        </span>
      ),
    },
    {
      label: "Context window",
      render: (m) => (
        <span style={{ color: m.limit.context != null && m.limit.context === bestContext() ? "var(--ms-success-fg)" : undefined, "font-weight": m.limit.context != null && m.limit.context === bestContext() ? 600 : undefined }}>
          {formatCount(m.limit.context)}
        </span>
      ),
    },
    ...(benchmark() === DEFAULT_BENCHMARK ? [] : [{
      label: "AA Intelligence Index",
      render: (m: EnrichedModel) => formatCount(metrics(m).score),
    }]),
    {
      get label() { return formatBenchmarkLabel(benchmark()); },
      render: (m) => {
        const s = metrics(m, undefined, benchmark()).score;
        return (
          <span style={{ color: s != null && s === bestIntel() ? "var(--ms-success-fg)" : undefined, "font-weight": s != null && s === bestIntel() ? 600 : undefined }}>
            {formatCount(s)}
          </span>
        );
      },
    },
    {
      label: "Rank & Rating Tier",
      render: (m) =>
        m.rank != null ? (
          <span style={{ display: "inline-flex", "align-items": "center", gap: "6px" }}>
            <Show when={m.ratingTier}>
              <span class={`ms-badge ${m.ratingTier === "S" || m.ratingTier === "A" ? "ms-badge-success" : "ms-badge-info"}`}>
                Tier {m.ratingTier}
              </span>
            </Show>
            <span>
              #{m.rank}/{m.rankTotal}
              {m.percentile != null ? ` (P${m.percentile})` : ""}
            </span>
          </span>
        ) : (
          "—"
        ),
    },
    {
      label: "AA reference speed",
      render: (m) => (
        <span style={{ color: m.analysis?.speed != null && m.analysis.speed === bestSpeed() ? "var(--ms-success-fg)" : undefined }}>
          {m.analysis?.speed != null ? `${formatCount(m.analysis.speed)} tok/s` : "—"}
        </span>
      ),
    },
    {
      label: "AA reference TTFT",
      render: (m) => (m.analysis?.latency != null ? `${formatCount(m.analysis.latency)}s` : "—"),
    },
    {
      label: "Est. task cost",
      render: (m) => formatPrice(metrics(m, { ...workload(), currency: currency() }, benchmark()).taskCost, currency()),
    },
    {
      label: "Est. total cost",
      render: (m) => formatPrice(metrics(m, { ...workload(), currency: currency() }, benchmark()).totalCost, currency()),
    },
    {
      label: "Cost / Index point",
      render: (m) => {
        const cpp = metrics(m, { ...workload(), currency: currency() }, benchmark()).costPerPoint;
        const isBest = cpp != null && cpp === bestCostPerPoint();
        return (
          <span style={{ color: isBest ? "var(--ms-success-fg)" : undefined, "font-weight": isBest ? 600 : undefined }}>
            {formatPrice(cpp, currency())}
          </span>
        );
      },
    },
  ];

  return (
    <div class="ms-submodal-backdrop" onClick={(e) => e.target === e.currentTarget && props.onClose()}>
      <div class="ms-submodal" role="region" aria-label="Model comparison">
        <div class="ms-header">
          <div style={{ "font-weight": 600 }}>Compare Models ({props.models.length}/4)</div>
          <div style={{ display: "flex", gap: "8px" }}>
            <button type="button" class="ms-btn ms-btn-sm" onClick={exportComparison}>
              Export CSV
            </button>
            <button
              type="button"
              class="ms-btn ms-btn-sm"
              onClick={() => {
                props.store.clearCompare();
                props.onClose();
              }}
            >
              Clear all
            </button>
            <button type="button" class="ms-btn ms-btn-sm ms-btn-primary" onClick={props.onClose}>
              Done
            </button>
          </div>
        </div>
        <div class="ms-table-wrap" style={{ padding: "12px" }}>
          <table class="ms-table">
            <thead>
              <tr>
                <th style={{ width: "180px" }}>Metric</th>
                <For each={props.models}>
                  {(m) => (
                    <th>
                      <div style={{ display: "flex", "justify-content": "space-between", "align-items": "center", gap: "6px" }}>
                        <span style={{ overflow: "hidden", "text-overflow": "ellipsis" }}>{m.name}</span>
                        <button
                          type="button"
                          class="ms-btn ms-btn-ghost ms-btn-sm"
                          aria-label={`Remove ${m.name} from comparison`}
                          onClick={() => props.store.toggleCompare(modelRef(m))}
                        >
                          ✕
                        </button>
                      </div>
                    </th>
                  )}
                </For>
              </tr>
            </thead>
            <tbody>
              <Show when={props.models.length > 0}>
                <For each={rows}>
                  {(row) => (
                    <tr>
                      <th scope="row" style={{ "font-weight": 500, color: "var(--ms-muted)" }}>
                        {row.label}
                      </th>
                      <For each={props.models}>
                        {(m) => <td style={{ padding: "8px 10px", "border-bottom": "1px solid var(--ms-border)" }}>{row.render(m)}</td>}
                      </For>
                    </tr>
                  )}
                </For>
              </Show>
            </tbody>
          </table>

          <Show when={props.session && props.models.length > 0}>
            <div class="ms-card" style={{ "margin-top": "12px" }}>
              <div class="ms-card-title">
                <span>Live Side-by-Side Prompt Arena</span>
                <span style={{ "font-size": "11px", "font-weight": 400, color: "var(--ms-muted)" }}>
                  Parallel stateless run (does not modify chat history)
                </span>
              </div>
              <div style={{ display: "flex", gap: "8px", "margin-top": "6px" }}>
                <input
                  type="text"
                  class="ms-input"
                  style={{ flex: "1" }}
                  aria-label="Arena prompt"
                  placeholder="Enter a prompt to test all compared models side-by-side…"
                  value={arenaPrompt()}
                  onInput={(e) => setArenaPrompt(e.currentTarget.value)}
                  onKeyDown={(e) => { if (e.key === "Enter" && !arenaRunning()) void runArena(); }}
                />
                <button
                  type="button"
                  class="ms-btn ms-btn-sm ms-btn-primary"
                  disabled={arenaRunning() || !arenaPrompt().trim()}
                  onClick={() => void runArena()}
                >
                  {arenaRunning() ? "Running…" : "Run on all"}
                </button>
              </div>
              <Show when={Object.keys(arenaResults()).length > 0}>
                <div style={{ display: "grid", "grid-template-columns": `repeat(${Math.min(props.models.length, 4)}, minmax(0, 1fr))`, gap: "8px", "margin-top": "10px" }}>
                  <For each={props.models}>
                    {(m) => {
                      const entry = () => arenaResults()[modelRef(m)];
                      return (
                        <div style={{ border: "1px solid var(--ms-border)", "border-radius": "6px", padding: "8px", display: "flex", "flex-direction": "column", gap: "4px", "min-width": 0 }}>
                          <div style={{ display: "flex", "justify-content": "space-between", "align-items": "center", gap: "4px", "font-size": "11.5px" }}>
                            <strong style={{ overflow: "hidden", "text-overflow": "ellipsis", "white-space": "nowrap" }}>{m.name}</strong>
                            <Show when={entry()?.latencyMs != null}>
                              <span class="ms-badge ms-badge-info">
                                {entry()!.latencyMs}ms{entry()?.approxTokPerSec != null ? ` · ~${entry()!.approxTokPerSec} t/s` : ""}
                              </span>
                            </Show>
                          </div>
                          <Show when={entry()?.status === "running"}>
                            <div style={{ "font-size": "11.5px", color: "var(--ms-muted)" }}>Generating…</div>
                          </Show>
                          <Show when={entry()?.status === "done"}>
                            <pre style={{ margin: 0, "white-space": "pre-wrap", "overflow-wrap": "anywhere", "font-size": "11.5px", "max-height": "220px", overflow: "auto", "font-family": "inherit" }}>
                              {entry()!.text}
                            </pre>
                          </Show>
                          <Show when={entry()?.status === "error"}>
                            <div class="ms-alert ms-alert-danger" style={{ "font-size": "11px" }}>
                              {entry()!.error}
                            </div>
                          </Show>
                        </div>
                      );
                    }}
                  </For>
                </div>
              </Show>
            </div>
          </Show>
        </div>
      </div>
    </div>
  );
}
