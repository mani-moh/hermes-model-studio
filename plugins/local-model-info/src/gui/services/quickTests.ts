import { describeFailure, failureOf, FAILURE_LIMIT, summarizeQuickTest } from "../../shared/quick-test.js";
import { createStore, reconcile } from "solid-js/store";
import { modelRef } from "../../shared/explorer.js";
import type { CatalogModel, QuickTestInput, QuickTestRecord } from "../../shared/types.js";

// Allow the bridge's 240s provider deadline plus startup and transport overhead.
const QUICK_TEST_TIMEOUT_MS = 270_000;
type Result = {
  status: "running" | "success" | "error";
  text?: string;
  checkedAt?: number;
  tokensPerSecond?: number;
  httpStatus?: number;
  unsaved?: boolean;
  failures?: readonly ReturnType<typeof describeFailure>[];
};

function display(record: QuickTestRecord): Result {
  const { status, checkedAt, tokensPerSecond, httpStatus } = record;
  const history = record.failures?.length ? record.failures : status === "error" ? [failureOf(record)] : [];
  const failures = history.slice(0, FAILURE_LIMIT).map(describeFailure);
  let text: string;
  if (status === "success") {
    text = [record.completionTokens != null && `${record.completionTokens} ${record.estimated ? "estimated " : ""}tokens`,
      tokensPerSecond != null && `${Math.round(tokensPerSecond)} t/s avg`].filter(Boolean).join(" · ");
  } else if (record.timeout) {
    text = `Timed out after ${QUICK_TEST_TIMEOUT_MS / 1000}s. No fallback model was tried.`;
  } else {
    text = (httpStatus ? `HTTP ${httpStatus}: ` : "") + failures[0].detail;
  }
  return { status, text, checkedAt, tokensPerSecond, httpStatus, failures };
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
    const earlier = [...(quickTestResults[ref]?.failures ?? [])];
    setResults(ref, { status: "running", failures: earlier });
    const target = { providerID: model.providerID, modelID: model.id };
    const timeout = new AbortController();
    const timer = setTimeout(() => timeout.abort(), QUICK_TEST_TIMEOUT_MS);
    const started = Date.now();
    let summary: QuickTestInput;
    try {
      const response = await client.generateText({
        prompt: "Reply with exactly OK.", maxOutputTokens: 12,
        model: { providerID: model.providerID, id: model.id },
      }, { ...options, signal: AbortSignal.any([timeout.signal, lifetime]) });
      summary = summarizeQuickTest(target, response, started);
    } catch {
      const timedOut = timeout.signal.aborted || Date.now() - started >= QUICK_TEST_TIMEOUT_MS;
      summary = { ...target, status: "error", timeout: timedOut,
        diagnostic: { hint: timedOut ? "timeout" : "transport", elapsedMs: Math.max(0, Date.now() - started) } };
    } finally {
      clearTimeout(timer);
    }
    if (lifetime.aborted) return;
    try {
      const { record } = await client.quickTestSave(summary, options);
      if (!record?.checkedAt) throw new Error("Save failed");
      setResults(ref, reconcile(display(record)));
    } catch {
      const local = { ...summary, checkedAt: Date.now() };
      const latest = summary.status === "error" ? [failureOf(local, summary.diagnostic)] : [];
      const result = display({ ...local, failures: latest });
      setResults(ref, reconcile({ ...result, failures: [...(result.failures ?? []), ...earlier].slice(0, FAILURE_LIMIT), unsaved: true }));
    }
  }
  return { quickTestResults, loadQuickTests, runQuickTest };
}
