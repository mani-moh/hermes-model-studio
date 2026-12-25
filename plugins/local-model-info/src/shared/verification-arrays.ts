// Older servers and imported records may omit arrays or include invalid entries.
export function stringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

export function verificationMatches(value: unknown): { label: string; probability?: number | null }[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item) => typeof item?.label === "string" &&
    (item.probability == null || Number.isFinite(item.probability)));
}

export function styleMatches(value: unknown): { displayName: string; similarity: number }[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item) => typeof item?.displayName === "string" && Number.isFinite(item.similarity));
}
