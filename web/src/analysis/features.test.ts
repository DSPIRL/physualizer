import { describe, expect, it } from "vitest";
import {
  type AnalysisFrame,
  BAND_COUNT,
  FeatureExtractor,
  SCALAR_FEATURES,
  SPECTRUM_BINS,
  WAVEFORM_POINTS,
} from "./features";

const RATE = 48_000;
const SIZE = 1024;

type Block = (start: number) => Float32Array;

function run(extractor: FeatureExtractor, seconds: number, left: Block, right?: Block): AnalysisFrame {
  let frame: AnalysisFrame | null = null;
  const blocks = Math.max(1, Math.round((seconds * RATE) / SIZE));
  for (let b = 0; b < blocks; b++) frame = extractor.process(left(b * SIZE), right ? right(b * SIZE) : null);
  return frame!;
}

const tone =
  (frequency: number, amplitude: number, rate = RATE): Block =>
  (start) =>
    Float32Array.from({ length: SIZE }, (_, i) => amplitude * Math.sin((2 * Math.PI * frequency * (start + i)) / rate));

const silence: Block = () => new Float32Array(SIZE);

function allFinite(frame: AnalysisFrame): boolean {
  const { levels, bands } = frame.features;
  const scalars = SCALAR_FEATURES.flatMap((name) => [levels[name].value, levels[name].fast, levels[name].slow]);
  const arrays = [bands.value, bands.fast, bands.slow, frame.spectrum, frame.waveform].flatMap((a) => [...a]);
  return [...scalars, ...arrays, frame.onset].every(Number.isFinite);
}

describe("FeatureExtractor", () => {
  it("reports silence as zero everywhere", () => {
    const frame = run(new FeatureExtractor(RATE), 2, silence);
    for (const name of SCALAR_FEATURES) expect(frame.features.levels[name]).toEqual({ value: 0, fast: 0, slow: 0 });
    expect([...frame.features.bands.fast].every((v) => v === 0)).toBe(true);
    expect([...frame.spectrum].every((v) => v === 0)).toBe(true);
    expect([...frame.waveform].every((v) => v === 0)).toBe(true);
  });

  it("ignores uint8 quantization noise", () => {
    const noise: Block = () => Float32Array.from({ length: SIZE }, (_, i) => (i % 2 ? 1 : -1) / 128 / 4);
    expect(run(new FeatureExtractor(RATE), 2, noise).features.levels.bass.fast).toBe(0);
  });

  it("separates bass, mid and treble", () => {
    const bass = run(new FeatureExtractor(RATE), 1, tone(80, 0.5)).features.levels;
    expect(bass.bass.fast).toBeGreaterThan(0.5);
    expect(bass.treb.fast).toBe(0);
    const treble = run(new FeatureExtractor(RATE), 1, tone(7_000, 0.5)).features.levels;
    expect(treble.treb.fast).toBeGreaterThan(0.5);
    expect(treble.bass.fast).toBe(0);
  });

  it("puts tones in the matching perceptual band", () => {
    const expectations: [number, number][] = [
      [150, 1],
      [1_000, 3],
      [3_000, 4],
      [8_000, 6],
      [12_000, 7],
    ];
    for (const [frequency, band] of expectations) {
      const { bands } = run(new FeatureExtractor(RATE), 1, tone(frequency, 0.5)).features;
      const loudest = bands.fast.indexOf(Math.max(...bands.fast));
      expect(loudest, `${frequency} Hz`).toBe(band);
    }
  });

  it("leaves bands above Nyquist empty at 16 kHz", () => {
    const extractor = new FeatureExtractor(16_000);
    const noise: Block = () => Float32Array.from({ length: SIZE }, () => Math.random() - 0.5);
    const { bands } = run(extractor, 1, noise).features;
    expect(bands.fast[BAND_COUNT - 1]).toBe(0);
    expect(bands.fast[1]).toBeGreaterThan(0);
  });

  it("normalizes a steady level towards 1 regardless of loudness", () => {
    const loud = run(new FeatureExtractor(RATE), 30, tone(120, 0.8)).features.levels;
    const quiet = run(new FeatureExtractor(RATE), 30, tone(120, 0.1)).features.levels;
    expect(loud.bass.fast).toBeCloseTo(1, 1);
    expect(quiet.bass.fast).toBeCloseTo(1, 1);
  });

  it("rises above 1 on a sudden hit and settles more slowly in the slow envelope", () => {
    const extractor = new FeatureExtractor(RATE);
    run(extractor, 20, tone(100, 0.1));
    const hit = run(extractor, 0.1, tone(100, 0.8)).features.levels;
    expect(hit.bass.fast).toBeGreaterThan(2);
    expect(hit.bass.slow).toBeLessThan(hit.bass.fast);
  });

  it("reports spectral flux on onsets and none for a steady tone", () => {
    const extractor = new FeatureExtractor(RATE);
    run(extractor, 1, silence);
    const onset = run(extractor, 1 / 48, tone(440, 0.5));
    expect(onset.onset).toBeGreaterThan(1);
    const steady = run(extractor, 2, tone(440, 0.5));
    expect(steady.onset).toBeLessThan(0.2);
  });

  it("moves the centroid up with pitch", () => {
    const low = run(new FeatureExtractor(RATE), 1, tone(200, 0.5)).features.levels.centroid.fast;
    const high = run(new FeatureExtractor(RATE), 1, tone(5_000, 0.5)).features.levels.centroid.fast;
    expect(low).toBeGreaterThanOrEqual(0);
    expect(high).toBeLessThanOrEqual(1);
    expect(high).toBeGreaterThan(low + 0.4);
  });

  it("reports stereo balance and zero for mono", () => {
    const mono = run(new FeatureExtractor(RATE), 1, tone(300, 0.5)).features.levels.balance;
    expect(mono.fast).toBe(0);
    const right = run(new FeatureExtractor(RATE), 1, tone(300, 0.1), tone(300, 0.5)).features.levels.balance;
    expect(right.fast).toBeGreaterThan(0.5);
    const left = run(new FeatureExtractor(RATE), 1, tone(300, 0.5), tone(300, 0.1)).features.levels.balance;
    expect(left.fast).toBeLessThan(-0.5);
  });

  it("produces log-frequency spectrum and two-channel waveform data", () => {
    const frame = run(new FeatureExtractor(RATE), 0.5, tone(1_000, 0.5), tone(1_000, 0.25));
    expect(frame.spectrum).toHaveLength(SPECTRUM_BINS);
    expect(frame.waveform).toHaveLength(WAVEFORM_POINTS * 2);
    const peak = frame.spectrum.indexOf(Math.max(...frame.spectrum));
    const expected = (Math.log(1_000 / 30) / Math.log(24_000 / 30)) * SPECTRUM_BINS;
    expect(Math.abs(peak - expected)).toBeLessThan(6);
    const leftPeak = Math.max(...frame.waveform.subarray(0, WAVEFORM_POINTS));
    const rightPeak = Math.max(...frame.waveform.subarray(WAVEFORM_POINTS));
    expect(leftPeak).toBeGreaterThan(rightPeak * 1.5);
  });

  it("survives non-finite samples", () => {
    const broken: Block = () => Float32Array.from({ length: SIZE }, (_, i) => (i % 3 ? Number.NaN : Infinity));
    expect(allFinite(run(new FeatureExtractor(RATE), 0.5, broken, broken))).toBe(true);
  });
});
