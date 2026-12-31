import { GpuTimer } from "../src/engine/gputimer";
import { LOW_POWER } from "../src/engine/limits";
import { Renderer } from "../src/engine/renderer";
import { LegacyAudio } from "../src/legacy/audio";
import type { ButterchurnPreset } from "../src/legacy/preset";
import { butterchurnSource } from "../src/legacy/vendor";
import { BUNDLED } from "../src/preset/bundled";
import type { PresetEntry } from "../src/preset/runtime";
import { PRESET_PACK, REFERENCES } from "./references";
import { contextAt, DT, fixture, HEIGHT, SEED, stateFor, summarize, syntheticPcm, WIDTH } from "./workloads";

interface Size {
  readonly width: number;
  readonly height: number;
}

const SIZES: readonly Size[] = [{ width: WIDTH, height: HEIGHT }, { width: 1920, height: 1080 }];

if (!import.meta.env.DEV) throw new Error("The benchmark is development only");

interface Case {
  readonly name: string;
  readonly engine: "physualizer" | "butterchurn";
  readonly gl: WebGL2RenderingContext;
  readonly ticksPerFrame: number;
  readonly dims: () => { readonly canvas: readonly [number, number]; readonly internal: readonly [number, number] };
  step(frame: number): void;
  dispose(): void;
}

interface Visualizer {
  loadPreset(preset: ButterchurnPreset, blendSec: number): void;
  render(options: { audioLevels: ReturnType<LegacyAudio["levels"]>; elapsedTime: number }): void;
}

interface Library {
  createVisualizer(context: null, canvas: HTMLCanvasElement, options: Record<string, number>): Visualizer;
}

function detachedContext(size: Size): WebGL2RenderingContext {
  const canvas = document.createElement("canvas");
  canvas.width = size.width;
  canvas.height = size.height;
  const gl = canvas.getContext("webgl2", { alpha: false, antialias: false, depth: false, stencil: false, premultipliedAlpha: false });
  if (!gl) throw new Error("WebGL2 is unavailable");
  return gl;
}

const lowPower = new URLSearchParams(location.search).has("low_power");
const NATIVE_TICKS = lowPower ? Math.round(1 / (DT * LOW_POWER.fps)) : 1;

function nativeCase(entry: PresetEntry, size: Size): Case {
  const state = stateFor(entry);
  const context = fixture(size.width / size.height);
  const gl = detachedContext(size);
  const renderer = new Renderer(gl, state.prepared.config, { maxPixelRatio: 1, lowPower });
  renderer.resize(size.width, size.height, 1);
  return {
    name: entry.preset.meta.name, engine: "physualizer", gl, ticksPerFrame: NATIVE_TICKS,
    dims: () => ({ canvas: renderer.stats.canvas, internal: renderer.stats.internal }),
    step(frame) {
      const outcome = state.frame({ ...contextAt(context, frame * NATIVE_TICKS), frame, dtSec: DT * NATIVE_TICKS });
      if (!outcome.ok) throw new Error(JSON.stringify(outcome.problem));
      renderer.render(outcome.input);
    },
    dispose() { renderer.dispose(); gl.getExtension("WEBGL_lose_context")?.loseContext(); },
  };
}

function legacyCase(library: Library, name: string, preset: ButterchurnPreset, size: Size): Case {
  const gl = detachedContext(size);
  let seed = SEED;
  const random = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 4294967296;
  };
  const seeded = <T>(fn: () => T): T => {
    const previous = Math.random;
    Math.random = random;
    try { return fn(); } finally { Math.random = previous; }
  };
  const visualizer = seeded(() => {
    const v = library.createVisualizer(null, gl.canvas as HTMLCanvasElement, { width: size.width, height: size.height, pixelRatio: 1, textureRatio: 1, meshWidth: 48, meshHeight: 36 });
    v.loadPreset(structuredClone(preset), 0);
    return v;
  });
  const audio = new LegacyAudio();
  const samples = syntheticPcm();
  audio.push(samples, samples, 22_050);
  return {
    name, engine: "butterchurn", gl, ticksPerFrame: 1,
    dims: () => ({ canvas: [size.width, size.height], internal: [size.width, size.height] }),
    step() { seeded(() => visualizer.render({ audioLevels: audio.levels(), elapsedTime: DT })); },
    dispose() { gl.getExtension("WEBGL_lose_context")?.loseContext(); },
  };
}

const nextFrame = () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));

async function measure(item: Case, warmup: number, frames: number) {
  const { gl } = item;
  let hidden = false;
  const onVisibility = () => { if (document.hidden) hidden = true; };
  document.addEventListener("visibilitychange", onVisibility);
  const gpuSamples: number[] = [];
  const timer = new GpuTimer(gl, (ms) => gpuSamples.push(ms));
  const cpuSamples: number[] = [];
  let cpuTotalMs = 0;
  try {
    for (let frame = 0; frame < warmup + frames; frame++) {
      for (let tick = 0; tick < item.ticksPerFrame; tick++) await nextFrame();
      if (hidden || document.hidden) throw new Error("The tab was hidden; discard this run and retry in a visible tab");
      if (gl.isContextLost()) throw new Error("The WebGL context was lost");
      if (frame === warmup) gl.finish();
      if (frame >= warmup) { timer.poll(); timer.begin(); }
      const start = performance.now();
      item.step(frame);
      const elapsed = performance.now() - start;
      if (frame >= warmup) { cpuSamples.push(elapsed); cpuTotalMs += elapsed; timer.end(); }
    }
    for (let attempt = 0; timer.pendingCount > 0 && attempt < 120; attempt++) {
      await nextFrame();
      timer.poll();
    }
    if (hidden || document.hidden) throw new Error("The tab was hidden; discard this run and retry in a visible tab");
    const debug = gl.getExtension("WEBGL_debug_renderer_info");
    return {
      name: item.name, engine: item.engine, ...item.dims(), ticksPerFrame: item.ticksPerFrame,
      cpu: summarize(cpuSamples), cpuTotalMs, cpuMeanMs: cpuTotalMs / frames, gpu: summarize(gpuSamples),
      gpuTimerSupported: timer.supported, gpuMissingFrames: frames - gpuSamples.length,
      gpuRenderer: debug ? gl.getParameter(debug.UNMASKED_RENDERER_WEBGL) as string : gl.getParameter(gl.RENDERER) as string,
      floatTargets: item.engine === "physualizer" && !lowPower && Boolean(gl.getExtension("EXT_color_buffer_float")),
    };
  } finally {
    document.removeEventListener("visibilitychange", onVisibility);
    timer.dispose();
    item.dispose();
  }
}

const run = document.querySelector<HTMLButtonElement>("#run")!;
const download = document.querySelector<HTMLButtonElement>("#download")!;
const status = document.querySelector<HTMLElement>("#status")!;
const output = document.querySelector<HTMLElement>("#results")!;
const resolution = document.querySelector<HTMLSelectElement>("#resolution")!;
let json = "";

function selectedSize(): Size {
  const size = SIZES.find(({ width, height }) => `${width}x${height}` === resolution.value);
  if (!size) throw new Error("Invalid resolution");
  return size;
}

function count(id: string, max: number): number {
  const value = Number(document.querySelector<HTMLInputElement>(`#${id}`)!.value);
  if (!Number.isInteger(value) || value < (id === "warmup" ? 0 : 1) || value > max) throw new Error(`Invalid ${id} count`);
  return value;
}

run.addEventListener("click", () => {
  run.disabled = true;
  download.disabled = true;
  output.textContent = "";
  void (async () => {
    const warmup = count("warmup", 3000);
    const frames = count("frames", 10000);
    const size = selectedSize();
    if (BUNDLED.problems.length) throw new Error(BUNDLED.problems.join("; "));
    (0, eval)(await butterchurnSource());
    const exported = (globalThis as unknown as { butterchurn?: Library & { default?: Library } }).butterchurn;
    const library = exported?.createVisualizer ? exported : exported?.default;
    if (!library) throw new Error("Butterchurn did not load");
    const cases = [
      ...BUNDLED.entries.map((entry) => () => nativeCase(entry, size)),
      ...REFERENCES.map(({ name, preset }) => () => legacyCase(library, name, preset, size)),
    ];
    const rows = [];
    for (let i = 0; i < cases.length; i++) {
      status.textContent = `Running ${i + 1}/${cases.length}…`;
      try {
        rows.push(await measure(cases[i]!(), warmup, frames));
      } catch (error) {
        rows.push({ index: i, error: String(error) });
        if (document.hidden) throw error;
      }
      output.textContent = JSON.stringify(rows, null, 2);
    }
    json = JSON.stringify({
      schema: 1, createdAt: new Date().toISOString(), userAgent: navigator.userAgent,
      settings: { width: size.width, height: size.height, dpr: 1, lowPower, nativeFrameDtSec: DT * NATIVE_TICKS, dtSec: DT, warmup, frames, seed: SEED, mesh: [48, 36], audio: "fixed synthetic stereo", legacyWorkerTransport: false, nativeAudioAnalysis: false, cpuMean: "sum of measured frame CPU times / measured frames", references: `${PRESET_PACK.name}@${PRESET_PACK.version}` },
      rows,
    }, null, 2);
    output.textContent = json;
    status.textContent = rows.some((row) => "error" in row) ? "Finished with errors; inspect JSON." : "Finished.";
    download.disabled = false;
  })().catch((error: unknown) => { status.textContent = String(error); }).finally(() => { run.disabled = false; });
});

download.addEventListener("click", () => {
  const url = URL.createObjectURL(new Blob([json], { type: "application/json" }));
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = "physualizer-browser-benchmark.json";
  anchor.click();
  URL.revokeObjectURL(url);
});
