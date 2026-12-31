import { describe, expect, it } from "vitest";
import { BAND_COUNT, silentFeatures, SPECTRUM_BINS, WAVEFORM_POINTS } from "../analysis/features";
import { build } from "../expr/testing";
import { DEFAULT_PALETTE, qualified, readOutputs, writeInputs } from "./bindings";
import { BUNDLED } from "./bundled";
import { type Preset, parsePresetText, presetCapabilities, validatePreset } from "./format";
import { migrate } from "./migrate";
import { type FrameContext, preparePreset, PresetState } from "./runtime";

const minimal = { format: 1, meta: { name: "Test", intensity: "chill" }, layers: {} };

function context(t: number, overrides: Partial<FrameContext> = {}): FrameContext {
  const features = silentFeatures();
  return {
    timeSec: t,
    dtSec: 1 / 60,
    frame: Math.round(t * 60),
    aspect: 16 / 9,
    features,
    beatPulse: Math.exp(-((t * 2) % 1) * 6),
    downbeat: (t * 2) % 4 < 0.05 ? 1 : 0,
    beatSource: 1,
    beatCount: Math.floor(t * 2),
    tempoBpm: 120,
    streamState: "playing",
    palette: DEFAULT_PALETTE,
    trackDuration: 200,
    trackPosition: t,
    waveform: new Float32Array(WAVEFORM_POINTS * 2).map((_, i) => Math.sin(i / 9) * 0.4),
    spectrum: new Float32Array(SPECTRUM_BINS).fill(0.5),
    beatSourceName: "ma",
    allowShake: true,
    ...overrides,
  };
}

describe("preset format", () => {
  it("accepts a minimal preset", () => {
    expect(validatePreset(minimal).ok).toBe(true);
  });

  it("reports precise paths for mistakes", () => {
    const result = validatePreset({
      format: 1,
      meta: { name: "", intensity: "loud" },
      params: { "1bad": { type: "number", default: 5, min: 0, max: 1 } },
      layers: { scene: { elements: [{ type: "wave", id: "audio" }, { type: "blob", id: "x" }] }, extra: {} },
      surprise: true,
    });
    expect(result.ok).toBe(false);
    const paths = result.ok ? [] : result.errors.map((e) => e.path);
    expect(paths).toEqual(
      expect.arrayContaining([
        "preset.surprise",
        "meta.name",
        "meta.intensity",
        "params.1bad",
        "params.1bad.default",
        "layers.extra",
        "layers.scene.elements[0].id",
        "layers.scene.elements[1].type",
      ]),
    );
  });

  it("rejects newer formats and unknown capabilities with clear messages", () => {
    const newer = validatePreset({ ...minimal, format: 2 });
    expect(newer.ok ? "" : newer.errors[0]?.message).toMatch(/newer than this Physualizer supports/);
    const unknown = validatePreset({ ...minimal, requires: ["holograms"] });
    expect(unknown.ok ? "" : unknown.errors[0]?.message).toMatch(/holograms/);
  });

  it("needs the spectrogram capability for the history helpers and its uniforms", () => {
    const needs = (shader: string) => {
      const result = validatePreset({ ...minimal, layers: { background: { shader } } });
      if (!result.ok) throw new Error(JSON.stringify(result.errors));
      return presetCapabilities(result.preset).includes("spectrogram");
    };
    expect(needs("vec4 background(vec2 uv) { return vec4(spectrogram(uv.x, uv.y)); }")).toBe(true);
    expect(needs("vec4 background(vec2 uv) { return texture(u_spectrogram, uv); }")).toBe(true);
    expect(needs("vec4 background(vec2 uv) { return vec4(spectrum(uv.x)); }")).toBe(false);
  });

  it("limits the total shape count and the file size", () => {
    const heavy = validatePreset({
      ...minimal,
      layers: { scene: { elements: [{ type: "shapes", id: "a", shape: "circle", count: 4000 }, { type: "spectrum", id: "b", bars: 200 }] } },
    });
    expect(heavy.ok).toBe(false);
    expect(parsePresetText(`{"x":"${"a".repeat(300_000)}"}`).ok).toBe(false);
    expect(parsePresetText("{not json").ok).toBe(false);
  });
});

describe("migrations", () => {
  it("passes current presets through untouched", () => {
    expect(migrate(minimal)).toEqual({ ok: true, value: minimal, migratedFrom: null });
  });

  it("runs each step in order and keeps the original", () => {
    const original = { format: 0, title: "Old" };
    const registry = new Map([[0, (p: Record<string, unknown>) => ({ meta: { name: p.title, intensity: "chill" }, layers: {} })]]);
    const result = migrate(original, registry, 1);
    expect(result).toEqual({ ok: true, value: { format: 1, meta: { name: "Old", intensity: "chill" }, layers: {} }, migratedFrom: 0 });
    expect(original).toEqual({ format: 0, title: "Old" });
    expect(migrate({ format: 0 }, new Map(), 1).ok).toBe(false);
  });
});

describe("preset runtime", () => {
  it("rejects user presets with shaders unless imported shaders are on", () => {
    const preset = validatePreset({ ...minimal, layers: { background: { shader: "void main() { fragColor = vec4(1.0); }" } } });
    if (!preset.ok) throw new Error("invalid");
    const entry = { id: "user:1", bundled: false, preset: preset.preset };
    expect(preparePreset(entry, { importedShaders: false }).ok).toBe(false);
    expect(preparePreset(entry, { importedShaders: true }).ok).toBe(true);
  });

  it("reports expression errors with line and column", () => {
    const preset = { ...minimal, code: "frame {\n  camera.zoom = nope\n}" } as unknown as Preset;
    const prepared = preparePreset({ id: "user:2", bundled: false, preset }, { importedShaders: false });
    expect(prepared.ok).toBe(false);
    if (!prepared.ok) expect(prepared.problems[0]?.where).toBe("code 2:17");
  });

  it("binds params, outputs and per-element passes", () => {
    const preset = validatePreset({
      ...minimal,
      params: { size: { type: "number", default: 0.2, min: 0, max: 1 }, tint: { type: "colour", default: [1, 0, 0] } },
      code: "frame { camera.zoom = 2\n dots.active = 3 }\neach dots { dots.pos = vec2(dots.index, 0)\n dots.radius = params.size\n dots.color = params.tint }",
      layers: { scene: { elements: [{ type: "shapes", id: "dots", shape: "circle", count: 5 }] } },
    });
    if (!preset.ok) throw new Error(JSON.stringify(preset.errors));
    const prepared = preparePreset({ id: "user:3", bundled: false, preset: preset.preset }, { importedShaders: false, params: { size: 0.5 } });
    if (!prepared.ok) throw new Error(JSON.stringify(prepared.problems));
    const state = new PresetState(prepared);
    const outcome = state.frame(context(0));
    if (!outcome.ok) throw new Error(outcome.problem.message);
    expect(outcome.input.camera.zoom).toBe(2);
    expect(state.shapes.count).toBe(3);
    expect(state.shapes.data[1 + 16 * 2]).toBe(2);
    expect(state.shapes.data[5]).toBeCloseTo(0.5);
    expect([...state.shapes.data.subarray(12, 15)]).toEqual([1, 0, 0]);
    expect(outcome.input.params?.get("size")).toBe(0.5);
  });

  it("fills circles and boxes with the artwork and tells the code whether there is any", () => {
    const shapes = (fill: unknown, shape = "circle") =>
      validatePreset({ ...minimal, layers: { scene: { elements: [{ type: "shapes", id: "art", shape, count: 1, fill }] } } });
    expect(shapes("artwork").ok).toBe(true);
    expect(shapes("artwork", "box").ok).toBe(true);
    expect(shapes("artwork", "capsule").ok).toBe(false);
    expect(shapes("picture").ok).toBe(false);
    const preset = validatePreset({
      ...minimal,
      code: "each art {\n  art.radius = 0.1 + artwork.ready\n  art.angle = 2\n}",
      layers: { scene: { elements: [{ type: "shapes", id: "art", shape: "circle", count: 1, fill: "artwork" }] } },
    });
    if (!preset.ok) throw new Error(JSON.stringify(preset.errors));
    const prepared = preparePreset({ id: "user:4", bundled: false, preset: preset.preset }, { importedShaders: false });
    if (!prepared.ok) throw new Error(JSON.stringify(prepared.problems));
    const state = new PresetState(prepared);
    expect(state.frame(context(0)).ok).toBe(true);
    expect(state.shapes.data[0]).toBe(4);
    expect(state.shapes.data[5]).toBeCloseTo(0.1);
    expect(state.shapes.data[8]).toBe(2);
    expect(state.frame({ ...context(0), artworkReady: 1 }).ok).toBe(true);
    expect(state.shapes.data[5]).toBeCloseTo(1.1);
  });

  it("reports a budget overrun instead of rendering", () => {
    const preset = validatePreset({
      ...minimal,
      code: "each dots { dots.radius = noise(vec3(dots.index, 1, 2)) }",
      layers: { scene: { elements: [{ type: "shapes", id: "dots", shape: "circle", count: 500 }] } },
    });
    if (!preset.ok) throw new Error("invalid");
    const prepared = preparePreset(
      { id: "user:4", bundled: false, preset: preset.preset },
      { importedShaders: false, budget: { each: 1_000 } },
    );
    if (!prepared.ok) throw new Error("prepare");
    const outcome = new PresetState(prepared).frame(context(0));
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) expect(outcome.problem.message).toMatch(/too much work/);
  });
});

describe("bundled presets", () => {
  it("all validate", () => {
    expect(BUNDLED.problems).toEqual([]);
    expect(BUNDLED.entries.length).toBeGreaterThanOrEqual(6);
  });

  for (const entry of BUNDLED.entries) {
    it(`${entry.id} compiles and runs ten seconds with finite output`, () => {
      const prepared = preparePreset(entry, { importedShaders: false, seed: 1 });
      if (!prepared.ok) throw new Error(JSON.stringify(prepared.problems));
      const state = new PresetState(prepared);
      const features = silentFeatures();
      features.bands.fast.fill(1.5);
      for (let f = 0; f < 600; f++) {
        const outcome = state.frame(context(f / 60, { features }));
        if (!outcome.ok) throw new Error(outcome.problem.message);
        if (f === 599) {
          const { camera, feedback } = outcome.input;
          expect(Object.values(camera).every(Number.isFinite)).toBe(true);
          expect(Object.values(feedback).every((v) => typeof v === "boolean" || Number.isFinite(v))).toBe(true);
          expect([...state.shapes.data.subarray(0, state.shapes.count * 16)].every(Number.isFinite)).toBe(true);
          expect(state.shapes.dropped).toBe(0);
        }
      }
      expect(BAND_COUNT).toBe(8);
    });
  }
});

describe("input and output bindings", () => {
  it("binds inputs per program and picks up params when they first appear", () => {
    const program = build("frame { camera.zoom = 1 + params.gain + time.t }", {
      inputs: { "time.t": "float", "params.gain": "float" },
      outputs: { "camera.zoom": { type: "float", default: 1 } },
    });
    const other = build("frame { camera.zoom = 2 + time.t }", { inputs: { "time.t": "float" }, outputs: { "camera.zoom": { type: "float", default: 1 } } });
    const frame = { ...context(0.5), features: silentFeatures() };
    writeInputs(program, frame, new Map());
    writeInputs(other, frame, new Map([["gain", 9]]));
    program.runFrame();
    other.runFrame();
    expect(program.output("camera.zoom")).toBe(1.5);
    expect(other.output("camera.zoom")).toBe(2.5);
    writeInputs(program, frame, new Map([["gain", 2]]));
    program.runFrame();
    expect(program.output("camera.zoom")).toBe(3.5);
    const declared = {};
    expect(readOutputs(program, declared)).toBe(readOutputs(program, declared));
    expect(readOutputs(program, declared).float("camera.zoom", 0)).toBe(3.5);
    const flies = { id: "flies" };
    expect(qualified(flies, "pos")).toBe("flies.pos");
    expect(qualified(flies, "pos")).toBe(qualified(flies, "pos"));
    expect(qualified({ id: "bees" }, "pos")).toBe("bees.pos");
  });
});
