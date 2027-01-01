import { describe, expect, it } from "vitest";
import { Analyzer } from "./analyzer";
import { type AnalysisBlock, ANALYSIS_BLOCK, ANALYSIS_RATE, AnalysisResampler } from "./resample";

const START_US = 5_000_000;
const signal = (t: number) =>
  0.3 * Math.sin(2 * Math.PI * 80 * t) + 0.15 * Math.sin(2 * Math.PI * 440 * t) + 0.08 * Math.sin(2 * Math.PI * 3200 * t);
const u8 = (value: number) => (Math.max(0, Math.min(255, Math.round(value * 127 + 128))) - 128) / 128;

function waveform(rate: number, seconds: number): AnalysisBlock[] {
  const frames: AnalysisBlock[] = [];
  const total = Math.floor((seconds * rate) / 1024);
  for (let f = 0; f < total; f++) {
    const samples = Float32Array.from({ length: 1024 }, (_, i) => u8(signal((f * 1024 + i) / rate)));
    frames.push({ timestampUs: START_US + Math.round((((f + 1) * 1024) / rate) * 1_000_000), samples, sampleRate: rate });
  }
  return frames;
}

function resampled(rate: number, seconds: number): AnalysisBlock[] {
  const resampler = new AnalysisResampler();
  return waveform(rate, seconds).flatMap((frame) => resampler.push(frame, rate, frame.timestampUs));
}

function played(rate: number, speeds: readonly number[], jitterUs = 0) {
  const resampler = new AnalysisResampler();
  const packetUs = (1024 / rate) * 1_000_000;
  const edges = [{ clockUs: START_US, mediaUs: 0, speed: speeds[0]! }];
  const blocks: AnalysisBlock[] = [];
  let clockUs = START_US;
  speeds.forEach((speed, f) => {
    if (speed !== edges.at(-1)!.speed) edges.push({ clockUs, mediaUs: f * packetUs, speed });
    clockUs += packetUs / speed;
    const samples = Float32Array.from({ length: 1024 }, (_, i) => u8(signal((f * 1024 + i) / rate)));
    blocks.push(...resampler.push({ samples }, rate, Math.round(clockUs) + (f % 2 ? jitterUs : -jitterUs)));
  });
  const mediaSeconds = (timestampUs: number) => {
    const edge = edges.findLast((e) => e.clockUs <= timestampUs) ?? edges[0]!;
    return (edge.mediaUs + (timestampUs - edge.clockUs) * edge.speed) / 1_000_000;
  };
  return { blocks, mediaSeconds };
}

function expectOnSignal(block: AnalysisBlock, rate: number, mediaSeconds: (timestampUs: number) => number) {
  const endSec = mediaSeconds(block.timestampUs) - 1 / rate;
  let worst = 0;
  for (let k = 0; k < ANALYSIS_BLOCK; k++) {
    worst = Math.max(worst, Math.abs((block.samples[k] ?? 0) - signal(endSec - (ANALYSIS_BLOCK - 1 - k) / ANALYSIS_RATE)));
  }
  expect(worst).toBeLessThan(0.03);
}

function analyse(blocks: readonly AnalysisBlock[]) {
  const analyzer = new Analyzer();
  analyzer.handle({ type: "configure", sampleRate: ANALYSIS_RATE });
  return blocks.map((block) => analyzer.handle({ type: "block", timestampUs: block.timestampUs, samples: block.samples })!.result);
}

describe("AnalysisResampler", () => {
  for (const rate of [48_000, 44_100]) {
    it(`turns ${rate} Hz into the old 22.05 kHz blocks`, () => {
      const blocks = resampled(rate, 4);
      expect(blocks.length).toBeGreaterThanOrEqual(Math.floor((4 * ANALYSIS_RATE) / ANALYSIS_BLOCK) - 1);
      expect(new Set(blocks.map((b) => b.samples.length))).toEqual(new Set([ANALYSIS_BLOCK]));
      expect(new Set(blocks.map((b) => b.sampleRate))).toEqual(new Set([ANALYSIS_RATE]));
      const step = (ANALYSIS_BLOCK / ANALYSIS_RATE) * 1_000_000;
      for (let i = 1; i < blocks.length; i++) expect(Math.abs(blocks[i]!.timestampUs - blocks[i - 1]!.timestampUs - step)).toBeLessThanOrEqual(2);
      for (const block of blocks.slice(2)) {
        const endSec = (block.timestampUs - START_US) / 1_000_000 - 1 / rate;
        let worst = 0;
        for (let k = 0; k < ANALYSIS_BLOCK; k++) {
          const expected = signal(endSec - (ANALYSIS_BLOCK - 1 - k) / ANALYSIS_RATE);
          worst = Math.max(worst, Math.abs((block.samples[k] ?? 0) - expected));
        }
        expect(worst).toBeLessThan(0.03);
      }
    });

    it(`gives the features of the old 22.05 kHz path from ${rate} Hz`, () => {
      const direct = analyse(waveform(ANALYSIS_RATE, 4)).at(-1)!;
      const native = analyse(resampled(rate, 4)).at(-1)!;
      for (const name of ["rms", "bass", "mid", "treb"] as const) {
        expect(native.features.levels[name].slow).toBeCloseTo(direct.features.levels[name].slow, 1);
      }
      let error = 0;
      let level = 0;
      for (let i = 0; i < direct.spectrum.length; i++) {
        error += Math.abs((native.spectrum[i] ?? 0) - (direct.spectrum[i] ?? 0));
        level += Math.abs(direct.spectrum[i] ?? 0);
      }
      expect(error / level).toBeLessThan(0.1);
    });
  }

  it("reblocks 22.05 kHz without changing a sample", () => {
    const frames = waveform(ANALYSIS_RATE, 1);
    const resampler = new AnalysisResampler();
    const blocks = frames.flatMap((frame) => resampler.push(frame, ANALYSIS_RATE, frame.timestampUs));
    const input = frames.flatMap((frame) => [...frame.samples]);
    const output = blocks.flatMap((block) => [...block.samples]);
    expect(output).toEqual(input.slice(0, output.length));
    expect(blocks[0]!.timestampUs).toBe(frames[0]!.timestampUs);
  });

  it("never hands out a short block and starts over after a gap or a new rate", () => {
    const resampler = new AnalysisResampler();
    const [first, second] = waveform(48_000, 1);
    expect(resampler.push(first!, 48_000, first!.timestampUs)).toEqual([]);
    const later = second!.timestampUs + 10_000_000;
    expect(resampler.push(second!, 48_000, later)).toEqual([]);
    const blocks = waveform(48_000, 1).flatMap((frame) => resampler.push(frame, 48_000, frame.timestampUs + 20_000_000));
    expect(blocks.every((block) => block.samples.length === ANALYSIS_BLOCK)).toBe(true);
    expect(Math.min(...blocks.map((block) => block.timestampUs))).toBeGreaterThan(START_US + 20_000_000);
  });

  for (const [speed, jitterUs] of [[0.25, 0], [0.25, 1], [0.5, 0], [1, 0], [1, 1], [2, 0], [4, 0], [4, 1]] as const) {
    it(`keeps one stream of blocks at ${speed}x playback speed with ${jitterUs} us of timestamp jitter`, () => {
      const { blocks, mediaSeconds } = played(48_000, Array(300).fill(speed), jitterUs);
      expect(blocks).toHaveLength(Math.floor((((300 * 1024 - 62) * ANALYSIS_RATE) / 48_000 - 1) / ANALYSIS_BLOCK));
      const step = ((ANALYSIS_BLOCK / ANALYSIS_RATE) * 1_000_000) / speed;
      for (let i = 1; i < blocks.length; i++) expect(Math.abs(blocks[i]!.timestampUs - blocks[i - 1]!.timestampUs - step)).toBeLessThanOrEqual(2 + 2 * jitterUs);
      for (const block of blocks.slice(2)) expectOnSignal(block, 48_000, mediaSeconds);
    });
  }

  it("follows a change of playback speed with the clock of each part", () => {
    const { blocks, mediaSeconds } = played(48_000, [...Array(150).fill(1), ...Array(150).fill(2)]);
    expect(blocks.length).toBeGreaterThanOrEqual(135);
    const steps = blocks.slice(1).map((block, i) => block.timestampUs - blocks[i]!.timestampUs);
    expect(steps.every((step) => step > 0)).toBe(true);
    const full = (ANALYSIS_BLOCK / ANALYSIS_RATE) * 1_000_000;
    expect(steps.filter((step) => Math.abs(step - full) <= 2).length).toBeGreaterThanOrEqual(65);
    expect(steps.filter((step) => Math.abs(step - full / 2) <= 2).length).toBeGreaterThanOrEqual(65);
    for (const block of [...blocks.slice(2, 60), ...blocks.slice(-60)]) expectOnSignal(block, 48_000, mediaSeconds);
  });

  it("starts over once for a lost packet and keeps the clock of the stream", () => {
    const resampler = new AnalysisResampler();
    const frames = waveform(48_000, 2);
    const kept = frames.filter((_, f) => f !== 40);
    const blocks = kept.flatMap((frame) => resampler.push(frame, 48_000, frame.timestampUs));
    const after = blocks.filter((block) => block.timestampUs > frames[40]!.timestampUs);
    const step = (ANALYSIS_BLOCK / ANALYSIS_RATE) * 1_000_000;
    for (let i = 1; i < after.length; i++) expect(Math.abs(after[i]!.timestampUs - after[i - 1]!.timestampUs - step)).toBeLessThanOrEqual(2);
    expect(after.length).toBe(Math.floor((((kept.length - 40) * 1024 - 62) * ANALYSIS_RATE) / 48_000 / ANALYSIS_BLOCK));
    const mediaSeconds = (timestampUs: number) => (timestampUs - START_US) / 1_000_000;
    for (const block of after.slice(2)) expectOnSignal(block, 48_000, mediaSeconds);
  });
});
