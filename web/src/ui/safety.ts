import type { PresetEntry } from "../preset/runtime";
import type { SafePolicy } from "../settings";

export const SAFE_MODE_KEY = "physualizer.safe_mode";

export interface SafeModeSources {
  readonly available: boolean;
  readonly url: boolean | null;
  readonly stored: boolean | null;
  readonly reducedMotion: boolean;
  readonly server?: SafePolicy;
}

export function initialSafeMode(sources: SafeModeSources): boolean {
  if (sources.server === "always") return true;
  if (!sources.available) return false;
  return sources.url ?? sources.stored ?? (sources.server === "off" ? false : sources.reducedMotion);
}

export function safeEligible(entry: PresetEntry): boolean {
  return entry.bundled && entry.preset.meta.intensity !== "high-flash";
}

export function eligibleEntries(entries: readonly PresetEntry[], safe: boolean): readonly PresetEntry[] {
  return safe ? entries.filter(safeEligible) : entries;
}

export function storedSafeMode(storage: Pick<Storage, "getItem"> | null): boolean | null {
  try {
    const value = storage?.getItem(SAFE_MODE_KEY);
    return value === "1" ? true : value === "0" ? false : null;
  } catch {
    return null;
  }
}

export function storeSafeMode(storage: Pick<Storage, "setItem"> | null, safe: boolean): void {
  try {
    storage?.setItem(SAFE_MODE_KEY, safe ? "1" : "0");
  } catch {
    return;
  }
}
