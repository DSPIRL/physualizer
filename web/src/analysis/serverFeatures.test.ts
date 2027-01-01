import { describe, expect, it } from "vitest";
import fixtures from "../../../tests/fixtures/visualizer_features.json";
import { waveformChannels, type FeatureFrame } from "../feed/protocol";
import { resolveFlags } from "../flags";
import { Analyzer } from "./analyzer";
import { FeatureExtractor } from "./features";
import { Fft } from "./fft";
import type { AnalysisResult } from "./protocol";
import { ANALYSIS_BLOCK, ANALYSIS_RATE, AnalysisResampler } from "./resample";
import {
  bandPower,
  MAX_SKEW_US,
  melEdges,
  SERVER_FEATURE_TYPES,
  serverFeatureTypes,
  ServerSpectrumTimeline,
  SpectrumCalibration,
} from "./serverFeatures";

type Signal = (typeof fixtures.signals)[number];
type Part =
  | { readonly type: "sine"; readonly amp: number; readonly cos: number; readonly sin: number }
  | { readonly type: "pink"; readonly amp: number; readonly seed: number }
  | {
      readonly type: "drums";
      readonly amp: number;
      readonly seed: number;
      readonly beat: number;
      readonly kick: readonly number[];
      readonly snare: readonly number[];
      readonly hat: number;
    };

const WAVE_FRAME = 1024;
const BLOCK_US = (ANALYSIS_BLOCK / ANALYSIS_RATE) * 1_000_000;
const BIN_HZ = ANALYSIS_RATE / ANALYSIS_BLOCK;
const BANDS: Record<"bass" | "mid" | "treb", readonly [number, number]> = {
  bass: [20, 250],
  mid: [250, 4_000],
  treb: [4_000, 11_000],
};

class Noise {
  constructor(private state: number) {}

  next(): number {
    let x = this.state;
    x = (x ^ (x << 13)) >>> 0;
    x = (x ^ (x >>> 17)) >>> 0;
    x = (x ^ (x << 5)) >>> 0;
    this.state = x;
    return (x / 4294967296) * 2 - 1;
  }
}

function renderPart(part: Part, count: number): Float64Array {
  const out = new Float64Array(count);
  if (part.type === "sine") {
    let x = 1;
    let y = 0;
    for (let n = 0; n < count; n++) {
      out[n] = part.amp * y;
      [x, y] = [part.cos * x - part.sin * y, part.sin * x + part.cos * y];
    }
  } else if (part.type === "pink") {
    const noise = new Noise(part.seed);
    let b0 = 0;
    let b1 = 0;
    let b2 = 0;
    for (let n = 0; n < count; n++) {
      const w = noise.next();
      b0 = 0.99765 * b0 + w * 0.099046;
      b1 = 0.963 * b1 + w * 0.2965164;
      b2 = 0.57 * b2 + w * 1.0526913;
      out[n] = (part.amp * (b0 + b1 + b2 + w * 0.1848)) / 4;
    }
  } else {
    const noise = new Noise(part.seed);
    const [kc = 0, ks = 0, kd = 0] = part.kick;
    const [sc = 0, ss = 0, sd = 0] = part.snare;
    const beat = part.beat;
    let [kx, ky, sx, sy, kick, snare, hat, previous] = [0, 0, 0, 0, 0, 0, 0, 0];
    for (let n = 0; n < count; n++) {
      if (n % beat === 0) [kx, ky, kick] = [1, 0, 1];
      if (n % beat === Math.floor(beat / 2)) [sx, sy, snare] = [1, 0, 1];
      if (n % Math.floor(beat / 2) === 0) hat = 1;
      const w = noise.next();
      out[n] = part.amp * (0.7 * kick * ky + snare * (0.25 * w + 0.1 * sy) + 0.15 * hat * (w - previous));
      previous = w;
      [kx, ky] = [kc * kx - ks * ky, ks * kx + kc * ky];
      [sx, sy] = [sc * sx - ss * sy, ss * sx + sc * sy];
      kick *= kd;
      snare *= sd;
      hat *= part.hat;
    }
  }
  return out;
}

const roundHalfEven = (value: number) => {
  const floor = Math.floor(value);
  const rest = value - floor;
  return rest > 0.5 || (rest === 0.5 && floor % 2 !== 0) ? floor + 1 : floor;
};

function waveformOf(signal: Signal): Uint8Array {
  const count = signal.waveform.end_us.length * WAVE_FRAME;
  const mix = new Float64Array(count);
  for (const part of signal.parts as readonly Part[]) renderPart(part, count).forEach((value, i) => (mix[i] = (mix[i] ?? 0) + value));
  return Uint8Array.from(mix, (value) => {
    const pcm = roundHalfEven(Math.max(-1, Math.min(1, value)) * 32767);
    return roundHalfEven((pcm / 32767) * 127 + 128);
  });
}

function fnv1a(data: Uint8Array): number {
  let value = 0x811c9dc5;
  for (const byte of data) value = Math.imul(value ^ byte, 0x01000193) >>> 0;
  return value;
}

function spectraOf(signal: Signal, generation = 1): FeatureFrame[] {
  const bytes = Uint8Array.from(atob(signal.spectrum.bands), (c) => c.charCodeAt(0));
  const bands = new Uint16Array(bytes.buffer);
  const count = bands.length / signal.spectrum.timestamps_us.length;
  return signal.spectrum.timestamps_us.map((timestampUs, i) => ({
    kind: "spectrum",
    generation,
    timestampUs,
    values: bands.slice(i * count, (i + 1) * count),
  }));
}

const signal = (name: string): Signal => fixtures.signals.find((entry) => entry.name === name)!;

interface Run {
  readonly times: number[];
  readonly results: AnalysisResult[];
}

function analyze(entry: Signal, spectra: readonly FeatureFrame[] = []): Run {
  const analyzer = new Analyzer();
  analyzer.handle({ type: "configure", sampleRate: ANALYSIS_RATE });
  for (const frame of spectra) analyzer.handle({ type: "feature", frame });
  const resampler = new AnalysisResampler();
  const data = waveformOf(entry);
  const run: Run = { times: [], results: [] };
  entry.waveform.end_us.forEach((endUs, i) => {
    const samples = data.subarray(i * WAVE_FRAME, (i + 1) * WAVE_FRAME);
    const input = waveformChannels({ kind: "waveform", generation: 1, sampleFormat: "u8", channels: 1, frames: WAVE_FRAME, sampleRate: fixtures.sample_rate, endUs, samples });
    for (const block of resampler.push(input, fixtures.sample_rate, endUs)) {
      const output = analyzer.handle({ type: "block", timestampUs: block.timestampUs, samples: block.samples });
      run.times.push(block.timestampUs);
      run.results.push(output!.result);
    }
  });
  return run;
}

const mean = (values: readonly number[]) => values.reduce((sum, v) => sum + v, 0) / Math.max(1, values.length);
const level = (run: Run, name: "rms" | "bass" | "mid" | "treb" | "flux" | "centroid") =>
  run.results.map((result) => result.features.levels[name].value);
const db = (power: number) => 10 * Math.log10(power);

function energy(magnitudes: Float32Array, [low, high]: readonly [number, number]): number {
  let sum = 0;
  for (let bin = Math.max(1, Math.round(low / BIN_HZ)); bin <= Math.min(magnitudes.length - 1, Math.round(high / BIN_HZ)); bin++) {
    sum += (magnitudes[bin] ?? 0) ** 2;
  }
  return sum;
}

function rawPowers(entry: Signal): Record<"rms" | keyof typeof BANDS, { wave: number[]; server: number[] }> {
  const fft = new Fft(ANALYSIS_BLOCK);
  const calibration = new SpectrumCalibration(BIN_HZ, ANALYSIS_BLOCK / 2);
  const timeline = new ServerSpectrumTimeline();
  for (const frame of spectraOf(entry)) timeline.add(frame);
  const wave = new Float32Array(ANALYSIS_BLOCK / 2);
  const server = new Float32Array(ANALYSIS_BLOCK / 2);
  const out = { rms: { wave: [], server: [] }, bass: { wave: [], server: [] }, mid: { wave: [], server: [] }, treb: { wave: [], server: [] } } as Record<"rms" | keyof typeof BANDS, { wave: number[]; server: number[] }>;
  const resampler = new AnalysisResampler();
  const data = waveformOf(entry);
  entry.waveform.end_us.forEach((endUs, i) => {
    const samples = data.subarray(i * WAVE_FRAME, (i + 1) * WAVE_FRAME);
    const input = waveformChannels({ kind: "waveform", generation: 1, sampleFormat: "u8", channels: 1, frames: WAVE_FRAME, sampleRate: fixtures.sample_rate, endUs, samples });
    for (const block of resampler.push(input, fixtures.sample_rate, endUs)) {
      const bands = timeline.at(block.timestampUs - BLOCK_US / 2);
      if (!bands) continue;
      fft.magnitudes(block.samples, wave);
      const rms = calibration.apply(bands, server);
      out.rms.wave.push(mean([...block.samples].map((v) => v * v)));
      out.rms.server.push(rms * rms);
      for (const name of ["bass", "mid", "treb"] as const) {
        out[name].wave.push(energy(wave, BANDS[name]));
        out[name].server.push(energy(server, BANDS[name]));
      }
    }
  });
  return out;
}

describe("the calibration fixtures", () => {
  it("rebuild the audio the server turned into frames, bit for bit", () => {
    for (const entry of fixtures.signals) expect(fnv1a(waveformOf(entry)), entry.name).toBe(entry.waveform.fnv1a);
  });

  it("stamp the server spectrum at the middle of its window, not at its end like the waveform", () => {
    const entry = signal("drums");
    expect(entry.waveform.end_us[0]).toBe(21_333);
    expect(entry.spectrum.timestamps_us[0]).toBe(21_334);
    expect(entry.spectrum.timestamps_us[1]! - entry.spectrum.timestamps_us[0]!).toBe(33_334);
  });
});

describe("serverFeatureTypes", () => {
  it("asks for the server spectrum only while its flag is on", () => {
    expect(serverFeatureTypes(resolveFlags())).toEqual(SERVER_FEATURE_TYPES);
    expect(SERVER_FEATURE_TYPES).toEqual(["spectrum"]);
    expect(serverFeatureTypes(resolveFlags({ server_features: false }))).toEqual([]);
  });
});

describe("SpectrumCalibration", () => {
  it("reads the server's scale as power relative to full scale, with its floor as silence", () => {
    expect(bandPower(0)).toBe(0);
    expect(bandPower(65_535)).toBeCloseTo(1, 9);
    expect(db(bandPower(32_768))).toBeCloseTo(-30, 2);
  });

  it("splits the server's mel bands as the server does", () => {
    const edges = melEdges(64);
    expect(edges[0]).toBeCloseTo(40, 6);
    expect(edges[64]).toBeCloseTo(16_000, 3);
  });

  it("maps a full band of power onto magnitudes in the waveform path's units", () => {
    const calibration = new SpectrumCalibration(BIN_HZ, ANALYSIS_BLOCK / 2);
    const values = new Uint16Array(64);
    values[30] = 65_535 * (1 - 20 / 60);
    const magnitudes = new Float32Array(ANALYSIS_BLOCK / 2);
    const rms = calibration.apply(values, magnitudes);
    expect(db(rms * rms)).toBeCloseTo(-20, 3);
    expect(db(energy(magnitudes, [0, ANALYSIS_RATE / 2]) / 3)).toBeCloseTo(-20, 3);
  });

  it("ignores server bands above the analysis Nyquist", () => {
    const calibration = new SpectrumCalibration(BIN_HZ, ANALYSIS_BLOCK / 2);
    const values = new Uint16Array(64);
    values[63] = 65_535;
    expect(calibration.apply(values, new Float32Array(ANALYSIS_BLOCK / 2))).toBe(0);
  });

  const steady = ["tone 1 kHz at -6 dBFS", "tone 1 kHz at -20 dBFS", "tone 100 Hz at -10 dBFS", "tone 6 kHz at -14 dBFS"];
  it.each(steady)("agrees with the waveform path within 0.75 dB per block on the %s", (name) => {
    const powers = rawPowers(signal(name));
    const band = name.includes("100 Hz") ? "bass" : name.includes("6 kHz") ? "treb" : "mid";
    for (const feature of ["rms", band] as const) {
      const { wave, server } = powers[feature];
      expect(wave.length).toBeGreaterThan(30);
      for (let i = 0; i < wave.length; i++) expect(Math.abs(db(server[i]!) - db(wave[i]!)), feature).toBeLessThan(0.75);
    }
  });

  it.each([
    ["pink noise", { rms: 2.5, bass: 2.5, mid: 1, treb: 1.5 }],
    ["drums", { rms: 1, bass: 1, mid: 2.5, treb: 2.5 }],
  ] as const)("agrees with the waveform path on average on the %s", (name, tolerance) => {
    const powers = rawPowers(signal(name));
    for (const feature of ["rms", "bass", "mid", "treb"] as const) {
      const { wave, server } = powers[feature];
      expect(Math.abs(db(mean(server)) - db(mean(wave))), feature).toBeLessThan(tolerance[feature]);
    }
  });
});

describe("the server spectrum in the Analyzer", () => {
  it("keeps the features presets read at normal levels", () => {
    for (const name of [...["tone 1 kHz at -6 dBFS", "tone 100 Hz at -10 dBFS", "tone 6 kHz at -14 dBFS"], "pink noise", "drums"]) {
      const wave = analyze(signal(name));
      const server = analyze(signal(name), spectraOf(signal(name)));
      for (const feature of ["rms", "bass", "mid", "treb"] as const) {
        const [w, s] = [mean(level(wave, feature)), mean(level(server, feature))];
        if (w < 0.5) expect(s, `${name} ${feature}`).toBeLessThan(w + 0.05);
        else expect(Math.abs(s - w), `${name} ${feature}`).toBeLessThan((name === "drums" ? 0.25 : 0.1) * w);
      }
      const [waveCentroid, serverCentroid] = [mean(level(wave, "centroid")), mean(level(server, "centroid"))];
      if (name.includes("100 Hz") || name === "drums") expect(serverCentroid, name).toBeLessThan(waveCentroid);
      else expect(Math.abs(serverCentroid - waveCentroid), name).toBeLessThan(0.05);
      const spectrum = (run: Run) => mean(run.results.map((result) => mean([...result.spectrum])));
      expect(Math.abs(spectrum(server) - spectrum(wave)), name).toBeLessThan(0.02);
    }
  });

  it("keeps a tone at -50 dBFS that the 8-bit waveform rounds to silence", () => {
    const entry = signal("tone 1 kHz at -50 dBFS");
    const wave = analyze(entry);
    const server = analyze(entry, spectraOf(entry));
    expect(Math.max(...level(wave, "rms"))).toBe(0);
    expect(Math.max(...wave.results.map((result) => Math.max(...result.spectrum)))).toBe(0);
    expect(Math.min(...level(server, "rms").slice(6))).toBeGreaterThan(0.05);
    expect(Math.min(...level(server, "mid").slice(6))).toBeGreaterThan(0.1);
    expect(level(server, "centroid").at(-1)).toBeCloseTo(0.5, 1);
    expect(Math.max(...server.results.at(-1)!.spectrum)).toBeGreaterThan(0.3);
  });

  it("finds the centroid of a quiet tone that 8-bit quantization noise pulls up", () => {
    const entry = signal("tone 1 kHz at -40 dBFS");
    expect(level(analyze(entry), "centroid").at(-1)).toBeGreaterThan(0.65);
    expect(level(analyze(entry, spectraOf(entry)), "centroid").at(-1)).toBeCloseTo(0.5, 1);
  });

  it("follows a quiet passage that the 8-bit waveform mostly loses", () => {
    const entry = signal("quiet passage");
    const wave = level(analyze(entry), "rms");
    const server = analyze(entry, spectraOf(entry));
    expect(wave.filter((value) => value === 0).length).toBeGreaterThan(wave.length * 0.75);
    expect(Math.min(...level(server, "rms").slice(6))).toBeGreaterThan(0.1);
    expect(Math.min(...level(server, "bass").slice(6))).toBeGreaterThan(0.1);
    expect(mean(level(server, "flux"))).toBeLessThan(mean(level(analyze(entry), "flux")));
  });

  it("lines the server spectrum up with the analysis blocks", () => {
    const entry = signal("drums");
    const wave = level(analyze(entry), "rms");
    const server = level(analyze(entry, spectraOf(entry)), "rms");
    const correlation = (lag: number) => {
      let sum = 0;
      for (let i = 2; i < wave.length - 2; i++) sum += (wave[i] ?? 0) * (server[i + lag] ?? 0);
      return sum;
    };
    expect(correlation(0)).toBeGreaterThan(correlation(1));
    expect(correlation(0)).toBeGreaterThan(correlation(-1));
  });

  it("blends the server spectrum in when it starts late and out when it stops, without false onsets", () => {
    const entry = signal("quiet passage");
    const during = (timestampUs: number) => timestampUs > 700_000 && timestampUs < 1_300_000;
    const run = analyze(entry, spectraOf(entry).filter((frame) => during(frame.timestampUs)));
    const wave = analyze(entry);
    const rms = level(run, "rms");
    const flux = level(run, "flux");
    const at = (us: number) => run.times.findIndex((t) => t >= us);
    expect(rms.slice(0, at(700_000))).toEqual(level(wave, "rms").slice(0, at(700_000)));
    expect(rms.slice(at(1_000_000), at(1_300_000)).every((value) => value > 0.1)).toBe(true);
    expect(run.results.slice(at(1_650_000))).toEqual(wave.results.slice(at(1_650_000)).map((result) => expect.objectContaining({ waveform: result.waveform })));
    expect(level(run, "centroid").slice(at(1_650_000))).toEqual(level(wave, "centroid").slice(at(1_650_000)));
    const ramp = rms.slice(at(700_000), at(1_000_000));
    for (let i = 1; i < ramp.length; i++) expect(ramp[i]!).toBeGreaterThanOrEqual(ramp[i - 1]! - 0.02);
    expect(Math.max(...flux.slice(at(650_000), at(1_000_000)))).toBeLessThan(0.5);
    expect(Math.max(...flux.slice(at(1_300_000)))).toBeLessThan(0.5);
  });

  it("keeps a tone steady across a switch in either direction", () => {
    const entry = signal("tone 1 kHz at -20 dBFS");
    const run = analyze(entry, spectraOf(entry).filter((frame) => frame.timestampUs > 900_000));
    const rms = level(run, "rms").slice(4);
    for (let i = 1; i < rms.length; i++) expect(Math.abs(rms[i]! - rms[i - 1]!)).toBeLessThan(0.05);
    expect(Math.max(...level(run, "flux").slice(4))).toBeLessThan(0.1);
  });
});

describe("FeatureExtractor with the server spectrum", () => {
  it("moves to the server spectrum over a quarter second and back", () => {
    const extractor = new FeatureExtractor(ANALYSIS_RATE);
    const bands = new Uint16Array(64).fill(40_000);
    const silence = new Float32Array(ANALYSIS_BLOCK);
    const shares: number[] = [];
    for (let i = 0; i < 8; i++) {
      extractor.process(silence, null, i < 4 ? bands : null);
      shares.push(extractor.serverShare);
    }
    const step = BLOCK_US / 250_000;
    [1, 2, 3, 4, 3, 2, 1].forEach((steps, i) => expect(shares[i]).toBeCloseTo(steps * step, 5));
    expect(shares[7]).toBe(0);
  });
});

describe("ServerSpectrumTimeline", () => {
  const frame = (timestampUs: number, value = 1, generation = 1): FeatureFrame => ({
    kind: "spectrum",
    generation,
    timestampUs,
    values: new Uint16Array([value]),
  });

  it("finds the frame nearest a block's middle, within the skew it allows", () => {
    const timeline = new ServerSpectrumTimeline();
    for (const [t, v] of [[1_000_000, 1], [1_033_334, 2], [1_066_668, 3]] as const) timeline.add(frame(t, v));
    expect(timeline.at(1_040_000)?.[0]).toBe(2);
    expect(timeline.at(1_060_000)?.[0]).toBe(3);
    expect(timeline.at(1_066_668 + MAX_SKEW_US)?.[0]).toBe(3);
    expect(timeline.at(1_066_668 + MAX_SKEW_US + 1)).toBeNull();
    expect(timeline.at(1_000_000 - MAX_SKEW_US - 1)).toBeNull();
  });

  it("starts over on a new generation and when time runs backwards", () => {
    const timeline = new ServerSpectrumTimeline();
    timeline.add(frame(1_000_000, 1));
    timeline.add(frame(1_033_334, 2));
    timeline.add(frame(1_000_000, 5, 2));
    expect(timeline.at(1_033_334)?.[0]).toBe(5);
    timeline.add(frame(1_033_334, 6, 2));
    timeline.add(frame(1_010_000, 7, 2));
    expect(timeline.at(1_033_334)?.[0]).toBe(7);
  });

  it("forgets frames a second behind and ignores other kinds", () => {
    const timeline = new ServerSpectrumTimeline();
    timeline.add(frame(1_000_000, 1));
    timeline.add({ kind: "peak", generation: 1, timestampUs: 2_000_000, values: new Uint8Array([9]) });
    expect(timeline.at(2_000_001)).toBeNull();
    expect(timeline.at(1_000_000)).toBeNull();
  });

  it("does not use a frame for a block it is too far from, as after a stall", () => {
    const analyzer = new Analyzer();
    analyzer.handle({ type: "configure", sampleRate: ANALYSIS_RATE });
    const loud = new Uint16Array(64).fill(60_000);
    analyzer.handle({ type: "feature", frame: { kind: "spectrum", generation: 1, timestampUs: 5_000_000, values: loud } });
    const silence = new Float32Array(ANALYSIS_BLOCK);
    const early = analyzer.handle({ type: "block", timestampUs: 4_900_000, samples: silence });
    expect(early?.result.features.levels.rms.value).toBe(0);
    const aligned = analyzer.handle({ type: "block", timestampUs: 5_000_000 + BLOCK_US / 2, samples: silence });
    expect(aligned?.result.features.levels.rms.value).toBeGreaterThan(0);
  });
});

describe("the Analyzer's server spectrum across resets and playback speeds", () => {
  const spectrum = (timestampUs: number, value: number, generation = 1): FeatureFrame => ({
    kind: "spectrum",
    generation,
    timestampUs,
    values: new Uint16Array(64).fill(value),
  });
  const silence = () => new Float32Array(ANALYSIS_BLOCK);
  const configured = () => {
    const analyzer = new Analyzer();
    analyzer.handle({ type: "configure", sampleRate: ANALYSIS_RATE });
    return analyzer;
  };

  it("drops the spectrum of a stream that a reset ends", () => {
    const analyzer = configured();
    for (let t = 1_000_000; t < 1_300_000; t += 33_334) analyzer.handle({ type: "feature", frame: spectrum(t, 60_000) });
    analyzer.handle({ type: "reset" });
    const result = analyzer.handle({ type: "block", generation: 2, timestampUs: 1_100_000, samples: silence() })!.result;
    expect(result.features.levels.rms.value).toBe(0);
    expect(result.features.levels.mid.value).toBe(0);
    expect(Math.max(...result.spectrum)).toBe(0);
    expect(result.serverShare).toBe(0);
  });

  it("keeps the spectrum that arrives before the first block of a stream", () => {
    const analyzer = new Analyzer();
    for (let t = 1_000_000; t < 1_300_000; t += 33_334) analyzer.handle({ type: "feature", frame: spectrum(t, 60_000) });
    analyzer.handle({ type: "configure", sampleRate: ANALYSIS_RATE });
    const result = analyzer.handle({ type: "block", timestampUs: 1_100_000, samples: silence() })!.result;
    expect(result.serverShare).toBeGreaterThan(0);
    expect(result.features.levels.rms.value).toBeGreaterThan(0);
  });

  it.each([0.25, 0.5, 1, 2, 4])("takes the frame at the middle of each block at %s× speed", (speed) => {
    const analyzer = configured();
    const spanUs = BLOCK_US / speed;
    const stepUs = 33_334 / speed;
    const centerUs = 10_000_000;
    for (let t = centerUs - 20 * stepUs; t <= centerUs + 20 * stepUs; t += stepUs) {
      analyzer.handle({ type: "feature", frame: spectrum(Math.round(t), Math.abs(t - centerUs) < 1 ? 60_000 : 0) });
    }
    const first = analyzer.handle({ type: "block", timestampUs: Math.round(centerUs - spanUs / 2), samples: silence() })!.result;
    const middle = analyzer.handle({ type: "block", timestampUs: Math.round(centerUs + spanUs / 2), samples: silence() })!.result;
    expect(first.features.levels.rms.value).toBe(0);
    expect(middle.features.levels.rms.value).toBeGreaterThan(0);
  });

  it.each([0.25, 0.5, 1, 2, 4])("finds a frame for every block at %s× speed", (speed) => {
    const analyzer = configured();
    const spanUs = BLOCK_US / speed;
    const stepUs = 33_334 / speed;
    for (let t = 0; t < 30 * spanUs; t += stepUs) analyzer.handle({ type: "feature", frame: spectrum(Math.round(t), 50_000) });
    const shares: number[] = [];
    for (let block = 1; block <= 8; block++) {
      shares.push(analyzer.handle({ type: "block", timestampUs: Math.round(block * spanUs), samples: silence() })!.result.serverShare);
    }
    shares.forEach((share, i) => expect(share).toBeCloseTo(Math.min(1, ((i + 1) * BLOCK_US) / 250_000), 5));
  });
});
