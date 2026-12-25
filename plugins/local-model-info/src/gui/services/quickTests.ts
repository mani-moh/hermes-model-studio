import { createStore, reconcile } from "solid-js/store";
import { modelRef } from "../../shared/explorer.js";
import type { CatalogModel, QuickTestRecord } from "../../shared/types.js";

// Allow the bridge's 240s provider deadline plus startup and transport overhead.
const QUICK_TEST_TIMEOUT_MS = 270_000;
type Summary = Omit<QuickTestRecord, "checkedAt">;
type Result = {
  status: "running" | "success" | "error";
  text?: string;
  checkedAt?: number;
  tokensPerSecond?: number;
  httpStatus?: number;
  unsaved?: boolean;
};

function display(record: QuickTestRecord): Result {
  const { status, checkedAt, tokensPerSecond, httpStatus } = record;
  let text: string;
  if (status === "success") {
    text = [record.completionTokens != null && `${record.completionTokens} ${record.estimated ? "estimated " : ""}tokens`,
      tokensPerSecond != null && `${Math.round(tokensPerSecond)} t/s avg`].filter(Boolean).join(" · ");
  } else if (record.timeout) {
    text = `Timed out after ${QUICK_TEST_TIMEOUT_MS / 1000}s. No fallback model was tried.`;
  } else {
    const detail = httpStatus === 401 || httpStatus === 403 ? "Provider authentication failed. Check its local credentials."
      : httpStatus === 429 ? "Rate limit reached." : "The selected model did not complete the quick test.";
    text = (httpStatus ? `HTTP ${httpStatus}: ` : "") + detail;
  }
  return { status, text, checkedAt, tokensPerSecond, httpStatus };
}

export function createQuickTests(client: any, directory: string, lifetime: AbortSignal) {
  const [quickTestResults, setResults] = createStore<Record<string, Result>>({});
  const options = { location: { directory } };
  let loadSeq = 0;
  async function loadQuickTests() {
    const seq = ++loadSeq;
    try {
      const { records } = await client.quickTestList({}, options) as { records: Record<string, QuickTestRecord> };
      if (seq !== loadSeq || lifetime.aborted || !records) return;
      for (const [ref, row] of Object.entries(records)) {
        const current = quickTestResults[ref];
        if (current?.status === "running" || current?.unsaved || (current?.checkedAt ?? 0) >= row.checkedAt) continue;
        if (ref === modelRef({ providerID: row.providerID, id: row.modelID })) setResults(ref, reconcile(display(row)));
      }
    } catch { /* Offline or older server: keep the latest in-memory results. */ }
  }

  async function runQuickTest(model: CatalogModel) {
    const ref = modelRef(model);
    if (model.missingFromProvider || lifetime.aborted || quickTestResults[ref]?.status === "running") return;
    setResults(ref, reconcile({ status: "running" } as Result));
    const target = { providerID: model.providerID, modelID: model.id };
    const timeout = new AbortController();
    const timer = setTimeout(() => timeout.abort(), QUICK_TEST_TIMEOUT_MS);
    const started = Date.now();
    let summary: Summary;
    try {
      const response = await client.generateText({
        prompt: "Reply with exactly OK.", maxOutputTokens: 12,
        model: { providerID: model.providerID, id: model.id },
      }, { ...options, signal: AbortSignal.any([timeout.signal, lifetime]) });
      if (response?.ok === true && typeof response.text === "string" && response.text.trim()) {
        const metrics = response.metrics;
        const counted = Number.isSafeInteger(metrics?.completionTokens) && metrics.completionTokens >= 0;
        const completionTokens = counted ? metrics.completionTokens : Math.max(1, Math.ceil(response.text.length / 4));
        const tokensPerSecond = Number.isFinite(metrics?.tokensPerSecond) && metrics.tokensPerSecond >= 0
          ? metrics.tokensPerSecond : completionTokens * 1000 / Math.max(1, Date.now() - started);
        summary = { ...target, status: "success", completionTokens, tokensPerSecond,
          estimated: !counted || metrics?.tokenCountSource === "estimated" };
      } else {
        const code = response?.error?.status;
        summary = { ...target, status: "error", ...(Number.isInteger(code) && code >= 100 && code <= 599 ? { httpStatus: code } : {}) };
      }
    } catch {
      summary = { ...target, status: "error", timeout: timeout.signal.aborted };
    } finally {
      clearTimeout(timer);
    }
    if (lifetime.aborted) return;
    try {
      const { record } = await client.quickTestSave(summary, options);
      if (!record?.checkedAt) throw new Error("Save failed");
      setResults(ref, reconcile(display(record)));
    } catch {
      setResults(ref, reconcile({ ...display({ ...summary, checkedAt: Date.now() }), unsaved: true }));
    }
  }
  return { quickTestResults, loadQuickTests, runQuickTest };
}
