import { Fft } from "./fft";

export const SCALAR_FEATURES = ["rms", "bass", "mid", "treb", "flux", "centroid", "balance"] as const;
export type ScalarFeature = (typeof SCALAR_FEATURES)[number];

export const PERCEPTUAL_BANDS = [
  ["sub", 20, 60],
  ["bass", 60, 250],
  ["low_mid", 250, 500],
  ["mid", 500, 2_000],
  ["high_mid", 2_000, 4_000],
  ["presence", 4_000, 6_000],
  ["brilliance", 6_000, 10_000],
  ["air", 10_000, 16_000],
] as const;
export const BAND_COUNT = PERCEPTUAL_BANDS.length;

export const SPECTRUM_BINS = 256;
export const WAVEFORM_POINTS = 512;
const SPECTRUM_LOW_HZ = 30;
const SPECTRUM_FLOOR_DB = -80;
const SPECTRUM_RANGE_DB = 70;
const SPECTRUM_RELEASE_S = 0.18;

export interface FeatureLevels {
  value: number;
  fast: number;
  slow: number;
}

export interface BandLevels {
  readonly value: Float32Array;
  readonly fast: Float32Array;
  readonly slow: Float32Array;
}

export interface AudioFeatures {
  readonly levels: Readonly<Record<ScalarFeature, Readonly<FeatureLevels>>>;
  readonly bands: BandLevels;
}

export interface AnalysisFrame {
  readonly features: AudioFeatures;
  readonly spectrum: Float32Array;
  readonly waveform: Float32Array;
  readonly onset: number;
}

function silentLevels(): Record<ScalarFeature, FeatureLevels> {
  const levels = {} as Record<ScalarFeature, FeatureLevels>;
  for (const name of SCALAR_FEATURES) levels[name] = { value: 0, fast: 0, slow: 0 };
  return levels;
}

export function silentFeatures(): AudioFeatures {
  return {
    levels: silentLevels(),
    bands: {
      value: new Float32Array(BAND_COUNT),
      fast: new Float32Array(BAND_COUNT),
      slow: new Float32Array(BAND_COUNT),
    },
  };
}

export const SILENT_FEATURES: AudioFeatures = silentFeatures();

const ATTACK_S = 0.01;
const RELEASE_S = 0.12;
const SLOW_S = 0.6;
const REFERENCE_S = 6;
const SMOOTH_FAST_S = 0.08;
const NOISE_GATE = 0.004;
const REFERENCE_FLOOR = 0.02;
const FLUX_REFERENCE_FLOOR = 0.5;
const MAX_VALUE = 4;
const LOG_COMPRESSION = 100;
const CENTROID_LOW_HZ = 100;
const CENTROID_HIGH_HZ = 10_000;

const follow = (current: number, target: number, tau: number, dt: number) =>
  current + (target - current) * (1 - Math.exp(-dt / tau));

const finite = (value: number, fallback = 0) => (Number.isFinite(value) ? value : fallback);

class GainEnvelope {
  fast = 0;
  slow = 0;
  reference = 0;
  raw = 0;

  constructor(
    private readonly floor = REFERENCE_FLOOR,
    private readonly gate = NOISE_GATE,
  ) {}

  update(input: number, dt: number): void {
    const raw = input < this.gate ? 0 : input;
    this.raw = raw;
    this.fast = follow(this.fast, raw, raw > this.fast ? ATTACK_S : RELEASE_S, dt);
    this.slow = follow(this.slow, raw, SLOW_S, dt);
    this.reference = follow(this.reference, raw, REFERENCE_S, dt);
  }

  normalized(value: number): number {
    const result = value / Math.max(this.reference, this.floor);
    return Number.isFinite(result) ? Math.min(MAX_VALUE, Math.max(0, result)) : 0;
  }

  write(out: FeatureLevels): void {
    out.value = this.normalized(this.raw);
    out.fast = this.normalized(this.fast);
    out.slow = this.normalized(this.slow);
  }
}

class SmoothEnvelope {
  value = 0;
  fast = 0;
  slow = 0;

  update(raw: number, dt: number): void {
    this.value = finite(raw);
    this.fast = follow(this.fast, this.value, SMOOTH_FAST_S, dt);
    this.slow = follow(this.slow, this.value, SLOW_S, dt);
  }

  write(out: FeatureLevels): void {
    out.value = this.value;
    out.fast = this.fast;
    out.slow = this.slow;
  }
}

type BinRange = readonly [number, number];

function binRange(low: number, high: number, binHz: number, maxBin: number): BinRange | null {
  const start = Math.max(1, Math.round(low / binHz));
  const end = Math.min(maxBin, Math.round(high / binHz));
  if (low >= binHz * maxBin || end < start) return null;
  return [start, end];
}

export class FeatureExtractor {
  private readonly fft: Fft;
  private readonly magnitudes: Float32Array;
  private readonly rightMagnitudes: Float32Array;
  private readonly previousLog: Float32Array;
  private readonly spectrumState: Float32Array;
  private readonly spectrumEdges: Float32Array;
  private readonly binHz: number;
  private readonly maxBin: number;
  private readonly gain: Record<"rms" | "bass" | "mid" | "treb" | "flux", GainEnvelope> = {
    rms: new GainEnvelope(),
    bass: new GainEnvelope(),
    mid: new GainEnvelope(),
    treb: new GainEnvelope(),
    flux: new GainEnvelope(FLUX_REFERENCE_FLOOR, 0),
  };
  private readonly centroid = new SmoothEnvelope();
  private readonly balance = new SmoothEnvelope();
  private readonly bandGain: GainEnvelope[] = PERCEPTUAL_BANDS.map(() => new GainEnvelope());
  private readonly threeBands: Record<"bass" | "mid" | "treb", BinRange | null>;
  private readonly perceptual: (BinRange | null)[];
  private hasPrevious = false;

  constructor(
    readonly sampleRate: number,
    readonly blockSize = 1024,
  ) {
    this.fft = new Fft(blockSize);
    this.magnitudes = new Float32Array(blockSize / 2);
    this.rightMagnitudes = new Float32Array(blockSize / 2);
    this.previousLog = new Float32Array(blockSize / 2);
    this.spectrumState = new Float32Array(SPECTRUM_BINS);
    this.binHz = sampleRate / blockSize;
    this.maxBin = blockSize / 2 - 1;
    this.threeBands = {
      bass: binRange(20, 250, this.binHz, this.maxBin),
      mid: binRange(250, 4_000, this.binHz, this.maxBin),
      treb: binRange(4_000, 11_000, this.binHz, this.maxBin),
    };
    this.perceptual = PERCEPTUAL_BANDS.map(([, low, high]) => binRange(low, high, this.binHz, this.maxBin));
    const nyquist = sampleRate / 2;
    this.spectrumEdges = new Float32Array(SPECTRUM_BINS + 1);
    for (let i = 0; i <= SPECTRUM_BINS; i++) {
      this.spectrumEdges[i] = SPECTRUM_LOW_HZ * Math.pow(nyquist / SPECTRUM_LOW_HZ, i / SPECTRUM_BINS);
    }
  }

  process(left: Float32Array, right: Float32Array | null = null): AnalysisFrame {
    const dt = this.blockSize / this.sampleRate;
    const leftRms = rmsOf(left);
    const rightRms = right ? rmsOf(right) : leftRms;
    const rawRms = right ? Math.sqrt((leftRms * leftRms + rightRms * rightRms) / 2) : leftRms;
    const gated = rawRms < NOISE_GATE;

    this.fft.magnitudes(left, this.magnitudes);
    if (right) {
      this.fft.magnitudes(right, this.rightMagnitudes);
      for (let i = 0; i < this.magnitudes.length; i++) {
        const l = this.magnitudes[i] ?? 0;
        const r = this.rightMagnitudes[i] ?? 0;
        this.magnitudes[i] = Math.sqrt((l * l + r * r) / 2);
      }
    }
    if (gated) this.magnitudes.fill(0);
    for (let i = 0; i < this.magnitudes.length; i++) this.magnitudes[i] = finite(this.magnitudes[i] ?? 0);

    this.gain.rms.update(gated ? 0 : finite(rawRms), dt);
    for (const band of ["bass", "mid", "treb"] as const) {
      this.gain[band].update(this.energy(this.threeBands[band]), dt);
    }
    this.perceptual.forEach((range, i) => this.bandGain[i]?.update(this.energy(range), dt));

    const onset = this.flux();
    this.gain.flux.update(onset, dt);
    this.centroid.update(gated ? 0 : this.spectralCentroid(), dt);
    const balance = !right || gated ? 0 : (rightRms - leftRms) / Math.max(leftRms + rightRms, 1e-9);
    this.balance.update(Math.max(-1, Math.min(1, balance)), dt);

    const levels = silentLevels();
    this.gain.rms.write(levels.rms);
    this.gain.bass.write(levels.bass);
    this.gain.mid.write(levels.mid);
    this.gain.treb.write(levels.treb);
    this.gain.flux.write(levels.flux);
    this.centroid.write(levels.centroid);
    this.balance.write(levels.balance);
    const bands: BandLevels = {
      value: new Float32Array(BAND_COUNT),
      fast: new Float32Array(BAND_COUNT),
      slow: new Float32Array(BAND_COUNT),
    };
    this.bandGain.forEach((envelope, i) => {
      bands.value[i] = envelope.normalized(envelope.raw);
      bands.fast[i] = envelope.normalized(envelope.fast);
      bands.slow[i] = envelope.normalized(envelope.slow);
    });

    return {
      features: { levels, bands },
      spectrum: this.spectrum(dt),
      waveform: waveformPoints(left, right ?? left, gated),
      onset: levels.flux.value,
    };
  }

  private energy(range: BinRange | null): number {
    if (!range) return 0;
    let energy = 0;
    for (let i = range[0]; i <= range[1]; i++) {
      const m = this.magnitudes[i] ?? 0;
      energy += m * m;
    }
    return Math.sqrt(energy);
  }

  private flux(): number {
    let flux = 0;
    for (let i = 1; i < this.magnitudes.length; i++) {
      const current = Math.log1p(LOG_COMPRESSION * (this.magnitudes[i] ?? 0));
      if (this.hasPrevious) flux += Math.max(0, current - (this.previousLog[i] ?? 0));
      this.previousLog[i] = current;
    }
    this.hasPrevious = true;
    return finite(flux);
  }

  private spectralCentroid(): number {
    let weighted = 0;
    let total = 0;
    for (let i = 1; i < this.magnitudes.length; i++) {
      const m = this.magnitudes[i] ?? 0;
      weighted += m * i * this.binHz;
      total += m;
    }
    if (total <= 1e-9) return 0;
    const hz = weighted / total;
    const position = Math.log(Math.max(hz, CENTROID_LOW_HZ) / CENTROID_LOW_HZ) / Math.log(CENTROID_HIGH_HZ / CENTROID_LOW_HZ);
    return Math.max(0, Math.min(1, position));
  }

  private spectrum(dt: number): Float32Array {
    const out = new Float32Array(SPECTRUM_BINS);
    const release = Math.exp(-dt / SPECTRUM_RELEASE_S);
    for (let i = 0; i < SPECTRUM_BINS; i++) {
      const lowBin = (this.spectrumEdges[i] ?? 0) / this.binHz;
      const highBin = (this.spectrumEdges[i + 1] ?? 0) / this.binHz;
      let magnitude: number;
      if (highBin - lowBin < 1) {
        const position = Math.min(this.maxBin, (lowBin + highBin) / 2);
        const index = Math.floor(position);
        const frac = position - index;
        magnitude = (this.magnitudes[index] ?? 0) * (1 - frac) + (this.magnitudes[index + 1] ?? 0) * frac;
      } else {
        magnitude = 0;
        const end = Math.min(this.maxBin, Math.ceil(highBin));
        for (let b = Math.floor(lowBin); b <= end; b++) magnitude = Math.max(magnitude, this.magnitudes[b] ?? 0);
      }
      const db = 20 * Math.log10(magnitude + 1e-9);
      const level = Math.max(0, Math.min(1, (db - SPECTRUM_FLOOR_DB) / SPECTRUM_RANGE_DB));
      const held = Math.max(level, (this.spectrumState[i] ?? 0) * release);
      this.spectrumState[i] = held;
      out[i] = held;
    }
    return out;
  }
}

function rmsOf(samples: Float32Array): number {
  let sum = 0;
  for (const sample of samples) sum += Number.isFinite(sample) ? sample * sample : 0;
  return Math.sqrt(sum / Math.max(1, samples.length));
}

function waveformPoints(left: Float32Array, right: Float32Array, silent: boolean): Float32Array {
  const out = new Float32Array(WAVEFORM_POINTS * 2);
  if (silent) return out;
  const step = left.length / WAVEFORM_POINTS;
  for (let i = 0; i < WAVEFORM_POINTS; i++) {
    const start = Math.floor(i * step);
    const end = Math.max(start + 1, Math.floor((i + 1) * step));
    let l = 0;
    let r = 0;
    for (let j = start; j < end; j++) {
      l += finite(left[j] ?? 0);
      r += finite(right[j] ?? 0);
    }
    out[i] = Math.max(-1, Math.min(1, l / (end - start)));
    out[WAVEFORM_POINTS + i] = Math.max(-1, Math.min(1, r / (end - start)));
  }
  return out;
}
