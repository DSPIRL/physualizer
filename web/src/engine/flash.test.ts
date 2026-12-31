import { describe, expect, it } from "vitest";
import { countFlashes, FIRST_REDUCTION, FlashLimiter, flashGain, maxLuminanceStep, MAX_FLASHES_PER_SEC, reductionSizes, relativeLuminance, tileLevel } from "./flash";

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

describe("flash reduction", () => {
  function recordingGl() {
    const calls: { name: string; args: unknown[] }[] = [];
    let id = 0;
    const gl = new Proxy({} as Record<string | symbol, unknown>, {
      get: (_target, prop) => {
        if (typeof prop !== "string") return undefined;
        if (/^[A-Z0-9_]+$/.test(prop)) return prop;
        return (...args: unknown[]) => {
          calls.push({ name: prop, args });
          if (prop.startsWith("create")) return { id: ++id, kind: prop };
          if (prop === "getShaderParameter" || prop === "getProgramParameter") return true;
          if (prop === "getUniformLocation") return { name: args[1] };
          return null;
        };
      },
    }) as unknown as WebGL2RenderingContext;
    return { gl, calls };
  }

  it("keeps the remainder of odd sizes at every level", () => {
    expect(reductionSizes(1248, 702).slice(0, 5)).toEqual([[312, 176], [156, 88], [78, 44], [39, 22], [20, 11]]);
    expect(reductionSizes(624, 351).at(-1)).toEqual([1, 1]);
    expect(reductionSizes(1, 1)).toEqual([]);
    for (const [w, h] of [[960, 540], [1920, 1080], [1248, 702], [624, 351], [2880, 1620]] as const) {
      let pw: number = w;
      let ph: number = h;
      for (const [index, [lw, lh]] of reductionSizes(w, h).entries()) {
        const factor = index === 0 ? FIRST_REDUCTION : 2;
        expect(lw * factor).toBeGreaterThanOrEqual(pw);
        expect(lh * factor).toBeGreaterThanOrEqual(ph);
        pw = lw;
        ph = lh;
      }
      expect([pw, ph]).toEqual([1, 1]);
    }
  });

  it("reduces the frame and the output without mipmaps", () => {
    const { gl, calls } = recordingGl();
    const limiter = new FlashLimiter(gl);
    limiter.target(1248, 702);
    limiter.present(1 / 60);
    limiter.present(1 / 60);
    expect(calls.some((c) => c.name === "generateMipmap")).toBe(false);
    const levels = reductionSizes(1248, 702).length;
    expect(calls.filter((c) => c.name === "drawArrays")).toHaveLength(1 + levels + 1 + 2 * levels);
    const viewports = calls.filter((c) => c.name === "viewport").map((c) => `${c.args[2]}x${c.args[3]}`);
    expect(viewports).toContain("39x22");
    expect(viewports).toContain("1x1");
    expect(tileLevel(1248, 702)).toBe(6);
  });
});
