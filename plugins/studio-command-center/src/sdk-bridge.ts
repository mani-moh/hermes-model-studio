import type { HermesDashboardSDK } from "./env.d.ts";

export interface RuntimeReactBridge {
  createElement: (
    type: string | ((props: any) => any),
    props?: Record<string, unknown> | null,
    ...children: unknown[]
  ) => any;
  Fragment: unknown;
  useState: <T>(initial: T | (() => T)) => [T, (next: T | ((prev: T) => T)) => void];
  useEffect: (effect: () => void | (() => void), deps?: readonly unknown[]) => void;
  useMemo: <T>(factory: () => T, deps: readonly unknown[]) => T;
  useCallback: <T extends (...args: any[]) => any>(fn: T, deps: readonly unknown[]) => T;
  useRef: <T>(initial: T) => { current: T };
  fetchJSON: <T = unknown>(url: string, init?: RequestInit) => Promise<T>;
  notify: (message: string, kind: "success" | "error" | "info") => void;
  openPath?: (path: string) => void;
}

let activeBridge: RuntimeReactBridge | null = null;

export function setRuntimeBridge(bridge: RuntimeReactBridge): void {
  activeBridge = bridge;
}

export function getRuntimeBridge(): RuntimeReactBridge {
  if (activeBridge) return activeBridge;
  const sdk = typeof window !== "undefined" ? window.__HERMES_PLUGIN_SDK__ : undefined;
  if (sdk) {
    activeBridge = createBridgeFromDashboardSDK(sdk);
    return activeBridge;
  }
  throw new Error("Studio Command Center runtime bridge has not been initialized.");
}

export function createBridgeFromDashboardSDK(sdk: HermesDashboardSDK): RuntimeReactBridge {
  return {
    createElement: sdk.React.createElement.bind(sdk.React),
    Fragment: sdk.React.Fragment ?? "div",
    useState: sdk.hooks.useState,
    useEffect: sdk.hooks.useEffect,
    useMemo: sdk.hooks.useMemo,
    useCallback: sdk.hooks.useCallback,
    useRef: sdk.hooks.useRef,
    fetchJSON: (url, init) => sdk.fetchJSON(url, init),
    notify: (message, kind) => {
      // Local toast state inside CommandCenterApp renders user-visible feedback;
      // log errors cleanly as fallback without throwing.
      if (kind === "error" && typeof console !== "undefined") {
        console.warn("[studio-command-center]", message);
      }
    },
  };
}

export function h(
  type: string | ((props: any) => any),
  props?: Record<string, unknown> | null,
  ...children: unknown[]
): any {
  return getRuntimeBridge().createElement(type, props ?? null, ...children);
}

export function useState<T>(initial: T | (() => T)) {
  return getRuntimeBridge().useState(initial);
}

export function useEffect(effect: () => void | (() => void), deps?: readonly unknown[]) {
  return getRuntimeBridge().useEffect(effect, deps);
}

export function useMemo<T>(factory: () => T, deps: readonly unknown[]) {
  return getRuntimeBridge().useMemo(factory, deps);
}

export function useCallback<T extends (...args: any[]) => any>(fn: T, deps: readonly unknown[]) {
  return getRuntimeBridge().useCallback(fn, deps);
}

export function useRef<T>(initial: T) {
  return getRuntimeBridge().useRef(initial);
}
