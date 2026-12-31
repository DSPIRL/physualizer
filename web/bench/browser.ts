import { GpuTimer } from "../src/engine/gputimer";
import { Renderer } from "../src/engine/renderer";
import { LegacyAudio } from "../src/legacy/audio";
import type { ButterchurnPreset } from "../src/legacy/preset";
import { butterchurnSource } from "../src/legacy/vendor";
import { BUNDLED } from "../src/preset/bundled";
import type { PresetEntry } from "../src/preset/runtime";
import { REFERENCES } from "./references";
import { contextAt, DT, fixture, HEIGHT, SEED, stateFor, summarize, syntheticPcm, WIDTH } from "./workloads";

if (!import.meta.env.DEV) throw new Error("The benchmark is development only");

interface Case {
  readonly name: string;
  readonly engine: "physualizer" | "butterchurn";
  readonly gl: WebGL2RenderingContext;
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

function detachedContext(): WebGL2RenderingContext {
  const canvas = document.createElement("canvas");
  canvas.width = WIDTH;
  canvas.height = HEIGHT;
  const gl = canvas.getContext("webgl2", { alpha: false, antialias: false, depth: false, stencil: false, premultipliedAlpha: false });
  if (!gl) throw new Error("WebGL2 is unavailable");
  return gl;
}

function nativeCase(entry: PresetEntry): Case {
  const state = stateFor(entry);
  const context = fixture();
  const gl = detachedContext();
  const renderer = new Renderer(gl, state.prepared.config, { maxPixelRatio: 1 });
  renderer.resize(WIDTH, HEIGHT, 1);
  return {
    name: entry.preset.meta.name, engine: "physualizer", gl,
    step(frame) {
      const outcome = state.frame(contextAt(context, frame));
      if (!outcome.ok) throw new Error(JSON.stringify(outcome.problem));
      renderer.render(outcome.input);
    },
    dispose() { renderer.dispose(); gl.getExtension("WEBGL_lose_context")?.loseContext(); },
  };
}

function legacyCase(library: Library, name: string, preset: ButterchurnPreset): Case {
  const gl = detachedContext();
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
    const v = library.createVisualizer(null, gl.canvas as HTMLCanvasElement, { width: WIDTH, height: HEIGHT, pixelRatio: 1, textureRatio: 1, meshWidth: 48, meshHeight: 36 });
    v.loadPreset(preset, 0);
    return v;
  });
  const audio = new LegacyAudio();
  const samples = syntheticPcm();
  audio.push(samples, samples, 22_050);
  return {
    name, engine: "butterchurn", gl,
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
  try {
    for (let frame = 0; frame < warmup + frames; frame++) {
      await nextFrame();
      if (hidden || document.hidden) throw new Error("The tab was hidden; discard this run and retry in a visible tab");
      if (gl.isContextLost()) throw new Error("The WebGL context was lost");
      if (frame === warmup) gl.finish();
      if (frame >= warmup) { timer.poll(); timer.begin(); }
      const start = performance.now();
      item.step(frame);
      const elapsed = performance.now() - start;
      if (frame >= warmup) { cpuSamples.push(elapsed); timer.end(); }
    }
    for (let attempt = 0; timer.pendingCount > 0 && attempt < 120; attempt++) {
      await nextFrame();
      timer.poll();
    }
    if (hidden || document.hidden) throw new Error("The tab was hidden; discard this run and retry in a visible tab");
    const debug = gl.getExtension("WEBGL_debug_renderer_info");
    return {
      name: item.name, engine: item.engine,
      cpu: summarize(cpuSamples), gpu: summarize(gpuSamples),
      gpuTimerSupported: timer.supported, gpuMissingFrames: frames - gpuSamples.length,
      gpuRenderer: debug ? gl.getParameter(debug.UNMASKED_RENDERER_WEBGL) as string : gl.getParameter(gl.RENDERER) as string,
      floatTargets: item.engine === "physualizer" && Boolean(gl.getExtension("EXT_color_buffer_float")),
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
let json = "";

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
    if (BUNDLED.problems.length) throw new Error(BUNDLED.problems.join("; "));
    (0, eval)(await butterchurnSource());
    const exported = (globalThis as unknown as { butterchurn?: Library & { default?: Library } }).butterchurn;
    const library = exported?.createVisualizer ? exported : exported?.default;
    if (!library) throw new Error("Butterchurn did not load");
    const cases = [
      ...BUNDLED.entries.map((entry) => () => nativeCase(entry)),
      ...REFERENCES.map(({ name, preset }) => () => legacyCase(library, name, preset)),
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
      settings: { width: WIDTH, height: HEIGHT, dpr: 1, dtSec: DT, warmup, frames, seed: SEED, mesh: [48, 36], audio: "fixed synthetic stereo", legacyWorkerTransport: false, nativeAudioAnalysis: false },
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
