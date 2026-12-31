import { type AudioFeatures, type FeatureLevels, SCALAR_FEATURES, type ScalarFeature } from "../analysis/features";

export const BEAT_INPUTS = ["pulse", "downbeat"] as const;
export type BeatInput = (typeof BEAT_INPUTS)[number];
export type OverrideInput = ScalarFeature | BeatInput;

export interface InputRange {
  readonly name: OverrideInput;
  readonly label: string;
  readonly min: number;
  readonly max: number;
  readonly step: number;
}

export const OVERRIDE_RANGES: readonly InputRange[] = [
  ...SCALAR_FEATURES.map((name) => ({
    name,
    label: `audio.${name}`,
    min: name === "balance" ? -1 : 0,
    max: name === "balance" || name === "centroid" ? 1 : 2,
    step: 0.01,
  })),
  { name: "pulse", label: "beat.pulse", min: 0, max: 1, step: 0.01 },
  { name: "downbeat", label: "beat.downbeat", min: 0, max: 1, step: 0.01 },
];

export type Overrides = Partial<Record<OverrideInput, number>>;

const clamp = (value: number, range: InputRange): number => Math.min(range.max, Math.max(range.min, value));

export function sanitizeOverride(name: OverrideInput, value: number): number | undefined {
  const range = OVERRIDE_RANGES.find((r) => r.name === name);
  if (!range || !Number.isFinite(value)) return undefined;
  return clamp(value, range);
}

export function applyFeatureOverrides(features: AudioFeatures, overrides: Overrides): AudioFeatures {
  const names = SCALAR_FEATURES.filter((name) => overrides[name] !== undefined);
  if (names.length === 0) return features;
  const levels = { ...features.levels } as Record<ScalarFeature, Readonly<FeatureLevels>>;
  for (const name of names) {
    const value = sanitizeOverride(name, overrides[name] ?? 0);
    if (value !== undefined) levels[name] = { value, fast: value, slow: value };
  }
  return { levels, bands: features.bands };
}

export function applyBeatOverrides(beat: { readonly pulse: number; readonly downbeat: number }, overrides: Overrides): { pulse: number; downbeat: number } {
  const pulse = overrides.pulse === undefined ? beat.pulse : (sanitizeOverride("pulse", overrides.pulse) ?? beat.pulse);
  const downbeat = overrides.downbeat === undefined ? beat.downbeat : (sanitizeOverride("downbeat", overrides.downbeat) ?? beat.downbeat);
  return { pulse, downbeat };
}
