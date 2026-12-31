import { afterEach, describe, expect, it, vi } from "vitest";
import { silentFeatures, SPECTRUM_BINS, WAVEFORM_POINTS } from "../analysis/features";
import { AreaFlashLimiter } from "../engine/areaFlash";
import { Compositor } from "../engine/compositor";
import { Renderer } from "../engine/renderer";
import { lowPowerCanvasSize, SAFE_MAX_PIXELS } from "../engine/targets";
import { LegacyAudio, legacyFactory } from "../legacy";
import { LegacyRenderer } from "../legacy/renderer";
import { DEFAULT_PALETTE } from "./bindings";
import { BUNDLED } from "./bundled";
import { FORMAT_MINOR, validatePreset } from "./format";
import { type FrameContext, type PresetEntry, PresetState } from "./runtime";
import { Stage } from "./stage";

function fakeGl(canvas = { width: 0, height: 0 }): WebGL2RenderingContext {
  return new Proxy({} as Record<string | symbol, unknown>, {
    get: (_target, prop) => (prop === "canvas" ? canvas : typeof prop === "string" && /^[A-Z0-9_]+$/.test(prop) ? 1 : () => ({})),
  }) as unknown as WebGL2RenderingContext;
}

function context(frame: number): FrameContext {
  return {
    timeSec: frame / 30,
    dtSec: 1 / 30,
    frame,
    aspect: 16 / 9,
    features: silentFeatures(),
    beatPulse: 0,
    downbeat: 0,
    beatSource: 1,
    beatCount: 0,
    tempoBpm: 120,
    streamState: "playing",
    palette: DEFAULT_PALETTE,
    trackDuration: 200,
    trackPosition: 0,
    waveform: new Float32Array(WAVEFORM_POINTS * 2),
    spectrum: new Float32Array(SPECTRUM_BINS),
    beatSourceName: "ma",
    allowShake: true,
  };
}

const named = (name: string): PresetEntry => {
  const entry = BUNDLED.entries.find((e) => e.preset.meta.name === name);
  if (!entry) throw new Error(name);
  return entry;
};

function crossfade(lowPower: boolean, resizeAt: number | null = null) {
  const renders: unknown[] = [];
  vi.spyOn(Renderer.prototype, "render").mockImplementation(function (this: Renderer) {
    renders.push(this);
  });
  const blends: number[] = [];
  vi.spyOn(Compositor.prototype, "blend").mockImplementation((mix: number) => {
    blends.push(mix);
  });
  const stage = new Stage(fakeGl(), { fallback: named("Waterfall"), importedShaders: false, onProblem: () => {}, lowPower });
  stage.resize(320, 180, 1);
  stage.activate(named("Waterfall"), undefined, false);
  for (let f = 0; f < 3; f++) stage.render(context(f));
  const outgoing = renders[0];
  renders.length = 0;
  stage.activate(named("Kaleido Bars"));
  let frames = 0;
  while (stage.transitioning) {
    if (frames === resizeAt) stage.resize(400, 200, 1);
    stage.render(context(3 + frames++));
  }
  return { frames, blends, outgoingDraws: renders.filter((r) => r === outgoing).length, incomingDraws: renders.filter((r) => r !== outgoing).length };
}

describe("Stage crossfade", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("renders both presets on every crossfade frame without low power", () => {
    const result = crossfade(false);
    expect(result.frames).toBeGreaterThan(10);
    expect(result.outgoingDraws).toBe(result.frames);
    expect(result.incomingDraws).toBe(result.frames);
  });

  it("renders only the incoming preset over a frozen snapshot in low power", () => {
    const result = crossfade(true);
    expect(result.frames).toBeGreaterThan(10);
    expect(result.outgoingDraws).toBe(1);
    expect(result.incomingDraws).toBe(result.frames);
    expect(result.blends).toHaveLength(result.frames);
    expect(result.blends.every((mix, i) => i === 0 || mix > (result.blends[i - 1] ?? 0))).toBe(true);
  });

  it("drops the snapshot when the context is lost or the incoming preset fails", () => {
    vi.spyOn(Renderer.prototype, "render").mockImplementation(() => {});
    vi.spyOn(Compositor.prototype, "blend").mockImplementation(() => {});
    const snapshot = (stage: Stage) => (stage as unknown as { snapshot: unknown }).snapshot;
    const fading = () => {
      const stage = new Stage(fakeGl(), { fallback: named("Waterfall"), importedShaders: false, onProblem: () => {}, lowPower: true });
      stage.resize(320, 180, 1);
      stage.activate(named("Waterfall"), undefined, false);
      stage.activate(named("Kaleido Bars"));
      stage.render(context(0));
      expect(snapshot(stage)).not.toBeNull();
      return stage;
    };
    const lost = fading();
    lost.contextLost();
    expect(snapshot(lost)).toBeNull();
    const failed = fading();
    vi.spyOn(PresetState.prototype, "frame").mockReturnValue({ ok: false, problem: { where: "code", message: "broken" } });
    failed.render(context(1));
    expect(failed.transitioning).toBe(false);
    expect(snapshot(failed)).toBeNull();
  });

  it("takes a new snapshot when the layers are reallocated mid-fade", () => {
    const result = crossfade(true, 5);
    expect(result.outgoingDraws).toBe(2);
    expect(result.incomingDraws).toBe(result.frames);
  });
});

function milkdropEntry(): PresetEntry {
  const result = validatePreset({
    format: 1,
    format_minor: FORMAT_MINOR,
    meta: { name: "Legacy", intensity: "chill" },
    requires: ["milkdrop"],
    milkdrop: {
      preset: {
        baseVals: { decay: 0.98 },
        shapes: [],
        waves: [],
        init_eqs_str: "",
        frame_eqs_str: "",
        pixel_eqs_str: "",
        warp: " shader_body { ret = texture(sampler_main, uv).xyz; }",
        comp: " shader_body { ret = texture(sampler_main, uv).xyz; }",
      },
    },
  });
  if (!result.ok) throw new Error(JSON.stringify(result.errors));
  return { id: "user:legacy", bundled: false, preset: result.preset };
}

describe("Stage presentation size", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each([false, true])("gives native and MilkDrop renderers the same canvas size (low power %s)", (lowPower) => {
    const canvas = { width: 0, height: 0 };
    const layers: (readonly [number, number])[] = [];
    vi.spyOn(Compositor.prototype, "layers").mockImplementation(function (this: Compositor, width: number, height: number) {
      layers.push([width, height]);
      return [{} as never, {} as never];
    });
    vi.spyOn(Compositor.prototype, "blend").mockImplementation(() => {});
    const sizes: (readonly [number, number])[] = [];
    vi.spyOn(LegacyRenderer.prototype, "render").mockImplementation(function (this: LegacyRenderer) {
      sizes.push(this.canvasSize);
    });
    const stage = new Stage(fakeGl(canvas), {
      fallback: named("Waterfall"),
      importedShaders: true,
      onProblem: (entry, problems) => {
        throw new Error(`${entry.id}: ${JSON.stringify(problems)}`);
      },
      legacy: legacyFactory(new LegacyAudio(), { spawn: () => ({ postMessage() {}, terminate() {} }) as unknown as Worker, source: () => new Promise(() => {}) }),
      lowPower,
    });
    stage.resize(1600, 900, 2);
    stage.activate(named("Waterfall"), undefined, false);
    const native = stage.stats?.canvas;
    stage.activate(milkdropEntry());
    stage.render(context(0));
    const expected = lowPower ? lowPowerCanvasSize(1600, 900) : [2400, 1350];
    expect(native).toEqual(expected);
    expect(sizes[0]).toEqual(expected);
    expect(layers[0]).toEqual(expected);
    expect([canvas.width, canvas.height]).toEqual(expected);
  });
});

describe("Safe Mode presentation size", () => {
  it("caps the canvas at the Safe Mode pixel limit", () => {
    const canvas = { width: 0, height: 0 };
    const stage = new Stage(fakeGl(canvas), { fallback: named("Waterfall"), importedShaders: true, onProblem: () => {} });
    stage.resize(1600, 900, 2);
    stage.activate(named("Waterfall"), undefined, false);
    const full = [canvas.width, canvas.height];
    stage.setFlashLimit(true);
    const safe = [canvas.width, canvas.height];
    expect(stage.stats?.canvas).toEqual(safe);
    stage.setFlashLimit(false);
    expect([canvas.width, canvas.height]).toEqual(full);
    expect(full).toEqual([2400, 1350]);
    expect(safe[0]! * safe[1]!).toBeLessThanOrEqual(SAFE_MAX_PIXELS);
    expect(safe[0]! / safe[1]!).toBeCloseTo(16 / 9, 2);
  });
});

function workingGl(): WebGL2RenderingContext {
  const answers: Record<string, unknown> = { getError: 1, checkFramebufferStatus: 1, isContextLost: false, getShaderParameter: true, getProgramParameter: true };
  return new Proxy({} as Record<string | symbol, unknown>, {
    get: (_target, prop) => {
      if (prop === "canvas") return { width: 0, height: 0 };
      if (typeof prop === "string" && /^[A-Z0-9_]+$/.test(prop)) return 1;
      return typeof prop === "string" && prop in answers ? () => answers[prop] : () => ({});
    },
  }) as unknown as WebGL2RenderingContext;
}

describe("Safe Mode with a broken limiter", () => {
  afterEach(() => vi.restoreAllMocks());

  const failures: [string, () => void][] = [
    ["works", () => undefined],
    ["cannot be set up", () => undefined],
    ["throws when asked for a target", () => vi.spyOn(AreaFlashLimiter.prototype, "target").mockImplementation(() => { throw new Error("target"); })],
    ["has no target", () => vi.spyOn(AreaFlashLimiter.prototype, "target").mockReturnValue(null)],
    ["throws when presenting", () => vi.spyOn(AreaFlashLimiter.prototype, "present").mockImplementation(() => { throw new Error("present"); })],
  ];
  for (const [label, inject] of failures) {
    it(`never draws a preset straight to the screen when the limiter ${label}`, () => {
      inject();
      const destinations: unknown[] = [];
      vi.spyOn(Renderer.prototype, "render").mockImplementation((_input, destination) => {
        destinations.push(destination);
      });
      vi.spyOn(Compositor.prototype, "blend").mockImplementation(() => {});
      const stage = new Stage(label === "cannot be set up" ? fakeGl() : workingGl(), { fallback: named("Waterfall"), importedShaders: false, onProblem: () => {} });
      stage.resize(320, 180, 1);
      stage.activate(named("Waterfall"), undefined, false);
      stage.setFlashLimit(true);
      for (let f = 0; f < 5; f++) expect(() => stage.render(context(f))).not.toThrow();
      stage.activate(named("Pulse Grid"));
      for (let f = 5; f < 20; f++) stage.render(context(f));
      expect(destinations).not.toContain(null);
      expect(destinations.length > 0).toBe(label === "works" || label === "throws when presenting");
      expect(stage.flashDimmed).toBe(label !== "works");
    });
  }
});
