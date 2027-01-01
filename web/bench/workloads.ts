import { Analyzer } from "../src/analysis/analyzer";
import { FeatureExtractor } from "../src/analysis/features";
import { ANALYSIS_RATE, AnalysisResampler } from "../src/analysis/resample";
import { compile, type RunResult } from "../src/expr";
import { componentCount } from "../src/expr/types";
import { LegacyAudio } from "../src/legacy/audio";
import { DEFAULT_PALETTE, type ParamValues, writeInputs } from "../src/preset/bindings";
import { BUNDLED } from "../src/preset/bundled";
import { validatePreset } from "../src/preset/format";
import { type FrameContext, type PresetEntry, preparePreset, PresetState } from "../src/preset/runtime";
import { BodyBuilder, SimWorld } from "../src/sim";

export const SEED = 42;
export const DT = 1 / 60;
export const WIDTH = 960;
export const HEIGHT = 540;
export const WARMUP = 300;
export const FRAMES = 3000;

export function syntheticPcm(size = 1024, rate = 22_050): Float32Array {
  return Float32Array.from({ length: size }, (_, i) =>
    0.3 * Math.sin(i * 2 * Math.PI * 80 / rate) +
    0.15 * Math.sin(i * 2 * Math.PI * 440 / rate) +
    0.08 * Math.sin(i * 2 * Math.PI * 3200 / rate));
}

export function fixture(aspect = WIDTH / HEIGHT): FrameContext {
  const extractor = new FeatureExtractor(22_050);
  const pcm = syntheticPcm();
  for (let i = 0; i < 120; i++) extractor.process(pcm, pcm);
  const audio = extractor.process(pcm, pcm);
  return {
    timeSec: 0, dtSec: DT, frame: 0, aspect,
    features: audio.features, waveform: audio.waveform, spectrum: audio.spectrum,
    beatPulse: 0.5, downbeat: 0, beatSource: 1, beatCount: 0, tempoBpm: 120,
    streamState: "playing", palette: DEFAULT_PALETTE, trackDuration: 240, trackPosition: 0,
    beatSourceName: "ma", allowShake: true,
  };
}

export function contextAt(context: FrameContext, frame: number): FrameContext {
  return { ...context, frame, timeSec: frame * DT, trackPosition: frame * DT, beatCount: Math.floor(frame / 30) };
}

export function stateFor(entry: PresetEntry, params?: ParamValues): PresetState {
  const prepared = preparePreset(entry, { importedShaders: false, seed: SEED, ...(params ? { params } : {}) });
  if (!prepared.ok) throw new Error(JSON.stringify(prepared.problems));
  return new PresetState(prepared);
}

function checked(result: RunResult): void {
  if (!result.ok) throw new Error(`${result.pass}: ${result.reason}`);
}

export interface Workload {
  readonly name: string;
  readonly detail: string;
  step(frame: number): void;
  checksum(): number;
}

export function presetWorkload(entry: PresetEntry, params?: ParamValues): Workload {
  const state = stateFor(entry, params);
  const context = fixture();
  return {
    name: `preset/${entry.preset.meta.name}${params ? " (troupe=3)" : ""}`,
    detail: "PresetState.frame: inputs, frame/each expressions, physics, particles, scene packing; no GL",
    step(frame) {
      const outcome = state.frame(contextAt(context, frame));
      if (!outcome.ok) throw new Error(JSON.stringify(outcome.problem));
    },
    checksum: () => state.shapes.count + (state.shapes.data[1] ?? 0) + state.sim.particleCount,
  };
}

export function expressionWorkload(entry: PresetEntry): Workload {
  const { prepared } = stateFor(entry);
  const { program, params } = prepared;
  const context = fixture();
  const columns = new Map<string, Map<string, Float64Array>>();
  for (const kind of program?.passes.each ?? []) {
    const map = new Map<string, Float64Array>();
    const count = program?.elements.get(kind)?.maxCount ?? 0;
    for (const [name, info] of program?.inputs ?? []) {
      if (info.element !== kind) continue;
      const width = componentCount(info.type);
      map.set(name, Float64Array.from({ length: count * width }, (_, i) =>
        name.endsWith(".t") ? i / Math.max(1, count - 1) : name.endsWith(".alive") ? 1 : 0.5));
    }
    columns.set(kind, map);
  }
  return {
    name: `expressions/${entry.preset.meta.name}`,
    detail: "writeInputs + runFrame + every runEach at declared maximum count with fixed columns; includes packing",
    step(frame) {
      if (!program) return;
      writeInputs(program, contextAt(context, frame), params);
      checked(program.runFrame());
      for (const kind of program.passes.each) checked(program.runEach(kind, program.elements.get(kind)?.maxCount ?? 0, columns.get(kind)));
    },
    checksum: () => Number(program?.output("camera.zoom") ?? 0),
  };
}

export function worldWorkload(entry: PresetEntry, params?: ParamValues): Workload {
  const state = stateFor(entry, params);
  const context = fixture();
  for (let frame = 0; frame < WARMUP; frame++) {
    const result = state.frame(contextAt(context, frame));
    if (!result.ok) throw new Error(JSON.stringify(result.problem));
  }
  const world = state.sim.world;
  const pairs = world.bodies.filter((b) => !b.asleep).reduce((sum, b) => sum + b.pairA.length, 0);
  return {
    name: `physics/${entry.preset.meta.name}${params ? " (troupe=3)" : ""}`,
    detail: `${world.pointCount} points, ${pairs} active collision pairs, 8 iterations, 2 steps/frame; forces frozen after 300 live frames`,
    step: () => { world.advance(DT); },
    checksum: () => world.bodies.reduce((sum, b) => sum + (b.x[b.pointCount - 1] ?? 0), 0) + world.resets,
  };
}

function particleEntry(expressions: boolean): PresetEntry {
  const result = validatePreset({
    format: 1, format_minor: 1, meta: { name: `Particles 512${expressions ? " + expressions" : ""}`, intensity: "chill" },
    code: expressions ? "each sparks {\n sparks.accel = vec2(sin(time.t + sparks.rand), 0.1)\n sparks.color = hsv(sparks.t, 0.8, 1)\n sparks.size = 0.005 + 0.01 * sparks.t\n}\n" : "",
    layers: { scene: { elements: [{
      type: "particles", id: "sparks", capacity: 512,
      emitters: [{ rate: 512, lifetime: [1, 1], speed: [0.1, 0.4], size_start: 0.01, size_end: 0.005 }],
    }] } },
  });
  if (!result.ok) throw new Error(JSON.stringify(result.errors));
  return { id: `bench:particles:${expressions}`, bundled: true, preset: result.preset };
}

function packingWorkload(vectors: boolean): Workload {
  const type = vectors ? "vec2" : "float";
  const result = compile(`each item {\n state previous = ${vectors ? "vec2(0, 0)" : "0"}\n previous = item.input\n item.output = previous\n}\n`, {
    elements: { item: { maxCount: 512, inputs: { "item.input": type }, outputs: { "item.output": type } } },
  }, { seed: SEED });
  if (!result.ok) throw new Error(JSON.stringify(result.errors));
  const program = result.program;
  const columns = new Map([["item.input", new Float64Array(512 * (vectors ? 2 : 1)).fill(0.5)]]);
  return {
    name: `packing/512 ${vectors ? "vec2" : "float"} inputs + state + outputs`,
    detail: "runFrame budget reset + runEach identity pass; state unpack, input validation, output pack",
    step() { checked(program.runFrame()); checked(program.runEach("item", 512, columns)); },
    checksum: () => program.elementOutput("item", "item.output")?.[0] ?? 0,
  };
}

export function cpuWorkloads(): Workload[] {
  if (BUNDLED.problems.length) throw new Error(BUNDLED.problems.join("; "));
  const workloads: Workload[] = [];
  for (const entry of BUNDLED.entries) workloads.push(presetWorkload(entry), expressionWorkload(entry));
  const tube = BUNDLED.entries.find((entry) => entry.id === "bundled:tube-guy");
  if (!tube) throw new Error("Tube Guy is missing");
  workloads.push(presetWorkload(tube, { troupe: 3 }), worldWorkload(tube), worldWorkload(tube, { troupe: 3 }));
  for (const expressions of [false, true]) workloads.push(presetWorkload(particleEntry(expressions)));
  workloads.push(packingWorkload(false), packingWorkload(true));
  const chains = new SimWorld();
  for (let i = 0; i < 4; i++) {
    const builder = new BodyBuilder();
    builder.chain({ from: [i * 0.4, 1], to: [i * 0.4, -0.5], segments: 32, pinStart: true, bend: 0.1 });
    const result = chains.addBody(builder.build());
    if (!result.ok) throw new Error(result.reason);
    result.body.forceX = 0.5;
  }
  workloads.push({
    name: "physics/4 plain chains × 32 links",
    detail: "132 points, no pressure or self-collision, 8 constraint iterations, 2 fixed steps/frame",
    step() { chains.advance(DT); },
    checksum: () => chains.bodies.reduce((sum, b) => sum + (b.x[32] ?? 0), 0),
  });
  const analyzer = new Analyzer();
  analyzer.handle({ type: "configure", sampleRate: 22_050 });
  const samples = syntheticPcm();
  let analysisChecksum = 0;
  workloads.push({
    name: "analysis/stereo 1024 @ 22050 Hz",
    detail: "one Analyzer.handle block (46.44 ms of PCM), two FFTs, features, beat tracking, output allocation; excludes worker transfer",
    step(frame) {
      const output = analyzer.handle({ type: "block", timestampUs: frame * 1024 / 22_050 * 1e6, samples, right: samples });
      analysisChecksum = output?.result.features.levels.rms.value ?? 0;
    },
    checksum: () => analysisChecksum,
  });
  for (const rate of [44_100, 48_000]) {
    const resampled = new Analyzer();
    resampled.handle({ type: "configure", sampleRate: ANALYSIS_RATE });
    const resampler = new AnalysisResampler();
    const mono = syntheticPcm(1024, rate).map((v) => Math.round(v * 127) / 128);
    let resampledChecksum = 0;
    workloads.push({
      name: `analysis/mono u8 1024 @ ${rate} Hz resampled to 22050 Hz`,
      detail: `one visualizer waveform frame (${(1024 / rate * 1000).toFixed(2)} ms): AnalysisResampler.push with the anti-alias filter, then Analyzer.handle for every complete 1024-sample block it yields (about ${(ANALYSIS_RATE / rate).toFixed(2)} per frame); excludes worker transfer`,
      step(frame) {
        for (const block of resampler.push({ samples: mono }, rate, (frame + 1) * 1024 / rate * 1e6)) {
          const output = resampled.handle({ type: "block", timestampUs: block.timestampUs, samples: block.samples });
          resampledChecksum = output?.result.features.levels.rms.value ?? resampledChecksum;
        }
      },
      checksum: () => resampledChecksum,
    });
  }
  const served = new Analyzer();
  served.handle({ type: "configure", sampleRate: ANALYSIS_RATE });
  const servedResampler = new AnalysisResampler();
  const servedMono = syntheticPcm(1024, 48_000).map((v) => Math.round(v * 127) / 128);
  const bands = Uint16Array.from({ length: 64 }, (_, i) => 52_000 - i * 400);
  let servedChecksum = 0;
  workloads.push({
    name: "analysis/mono u8 1024 @ 48000 Hz with the server spectrum",
    detail: "as the 48000 Hz row, plus one 64-band spectrum frame per waveform frame (more than the server's 30 per second): the timeline lookup and the calibration replace the FFT once blended in",
    step(frame) {
      const endUs = (frame + 1) * 1024 / 48_000 * 1e6;
      served.handle({ type: "feature", frame: { kind: "spectrum", generation: 1, timestampUs: Math.round(endUs - 10_667), values: bands } });
      for (const block of servedResampler.push({ samples: servedMono }, 48_000, endUs)) {
        const output = served.handle({ type: "block", timestampUs: block.timestampUs, samples: block.samples });
        servedChecksum = output?.result.features.levels.rms.value ?? servedChecksum;
      }
    },
    checksum: () => servedChecksum,
  });
  const audio = new LegacyAudio();
  audio.push(samples, samples, 22_050);
  let audioChecksum = 0;
  workloads.push({
    name: "legacy/audio packing",
    detail: "LegacyAudio.levels: resampling and three byte-array allocations; no Butterchurn rendering",
    step() { audioChecksum = audio.levels().timeByteArray[0] ?? 0; },
    checksum: () => audioChecksum,
  });
  return workloads;
}

export function summarize(samples: readonly number[]): { samples: number; medianMs: number; p95Ms: number; p99Ms: number } | null {
  if (samples.length === 0) return null;
  if (samples.some((n) => !Number.isFinite(n) || n < 0)) throw new Error("Invalid timing sample");
  const sorted = [...samples].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return {
    samples: sorted.length,
    medianMs: sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2,
    p95Ms: sorted[Math.ceil(sorted.length * 0.95) - 1]!,
    p99Ms: sorted[Math.ceil(sorted.length * 0.99) - 1]!,
  };
}

