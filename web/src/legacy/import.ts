import { FORMAT_MAJOR, FORMAT_MINOR, type Intensity, PRESET_LIMITS, validatePreset } from "../preset/format";
import { looksLikeButterchurn, nameFromFile, normaliseButterchurn } from "./preset";

export type ImportProblem = "too_large" | "milk_text" | "invalid_json" | "not_butterchurn" | "invalid";

export interface ImportMeta {
  readonly name?: string;
  readonly author?: string;
  readonly intensity?: Intensity;
}

export type ImportResult =
  | { readonly ok: true; readonly preset: Record<string, unknown> }
  | { readonly ok: false; readonly problem: ImportProblem; readonly details: readonly string[] };

export const DEFAULT_IMPORT_INTENSITY: Intensity = "high-flash";

const failed = (problem: ImportProblem, details: readonly string[] = []): ImportResult => ({ ok: false, problem, details });

function checked(preset: Record<string, unknown>): ImportResult {
  const result = validatePreset(preset);
  if (!result.ok) return failed("invalid", result.errors.slice(0, 5).map((e) => `${e.path} ${e.message}`));
  if (!result.preset.milkdrop) return failed("not_butterchurn");
  return { ok: true, preset };
}

export function wrapButterchurn(value: unknown, meta: ImportMeta = {}): ImportResult {
  if (!looksLikeButterchurn(value)) return failed("not_butterchurn");
  const preset = normaliseButterchurn(value);
  if (!preset) return failed("not_butterchurn");
  const name = (meta.name ?? "").trim().slice(0, 120) || "MilkDrop preset";
  const author = meta.author?.trim().slice(0, PRESET_LIMITS.maxTextLength);
  return checked({
    format: FORMAT_MAJOR,
    format_minor: FORMAT_MINOR,
    meta: {
      name,
      ...(author ? { author } : {}),
      intensity: meta.intensity ?? DEFAULT_IMPORT_INTENSITY,
      tags: ["milkdrop"],
    },
    requires: ["milkdrop"],
    milkdrop: { preset },
  });
}

export function parseImport(text: string, filename: string | null = null, meta: ImportMeta = {}): ImportResult {
  if (new TextEncoder().encode(text).length > PRESET_LIMITS.maxBytes) return failed("too_large");
  const trimmed = text.trimStart();
  if ((filename && /\.milk$/i.test(filename)) || /^\[preset\d*\]/i.test(trimmed) || /^MILKDROP_PRESET_VERSION/i.test(trimmed)) {
    return failed("milk_text");
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    return failed("invalid_json", [(error as Error).message.slice(0, 200)]);
  }
  if (typeof value === "object" && value !== null && !Array.isArray(value) && "milkdrop" in value && "format" in value) {
    return checked(value as Record<string, unknown>);
  }
  const name = meta.name?.trim() || (filename ? nameFromFile(filename) : undefined);
  return wrapButterchurn(value, { ...meta, ...(name ? { name } : {}) });
}
