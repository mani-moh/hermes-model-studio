import { createBridgeFromDashboardSDK, h, setRuntimeBridge, useEffect, useState } from "./sdk-bridge.ts";
import { CommandCenterApp } from "./components/CommandCenterApp.ts";

const PLUGIN_NAME = "studio-command-center";

function PendingApprovalsHeaderBanner() {
  const [pendingCount, setPendingCount] = useState(0);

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
          const count = list.filter((item: any) => !item?.status || item.status === "pending").length;
          setPendingCount(count);
        })
        .catch(() => {
          if (active) setPendingCount(0);
        });
    };
    poll();
    const timer = setInterval(poll, 30_000);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, []);

  if (pendingCount <= 0) return null;
  return h(
    "div",
    { className: "scc-slot-banner", role: "status" },
    h(
      "span",
      null,
      `Studio Command Center: ${pendingCount} pending model/provider approval${pendingCount === 1 ? "" : "s"} awaiting operator review.`,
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
