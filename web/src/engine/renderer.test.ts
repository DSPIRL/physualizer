import { describe, expect, it } from "vitest";
import { silentFeatures, SPECTRUM_BINS, WAVEFORM_POINTS } from "../analysis/features";
import { IDENTITY_CAMERA } from "./camera";
import { DEFAULT_FEEDBACK_PARAMS } from "./feedback";
import { type FrameInput, type LayerConfig, Renderer } from "./renderer";
import { TEXTURE_UNITS } from "./shaders";
import { SPECTROGRAM_ROWS } from "./spectrogram";
import { ShapeBatch } from "./shapes";
import { presentation, targetPlan } from "./targets";

interface Call {
  readonly name: string;
  readonly args: readonly unknown[];
  result?: unknown;
}

const snapshot = (value: unknown): unknown => (value instanceof Float32Array ? value.slice() : value);

function recordingGl(float = true, unused: Set<string> = new Set()) {
  const calls: Call[] = [];
  const throwing = new Set<string>();
  const canvas = { width: 0, height: 0 };
  let id = 0;
  const gl = new Proxy({} as Record<string | symbol, unknown>, {
    get: (_target, prop) => {
      if (prop === "canvas") return canvas;
      if (typeof prop !== "string") return undefined;
      if (/^[A-Z0-9_]+$/.test(prop)) return prop;
      return (...args: unknown[]) => {
        const call: Call = { name: prop, args: args.map(snapshot) };
        calls.push(call);
        if (throwing.has(prop)) throw new Error("lost");
        if (prop === "getExtension") return float && args[0] === "EXT_color_buffer_float" ? {} : null;
        if (prop.startsWith("create")) return (call.result = { id: ++id, kind: prop });
        if (prop === "getShaderParameter" || prop === "getProgramParameter") return true;
        if (prop === "getUniformLocation") return unused.has(args[1] as string) ? null : { name: args[1] };
        return null;
      };
    },
  }) as unknown as WebGL2RenderingContext;
  return { gl, calls, throwing, unused };
}

const SHADER = "void main() { fragColor = vec4(1.0); }";

const layers: Record<"background" | "feedback" | "both" | "scene" | "post", LayerConfig> = {
  background: { id: "bg", bundled: true, background: SHADER, scene: true },
  feedback: { id: "fb", bundled: true, feedback: {}, scene: true },
  both: { id: "both", bundled: true, background: SHADER, feedback: {}, scene: true },
  scene: { id: "scene", bundled: true, scene: true },
  post: { id: "post", bundled: true, background: SHADER, scene: true, post: SHADER },
};

function input(): FrameInput {
  return {
    timeSec: 1,
    dtSec: 1 / 60,
    frame: 60,
    features: silentFeatures(),
    waveform: new Float32Array(WAVEFORM_POINTS * 2),
    spectrum: new Float32Array(SPECTRUM_BINS),
    beatPulse: 0,
    downbeat: 0,
    beatSource: "ma",
    feedback: DEFAULT_FEEDBACK_PARAMS,
    camera: IDENTITY_CAMERA,
    allowShake: true,
    shapes: new ShapeBatch(),
  };
}

function renderer(config: LayerConfig, lowPower: boolean, options: { flashLimited?: boolean; scale?: number; float?: boolean } = {}) {
  const { gl, calls, throwing } = recordingGl(options.float ?? true);
  const r = new Renderer(gl, config, { lowPower });
  if (options.flashLimited) r.setFlashLimited(true);
  if (options.scale !== undefined) r.setScale(options.scale);
  r.resize(800, 450, 2);
  return { renderer: r, calls, throwing };
}

function frame(subject: ReturnType<typeof renderer>) {
  subject.calls.length = 0;
  subject.renderer.render(input());
  return subject.calls.map((c) => c.name);
}

describe("targetPlan", () => {
  it.each([
    ["background", false, { frames: 1, background: false }],
    ["background", true, { frames: 0, background: false }],
    ["scene", false, { frames: 1, background: false }],
    ["scene", true, { frames: 0, background: false }],
    ["feedback", false, { frames: 2, background: false }],
    ["feedback", true, { frames: 2, background: false }],
    ["both", false, { frames: 2, background: true }],
    ["both", true, { frames: 2, background: true }],
  ] as const)("allocates for %s (direct %s)", (name, direct, plan) => {
    expect(targetPlan(layers[name], direct)).toEqual(plan);
  });
});

describe("presentation", () => {
  const on = { lowPower: true, feedback: false, scale: 1, flashLimited: false };
  it("never runs the default post in low power without a post shader or flash limiting", () => {
    expect(presentation(on)).toBe("direct");
    expect(presentation({ ...on, scale: 0.9 })).toBe("copy");
    expect(presentation({ ...on, feedback: true })).toBe("copy");
    expect(presentation({ ...on, feedback: true, scale: 0.6 })).toBe("copy");
  });

  it("keeps the post pass without low power, with a post shader or with flash limiting", () => {
    expect(presentation({ ...on, lowPower: false })).toBe("post");
    expect(presentation({ ...on, post: SHADER })).toBe("post");
    expect(presentation({ ...on, flashLimited: true })).toBe("post");
  });
});

describe("Renderer targets", () => {
  it.each([
    ["scene", false, 1],
    ["background", false, 1],
    ["feedback", false, 2],
    ["both", false, 3],
    ["post", false, 1],
    ["scene", true, 0],
    ["background", true, 0],
    ["feedback", true, 2],
    ["both", true, 3],
    ["post", true, 1],
  ] as const)("allocates only what %s needs (low power %s)", (name, lowPower, count) => {
    const subject = renderer(layers[name], lowPower);
    expect(subject.renderer.stats.targets).toBe(count);
    const created = subject.calls.filter((c) => c.name === "createFramebuffer").length;
    expect(created).toBe(count);
  });

  it("keeps half float targets and the post pass without low power", () => {
    const subject = renderer(layers.background, false);
    expect(subject.renderer.floatTargets).toBe(true);
    expect(subject.renderer.stats.presentation).toBe("post");
    const names = frame(subject);
    expect(names.filter((n) => n === "drawArrays")).toHaveLength(2);
    expect(names).not.toContain("blitFramebuffer");
    expect(names).not.toContain("colorMask");
  });

  it("draws a layer without feedback straight to the output in low power", () => {
    const subject = renderer(layers.background, true);
    expect(subject.renderer.floatTargets).toBe(false);
    expect(subject.renderer.stats.presentation).toBe("direct");
    const names = frame(subject);
    expect(names.filter((n) => n === "drawArrays")).toHaveLength(1);
    const binds = subject.calls.filter((c) => c.name === "bindFramebuffer");
    expect(binds[0]?.args[1]).toBeNull();
    const masks = subject.calls.filter((c) => c.name === "colorMask").map((c) => c.args);
    expect(masks).toEqual([[true, true, true, false], [true, true, true, true]]);
  });

  it("copies the feedback frame to the output instead of the default post in low power", () => {
    const subject = renderer(layers.feedback, true);
    const names = frame(subject);
    expect(names).toContain("blitFramebuffer");
    expect(names.filter((n) => n === "drawArrays")).toHaveLength(0);
    expect(names.filter((n) => n === "drawElements")).toHaveLength(1);
  });

  it("upsamples with a plain linear copy instead of the default post at a reduced scale", () => {
    const subject = renderer(layers.background, true, { scale: 0.8 });
    expect(subject.renderer.stats.presentation).toBe("copy");
    expect(subject.renderer.stats.targets).toBe(1);
    const names = frame(subject);
    expect(names.filter((n) => n === "drawArrays")).toHaveLength(1);
    const blit = subject.calls.find((c) => c.name === "blitFramebuffer");
    expect(blit?.args[9]).toBe("LINEAR");
    expect(blit?.args.slice(4, 8)).toEqual([0, 0, ...subject.renderer.canvasSize]);
  });

  it("restores the colour mask when a direct draw throws", () => {
    const subject = renderer(layers.background, true);
    subject.throwing.add("drawArrays");
    subject.calls.length = 0;
    expect(() => subject.renderer.render(input())).toThrow("lost");
    const masks = subject.calls.filter((c) => c.name === "colorMask").map((c) => c.args);
    expect(masks.at(-1)).toEqual([true, true, true, true]);
  });

  it.each([
    ["a post shader", layers.post, {}],
    ["flash limiting", layers.background, { flashLimited: true }],
  ] as const)("keeps the post pass with %s", (_label, config, options) => {
    const subject = renderer(config, true, options);
    expect(subject.renderer.stats.presentation).toBe("post");
    expect(subject.renderer.stats.targets).toBe(1);
    const names = frame(subject);
    expect(names.filter((n) => n === "drawArrays")).toHaveLength(2);
    expect(names).not.toContain("blitFramebuffer");
  });

  it("reallocates when flash limiting or the scale changes the bypass", () => {
    const subject = renderer(layers.background, true);
    expect(subject.renderer.stats.targets).toBe(0);
    subject.renderer.setFlashLimited(true);
    expect(subject.renderer.stats.targets).toBe(1);
    subject.renderer.setFlashLimited(false);
    subject.renderer.setScale(0.9);
    expect(subject.renderer.stats.targets).toBe(1);
    subject.renderer.setScale(1);
    expect(subject.renderer.stats.targets).toBe(0);
  });

  it("reallocates when a new config needs other layers", () => {
    const subject = renderer(layers.scene, false);
    expect(subject.renderer.stats.targets).toBe(1);
    subject.renderer.setConfig(layers.both);
    expect(subject.renderer.stats.targets).toBe(3);
    subject.renderer.setConfig(layers.feedback);
    expect(subject.renderer.stats.targets).toBe(2);
  });

  it.each([
    ["feedback", "blank"],
    ["both", "target"],
  ] as const)("binds a background texture for %s", (name, expected) => {
    const { gl, calls } = recordingGl();
    const r = new Renderer(gl, layers[name], {});
    const textures = calls.filter((c) => c.name === "createTexture").map((c) => c.result);
    const blank = textures.find((texture) => {
      const upload = calls.findIndex((c) => c.name === "bindTexture" && c.args[1] === texture);
      const image = calls.slice(upload).find((c) => c.name === "texImage2D");
      return (image?.args[8] as Uint8Array | undefined)?.[3] === 255;
    });
    expect(blank).toBeDefined();
    r.resize(800, 450, 1);
    calls.length = 0;
    r.render(input());
    const unit = `TEXTURE0${TEXTURE_UNITS.background}`;
    const at = calls.findIndex((c) => c.name === "activeTexture" && c.args[0] === unit);
    const bound = calls.slice(at).find((c) => c.name === "bindTexture")?.args[1];
    expect(bound === blank).toBe(expected === "blank");
    expect(bound).toBeDefined();
  });
});

describe("audio texture uploads", () => {
  const AUDIO = ["u_waveform", "u_spectrum", "u_spectrogram"];

  function audioRenderer(unused: string[]) {
    const { gl, calls, unused: set } = recordingGl(true, new Set(unused));
    const r = new Renderer(gl, layers.background, {});
    r.resize(320, 180, 1);
    return { r, calls, set };
  }

  function frameAt(t: number, value: number): FrameInput {
    return { ...input(), timeSec: t, waveform: new Float32Array(WAVEFORM_POINTS * 2).fill(value), spectrum: new Float32Array(SPECTRUM_BINS).fill(value) };
  }

  const uploads = (calls: Call[]) => calls.filter((c) => c.name === "texSubImage2D");

  it("skips every audio upload when no pass samples audio", () => {
    const { r, calls } = audioRenderer(AUDIO);
    expect(r.audioSamplers).toEqual({ waveform: false, spectrum: false, spectrogram: false });
    calls.length = 0;
    for (let f = 0; f < 10; f++) r.render(frameAt(f / 10, f));
    expect(uploads(calls)).toHaveLength(0);
  });

  it("uploads only the textures a pass samples", () => {
    const { r, calls } = audioRenderer(["u_waveform", "u_spectrogram"]);
    calls.length = 0;
    r.render(frameAt(0, 1));
    expect(uploads(calls).map((c) => [c.args[4], c.args[5]])).toEqual([[SPECTRUM_BINS, 1]]);
  });

  it("keeps every upload when all audio is sampled", () => {
    const { r, calls } = audioRenderer([]);
    calls.length = 0;
    r.render(frameAt(0, 1));
    expect(uploads(calls).map((c) => [c.args[4], c.args[5]])).toEqual([[WAVEFORM_POINTS, 2], [SPECTRUM_BINS, 1], [SPECTRUM_BINS, 1]]);
  });

  it("fills in the spectrogram history when a new config starts sampling it", () => {
    const always = audioRenderer(["u_waveform", "u_spectrum"]);
    const later = audioRenderer(AUDIO);
    const frames = Array.from({ length: 90 }, (_, f) => frameAt(f / 30, f + 1));
    const spectrogramUploads = (calls: Call[]) => {
      let bound = "";
      return calls.filter((c) => {
        if (c.name === "activeTexture") bound = c.args[0] as string;
        return c.name === "texSubImage2D" && bound === `TEXTURE0${TEXTURE_UNITS.spectrogram}`;
      });
    };
    const rowsOf = (calls: Call[]) => {
      const texture = new Float32Array(SPECTRUM_BINS * SPECTROGRAM_ROWS);
      for (const c of spectrogramUploads(calls)) {
        const y = c.args[3] as number;
        const height = c.args[5] as number;
        texture.set((c.args[8] as Float32Array).subarray(0, SPECTRUM_BINS * height), y * SPECTRUM_BINS);
      }
      return texture;
    };
    const head = (calls: Call[]) =>
      calls.filter((c) => c.name === "uniform1f" && (c.args[0] as { name: string }).name === "u_spectrogram_head").map((c) => c.args[1]);
    for (const frame of frames.slice(0, 60)) {
      always.r.render(frame);
      later.r.render(frame);
    }
    expect(spectrogramUploads(later.calls)).toHaveLength(0);
    later.set.delete("u_spectrogram");
    later.r.setConfig(layers.background);
    expect(later.r.audioSamplers.spectrogram).toBe(true);
    const alwaysBefore = always.calls.length;
    later.calls.length = 0;
    always.r.render(frames[60] as FrameInput);
    later.r.render(frames[60] as FrameInput);
    const catchUp = spectrogramUploads(later.calls);
    expect(catchUp.map((c) => [c.args[3], c.args[4], c.args[5]])).toEqual([[0, SPECTRUM_BINS, SPECTROGRAM_ROWS]]);
    const expected = rowsOf(always.calls);
    expect(expected.some((v) => v > 0)).toBe(true);
    expect([...(catchUp[0]?.args[8] as Float32Array)]).toEqual([...expected]);
    const alwaysHead = head(always.calls.slice(alwaysBefore));
    expect(alwaysHead.length).toBeGreaterThan(0);
    expect(head(later.calls)).toEqual(alwaysHead);
    for (const frame of frames.slice(61)) {
      always.r.render(frame);
      later.r.render(frame);
    }
    expect([...rowsOf(later.calls)]).toEqual([...rowsOf(always.calls)]);
  });
});
