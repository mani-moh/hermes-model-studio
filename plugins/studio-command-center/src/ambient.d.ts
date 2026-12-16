// Ambient module declarations for external host-provided modules and raw CSS imports.

declare module "*.css?raw" {
  const cssText: string;
  export default cssText;
}

declare module "react" {
  export type ReactNode =
    | string
    | number
    | boolean
    | null
    | undefined
    | ReactElement
    | readonly ReactNode[];
  export interface ReactElement {
    type: unknown;
    props: Record<string, unknown>;
    key: string | number | null;
  }
  export type ComponentType<P = Record<string, unknown>> = (props: P) => ReactNode;
  export function createElement(
    type: string | ComponentType<any>,
    props?: Record<string, unknown> | null,
    ...children: ReactNode[]
  ): ReactElement;
  export const Fragment: unknown;
  export function useState<T>(initial: T | (() => T)): [T, (next: T | ((prev: T) => T)) => void];
  export function useEffect(effect: () => void | (() => void), deps?: readonly unknown[]): void;
  export function useMemo<T>(factory: () => T, deps: readonly unknown[]): T;
  export function useCallback<T extends (...args: any[]) => any>(fn: T, deps: readonly unknown[]): T;
  export function useRef<T>(initial: T): { current: T };
}

declare module "@hermes/plugin-sdk" {
  export interface PluginContribution {
    id: string;
    area: string;
    title?: string;
    order?: number;
    render?: () => unknown;
    data?: Record<string, unknown>;
  }
  export interface PluginContext {
    readonly source: string;
    register(contribution: PluginContribution): () => void;
    onDispose(cleanup: () => void): void;
    rest<T>(path: string, options?: { method?: string; body?: unknown; timeoutMs?: number }): Promise<T>;
  }
  export interface HermesPlugin {
    id: string;
    name?: string;
    description?: string;
    register(ctx: PluginContext): void;
  }
  export interface HermesHost {
    notify?(input: { kind: "info" | "success" | "error" | "warning"; message: string }): void;
    navigate?(path: string): void;
  }
  export const host: HermesHost;
  export const ROUTES_AREA: string;
  export const SIDEBAR_NAV_AREA: string;
  export const PALETTE_AREA: string;
}
