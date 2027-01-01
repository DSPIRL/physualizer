import type { FeatureFrame, FeatureKind } from "../feed/protocol";
import type { Flags } from "../flags";

export const SERVER_FEATURE_TYPES: readonly FeatureKind[] = ["spectrum"];
export const SERVER_FLOOR_DB = -60;
export const SERVER_GATE = 10 ** (SERVER_FLOOR_DB / 20);
export const MAX_SKEW_US = 40_000;
const FULL_SCALE = 65_535;
const MEL_LOW_HZ = 40;
const MEL_HIGH_HZ = 16_000;
const MAGNITUDE_POWER = 3;
const HISTORY_US = 1_000_000;
const MAX_FRAMES = 512;

export function serverFeatureTypes(flags: Pick<Flags, "enabled">): readonly FeatureKind[] {
  return flags.enabled("server_features") ? SERVER_FEATURE_TYPES : [];
}

export const bandPower = (value: number): number =>
  value <= 0 ? 0 : 10 ** (((value / FULL_SCALE) * -SERVER_FLOOR_DB + SERVER_FLOOR_DB) / 10);

const hzToMel = (hz: number) => 2595 * Math.log10(1 + hz / 700);
const melToHz = (mel: number) => 700 * (10 ** (mel / 2595) - 1);

export function melEdges(count: number): Float64Array {
  const low = hzToMel(MEL_LOW_HZ);
  const high = hzToMel(MEL_HIGH_HZ);
  return Float64Array.from({ length: count + 1 }, (_, i) => melToHz(low + ((high - low) * i) / count));
}

export class SpectrumCalibration {
  private count = 0;
  private bins = new Int32Array(0);
  private bands = new Int32Array(0);
  private weights = new Float64Array(0);

  constructor(
    private readonly binHz: number,
    private readonly size: number,
  ) {}

  apply(values: Uint16Array, magnitudes: Float32Array): number {
    if (values.length !== this.count) this.build(values.length);
    magnitudes.fill(0);
    for (let i = 0; i < this.weights.length; i++) {
      const bin = this.bins[i] ?? 0;
      magnitudes[bin] = (magnitudes[bin] ?? 0) + bandPower(values[this.bands[i] ?? 0] ?? 0) * (this.weights[i] ?? 0);
    }
    let power = 0;
    for (let bin = 0; bin < this.size; bin++) {
      const squared = magnitudes[bin] ?? 0;
      power += squared;
      magnitudes[bin] = Math.sqrt(squared);
    }
    return Math.sqrt(power / MAGNITUDE_POWER);
  }

  private build(count: number): void {
    const edges = melEdges(count);
    const bins: number[] = [];
    const bands: number[] = [];
    const weights: number[] = [];
    for (let band = 0; band < count; band++) {
      const low = edges[band] ?? 0;
      const high = edges[band + 1] ?? 0;
      const first = Math.max(1, Math.floor(low / this.binHz + 0.5));
      const last = Math.min(this.size - 1, Math.ceil(high / this.binHz + 0.5));
      for (let bin = first; bin <= last; bin++) {
        const overlap = Math.min(high, (bin + 0.5) * this.binHz) - Math.max(low, (bin - 0.5) * this.binHz);
        if (overlap <= 0) continue;
        bins.push(bin);
        bands.push(band);
        weights.push((MAGNITUDE_POWER * overlap) / (high - low));
      }
    }
    this.count = count;
    this.bins = Int32Array.from(bins);
    this.bands = Int32Array.from(bands);
    this.weights = Float64Array.from(weights);
  }
}

export class ServerSpectrumTimeline {
  private generation: number | null = null;
  private times: number[] = [];
  private values: Uint16Array[] = [];

  add(frame: FeatureFrame): void {
    if (frame.kind !== "spectrum" || !(frame.values instanceof Uint16Array)) return;
    if (frame.generation !== this.generation) {
      this.clear();
      this.generation = frame.generation;
    }
    while ((this.times.at(-1) ?? -Infinity) >= frame.timestampUs) {
      this.times.pop();
      this.values.pop();
    }
    this.times.push(frame.timestampUs);
    this.values.push(frame.values);
    if (this.times.length > MAX_FRAMES) {
      this.times.shift();
      this.values.shift();
    }
  }

  at(centerUs: number, maxSkewUs = MAX_SKEW_US): Uint16Array | null {
    let stale = 0;
    while (stale < this.times.length && (this.times[stale] ?? 0) < centerUs - HISTORY_US) stale++;
    if (stale > 0) {
      this.times.splice(0, stale);
      this.values.splice(0, stale);
    }
    let best = -1;
    let bestSkew = maxSkewUs;
    for (let i = 0; i < this.times.length; i++) {
      const skew = Math.abs((this.times[i] ?? 0) - centerUs);
      if (skew <= bestSkew) {
        best = i;
        bestSkew = skew;
      }
      if ((this.times[i] ?? 0) > centerUs) break;
    }
    return best < 0 ? null : (this.values[best] ?? null);
  }

  clear(): void {
    this.generation = null;
    this.times = [];
    this.values = [];
  }
}
