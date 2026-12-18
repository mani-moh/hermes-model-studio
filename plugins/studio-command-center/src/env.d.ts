// Typed contract for Hermes Dashboard Plugin SDK globals (window.__HERMES_PLUGIN_SDK__).

export interface HermesDashboardSDK {
  readonly sdkVersion?: string;
  React: {
    createElement: (
      type: string | ((props: any) => any),
      props?: Record<string, unknown> | null,
      ...children: unknown[]
    ) => any;
    Fragment?: unknown;
  };
  hooks: {
    useState: <T>(initial: T | (() => T)) => [T, (next: T | ((prev: T) => T)) => void];
    useEffect: (effect: () => void | (() => void), deps?: readonly unknown[]) => void;
    useCallback: <T extends (...args: any[]) => any>(fn: T, deps: readonly unknown[]) => T;
    useMemo: <T>(factory: () => T, deps: readonly unknown[]) => T;
    useRef: <T>(initial: T) => { current: T };
    useToast?: () => {
      showToast: (message: string, type: "success" | "error") => void;
      toast: { message: string; type: "success" | "error" } | null;
    };
  };
  api?: Record<string, (...args: any[]) => Promise<any>>;
  fetchJSON: <T = unknown>(
    url: string,
    init?: RequestInit,
    options?: { allowUnauthorized?: boolean },
  ) => Promise<T>;
  authedFetch?: (url: string, init?: RequestInit) => Promise<Response>;
  buildWsUrl?: (path: string, params?: Record<string, string>) => Promise<string>;
  components?: Record<string, (props: any) => any>;
  utils?: {
    cn?: (...classes: Array<string | false | null | undefined>) => string;
    timeAgo?: (ts: number) => string;
    isoTimeAgo?: (iso: string) => string;
  };
}

export interface HermesDashboardPluginRegistry {
  register(name: string, component: (props?: any) => any): void;
  registerSlot?(plugin: string, slot: string, component: (props?: any) => any): void;
}

declare global {
  interface Window {
    __HERMES_PLUGIN_SDK__?: HermesDashboardSDK;
    __HERMES_PLUGINS__?: HermesDashboardPluginRegistry;
  }
}
