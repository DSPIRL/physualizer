import { describe, expect, it } from "vitest";
import { countFlashes, flashGain, maxLuminanceStep, MAX_FLASHES_PER_SEC, relativeLuminance } from "./flash";

const limit = (series: readonly number[], dtSec: number): number[] => {
  const out: number[] = [];
  let previous = series[0] ?? 0;
  for (const value of series) {
    const k = flashGain(value, previous, maxLuminanceStep(dtSec));
    previous = previous + (value - previous) * k;
    out.push(previous);
  }
  return out;
};

const strobe = (hz: number, seconds: number, fps: number, low = 0, high = 1): number[] =>
  Array.from({ length: Math.round(seconds * fps) }, (_, i) => (Math.floor((i / fps) * hz * 2) % 2 === 0 ? low : high));

describe("relativeLuminance", () => {
  it("follows the sRGB definition", () => {
    expect(relativeLuminance(0, 0, 0)).toBe(0);
    expect(relativeLuminance(1, 1, 1)).toBeCloseTo(1);
    expect(relativeLuminance(0.5, 0.5, 0.5)).toBeCloseTo(0.214, 3);
  });
});

describe("countFlashes", () => {
  it("counts opposing pairs of large changes", () => {
    expect(countFlashes([0, 1, 0, 1, 0])).toBe(2);
    expect(countFlashes([0, 0.05, 0, 0.05, 0])).toBe(0);
    expect(countFlashes([0, 0.2, 0.4, 0.6, 0.4, 0.2])).toBe(1);
  });

  it("counts a 10 Hz strobe as ten flashes a second", () => {
    expect(countFlashes(strobe(10, 1, 60))).toBeGreaterThanOrEqual(9);
  });
});

describe("flash limiting", () => {
  it("keeps a full-screen 10 Hz strobe within three flashes in every second", () => {
    for (const fps of [30, 60, 144]) {
      const limited = limit(strobe(10, 5, fps), 1 / fps);
      for (let second = 0; second < 5; second++) {
        const window = limited.slice(second * fps, (second + 1) * fps + 1);
        expect(countFlashes(window)).toBeLessThanOrEqual(MAX_FLASHES_PER_SEC);
      }
    }
  });

  it("keeps a sliding one-second window within the limit for a 3.5 Hz strobe", () => {
    const fps = 60;
    const limited = limit(strobe(3.5, 6, fps, 0.05, 0.9), 1 / fps);
    for (let start = 0; start + fps < limited.length; start += 5) {
      expect(countFlashes(limited.slice(start, start + fps + 1))).toBeLessThanOrEqual(MAX_FLASHES_PER_SEC);
    }
  });

  it("leaves small and slow changes untouched", () => {
    expect(flashGain(0.305, 0.3, maxLuminanceStep(1 / 60))).toBe(1);
    const ramp = Array.from({ length: 120 }, (_, i) => i / 400);
    expect(limit(ramp, 1 / 60)).toEqual(ramp);
  });

  it("guards against bad time steps", () => {
    expect(maxLuminanceStep(Number.NaN)).toBe(0);
    expect(maxLuminanceStep(5)).toBe(maxLuminanceStep(0.1));
    expect(flashGain(1, 0, 0)).toBe(0);
  });
});
