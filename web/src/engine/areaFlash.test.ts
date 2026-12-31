import { describe, expect, it } from "vitest";
import { AreaFlashLimiter, FIRST_REDUCTION, limiterBytes, reductionSizes, riskGrid, SLOT_SEC, SLOTS, slotClears, srgbToLinear } from "./areaFlash";
import { lowPowerCanvasSize, SAFE_MAX_PIXELS } from "./targets";

function recordingGl(error: string | null = null) {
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
        if (prop === "checkFramebufferStatus") return "FRAMEBUFFER_COMPLETE";
        if (prop === "getError") return error;
        if (prop === "isContextLost") return false;
        return null;
      };
    },
  }) as unknown as WebGL2RenderingContext;
  return { gl, calls };
}

describe("area flash limiter", () => {
  it("decodes sRGB to linear light", () => {
    expect(srgbToLinear(0)).toBe(0);
    expect(srgbToLinear(1)).toBeCloseTo(1, 10);
    expect(srgbToLinear(0.04045)).toBeCloseTo(0.04045 / 12.92, 10);
    expect(srgbToLinear(0.5)).toBeCloseTo(0.214, 3);
  });

  it("keeps the remainder of odd sizes at every reduction level", () => {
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

  it("clears each time slot it enters", () => {
    expect(slotClears(0, 0)).toBe(0);
    expect(slotClears(0, 1)).toBe(0b10);
    expect(slotClears(3, 6)).toBe(0b00011 | 0b10000);
    expect(slotClears(2, 2 + SLOTS)).toBe((1 << SLOTS) - 1);
    expect((SLOTS - 1) * SLOT_SEC).toBeGreaterThanOrEqual(1);
  });

  it("covers any 10° field with whole tiles", () => {
    for (const [w, h] of [[960, 540], [1920, 1080], [1248, 702], [624, 351], [2880, 1620]] as const) {
      const grid = riskGrid(w, h);
      expect([grid.columns, grid.rows]).toEqual(reductionSizes(w, h)[grid.reductions - 1]);
      expect(grid.columns * grid.tile).toBeGreaterThanOrEqual(w);
      expect(grid.rows * grid.tile).toBeGreaterThanOrEqual(h);
      expect((grid.windowColumns - 1) * grid.tile).toBeGreaterThanOrEqual((341 / 1024) * w);
      expect((grid.windowRows - 1) * grid.tile).toBeGreaterThanOrEqual((256 / 768) * h);
      expect(grid.tile).toBeLessThanOrEqual((341 / 1024) * w / 8);
    }
    expect(riskGrid(1920, 1080).tile).toBe(64);
  });

  it("limits, reduces and gates in fixed passes", () => {
    const { gl, calls } = recordingGl();
    const limiter = new AreaFlashLimiter(gl);
    limiter.target(1920, 1080);
    limiter.present(1 / 60);
    const draws = calls.filter((c) => c.name === "drawArrays").length;
    expect(draws).toBe(1 + riskGrid(1920, 1080).reductions + 4);
    expect(calls.some((c) => c.name === "generateMipmap")).toBe(false);
    expect(calls.filter((c) => c.name === "blitFramebuffer")).toHaveLength(1);
    limiter.present(1 / 60);
    const viewports = calls.filter((c) => c.name === "viewport").map((c) => `${c.args[2]}x${c.args[3]}`);
    expect(viewports).toContain("30x17");
    expect(limiter.target(1920, 1080)).toBe(limiter.target(1920, 1080));
    limiter.dispose();
    expect(calls.filter((c) => c.name === "deleteProgram")).toHaveLength(6);
  });

  it("reads the field risk back only when asked", () => {
    const quiet = recordingGl();
    new AreaFlashLimiter(quiet.gl).target(960, 540);
    const watched = recordingGl();
    const limiter = new AreaFlashLimiter(watched.gl, { readout: true });
    limiter.target(960, 540);
    limiter.present(1 / 60);
    limiter.present(1 / 60);
    expect(quiet.calls.some((c) => c.name === "fenceSync")).toBe(false);
    const fences = watched.calls.filter((c) => c.name === "fenceSync").length;
    expect(fences).toBeGreaterThan(0);
    expect(watched.calls.filter((c) => c.name === "readPixels")).toHaveLength(fences);
    expect(limiter.risk).toBeNull();
  });

  it("fits the memory targets at the Safe Mode cap and the low power size", () => {
    expect(1920 * 1080).toBeLessThanOrEqual(SAFE_MAX_PIXELS);
    expect(limiterBytes(1920, 1080)).toBeLessThanOrEqual(64 * 2 ** 20);
    const [w, h] = lowPowerCanvasSize(3840, 2160);
    expect(Math.max(w, h)).toBeLessThanOrEqual(1280);
    expect(limiterBytes(w, h)).toBeLessThanOrEqual(30 * 2 ** 20);
    expect(limiterBytes(1280, 720)).toBeLessThanOrEqual(30 * 2 ** 20);
  });

  it("dims to a safe grey when its state cannot be allocated", () => {
    const { gl, calls } = recordingGl("OUT_OF_MEMORY");
    const limiter = new AreaFlashLimiter(gl);
    const input = limiter.target(1920, 1080);
    expect(limiter.degraded).toBe(true);
    expect(limiter.target(1920, 1080)).toBe(input);
    const before = calls.length;
    limiter.present(1 / 60);
    const frame = calls.slice(before);
    expect(frame.filter((c) => c.name === "drawArrays")).toHaveLength(1);
    expect(frame.some((c) => c.name === "bindFramebuffer" && c.args[1] === null)).toBe(true);
    expect(frame.some((c) => c.name === "blitFramebuffer")).toBe(false);
    expect(calls.filter((c) => c.name === "deleteTexture").length).toBeGreaterThan(5);
    limiter.dispose();
  });
});
