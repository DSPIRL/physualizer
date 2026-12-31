import { validatePreset } from "./format";
import type { PresetEntry } from "./runtime";

const files = import.meta.glob<unknown>("../../../providers/physualizer/presets/*.physualizer.json", { eager: true, import: "default" });

export interface BundledLoad {
  readonly entries: readonly PresetEntry[];
  readonly problems: readonly string[];
}

export function loadBundled(): BundledLoad {
  const entries: PresetEntry[] = [];
  const problems: string[] = [];
  for (const [path, value] of Object.entries(files).sort(([a], [b]) => a.localeCompare(b))) {
    const slug = path.replace(/^.*\//, "").replace(/\.physualizer\.json$/, "");
    const result = validatePreset(value);
    if (result.ok) entries.push({ id: `bundled:${slug}`, bundled: true, preset: result.preset });
    else problems.push(`${slug}: ${result.errors.map((e) => `${e.path} ${e.message}`).join("; ")}`);
  }
  return { entries, problems };
}

export const BUNDLED = loadBundled();

export const DEFAULT_PRESET_ID = "bundled:orbit";
