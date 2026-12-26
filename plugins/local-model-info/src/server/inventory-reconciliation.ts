import type { NativeModelSpec } from "./discovery.js";

export interface ModelInventory {
  readonly models: NativeModelSpec[];
  readonly missing?: NativeModelSpec[];
}

// Only models in `models` are eligible for registration with the host. An
// incomplete response is positive evidence only: it cannot withdraw a route.
export function reconcileInventory(previous: ModelInventory | undefined, listed: NativeModelSpec[], complete: boolean): ModelInventory {
  if (!previous) return { models: listed };
  const ids = new Set(listed.map(model => model.id));
  const missing = previous.missing?.filter(model => !ids.has(model.id)) ?? [];
  const absent = previous.models.filter(model => !ids.has(model.id));
  if (complete) return { models: listed, missing: missing.concat(absent) };
  return { models: listed.concat(absent), missing };
}
