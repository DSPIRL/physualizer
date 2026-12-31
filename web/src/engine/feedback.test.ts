import { describe, expect, it } from "vitest";
import { DEFAULT_FEEDBACK_PARAMS, feedbackGrid, frameFeedback, sanitizeOffsets } from "./feedback";
import { canvasSize, internalSize } from "./targets";

describe("feedback", () => {
  it("scales per-frame motion to the actual frame time", () => {
    const params = { ...DEFAULT_FEEDBACK_PARAMS, zoom: 1.02, rotation: 0.01, decay: 0.9, translateX: 0.001 };
    const at60 = frameFeedback(params, 1 / 60);
    const at120 = frameFeedback(params, 1 / 120);
    expect(at60.zoom).toBeCloseTo(1.02);
    expect(at120.zoom * at120.zoom).toBeCloseTo(at60.zoom);
    expect(at120.decay * at120.decay).toBeCloseTo(at60.decay);
    expect(at120.rotation * 2).toBeCloseTo(at60.rotation);
    expect(at120.translateX * 2).toBeCloseTo(at60.translateX);
  });

  it("clamps unsafe and non-finite parameters", () => {
    const frame = frameFeedback(
      { ...DEFAULT_FEEDBACK_PARAMS, zoom: 100, decay: Number.NaN, rotation: Infinity, warp: -5, stretchX: 0 },
      1 / 60,
    );
    expect(frame.zoom).toBe(2);
    expect(frame.decay).toBeCloseTo(DEFAULT_FEEDBACK_PARAMS.decay);
    expect(frame.rotation).toBe(0);
    expect(frame.warp).toBe(0);
    expect(frame.stretchX).toBe(0.5);
    expect(Object.values(frameFeedback(DEFAULT_FEEDBACK_PARAMS, Number.NaN)).every(Number.isFinite)).toBe(true);
  });

  it("builds a grid mesh covering the unit square", () => {
    const grid = feedbackGrid(4, 3);
    expect(grid.vertexCount).toBe(20);
    expect(grid.indices).toHaveLength(72);
    expect([...grid.positions.subarray(-2)]).toEqual([1, 1]);
    expect(Math.max(...grid.indices)).toBe(19);
  });

  it("sanitizes per-vertex offsets", () => {
    expect([...sanitizeOffsets(Float32Array.of(Number.NaN, 2, -0.1))]).toEqual([0, 0.5, expect.closeTo(-0.1, 5)]);
  });
});

describe("target sizes", () => {
  it("caps the pixel ratio and scales the internal resolution", () => {
    expect(canvasSize(1000, 500, 3, 1.5)).toEqual([1500, 750]);
    expect(canvasSize(1000, 500, Number.NaN, 1.5)).toEqual([1000, 500]);
    expect(internalSize(1500, 750, 0.5)).toEqual([750, 375]);
    expect(internalSize(10, 10, 0)).toEqual([1, 1]);
  });
});
