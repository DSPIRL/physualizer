import { describe, expect, it } from "vitest";
import { SCENE_FRAGMENT, SCENE_VERTEX } from "./shaders";
import { drawSpectrumBars, drawWave, spectrumLevels, waveformPoints } from "./lines";
import { ARTWORK_KIND_OFFSET, SHAPE_FLOATS, ShapeBatch, ShapeKind } from "./shapes";

const white = { color: [1, 1, 1, 1] } as const;

describe("ShapeBatch", () => {
  it("packs shapes into instance data", () => {
    const batch = new ShapeBatch(8);
    batch.circle(0.5, -0.25, 0.1, { color: [1, 0.5, 0, 0.8], glow: 0.2, additive: true });
    batch.box(0, 0, 0.3, 0.2, 1, 0.05, white);
    expect(batch.count).toBe(2);
    expect([...batch.data.subarray(0, SHAPE_FLOATS)].map((v) => Number(v.toFixed(3)))).toEqual([
      ShapeKind.circle, 0.5, -0.25, 0, 0, 0.1, 0, 0, 0, 0, 0.2, 1, 1, 0.5, 0, 0.8,
    ]);
    expect(batch.data[SHAPE_FLOATS]).toBe(ShapeKind.box);
  });

  it("marks circles and boxes filled with the artwork, and spins circles", () => {
    const batch = new ShapeBatch(4);
    batch.circle(0, 0, 0.2, { ...white, artwork: true }, 1.5);
    batch.box(0, 0, 0.1, 0.1, 0, 0, { ...white, artwork: true });
    batch.capsule(0, 0, 1, 1, 0.1, { ...white, artwork: true });
    expect(batch.data[0]).toBe(ShapeKind.circle + ARTWORK_KIND_OFFSET);
    expect(batch.data[8]).toBe(1.5);
    expect(batch.data[SHAPE_FLOATS]).toBe(ShapeKind.box + ARTWORK_KIND_OFFSET);
    expect(batch.data[SHAPE_FLOATS * 2]).toBe(ShapeKind.capsule);
  });

  it("drops shapes beyond capacity and counts them", () => {
    const batch = new ShapeBatch(2);
    for (let i = 0; i < 5; i++) batch.circle(0, 0, 0.1, white);
    expect(batch.count).toBe(2);
    expect(batch.dropped).toBe(3);
    batch.clear();
    expect(batch.count).toBe(0);
  });

  it("clamps non-finite and extreme values", () => {
    const batch = new ShapeBatch(1);
    batch.capsule(Number.NaN, 1e9, Infinity, -1e9, -5, { color: [2, -1, Number.NaN, 1], glow: 50 });
    expect([...batch.data].every(Number.isFinite)).toBe(true);
    expect(batch.data[2]).toBe(1_000);
    expect(batch.data[5]).toBe(0);
    expect(batch.data[10]).toBe(2);
    expect([...batch.data.subarray(12, 15)]).toEqual([1, 0, 0]);
  });

  it("skips invisible shapes", () => {
    const batch = new ShapeBatch(4);
    expect(batch.circle(0, 0, 1, { color: [1, 1, 1, 0] })).toBe(false);
    expect(batch.count).toBe(0);
  });

  it("builds open and closed polylines from capsules", () => {
    const batch = new ShapeBatch(16);
    expect(batch.polyline([0, 0, 1, 0, 1, 1], 0.01, white)).toBe(2);
    expect(batch.polyline([0, 0, 1, 0, 1, 1], 0.01, white, true)).toBe(3);
    expect(batch.polyline([0, 0], 0.01, white)).toBe(0);
  });
});

describe("waveform and spectrum lines", () => {
  const waveform = new Float32Array(1024);
  for (let i = 0; i < 512; i++) {
    waveform[i] = Math.sin((i / 511) * Math.PI);
    waveform[512 + i] = -0.5;
  }

  it("lays a waveform along a line", () => {
    const points = waveformPoints(waveform, { mode: "line", x0: -1, x1: 1, y: 0, amplitude: 0.5, radius: 0.01, style: white, points: 3 });
    expect([...points].map((v) => Number(v.toFixed(3)))).toEqual([-1, 0, 0, 0.5, 1, 0]);
  });

  it("wraps a channel around a ring", () => {
    const points = waveformPoints(waveform, {
      mode: "ring", x: 0, y: 0, ringRadius: 1, amplitude: 1, radius: 0.01, style: white, channel: 1, points: 4,
    });
    expect(Math.hypot(points[0] ?? 0, points[1] ?? 0)).toBeCloseTo(0.5);
    expect(Math.hypot(points[2] ?? 0, points[3] ?? 0)).toBeCloseTo(0.5);
  });

  it("draws a closed ring and an open line", () => {
    const batch = new ShapeBatch(512);
    expect(drawWave(batch, waveform, { mode: "ring", x: 0, y: 0, ringRadius: 0.5, amplitude: 0.1, radius: 0.01, style: white, points: 64 })).toBe(64);
    expect(drawWave(batch, waveform, { mode: "line", x0: -1, x1: 1, y: 0, amplitude: 0.1, radius: 0.01, style: white, points: 64 })).toBe(63);
  });

  it("rounds fractional point counts down", () => {
    const shape = { mode: "line", x0: -1, x1: 1, y: 0, amplitude: 0.5, radius: 0.01, style: white, points: 3.7 } as const;
    expect([...waveformPoints(waveform, shape)].map((v) => Number(v.toFixed(3)))).toEqual([-1, 0, 0, 0.5, 1, 0]);
    expect(drawWave(new ShapeBatch(64), waveform, { ...shape, points: 64.9 })).toBe(63);
  });

  it("reduces the spectrum to bar peaks", () => {
    const spectrum = new Float32Array(256);
    spectrum[10] = 0.8;
    spectrum[250] = 2;
    const levels = spectrumLevels(spectrum, 4);
    expect([...levels].map((v) => Number(v.toFixed(2)))).toEqual([0.8, 0, 0, 1]);
  });

  it("draws one box per bar standing on the baseline", () => {
    const batch = new ShapeBatch(64);
    const spectrum = new Float32Array(256).fill(0.5);
    const added = drawSpectrumBars(batch, spectrum, { bars: 8, x0: -1, x1: 1, y: -1, height: 1, style: () => white });
    expect(added).toBe(8);
    expect(batch.data[2]).toBeCloseTo(-0.75);
    expect(batch.data[7]).toBeCloseTo(0.25);
  });
});

describe("scene shaders", () => {
  it("rotates shapes with a per-shape rotation from the vertex shader", () => {
    expect(SCENE_FRAGMENT).not.toMatch(/\b(sin|cos)\(/);
    const outs = [...SCENE_VERTEX.matchAll(/^(flat )?out (\w+) (\w+);/gm)].map((m) => `${m[1] ?? ""}${m[2]} ${m[3]}`);
    const ins = [...SCENE_FRAGMENT.matchAll(/^(flat )?in (\w+) (\w+);/gm)].map((m) => `${m[1] ?? ""}${m[2]} ${m[3]}`);
    expect(ins).toEqual(outs);
    expect(outs).toContain("flat vec2 v_rotation");
    expect(SCENE_VERTEX.match(/\b(sin|cos)\(/g)).toHaveLength(2);
  });
});
