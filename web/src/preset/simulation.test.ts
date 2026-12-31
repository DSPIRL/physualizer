import { describe, expect, it } from "vitest";
import { silentFeatures, SPECTRUM_BINS, WAVEFORM_POINTS } from "../analysis/features";
import { LIMITS, LOW_POWER } from "../engine/limits";
import { SHAPE_FLOATS } from "../engine/shapes";
import { DEFAULT_PALETTE } from "./bindings";
import { BUNDLED } from "./bundled";
import { FORMAT_MINOR, type Preset, validatePreset } from "./format";
import { type FrameContext, preparePreset, PresetState } from "./runtime";

function context(t: number, overrides: Partial<FrameContext> = {}): FrameContext {
  return {
    timeSec: t,
    dtSec: 1 / 60,
    frame: Math.round(t * 60),
    aspect: 16 / 9,
    features: silentFeatures(),
    beatPulse: Math.exp(-((t * 2) % 1) * 6),
    downbeat: 0,
    beatSource: 1,
    beatCount: Math.floor(t * 2),
    tempoBpm: 120,
    streamState: "playing",
    palette: DEFAULT_PALETTE,
    trackDuration: 200,
    trackPosition: t,
    waveform: new Float32Array(WAVEFORM_POINTS * 2),
    spectrum: new Float32Array(SPECTRUM_BINS),
    beatSourceName: "ma",
    allowShake: true,
    ...overrides,
  };
}

function preset(elements: unknown[], code = ""): Preset {
  const result = validatePreset({ format: 1, format_minor: 1, meta: { name: "Sim", intensity: "chill" }, code, layers: { scene: { elements } } });
  if (!result.ok) throw new Error(JSON.stringify(result.errors));
  return result.preset;
}

function state(p: Preset, capabilities?: readonly string[]): PresetState {
  const prepared = preparePreset({ id: "user:sim", bundled: false, preset: p }, { importedShaders: false, seed: 3, ...(capabilities ? { capabilities } : {}) });
  if (!prepared.ok) throw new Error(JSON.stringify(prepared.problems));
  return new PresetState(prepared);
}

const tube = {
  type: "chain",
  id: "tube",
  points: 12,
  from: [0, -1],
  to: [0, 0.6],
  radius: [0.08, 0.05],
  stiffness: 1,
  bend: 0.4,
  branches: [
    { at: 0.8, points: 5, length: 0.3, angle: 0.3, bend: 0.1 },
    { at: 0.8, points: 5, length: 0.3, angle: 2.8, bend: 0.1 },
  ],
};

describe("chain elements", () => {
  it("validates totals across chains", () => {
    const tooMany = validatePreset({
      format: 1,
      meta: { name: "Big", intensity: "chill" },
      layers: { scene: { elements: [{ ...tube, count: 8, points: 64, branches: [{ at: 1, points: 32, length: 1, angle: 0 }, { at: 1, points: 32, length: 1, angle: 1 }, { at: 1, points: 32, length: 1, angle: 2 }, { at: 1, points: 32, length: 1, angle: 3 }, { at: 1, points: 32, length: 1, angle: 4 }, { at: 1, points: 32, length: 1, angle: 5 }, { at: 1, points: 32, length: 1, angle: 6 }, { at: 1, points: 32, length: 1, angle: 7 }] }] } },
    });
    expect(tooMany.ok).toBe(false);
    const missing = validatePreset({ format: 1, meta: { name: "Bad", intensity: "chill" }, layers: { scene: { elements: [{ type: "chain", id: "c", points: 4 }] } } });
    expect(missing.ok ? [] : missing.errors.map((e) => e.path)).toEqual(expect.arrayContaining(["layers.scene.elements[0].from", "layers.scene.elements[0].to"]));
  });

  it("hangs under gravity from its pinned base and draws one capsule per link", () => {
    const s = state(preset([{ ...tube, branches: [] }]));
    for (let f = 0; f < 240; f++) expect(s.frame(context(f / 60)).ok).toBe(true);
    const body = s.sim.world.bodies[0];
    expect(body).toBeDefined();
    if (!body) return;
    expect(body.x[0]).toBeCloseTo(0, 6);
    expect(body.y[0]).toBeCloseTo(-1, 6);
    expect(body.y[12] ?? 0).toBeLessThan(0.6);
    expect(s.shapes.count).toBe(12);
  });

  it("applies per-point forces from the each pass and keeps every value finite", () => {
    const code = "each tube {\n  tube.force = vec2(noise(vec2(time.t, tube.t * 4)) * 20, 30)\n  tube.radius = 0.06 - 0.03 * tube.t\n  tube.color = hsv(tube.t, 1, 1)\n}\n";
    const s = state(preset([{ ...tube, count: 3, spacing: [0.8, 0] }], code));
    for (let f = 0; f < 600; f++) expect(s.frame(context(f / 60)).ok).toBe(true);
    expect(s.sim.world.bodies).toHaveLength(3);
    for (const body of s.sim.world.bodies) {
      expect([...body.x, ...body.y].every(Number.isFinite)).toBe(true);
      expect(body.y[12] ?? 0).toBeGreaterThan(0.2);
    }
    expect(s.shapes.count).toBe(3 * 22);
    expect([...s.shapes.data.subarray(0, s.shapes.count * 16)].every(Number.isFinite)).toBe(true);
  });

  it("moves pinned points with the anchor output", () => {
    const s = state(preset([{ ...tube, branches: [] }], "frame {\n  tube.anchor = vec2(0.5, 0)\n}\n"));
    for (let f = 0; f < 10; f++) s.frame(context(f / 60));
    expect(s.sim.world.bodies[0]?.x[0]).toBeCloseTo(0.5, 6);
  });

  it("exposes each body's tip position and heading to other elements", () => {
    const code = "each face {\n  face.pos = vec2(tube.tip[face.index * 3], tube.tip[face.index * 3 + 1])\n  face.angle = tube.tip[face.index * 3 + 2]\n}\n";
    const s = state(preset([{ ...tube, count: 2, spacing: [1, 0], branches: [] }, { type: "shapes", id: "face", shape: "circle", count: 2 }], code));
    for (let f = 0; f < 30; f++) expect(s.frame(context(f / 60)).ok).toBe(true);
    const bodies = s.sim.world.bodies;
    const tip = s.shapes.data;
    for (let b = 0; b < 2; b++) {
      const at = (12 * 2 + b) * SHAPE_FLOATS + 1;
      expect(Math.abs((tip[at] ?? 0) - (bodies[b]?.x[12] ?? 0))).toBeLessThan(0.05);
      expect(Math.abs((tip[at + 1] ?? 0) - (bodies[b]?.y[12] ?? 0))).toBeLessThan(0.05);
    }
  });

  it("exposes the tip of each branch as a hand", () => {
    const code = "each mic {\n  mic.pos = vec2(tube.hands[mic.index * 3], tube.hands[mic.index * 3 + 1])\n}\n";
    const s = state(preset([tube, { type: "shapes", id: "mic", shape: "circle", count: 2 }], code));
    for (let f = 0; f < 30; f++) expect(s.frame(context(f / 60)).ok).toBe(true);
    const body = s.sim.world.bodies[0];
    const data = s.shapes.data;
    [17, 22].forEach((point, k) => {
      const at = (s.shapes.count - 2 + k) * SHAPE_FLOATS + 1;
      expect(Math.abs((data[at] ?? 0) - (body?.x[point] ?? 0))).toBeLessThan(0.05);
      expect(Math.abs((data[at + 1] ?? 0) - (body?.y[point] ?? 0))).toBeLessThan(0.05);
    });
  });

  it("heads a one-point branch's hand away from where it attaches", () => {
    const stub = { ...tube, branches: [{ at: 0.8, points: 1, length: 0.3, angle: 1.2, bend: 0.1 }] };
    const code = "each mic {\n  mic.angle = tube.hands[2]\n}\n";
    const s = state(preset([{ ...stub, pin: "start" }, { type: "shapes", id: "mic", shape: "circle", count: 1 }], code));
    expect(s.frame(context(0)).ok).toBe(true);
    const body = s.sim.world.bodies[0];
    const hand = 13;
    const base = body?.parent[hand] ?? -1;
    expect(base).toBeGreaterThanOrEqual(0);
    const expected = Math.atan2((body?.y[hand] ?? 0) - (body?.y[base] ?? 0), (body?.x[hand] ?? 0) - (body?.x[base] ?? 0));
    expect(Math.abs(expected)).toBeGreaterThan(0.01);
    const angle = s.shapes.data[(s.shapes.count - 1) * SHAPE_FLOATS + 8] ?? 0;
    expect(angle).toBeCloseTo(expected, 1);
  });

  it("softens links and bends with stiffness outputs so the tube can buckle", () => {
    const stiff = state(preset([{ ...tube, branches: [], pin: "start" }], "each tube {\n  tube.force = vec2(0, 60)\n}\n"));
    const soft = state(preset([{ ...tube, branches: [], pin: "start" }], "each tube {\n  tube.force = vec2(0, 60)\n  tube.bend_stiffness = 0\n}\n"));
    for (let f = 0; f < 120; f++) {
      stiff.frame(context(f / 60));
      soft.frame(context(f / 60));
    }
    const top = (s: PresetState) => s.sim.world.bodies[0]?.y[12] ?? 0;
    expect(top(stiff)).toBeGreaterThan(0.4);
    expect(Number.isFinite(top(soft))).toBe(true);
  });
});

describe("chain pressure", () => {
  const blower = { lift: 2.5, stiffness: 0.1, kink: 0.6, surge: 2.5, hold: 0.5, thrust: 6, fold: 1.4 };

  it("validates the pressure model", () => {
    const check = (pressure: unknown) =>
      validatePreset({ format: 1, format_minor: FORMAT_MINOR, meta: { name: "P", intensity: "chill" }, layers: { scene: { elements: [{ ...tube, pressure }] } } });
    expect(check(blower).ok).toBe(true);
    expect(check({}).ok).toBe(true);
    const bad = check({ lift: 99, kink: 0, fold: 4, hold: -1, gust: 1 });
    expect(bad.ok ? [] : bad.errors.map((e) => e.path)).toEqual(
      expect.arrayContaining(["layers.scene.elements[0].pressure.lift", "layers.scene.elements[0].pressure.kink", "layers.scene.elements[0].pressure.fold", "layers.scene.elements[0].pressure.hold", "layers.scene.elements[0].pressure.gust"]),
    );
    expect(check(3).ok).toBe(false);
  });

  it("offers air and flow only to chains with a pressure model", () => {
    const code = "each tube {\n  tube.air = 1\n}\n";
    const prepared = preparePreset({ id: "user:p", bundled: false, preset: preset([{ ...tube, branches: [] }], code) }, { importedShaders: false, seed: 3 });
    expect(prepared.ok).toBe(false);
  });

  it("feeds each body's blower from the air output at its base and reads the flow back per point", () => {
    const code = "each tube {\n  tube.air = if(tube.body < 0.5, 0, 1.2)\n  tube.radius = 0.01 + 0.1 * tube.flow\n}\n";
    const s = state(preset([{ ...tube, to: [0.2, 0.6], count: 2, spacing: [1, 0], bend: 0.01, branches: [], pressure: blower }], code));
    for (let f = 0; f < 240; f++) expect(s.frame(context(f / 60)).ok).toBe(true);
    const [still, blown] = s.sim.world.bodies;
    expect(still?.air).toBe(0);
    expect(blown?.air).toBeCloseTo(1.2, 6);
    expect(Math.max(...(still?.pressure ?? []))).toBe(0);
    expect(blown?.pressure[1] ?? 0).toBeGreaterThan(1);
    const radius = (k: number) => s.shapes.data[k * SHAPE_FLOATS + 5] ?? 0;
    expect(radius(0)).toBeCloseTo(0.01, 3);
    expect(radius(12)).toBeGreaterThan(0.1);
    expect((blown?.y[12] ?? 0) - (still?.y[12] ?? 0)).toBeGreaterThan(0.5);
  });

  it("draws a branch's root link at the branch's own radius", () => {
    const arms = tube.branches.map((b) => ({ ...b, radius: [0.02, 0.01] }));
    const s = state(preset([{ ...tube, branches: arms }]));
    expect(s.frame(context(0)).ok).toBe(true);
    const radius = (k: number) => s.shapes.data[k * SHAPE_FLOATS + 5] ?? 0;
    expect(radius(11)).toBeGreaterThan(0.05);
    expect(radius(12)).toBeCloseTo(0.018, 4);
    expect(radius(17)).toBeCloseTo(0.018, 4);
  });

  it("does not simulate a chain hidden by its static alpha", () => {
    const s = state(preset([{ ...tube, alpha: 0 }], ""));
    for (let f = 0; f < 5; f++) expect(s.frame(context(f / 60)).ok).toBe(true);
    expect(s.sim.world.bodies.map((b) => b.asleep)).toEqual([true]);
  });

  it("does not simulate Tube Guy dancers hidden by the troupe size", () => {
    const entry = BUNDLED.entries.find((e) => e.preset.meta.name === "Tube Guy");
    if (!entry) throw new Error("missing Tube Guy");
    const prepared = preparePreset(entry, { importedShaders: false, seed: 3, params: { troupe: 1 } });
    if (!prepared.ok) throw new Error(JSON.stringify(prepared.problems));
    const s = new PresetState(prepared);
    for (let f = 0; f < 120; f++) expect(s.frame(context(f / 60)).ok).toBe(true);
    expect(s.sim.world.bodies.map((b) => b.asleep)).toEqual([true, false, true]);
  });

  it.each([false, true])("runs the bundled Tube Guy with a full troupe and every value finite (low power %s)", (lowPower) => {
    const entry = BUNDLED.entries.find((e) => e.preset.meta.name === "Tube Guy");
    expect(entry?.preset.layers.scene?.elements.some((e) => e.type === "chain" && e.pressure)).toBe(true);
    if (!entry) return;
    const prepared = preparePreset(entry, { importedShaders: false, seed: 3, params: { troupe: 3, flail: 2 } });
    if (!prepared.ok) throw new Error(JSON.stringify(prepared.problems));
    const s = new PresetState(prepared, { lowPower });
    expect(s.sim.world.loop.stepSec).toBe(lowPower ? LOW_POWER.simStepSec : LIMITS.fixedStepSec);
    expect(s.sim.world.loop.maxSteps).toBe(lowPower ? LOW_POWER.simMaxSteps : LIMITS.maxCatchUpSteps);
    for (let f = 0; f < 1200; f++) {
      const t = f / 60;
      const features = silentFeatures();
      const kick = Math.exp(-((t * 2) % 1) * 8);
      const levels = features.levels as Record<string, { value: number; fast: number; slow: number }>;
      for (const name of ["rms", "bass", "mid", "treb"]) levels[name] = { value: 0.6 + kick, fast: 0.6 + kick, slow: 1 };
      levels.flux = { value: 2 * kick, fast: 2 * kick, slow: 0.8 };
      expect(s.frame(context(t, { features, downbeat: Math.floor(t * 2) % 4 === 0 ? kick : 0 })).ok).toBe(true);
    }
    expect(s.sim.world.bodies).toHaveLength(3);
    expect(s.sim.world.resets).toBe(0);
    for (const body of s.sim.world.bodies) {
      expect([...body.x, ...body.y, ...body.pressure].every(Number.isFinite)).toBe(true);
      expect(Math.max(...body.x.map(Math.abs), ...body.y.map(Math.abs))).toBeLessThan(3);
    }
  });
});

describe("particle elements", () => {
  const sparks = {
    type: "particles",
    id: "sparks",
    capacity: 256,
    emitters: [{ position: [0, -0.5], rate: 240, lifetime: [0.5, 1], speed: [0.2, 0.6], direction: 1.57, cone: 1, size_start: 0.02, size_end: 0 }],
  };

  it("spawns, runs per-particle expressions and draws", () => {
    const code = "frame {\n  sparks.origin = vec2(0.2, 0)\n}\neach sparks {\n  sparks.color = hsv(sparks.t, 1, 1)\n  sparks.accel = vec2(0, -1)\n}\n";
    const s = state(preset([sparks], code));
    for (let f = 0; f < 60; f++) expect(s.frame(context(f / 60)).ok).toBe(true);
    expect(s.sim.particleCount).toBeGreaterThan(50);
    expect(s.sim.particleCount).toBeLessThanOrEqual(256);
    expect(s.shapes.count).toBe(s.sim.particleCount);
    expect([...s.shapes.data.subarray(0, s.shapes.count * 16)].every(Number.isFinite)).toBe(true);
  });

  it("bursts on demand", () => {
    const s = state(preset([{ ...sparks, emitters: [{ ...sparks.emitters[0], rate: 0 }] }], "frame {\n  sparks.burst = if(time.frame == 1, 40, 0)\n}\n"));
    s.frame(context(0, { frame: 0 }));
    expect(s.sim.particleCount).toBe(0);
    s.frame(context(1 / 60, { frame: 1 }));
    s.frame(context(2 / 60, { frame: 2 }));
    expect(s.sim.particleCount).toBe(40);
  });

  it("refuses to start when particles are turned off", () => {
    const prepared = preparePreset({ id: "user:p", bundled: false, preset: preset([sparks]) }, { importedShaders: false, capabilities: ["scene", "expressions"] });
    expect(prepared.ok).toBe(false);
    expect(prepared.ok ? "" : prepared.problems[0]?.message).toContain("particles");
  });
});

describe("text elements", () => {
  it("labels the track title and literal text, skipping empty metadata", () => {
    const s = state(
      preset([
        { type: "text", id: "title", source: "title", y: 0.8, size: 0.1, align: "center" },
        { type: "text", id: "album", source: "album" },
        { type: "text", id: "hello", source: "literal", text: "Hello", color: [1, 0, 0] },
      ]),
    );
    const outcome = s.frame(context(0, { track: { title: "Song", artist: "Band", album: "" } }));
    expect(outcome.ok).toBe(true);
    const labels = outcome.ok ? (outcome.input.labels ?? []) : [];
    expect(labels.map((l) => l.text)).toEqual(["Song", "Hello"]);
    expect(labels[0]).toMatchObject({ y: 0.8, size: 0.1, align: "center" });
    expect(labels[1]?.color).toEqual([1, 0, 0, 1]);
  });

  it("requires text for literal labels and caps the label count", () => {
    const bad = validatePreset({ format: 1, meta: { name: "T", intensity: "chill" }, layers: { scene: { elements: [{ type: "text", id: "t", source: "literal" }] } } });
    expect(bad.ok).toBe(false);
    const many = Array.from({ length: LIMITS.maxTextLabels + 1 }, (_, i) => ({ type: "text", id: `t${i}`, source: "title" }));
    const capped = validatePreset({ format: 1, meta: { name: "T", intensity: "chill" }, layers: { scene: { elements: many } } });
    expect(capped.ok).toBe(false);
  });
});
