import { GpuTimer } from "../src/engine/gputimer";
import { LOW_POWER } from "../src/engine/limits";
import { Renderer } from "../src/engine/renderer";
import { LegacyAudio } from "../src/legacy/audio";
import { wrapButterchurn } from "../src/legacy/import";
import { legacyFactory } from "../src/legacy/index";
import { sandboxUrl } from "../src/legacy/sandbox";
import type { ButterchurnPreset } from "../src/legacy/preset";
import { butterchurnSource } from "../src/legacy/vendor";
import { BUNDLED } from "../src/preset/bundled";
import type { PresetEntry } from "../src/preset/runtime";
import { validatePreset } from "../src/preset/format";
import { Stage } from "../src/preset/stage";
import { PRESET_PACK, REFERENCES, VENDORED } from "./references";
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
  readonly details?: () => Record<string, unknown>;
  readonly floatTargets: () => boolean;
  prepare?(): Promise<void>;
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
const ticksFor = (low: boolean) => (low ? Math.round(1 / (DT * LOW_POWER.fps)) : 1);
const NATIVE_TICKS = ticksFor(lowPower);
const CROSSFADE_SEC = 5;
const MILKDROP_READY_TIMEOUT_MS = 15_000;

function nativeCase(entry: PresetEntry, size: Size): Case {
  const state = stateFor(entry);
  const context = fixture(size.width / size.height);
  const gl = detachedContext(size);
  const renderer = new Renderer(gl, state.prepared.config, { maxPixelRatio: 1, lowPower });
  renderer.resize(size.width, size.height, 1);
  return {
    name: entry.preset.meta.name, engine: "physualizer", gl, ticksPerFrame: NATIVE_TICKS,
    dims: () => ({ canvas: renderer.stats.canvas, internal: renderer.stats.internal }),
    floatTargets: () => renderer.stats.floatTargets,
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
    floatTargets: () => false,
    step() { seeded(() => visualizer.render({ audioLevels: audio.levels(), elapsedTime: DT })); },
    dispose() { gl.getExtension("WEBGL_lose_context")?.loseContext(); },
  };
}

function bundled(name: string): PresetEntry {
  const entry = BUNDLED.entries.find((e) => e.preset.meta.name === name);
  if (!entry) throw new Error(`Missing bundled preset ${name}`);
  return entry;
}

function milkdropEntry(): PresetEntry {
  const reference = VENDORED[0];
  if (!reference) throw new Error("No vendored MilkDrop preset");
  const wrapped = wrapButterchurn(structuredClone(reference.preset), { name: reference.name });
  if (!wrapped.ok) throw new Error(`MilkDrop preset rejected: ${wrapped.problem}`);
  const validated = validatePreset(wrapped.preset);
  if (!validated.ok) throw new Error("MilkDrop preset failed validation");
  return { id: `bench:${reference.name}`, bundled: false, preset: validated.preset };
}

interface StageSpec {
  readonly name: string;
  readonly from: () => PresetEntry;
  readonly to?: () => PresetEntry;
  readonly lowPower: boolean;
  readonly safe: boolean;
  readonly milkdrop?: boolean;
  readonly css: Size;
  readonly dpr: number;
}

function stageCase(spec: StageSpec): Case {
  const context = fixture(spec.css.width / spec.css.height);
  const gl = detachedContext(spec.css);
  const ticks = ticksFor(spec.lowPower);
  const audio = new LegacyAudio();
  const samples = syntheticPcm();
  audio.push(samples, samples, 22_050);
  const workers: Worker[] = [];
  let delivered = 0;
  let steps = 0;
  let waiting: Promise<void> | null = null;
  const spawn = () => {
    const worker = new Worker(sandboxUrl());
    workers.push(worker);
    waiting = new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error("The MilkDrop worker did not start")), MILKDROP_READY_TIMEOUT_MS);
      worker.addEventListener("message", (event: MessageEvent) => {
        const type = (event.data as { type?: string } | null)?.type;
        if (type === "frame") delivered++;
        if (type !== "ready") return;
        clearTimeout(timeout);
        resolve();
      });
    });
    return worker;
  };
  const problems: string[] = [];
  const fallback = spec.from();
  const stage = new Stage(gl, {
    fallback,
    importedShaders: false,
    lowPower: spec.lowPower,
    crossfadeSec: CROSSFADE_SEC,
    legacy: legacyFactory(audio, { spawn }),
    onProblem: (entry, list) => problems.push(`${entry.preset.meta.name}: ${list.map((p) => `${p.where} ${p.message}`).join("; ")}`),
  });
  stage.setFlashLimit(spec.safe);
  stage.resize(spec.css.width, spec.css.height, spec.dpr);
  let restarts = 0;
  let measuredWithoutFade = 0;
  const settle = async () => {
    const pending = waiting;
    waiting = null;
    if (pending) await pending;
  };
  const activate = async (entry: PresetEntry, crossfade: boolean) => {
    if (!stage.activate(entry, undefined, crossfade)) throw new Error(problems.join("\n") || `Could not activate ${entry.preset.meta.name}`);
    await settle();
  };
  let started = false;
  return {
    name: spec.name, engine: "physualizer", gl, ticksPerFrame: ticks,
    dims: () => ({ canvas: stage.stats?.canvas ?? [0, 0], internal: stage.stats?.internal ?? [0, 0] }),
    floatTargets: () => stage.stats?.floatTargets ?? false,
    details: () => ({
      stage: { lowPower: spec.lowPower, safeMode: spec.safe, flashLimited: stage.flashLimited, css: [spec.css.width, spec.css.height], dpr: spec.dpr, crossfadeSec: spec.to ? CROSSFADE_SEC : null, restarts, framesOutsideCrossfade: measuredWithoutFade, problems },
      ...(spec.milkdrop ? { timing: "host-only: host thread and host GL context; MilkDrop renders in its worker", milkdropFramesDelivered: delivered, stageFrames: steps } : {}),
    }),
    async prepare() {
      if (!spec.to && !started) await activate(spec.from(), false);
      started = true;
      if (spec.to && !stage.transitioning) {
        restarts++;
        await activate(spec.from(), false);
        await activate(spec.to(), true);
      }
      if (problems.length) throw new Error(problems.join("\n"));
    },
    step(frame) {
      steps++;
      if (spec.to && !stage.transitioning) measuredWithoutFade++;
      stage.render({ ...contextAt(context, frame * ticks), frame, dtSec: DT * ticks });
    },
    dispose() {
      stage.contextLost();
      for (const worker of workers) worker.terminate();
      gl.getExtension("WEBGL_lose_context")?.loseContext();
    },
  };
}

function stageSpecs(size: Size): StageSpec[] {
  const fullHd = { width: 1920, height: 1080 };
  const specs: StageSpec[] = [];
  for (const low of [false, true]) {
    const suffix = low ? " [low_power]" : "";
    specs.push({ name: `Stage crossfade native→native${suffix}`, from: () => bundled("Plasma Drift"), to: () => bundled("Tube Guy"), lowPower: low, safe: false, css: size, dpr: 1 });
    specs.push({ name: `Stage crossfade native→MilkDrop, host only${suffix}`, from: () => bundled("Plasma Drift"), to: milkdropEntry, lowPower: low, safe: false, milkdrop: true, css: size, dpr: 1 });
  }
  specs.push({ name: "Stage Safe Mode (AreaFlashLimiter)", from: () => bundled("Pulse Grid"), lowPower: false, safe: true, css: size, dpr: 1 });
  specs.push({ name: "Stage without Safe Mode", from: () => bundled("Pulse Grid"), lowPower: false, safe: false, css: size, dpr: 1 });
  specs.push({ name: "Stage DPR 1.5 at 1080p", from: () => bundled("Tube Guy"), lowPower: false, safe: false, css: fullHd, dpr: 1.5 });
  specs.push({ name: "Stage Safe Mode at DPR 1.5 1080p", from: () => bundled("Pulse Grid"), lowPower: false, safe: true, css: fullHd, dpr: 1.5 });
  specs.push({ name: "Stage without Safe Mode at DPR 1.5 1080p", from: () => bundled("Pulse Grid"), lowPower: false, safe: false, css: fullHd, dpr: 1.5 });
  return specs;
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
      await item.prepare?.();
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
      name: item.name, engine: item.engine, ...item.dims(), ...item.details?.(), ticksPerFrame: item.ticksPerFrame,
      cpu: summarize(cpuSamples), cpuTotalMs, cpuMeanMs: cpuTotalMs / frames, gpu: summarize(gpuSamples),
      gpuTimerSupported: timer.supported, gpuMissingFrames: frames - gpuSamples.length,
      gpuRenderer: debug ? gl.getParameter(debug.UNMASKED_RENDERER_WEBGL) as string : gl.getParameter(gl.RENDERER) as string,
      floatTargets: item.floatTargets(),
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
    const only = new URLSearchParams(location.search).get("only");
    const specs = stageSpecs(size);
    const all = [
      ...specs.map((spec) => () => stageCase(spec)),
      ...BUNDLED.entries.map((entry) => () => nativeCase(entry, size)),
      ...REFERENCES.map(({ name, preset }) => () => legacyCase(library, name, preset, size)),
    ];
    const cases = only === "stage" ? all.slice(0, specs.length) : all;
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
