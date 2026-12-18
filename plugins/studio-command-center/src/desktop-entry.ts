import * as React from "react";
import {
  PALETTE_AREA,
  ROUTES_AREA,
  SIDEBAR_NAV_AREA,
  host,
  type HermesPlugin,
  type PluginContext,
} from "@hermes/plugin-sdk";
import {
  createDesktopFetchJSON,
  mapApiUrlToPluginRestPath,
  setRuntimeBridge,
} from "./sdk-bridge.ts";
import { CommandCenterApp } from "./components/CommandCenterApp.ts";
import commandCenterCss from "./styles/command-center.css?raw";

export { createDesktopFetchJSON, mapApiUrlToPluginRestPath };

const ROUTE_PATH = "/studio-command-center";
const STYLE_ELEMENT_ID = "scc-desktop-styles";

function ensureStylesInjected(): () => void {
  if (typeof document === "undefined" || !document.head) return () => {};
  let el = document.getElementById(STYLE_ELEMENT_ID);
  if (!el) {
    el = document.createElement("style");
    el.id = STYLE_ELEMENT_ID;
    el.textContent = commandCenterCss;
    document.head.appendChild(el);
  }
  return () => {
    const existing = document.getElementById(STYLE_ELEMENT_ID);
    if (existing) existing.remove();
  };
}

function DesktopCommandCenterPage() {
  return React.createElement(
    "div",
    { style: { height: "100%", minHeight: 0, overflow: "auto" } },
    React.createElement(CommandCenterApp, null),
  );
}

const plugin: HermesPlugin = {
  id: "studio-command-center",
  name: "Studio Command Center",
  description: "Live specialist roster, interactive Kanban & Oracle bridge health board, cost & telemetry console, and operator action center.",
  register(ctx: PluginContext) {
    const desktopFetchJSON = createDesktopFetchJSON(
      typeof ctx.rest === "function" ? ctx.rest.bind(ctx) : undefined,
    );
    setRuntimeBridge({
      createElement: (type, props, ...children) => React.createElement(type, props, ...(children as React.ReactNode[])),
      Fragment: React.Fragment,
      useState: React.useState,
      useEffect: React.useEffect,
      useMemo: React.useMemo,
      useCallback: React.useCallback,
      useRef: React.useRef,
      fetchJSON: desktopFetchJSON,
      streamDisabled: true,
      notify: (message, kind) => {
        host.notify?.({ kind, message });
      },
      openPath: (path) => host.navigate?.(path),
    });

    const removeStyles = ensureStylesInjected();
    const disposers = [
      ctx.register({
        id: "page",
        area: ROUTES_AREA,
        data: { path: ROUTE_PATH },
        render: () => React.createElement(DesktopCommandCenterPage, null),
      }),
      ctx.register({
        id: "nav",
        area: SIDEBAR_NAV_AREA,
        data: { path: ROUTE_PATH, label: "Command Center", codicon: "pulse" },
      }),
      ctx.register({
        id: "open-command-center",
        area: PALETTE_AREA,
        data: {
          id: "studio-command-center.open",
          label: "Open Studio Command Center",
          keywords: ["studio", "command", "telemetry", "kanban", "roster", "approvals"],
          run: () => host.navigate?.(ROUTE_PATH),
        },
      }),
    ];

    ctx.onDispose(() => {
      for (const dispose of disposers) dispose();
      removeStyles();
    });
  },
};

export default plugin;
