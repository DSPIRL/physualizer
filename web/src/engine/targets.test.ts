import { describe, expect, it } from "vitest";
import { LOW_POWER } from "./limits";
import { canvasSize, cappedPixelRatio, chooseTargetFormat, lowPowerCanvasSize, SAFE_MAX_PIXELS } from "./targets";

const gl = (float: boolean) =>
  ({
    RGBA16F: 0x881a,
    HALF_FLOAT: 0x140b,
    RGBA8: 0x8058,
    UNSIGNED_BYTE: 0x1401,
    getExtension: (name: string) => (float && name === "EXT_color_buffer_float" ? {} : null),
  }) as unknown as WebGL2RenderingContext;

describe("render target format", () => {
  it("uses half float targets where available and 8-bit targets in low power", () => {
    expect(chooseTargetFormat(gl(true)).float).toBe(true);
    expect(chooseTargetFormat(gl(false)).float).toBe(false);
    expect(chooseTargetFormat(gl(true), true)).toEqual({ internalFormat: 0x8058, type: 0x1401, float: false });
  });
});

describe("low power canvas size", () => {
  it("renders at a fixed share of the CSS size at DPR 1", () => {
    expect(lowPowerCanvasSize(1000, 500)).toEqual([650, 325]);
    expect(LOW_POWER.canvasScale).toBe(0.65);
  });

  it("keeps the longest edge at or below the cap", () => {
    const [width, height] = lowPowerCanvasSize(3840, 2160);
    expect(Math.max(width, height)).toBeLessThanOrEqual(LOW_POWER.maxCanvasEdge);
    expect(width / height).toBeCloseTo(16 / 9, 2);
    expect(Math.max(...lowPowerCanvasSize(1080, 1920))).toBeLessThanOrEqual(LOW_POWER.maxCanvasEdge);
  });

  it("never drops below one pixel", () => {
    expect(lowPowerCanvasSize(0, 0)).toEqual([1, 1]);
  });

  it("leaves the default size policy unchanged", () => {
    expect(canvasSize(1000, 500, 2, 1.5)).toEqual([1500, 750]);
  });
});

describe("capped pixel ratio", () => {
  it("lowers the ratio only when the canvas would exceed the pixel limit", () => {
    expect(cappedPixelRatio(1280, 720, 1.5, SAFE_MAX_PIXELS)).toBeCloseTo(1.5);
    expect(cappedPixelRatio(1920, 1080, 2, SAFE_MAX_PIXELS)).toBeCloseTo(1);
    expect(cappedPixelRatio(3840, 2160, 1, SAFE_MAX_PIXELS)).toBeCloseTo(0.5);
    expect(cappedPixelRatio(800, 600, Number.NaN, SAFE_MAX_PIXELS)).toBe(1);
    const [w, h] = canvasSize(1600, 900, cappedPixelRatio(1600, 900, 2, SAFE_MAX_PIXELS), 2);
    expect(w * h).toBeLessThanOrEqual(SAFE_MAX_PIXELS);
  });
});
