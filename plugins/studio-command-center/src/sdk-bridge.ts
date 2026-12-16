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
  streamDisabled?: boolean;
}

export type PluginRestFn = <T = unknown>(
  path: string,
  options?: { method?: string; body?: unknown; timeoutMs?: number },
) => Promise<T>;

export interface DesktopFetchOptions {
  readonly fetchImpl?: typeof fetch;
  readonly getProtocol?: () => string | null;
}

const PLUGIN_REST_PREFIX_MAPPINGS: ReadonlyArray<{
  readonly from: string;
  readonly to: string;
  readonly requireSlash: boolean;
}> = [
  { from: "/api/plugins/studio-telemetry/", to: "/proxy/telemetry/", requireSlash: true },
  { from: "/api/plugins/kanban/", to: "/proxy/kanban/", requireSlash: true },
  { from: "/api/plugins/model-studio/rpc", to: "/proxy/model-studio/rpc", requireSlash: false },
  { from: "/api/analytics/usage", to: "/proxy/analytics/usage", requireSlash: false },
  { from: "/api/logs", to: "/proxy/logs", requireSlash: false },
  { from: "/api/dashboard/plugins/rescan", to: "/proxy/plugins/rescan", requireSlash: false },
];

export function mapApiUrlToPluginRestPath(url: string): string | null {
  if (typeof url !== "string" || !url.startsWith("/")) return null;
  for (const mapping of PLUGIN_REST_PREFIX_MAPPINGS) {
    if (!url.startsWith(mapping.from)) continue;
    const rest = url.slice(mapping.from.length);
    if (mapping.requireSlash) {
      if (!rest) return null;
      return `${mapping.to}${rest}`;
    }
    if (rest === "" || rest.startsWith("?") || rest.startsWith("/")) {
      return `${mapping.to}${rest}`;
    }
  }
  return null;
}

function parseJsonRequestBody(rawBody: BodyInit | null | undefined): unknown {
  if (rawBody === undefined || rawBody === null) return undefined;
  if (typeof rawBody === "string") {
    if (!rawBody.trim()) return undefined;
    try {
      return JSON.parse(rawBody);
    } catch {
      return rawBody;
    }
  }
  return rawBody;
}

export function isHttpOriginProtocol(protocol: string | null | undefined): boolean {
  return typeof protocol === "string" && /^https?:$/i.test(protocol);
}

export function createDesktopFetchJSON(
  restFn?: PluginRestFn,
  options: DesktopFetchOptions = {},
): <T = unknown>(url: string, init?: RequestInit) => Promise<T> {
  const getProtocol =
    options.getProtocol ??
    (() => (typeof window !== "undefined" && window.location?.protocol ? window.location.protocol : null));

  return async function desktopFetchJSON<T = unknown>(url: string, init?: RequestInit): Promise<T> {
    if (typeof restFn === "function") {
      const mappedPath = mapApiUrlToPluginRestPath(url);
      if (!mappedPath) {
        throw new Error(`Unsupported Desktop REST route: ${url}`);
      }
      const method = (init?.method ?? "GET").toUpperCase();
      const parsedBody = parseJsonRequestBody(init?.body);
      const restOptions: { method: string; body?: unknown } =
        parsedBody !== undefined ? { method, body: parsedBody } : { method };
      return restFn<T>(mappedPath, restOptions);
    }

    const protocol = getProtocol();
    if (!isHttpOriginProtocol(protocol)) {
      throw new Error(
        `Desktop SDK ctx.rest is unavailable on non-HTTP origin (${protocol ?? "unknown"}) for ${url}`,
      );
    }

    const fetchImpl = options.fetchImpl ?? (typeof fetch === "function" ? fetch : undefined);
    if (!fetchImpl) {
      throw new Error(`fetch is unavailable for ${url}`);
    }
    const res = await fetchImpl(url, {
      credentials: "same-origin",
      ...init,
      headers: {
        Accept: "application/json",
        ...(init?.headers ?? {}),
      },
    });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new Error(`${res.status}: ${text || res.statusText}`);
    }
    return (await res.json()) as T;
  };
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
