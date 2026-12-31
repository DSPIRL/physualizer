import { describe, expect, it } from "vitest";
import { applyView, IDENTITY_CAMERA, lerpCamera, sanitizeCamera, viewMatrix, worldUnitsPerPixel } from "./camera";

const view = (camera = IDENTITY_CAMERA, aspect = 1, allowShake = true, timeSec = 0) =>
  viewMatrix(camera, { aspect, timeSec, allowShake });

describe("camera", () => {
  it("maps world units to clip space with the aspect ratio", () => {
    const m = view(IDENTITY_CAMERA, 2);
    expect(applyView(m, 2, 1)).toEqual([1, 1]);
    expect(applyView(m, -2, -1)).toEqual([-1, -1]);
  });

  it("pans, zooms and rotates around the camera position", () => {
    const m = view({ x: 1, y: 0, zoom: 2, rotation: Math.PI / 2, shake: 0 });
    const [x, y] = applyView(m, 1, 0);
    expect(x).toBeCloseTo(0);
    expect(y).toBeCloseTo(0);
    const [ux, uy] = applyView(m, 1, 0.5);
    expect(ux).toBeCloseTo(1);
    expect(uy).toBeCloseTo(0);
  });

  it("shakes only when allowed", () => {
    const shaky = { ...IDENTITY_CAMERA, shake: 1 };
    expect([...view(shaky, 1, false, 0.37)]).toEqual([...view(IDENTITY_CAMERA, 1, false, 0.37)]);
    expect([...view(shaky, 1, true, 0.37)]).not.toEqual([...view(IDENTITY_CAMERA, 1, true, 0.37)]);
  });

  it("sanitizes non-finite and extreme values", () => {
    const camera = sanitizeCamera({ x: Number.NaN, y: 1e9, zoom: 0, rotation: Number.NaN, shake: Infinity });
    expect(camera).toEqual({ x: 0, y: 100, zoom: 0.05, rotation: 0, shake: 0 });
    expect([...view({ x: Number.NaN, y: 0, zoom: Number.NaN, rotation: 0, shake: 0 })].every(Number.isFinite)).toBe(true);
  });

  it("interpolates along the shortest rotation and geometrically in zoom", () => {
    const mid = lerpCamera({ ...IDENTITY_CAMERA, rotation: 3, zoom: 1 }, { ...IDENTITY_CAMERA, rotation: -3, zoom: 4 }, 0.5);
    expect(Math.abs(Math.abs(mid.rotation) - Math.PI)).toBeLessThan(0.01);
    expect(mid.zoom).toBeCloseTo(2);
  });

  it("reports the size of a pixel in world units", () => {
    expect(worldUnitsPerPixel({ ...IDENTITY_CAMERA, zoom: 2 }, 500)).toBeCloseTo(0.002);
  });
});
