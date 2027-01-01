import { describe, expect, it } from "vitest";
import { AreaFlashLimiter, FIRST_REDUCTION, limiterBytes, RECOVERY_SEC, reductionSizes, riskGrid, SATURATED, SLOT_SEC, SLOTS, slotClears, srgbToLinear } from "./areaFlash";
import { lowPowerCanvasSize, SAFE_MAX_PIXELS } from "./targets";

interface Fault {
  readonly method: string;
  readonly from: number;
  readonly value: unknown;
}

function recordingGl(faults: readonly Fault[] = [], memory: { full?: string; error?: string | null } = {}) {
  const calls: { name: string; args: unknown[] }[] = [];
  const counts = new Map<string, number>();
  let id = 0;
  const gl = new Proxy({} as Record<string | symbol, unknown>, {
    get: (_target, prop) => {
      if (typeof prop !== "string") return undefined;
      if (/^[A-Z0-9_]+$/.test(prop)) return prop;
      return (...args: unknown[]) => {
        calls.push({ name: prop, args });
        const count = (counts.get(prop) ?? 0) + 1;
        counts.set(prop, count);
        const fault = faults.find((f) => f.method === prop && count >= f.from);
        if (fault) return fault.value;
        if (prop === "texStorage2D" && args[2] === memory.full) memory.error = "OUT_OF_MEMORY";
        if (prop === "getError" && memory.error) {
          const error = memory.error;
          memory.error = null;
          return error;
        }
        if (prop.startsWith("create")) return { id: ++id, kind: prop };
        if (prop === "getShaderParameter" || prop === "getProgramParameter") return true;
        if (prop === "getUniformLocation") return { name: args[1] };
        if (prop === "checkFramebufferStatus") return "FRAMEBUFFER_COMPLETE";
        if (prop === "getError") return "NO_ERROR";
        if (prop === "isContextLost") return false;
        return null;
      };
    },
  }) as unknown as WebGL2RenderingContext;
  return { gl, calls, counts };
}

function uniforms(calls: readonly { name: string; args: unknown[] }[], name: string): unknown[] {
  return calls.filter((c) => c.name.startsWith("uniform") && (c.args[0] as { name?: string } | null)?.name === name).map((c) => c.args[1]);
}

function frame(limiter: AreaFlashLimiter, calls: { name: string; args: unknown[] }[], width: number, height: number, dt = 1 / 60) {
  const target = limiter.target(width, height);
  const before = calls.length;
  limiter.present(dt);
  const presented = calls.slice(before);
  return { target, presented, reset: uniforms(presented, "u_reset")[0], carry: uniforms(presented, "u_carry")[0], spent: uniforms(presented, "u_spent")[0], dim: uniforms(presented, "u_dim")[0] };
}

function safe(limiter: AreaFlashLimiter, presented: readonly { name: string; args: unknown[] }[]): boolean {
  if (presented.some((c) => c.name === "blitFramebuffer")) return false;
  if (limiter.mode === "dark") return presented.some((c) => c.name === "clear") && !presented.some((c) => c.name === "drawArrays");
  return limiter.mode === "dim" && presented.filter((c) => c.name === "drawArrays").length === 1;
}

function uv(r: number, g: number, b: number): [number, number] {
  const x = 0.4124564 * r + 0.3575761 * g + 0.1804375 * b;
  const y = 0.2126729 * r + 0.7151522 * g + 0.072175 * b;
  const z = 0.0193339 * r + 0.119192 * g + 0.9503041 * b;
  const d = x + 15 * y + 3 * z;
  return [(4 * x) / d, (9 * y) / d];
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

  it("fits the memory targets at the Safe Mode cap and the low power size, also while resizing", () => {
    expect(1920 * 1080).toBeLessThanOrEqual(SAFE_MAX_PIXELS);
    expect(limiterBytes(1920, 1080)).toBeLessThanOrEqual(64 * 2 ** 20);
    expect(limiterBytes(1920, 1080) + 1920 * 1080).toBeLessThanOrEqual(64 * 2 ** 20);
    expect(limiterBytes(1248, 702) + 1248 * 702).toBeLessThanOrEqual(30 * 2 ** 20);
    const [w, h] = lowPowerCanvasSize(3840, 2160);
    expect(Math.max(w, h)).toBeLessThanOrEqual(1280);
    expect(limiterBytes(w, h)).toBeLessThanOrEqual(30 * 2 ** 20);
    expect(limiterBytes(1280, 720)).toBeLessThanOrEqual(30 * 2 ** 20);
  });

  it("counts every saturated red flip, which covers every red flash", () => {
    const corners = [uv(1, 0, 0), uv(SATURATED, 1 - SATURATED, 0), uv(SATURATED, 0, 1 - SATURATED)];
    const diameter = Math.max(...corners.flatMap((a) => corners.map((b) => Math.hypot(a[0] - b[0], a[1] - b[1]))));
    expect(diameter).toBeCloseTo(0.144432, 5);
    expect(diameter).toBeLessThan(0.2);
  });

  const steps: [string, Fault["method"], unknown][] = [
    ["createShader returns null", "createShader", null],
    ["a shader does not compile", "getShaderParameter", false],
    ["a program does not link", "getProgramParameter", false],
    ["createTexture returns null", "createTexture", null],
    ["createFramebuffer returns null", "createFramebuffer", null],
    ["a framebuffer is incomplete", "checkFramebufferStatus", "FRAMEBUFFER_INCOMPLETE_ATTACHMENT"],
    ["memory runs out", "getError", "OUT_OF_MEMORY"],
    ["the context is lost", "isContextLost", true],
  ];
  for (const [label, method, value] of steps) {
    for (const stage of ["construction", "allocation", "resize"] as const) {
      it(`shows a safe output when ${label} during ${stage}`, () => {
        const healthy = recordingGl();
        const probe = new AreaFlashLimiter(healthy.gl);
        const built = healthy.counts.get(method) ?? 0;
        probe.target(960, 540);
        probe.present(1 / 60);
        const allocated = healthy.counts.get(method) ?? 0;
        const from = stage === "construction" ? 1 : stage === "allocation" ? built + 1 : allocated + 1;
        const { gl, calls } = recordingGl([{ method, from, value }]);
        const limiter = new AreaFlashLimiter(gl);
        if (stage === "resize") {
          const first = frame(limiter, calls, 960, 540);
          expect([limiter.mode, first.reset]).toEqual(["live", 1]);
        }
        const width = stage === "resize" ? 961 : 960;
        expect(() => frame(limiter, calls, width, 540)).not.toThrow();
        expect(limiter.degraded).toBe(true);
        for (let i = 0; i < 3; i++) expect(safe(limiter, frame(limiter, calls, width, 540).presented)).toBe(true);
        limiter.dispose();
      });
    }
  }

  it("dims rather than going dark when only the limiter state is out of memory", () => {
    const { gl, calls } = recordingGl([], { full: "RG32UI" });
    const limiter = new AreaFlashLimiter(gl);
    const { target, presented } = frame(limiter, calls, 960, 540);
    expect(limiter.mode).toBe("dim");
    expect(target).not.toBeNull();
    expect(safe(limiter, presented)).toBe(true);
  });

  it("starts every new limiter dimmed with the budget spent and the gate on for a full window", () => {
    const { gl, calls } = recordingGl();
    const limiter = new AreaFlashLimiter(gl);
    const first = frame(limiter, calls, 960, 540);
    expect([first.reset, first.carry, first.spent, first.dim]).toEqual([1, 0, 1, 1]);
    const frames = Array.from({ length: 120 }, () => frame(limiter, calls, 960, 540));
    const inside = frames.slice(0, Math.floor(RECOVERY_SEC * 60) - 1);
    const after = frames.slice(Math.ceil(RECOVERY_SEC * 60) + 1);
    expect(inside.every((f) => f.spent === 1 && f.dim === 1)).toBe(true);
    expect(after.every((f) => f.spent === 0 && f.dim === 0)).toBe(true);
    expect(RECOVERY_SEC).toBeGreaterThanOrEqual(1.25);
  });

  it("carries history across every resize and keeps the budget spent while resizing", () => {
    const { gl, calls } = recordingGl();
    const limiter = new AreaFlashLimiter(gl);
    for (let i = 0; i < 120; i++) frame(limiter, calls, 960, 540);
    const frames = Array.from({ length: 240 }, (_, i) => frame(limiter, calls, i % 2 ? 960 : 961, 540));
    expect(frames.map((f) => `${f.reset}${f.carry}${f.spent}${f.dim}`).filter((v) => v !== "1110")).toEqual([]);
    const settled = Array.from({ length: 120 }, () => frame(limiter, calls, 960, 540));
    expect(settled.slice(0, 70).every((f) => f.spent === 1)).toBe(true);
    expect(settled.at(-1)?.spent).toBe(0);
    expect(settled.slice(1).every((f) => f.reset === 0)).toBe(true);
  });

  it("holds one new history layer next to the carried one while resizing", () => {
    const { gl, calls } = recordingGl();
    const limiter = new AreaFlashLimiter(gl);
    for (let i = 0; i < 3; i++) frame(limiter, calls, 960, 540);
    const before = calls.length;
    limiter.target(1280, 720);
    const resized = calls.slice(before);
    expect(resized.filter((c) => c.name === "texStorage2D" && c.args[2] === "RG32UI")).toHaveLength(1);
    expect(resized.filter((c) => c.name === "deleteTexture")).toHaveLength(3 + riskGrid(960, 540).reductions + 4);
    const reset = frame(limiter, calls, 1280, 720);
    expect([reset.reset, reset.carry, reset.spent]).toEqual([1, 1, 1]);
    expect(reset.presented.filter((c) => c.name === "texStorage2D" && c.args[2] === "RG32UI")).toHaveLength(1);
    expect(reset.presented.filter((c) => c.name === "deleteTexture")).toHaveLength(3);
  });

  it("stays in the fallback for a full window and recovers with the budget spent", () => {
    const memory: { full?: string; error?: string | null } = { full: "RG32UI" };
    const { gl, calls } = recordingGl([], memory);
    const limiter = new AreaFlashLimiter(gl);
    frame(limiter, calls, 960, 540);
    expect(limiter.mode).toBe("dim");
    delete memory.full;
    let frames = 0;
    let back = frame(limiter, calls, 961, 540);
    while (limiter.degraded && frames < 200) back = frame(limiter, calls, ++frames % 2 ? 962 : 961, 540);
    expect((frames + 1) / 60).toBeGreaterThanOrEqual(RECOVERY_SEC - 1e-9);
    expect(limiter.degraded).toBe(false);
    expect([back.reset, back.carry, back.spent, back.dim]).toEqual([1, 0, 1, 1]);
    expect(frame(limiter, calls, 960, 540).carry).toBe(1);
  });
});
