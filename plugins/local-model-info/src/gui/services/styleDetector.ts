import {
  STYLE_PROBES,
  classifyStyleResponses,
  type StyleClassificationResult,
  type StyleProbeResponses,
  type StyleTemplate,
} from "../../shared/style-classifier.js";
import type { CheckProgress } from "../../shared/types.js";
import { extractFailureReason, resolveGenerateText, sleep } from "./detector.js";

const STYLE_TIMEOUT_MS = 6 * 150_000;

export async function runStyleCheck(options: {
  readonly session: { readonly directory: string; readonly server: { readonly client: any } };
  readonly model: { readonly providerID: string; readonly id: string; readonly name?: string; readonly variant?: string };
  readonly ref: string;
  readonly bank: readonly StyleTemplate[];
  readonly source: "manual" | "pill";
  readonly signal?: AbortSignal;
  readonly onProgress?: (progress: CheckProgress) => void;
  readonly onClearProgress?: () => void;
}): Promise<StyleClassificationResult> {
  const { session, model, ref, bank } = options;
  const startedAt = Date.now();
  const timeoutController = new AbortController();
  const signal = options.signal ? AbortSignal.any([options.signal, timeoutController.signal]) : timeoutController.signal;
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    timeoutController.abort();
  }, STYLE_TIMEOUT_MS);

  const generateText = resolveGenerateText(session);
  let doneCount = 0;
  const callProbe = async (prompt: string): Promise<string> => {
    signal.throwIfAborted();
    const { providerID, id, variant } = model;
    let res = await generateText({ prompt, model:{providerID,id,variant} }, {location:{directory:session.directory},signal});
    if (res?.error?.status === 503) {
      await sleep(1200,signal);
      res = await generateText({prompt,model:{providerID,id,variant}}, {location:{directory:session.directory},signal});
    }
    if (!res?.ok) throw Object.assign(new Error("Probe failed"),res?.error);
    return typeof res.text === "string" ? res.text.trim() : "";
  };

  try {
    options.onProgress?.({
      ref,
      method: "style",
      stage: "sampling",
      samplesDone: 0,
      samplesTotal: STYLE_PROBES.length,
      startedAt,
    });

    const responses: StyleProbeResponses = {};
    const errors: string[] = [];
    const queue = [...STYLE_PROBES];
    for (const probe of queue) {
      try {
        const text = await callProbe(probe.prompt);
        if (text) responses[probe.id] = text;
        else errors.push(`${probe.id}: empty`);
      } catch (err: any) {
        errors.push(`${probe.id}: ${extractFailureReason(err, "model")}`);
        break;
      } finally {
        doneCount++;
        options.onProgress?.({
          ref,
          method: "style",
          stage: "sampling",
          samplesDone: doneCount,
          samplesTotal: STYLE_PROBES.length,
          startedAt,
        });
      }
    }

    if (timedOut) {
      throw Object.assign(new Error("Style check timed out"), { checkTimeout: true, checkStage: "model" });
    }

    options.onProgress?.({
      ref,
      method: "style",
      stage: "scoring",
      samplesDone: STYLE_PROBES.length,
      samplesTotal: STYLE_PROBES.length,
      startedAt,
    });

    const result = classifyStyleResponses(model, responses, bank, {
      durationMs: Date.now() - startedAt,
      checkedAt: Date.now(),
    });
    if (result.decision === "failed" && errors.length) {
      return { ...result, errorMessage: `${result.errorMessage ?? ""} (${errors[0]})`.trim().slice(0, 220) };
    }
    return result;
  } finally {
    clearTimeout(timer);
    options.onClearProgress?.();
  }
}
