import { createBridgeFromDashboardSDK, h, setRuntimeBridge, useEffect, useState } from "./sdk-bridge.ts";
import { CommandCenterApp } from "./components/CommandCenterApp.ts";

const PLUGIN_NAME = "studio-command-center";

function PendingApprovalsHeaderBanner() {
  const [summary, setSummary] = useState({ pending: 0, review: 0, blocked: 0 });

  useEffect(() => {
    let active = true;
    const sdk = typeof window !== "undefined" ? window.__HERMES_PLUGIN_SDK__ : undefined;
    if (!sdk?.fetchJSON) return;
    const poll = () => {
      sdk
        .fetchJSON<any>("/api/plugins/studio-telemetry/approvals")
        .then((res) => {
          if (!active) return;
          const list = Array.isArray(res?.approvals)
            ? res.approvals
            : Array.isArray(res?.pending)
              ? res.pending
              : Array.isArray(res)
                ? res
                : [];
          const pendingItems = list.filter((item: any) => !item?.status || item.status === "pending");
          let review = 0;
          let blocked = 0;
          for (const item of pendingItems) {
            const impact = String(item?.estimated_impact ?? item?.estimatedImpact ?? "").toLowerCase();
            const kind = String(item?.gate_kind ?? item?.task_status ?? "").toLowerCase();
            if (kind === "review" || impact.includes("kanban:review")) review += 1;
            else if (kind === "blocked" || impact.includes("kanban:blocked") || item?.block_kind) blocked += 1;
          }
          setSummary({ pending: pendingItems.length, review, blocked });
        })
        .catch(() => {
          if (active) setSummary({ pending: 0, review: 0, blocked: 0 });
        });
    };
    poll();
    const timer = setInterval(poll, 30_000);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, []);

  if (summary.pending <= 0) return null;
  const detailParts: string[] = [];
  if (summary.review > 0) detailParts.push(`${summary.review} review`);
  if (summary.blocked > 0) detailParts.push(`${summary.blocked} blocked`);
  const detailSuffix = detailParts.length > 0 ? ` (${detailParts.join(", ")})` : "";
  return h(
    "div",
    { className: "scc-slot-banner", role: "status" },
    h(
      "span",
      null,
      `Studio Command Center: ${summary.pending} pending approval${summary.pending === 1 ? "" : "s"}${detailSuffix} awaiting operator review.`,
    ),
    h(
      "a",
      {
        href: "/studio-command-center",
        style: { color: "inherit", textDecoration: "underline" },
      },
      "Open Action Center",
    ),
  );
}

function StudioCommandCenterPage() {
  const sdk = typeof window !== "undefined" ? window.__HERMES_PLUGIN_SDK__ : undefined;
  if (sdk) setRuntimeBridge(createBridgeFromDashboardSDK(sdk));
  return h(CommandCenterApp, null);
}

export function registerDashboardPlugin(): boolean {
  if (typeof window === "undefined") return false;
  const sdk = window.__HERMES_PLUGIN_SDK__;
  const registry = window.__HERMES_PLUGINS__;
  if (!sdk || !registry) return false;
  setRuntimeBridge(createBridgeFromDashboardSDK(sdk));
  registry.register(PLUGIN_NAME, StudioCommandCenterPage);
  if (typeof registry.registerSlot === "function") {
    registry.registerSlot(PLUGIN_NAME, "header-banner", PendingApprovalsHeaderBanner);
  }
  return true;
}

registerDashboardPlugin();
