import {verificationVerdict} from "../../shared/verification.js";
import { Show } from "solid-js";
import { stringArray } from "../../shared/verification-arrays.js";
import type { CcfpResult, CheckProgress, StyleClassificationResult, VerificationRecord } from "../../shared/types.js";
import { shortFailureReason } from "../services/detector.js";

export function CcfpBadge(props: {
  readonly ccfp?: CcfpResult;
  readonly compact?: boolean;
}) {
  return (
    <Show when={props.ccfp}>
      {(c) => {
        const res = c();
        const reasons = stringArray(res.reasons);
        const capPct = res.capabilityScore != null ? Math.round(res.capabilityScore * 100) : null;
        const cut = res.estimatedCutoff ? ` · dated ${res.estimatedCutoff}` : "";
        const tip = [
          `CCFingerprint v${res.datasetVersion} (${res.datasetUpdated})`,
          capPct != null ? `Capability: ${capPct}% (${res.capabilityPassed}/${res.capabilityTotal})` : null,
          res.estimatedCutoff ? `Latest correct dated answer: ${res.estimatedCutoff}` : null,
          res.declaredIdentity ? `Declared: ${res.declaredIdentity}` : null,
          reasons.length ? reasons.join(" · ") : null,
          res.errorMessage ? `Error: ${res.errorMessage}` : null,
        ]
          .filter(Boolean)
          .join(" | ");

        if (res.decision === "match") {
          return (
            <span class="ms-badge ms-badge-success" title={tip}>
              {props.compact
                ? `Cap ${capPct != null ? `${capPct}%` : "OK"}${cut}`
                : `✓ Cap ${capPct ?? "—"}%${cut}`}
            </span>
          );
        }
        if (res.decision === "mismatch") {
          return (
            <span class="ms-badge ms-badge-danger" title={tip}>
              {props.compact
                ? `⚠ ${res.declaredIdentity || "Mismatch"}`
                : `⚠ Suspect: ${res.declaredIdentity || reasons[0] || "Mismatch"}`}
            </span>
          );
        }
        if (res.decision === "degraded") {
          return (
            <span class="ms-badge ms-badge-warn" title={tip}>
              {props.compact ? `~ Degraded ${capPct ?? 0}%` : `~ Degraded (${capPct ?? 0}% cap)`}
            </span>
          );
        }
        if (res.decision === "unknown") {
          return (
            <span class="ms-badge ms-badge-warn" title={tip}>
              Capabilities inconclusive
            </span>
          );
        }
        return (
          <span class="ms-badge ms-badge-danger" title={tip}>
            {`Failed: ${shortFailureReason(res.errorMessage)}`}
          </span>
        );
      }}
    </Show>
  );
}

export function StyleBadge(props: {
  readonly style?: StyleClassificationResult;
  readonly compact?: boolean;
}) {
  return (
    <Show when={props.style}>
      {(s) => {
        const res = s();
        const simPct = res.topSimilarity != null ? Math.round(res.topSimilarity * 100) : null;
        const name = res.topDisplayName || res.topModel;
        if (res.decision === "match" && name) {
          return (
            <span
              class="ms-badge ms-badge-success"
              title={`Style classifier match: ${name} (${simPct ?? 0}% cosine similarity, ${res.probesAnswered}/${res.probesTotal} probes)`}
            >
              {props.compact ? `✓ ${name} ${simPct ?? 0}%` : `✓ ${name} · ${simPct ?? 0}%`}
            </span>
          );
        }
        if (res.decision === "mismatch" && name) {
          return (
            <span
              class="ms-badge ms-badge-danger"
              title={`Style mismatch: closest to ${name} (${simPct ?? 0}% sim${res.claimedSimilarity != null ? `, claimed ${Math.round(res.claimedSimilarity * 100)}%` : ""})`}
            >
              {props.compact ? `⚠ ${name} ${simPct ?? 0}%` : `⚠ Suspect: ${name} (${simPct ?? 0}%)`}
            </span>
          );
        }
        if (res.decision === "low_confidence" && name) {
          return (
            <span
              class="ms-badge ms-badge-warn"
              title={`Style low confidence: ${name} (${simPct ?? 0}% sim)`}
            >
              {props.compact ? `~ ${name} ${simPct ?? 0}%` : `~ ${name} · ${simPct ?? 0}%`}
            </span>
          );
        }
        if (res.decision === "unknown_model") {
          return (
            <span
              class="ms-badge"
              title={`Not in style reference bank${name ? ` (closest: ${name} ${simPct ?? 0}%)` : ""}. Save as reference to enroll this model.`}
            >
              {props.compact ? "? Unenrolled" : `? New / Unenrolled${simPct != null ? ` (${simPct}%)` : ""}`}
            </span>
          );
        }
        return (
          <span class="ms-badge ms-badge-danger" title={res.errorMessage || "Style check failed"}>
            {`Style failed: ${shortFailureReason(res.errorMessage)}`}
          </span>
        );
      }}
    </Show>
  );
}

export function VerificationBadge(props: {
  readonly record?: VerificationRecord;
  readonly progress?: CheckProgress;
  readonly compact?: boolean;
  readonly currentRouteFingerprint?: string | null;
}) {
  const isRouteStale = () => {
    const recFp = props.record?.provenance?.routeFingerprint;
    const curFp = props.currentRouteFingerprint;
    return Boolean(recFp && curFp && recFp !== curFp);
  };
  return (
    <Show when={props.progress || props.record}>
      {(() => {
        const staleTag = isRouteStale() ? (
          <span
            class="ms-badge ms-badge-warn"
            style={{ "margin-left": "4px" }}
            title="Provider URL, active API key, or protocol changed since this model was verified — re-verify."
          >
            {props.compact ? "⟳ Stale" : "⟳ Stale route — re-verify"}
          </span>
        ) : null;
        const prog = props.progress;
        if (prog) {
          const prefix =
            prog.method === "ccfp"
              ? "CCFP "
              : prog.method === "style"
                ? "Style "
                : prog.method === "both"
                  ? "Check "
                  : "";
          const text =
            prog.stage === "detector"
              ? "Detector…"
              : prog.stage === "sampling"
                ? `${prefix}${prog.samplesDone}/${prog.samplesTotal}…`
                : `${prefix}Scoring…`;
          return (
            <span class="ms-badge ms-badge-info" title="Model identity verification in progress">
              {text}
            </span>
          );
        }
        const rec = props.record!;
        const when = rec.checkedAt ? new Date(rec.checkedAt).toLocaleString() : "unknown";
        const verdict = verificationVerdict(rec);
        const detail = rec.label ? ` · ${rec.label}${rec.probability != null ? ` ${Math.round(rec.probability*100)}%` : ''}` : '';
        return <>
          <span class={`ms-badge ms-badge-${isRouteStale() ? 'warn' : verdict.tone}`}
            title={`${verdict.label}${detail} · ${when} · scores are relative to the reference bank`}>
            {isRouteStale() ? 'Historical result' : verdict.label}
          </span>{staleTag}
        </>;
      })()}
    </Show>
  );
}
