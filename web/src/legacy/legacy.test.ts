import { describe, expect, it } from "vitest";
import { ENGINE_CAPABILITIES, FORMAT_MINOR, presetCapabilities, validatePreset } from "../preset/format";
import { preparePreset } from "../preset/runtime";
import { BUTTERCHURN_SAMPLES, LegacyAudio } from "./audio";
import { parseImport, wrapButterchurn } from "./import";
import { MILKDROP_LIMITS, normaliseButterchurn } from "./preset";
import { LegacyRenderer } from "./renderer";
import { BLOCKED_GLOBALS, readSandboxMessage, sandboxScript } from "./sandbox";

const shape = { baseVals: { enabled: 0 } };
const wave = { baseVals: { enabled: 0 } };

function butterchurn(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    baseVals: { decay: 0.98, zoom: 1.01, wave_mode: 2 },
    shapes: [shape, shape, shape, shape],
    waves: [wave, wave, wave, wave],
    init_eqs_str: "a.q1=0;",
    frame_eqs_str: "a.zoom+=0.01*a.bass;",
    pixel_eqs_str: "",
    warp: " shader_body { ret = texture(sampler_main, uv).xyz; }",
    comp: " shader_body { ret = texture(sampler_main, uv).xyz; }",
    ...overrides,
  };
}

function wrapped(preset: unknown = butterchurn(), extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    format: 1,
    format_minor: FORMAT_MINOR,
    meta: { name: "Legacy", intensity: "high-flash" },
    requires: ["milkdrop"],
    milkdrop: { preset },
    ...extra,
  };
}

function errorsOf(value: unknown): string[] {
  const result = validatePreset(value);
  return result.ok ? [] : result.errors.map((e) => `${e.path} ${e.message}`);
}

describe("milkdrop preset validation", () => {
  it("accepts a wrapped Butterchurn preset and gives it empty layers", () => {
    const result = validatePreset(wrapped());
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.preset.layers).toEqual({});
    expect(presetCapabilities(result.preset)).toEqual(["milkdrop"]);
  });

  it("is not composable with Physualizer layers, params or code", () => {
    expect(errorsOf(wrapped(butterchurn(), { layers: { post: { shader: "void main(){}" } } }))).toContain(
      "layers must be empty or left out in a MilkDrop preset",
    );
    expect(errorsOf(wrapped(butterchurn(), { code: "frame { }" }))).toContain("code cannot be used with a MilkDrop preset");
    expect(errorsOf(wrapped(butterchurn(), { params: {} }))).toContain("params cannot be used with a MilkDrop preset");
    expect(validatePreset(wrapped(butterchurn(), { layers: {} })).ok).toBe(true);
  });

  it("caps equation and shader lengths", () => {
    const long = "a.x=1;".repeat(MILKDROP_LIMITS.maxEquationLength / 6 + 1);
    expect(errorsOf(wrapped(butterchurn({ frame_eqs_str: long })))[0]).toMatch(/frame_eqs_str must be at most/);
    expect(errorsOf(wrapped(butterchurn({ comp: "x".repeat(MILKDROP_LIMITS.maxShaderLength + 1) }))).join()).toMatch(/comp must be at most/);
    const shapes = [{ baseVals: {}, init_eqs_str: long, frame_eqs_str: "" }];
    expect(errorsOf(wrapped(butterchurn({ shapes }))).join()).toMatch(/shapes\[0\]\.init_eqs_str must be at most/);
  });

  it("bounds lists and base values", () => {
    expect(errorsOf(wrapped(butterchurn({ shapes: [shape, shape, shape, shape, shape] }))).join()).toMatch(/shapes must be a list of at most 4/);
    expect(errorsOf(wrapped(butterchurn({ waves: "no" }))).join()).toMatch(/waves must be a list/);
    expect(errorsOf(wrapped(butterchurn({ baseVals: { zoom: "1" } }))).join()).toMatch(/baseVals.zoom must be a finite number/);
    expect(errorsOf(wrapped(butterchurn({ baseVals: { zoom: 1e12 } }))).join()).toMatch(/baseVals.zoom must be a finite number/);
    const many = Object.fromEntries(Array.from({ length: MILKDROP_LIMITS.maxBaseVals + 1 }, (_, i) => [`v${i}`, i]));
    expect(errorsOf(wrapped(butterchurn({ baseVals: many }))).join()).toMatch(/at most 128 values/);
  });

  it("rejects prototype keys, unknown fields and functions in disguise", () => {
    const proto = JSON.parse('{"__proto__": 1, "zoom": 1}') as unknown;
    expect(errorsOf(wrapped(butterchurn({ baseVals: proto }))).join()).toMatch(/__proto__ is not a valid name/);
    expect(errorsOf(wrapped(butterchurn({ init_eqs: "alert(1)" }))).join()).toMatch(/init_eqs is not a known field/);
    expect(errorsOf(wrapped(butterchurn({ frame_eqs_str: 3 }))).join()).toMatch(/frame_eqs_str must be text/);
    expect(errorsOf({ ...wrapped(), milkdrop: { preset: butterchurn(), extra: 1 } }).join()).toMatch(/milkdrop.extra is not a known field/);
  });

  it("is refused cleanly when the milkdrop capability is off", () => {
    const result = validatePreset(wrapped());
    if (!result.ok) throw new Error("invalid fixture");
    const entry = { id: "user:legacy", bundled: false, preset: result.preset };
    const off = preparePreset(entry, { importedShaders: false, capabilities: ENGINE_CAPABILITIES.filter((c) => c !== "milkdrop") });
    expect(off).toEqual({
      ok: false,
      problems: [{ where: "milkdrop", message: "this preset needs milkdrop, which is turned off on this display" }],
    });
    expect(preparePreset(entry, { importedShaders: false }).ok).toBe(true);
  });

  it("rejects presets requiring milkdrop on an engine without it", () => {
    const result = validatePreset(wrapped(), ["feedback"]);
    expect(result.ok).toBe(false);
  });
});

describe("butterchurn import", () => {
  it("wraps a Butterchurn preset with metadata from the file name", () => {
    const result = parseImport(JSON.stringify(butterchurn()), "Geiss - Test.json");
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.preset).toMatchObject({
      format: 1,
      format_minor: FORMAT_MINOR,
      meta: { name: "Geiss - Test", intensity: "high-flash", tags: ["milkdrop"] },
      requires: ["milkdrop"],
    });
    expect(validatePreset(result.preset).ok).toBe(true);
  });

  it("drops fields Butterchurn does not need", () => {
    const result = wrapButterchurn(butterchurn({ pixel_eqs: "", frame_eqs_eel: "zoom=1;", shapes: [{ baseVals: { enabled: 1 }, init_eqs_eel: "x" }] }), {
      name: "x",
      intensity: "chill",
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const preset = (result.preset["milkdrop"] as { preset: Record<string, unknown> }).preset;
    expect(Object.keys(preset)).not.toContain("pixel_eqs");
    expect(Object.keys(preset)).not.toContain("frame_eqs_eel");
    expect(preset["shapes"]).toEqual([{ baseVals: { enabled: 1 }, init_eqs_str: "", frame_eqs_str: "" }]);
    expect((result.preset["meta"] as { intensity: string }).intensity).toBe("chill");
  });

  it("fills in missing equation strings so Butterchurn can compile them", () => {
    const preset = normaliseButterchurn({ baseVals: {}, warp: "" });
    expect(preset).toMatchObject({ shapes: [], waves: [], init_eqs_str: "", frame_eqs_str: "", pixel_eqs_str: "", comp: "" });
  });

  it("accepts an already wrapped Physualizer preset", () => {
    const result = parseImport(JSON.stringify(wrapped()), "legacy.physualizer.json");
    expect(result.ok).toBe(true);
  });

  it("explains what it cannot import", () => {
    expect(parseImport("[preset00]\nzoom=1", null)).toMatchObject({ ok: false, problem: "milk_text" });
    expect(parseImport("{}", "x.milk")).toMatchObject({ ok: false, problem: "milk_text" });
    expect(parseImport("{nope", null)).toMatchObject({ ok: false, problem: "invalid_json" });
    expect(parseImport('{"format":1,"meta":{"name":"n","intensity":"chill"},"layers":{}}', null)).toMatchObject({
      ok: false,
      problem: "not_butterchurn",
    });
    expect(parseImport("[1,2]", null)).toMatchObject({ ok: false, problem: "not_butterchurn" });
    expect(parseImport(" ".repeat(256 * 1024 + 1), null)).toMatchObject({ ok: false, problem: "too_large" });
    const invalid = parseImport(JSON.stringify(butterchurn({ comp: "x".repeat(MILKDROP_LIMITS.maxShaderLength + 1) })), null);
    expect(invalid).toMatchObject({ ok: false, problem: "invalid" });
    if (!invalid.ok) expect(invalid.details.join()).toMatch(/comp must be at most/);
  });
});

describe("legacy audio", () => {
  it("is centred at 128 when silent", () => {
    const levels = new LegacyAudio().levels();
    expect(levels.timeByteArray.length).toBe(BUTTERCHURN_SAMPLES);
    expect([...levels.timeByteArrayL].every((v) => v === 128)).toBe(true);
  });

  it("resamples 22.05 kHz stereo to Butterchurn's 1024 samples at 44.1 kHz", () => {
    const audio = new LegacyAudio();
    const left = Float32Array.from({ length: 2048 }, () => 0.5);
    const right = Float32Array.from({ length: 2048 }, () => -0.5);
    audio.push(left, right, 22_050);
    const levels = audio.levels();
    expect(levels.timeByteArrayL[0]).toBe(192);
    expect(levels.timeByteArrayR[BUTTERCHURN_SAMPLES - 1]).toBe(64);
    expect(levels.timeByteArray[500]).toBe(128);
    audio.clear();
    expect(audio.levels().timeByteArrayL[0]).toBe(128);
  });

  it("clamps and ignores non-finite samples", () => {
    const audio = new LegacyAudio();
    audio.push(Float32Array.from({ length: 1024 }, (_, i) => (i % 2 ? 5 : Number.NaN)), undefined, 22_050);
    const values = [...audio.levels().timeByteArray];
    expect(Math.max(...values)).toBeLessThanOrEqual(255);
    expect(Math.min(...values)).toBeGreaterThanOrEqual(0);
  });
});

describe("legacy sandbox", () => {
  it("builds a worker script that parses and blocks network globals", () => {
    const script = sandboxScript();
    expect(() => new Function(script)).not.toThrow();
    for (const name of BLOCKED_GLOBALS) expect(script).toContain(`"${name}"`);
  });

  it("reads only well-formed sandbox messages", () => {
    expect(readSandboxMessage({ type: "ready" })).toEqual({ type: "ready" });
    expect(readSandboxMessage({ type: "frame", bitmap: {} })).toBeNull();
    expect(readSandboxMessage({ type: "error", message: "x".repeat(1000) })).toEqual({ type: "error", message: "x".repeat(300) });
    expect(readSandboxMessage({ type: "eval" })).toBeNull();
    expect(readSandboxMessage("ready")).toBeNull();
  });
});

function fakeGl(): WebGL2RenderingContext {
  const canvas = { width: 0, height: 0 };
  return new Proxy({} as Record<string | symbol, unknown>, {
    get: (_target, prop) => (prop === "canvas" ? canvas : () => ({})),
  }) as unknown as WebGL2RenderingContext;
}

class FakeWorker {
  readonly sent: { type: string }[] = [];
  terminated = false;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onerror: ((event: { message: string; preventDefault(): void }) => void) | null = null;
  onmessageerror: (() => void) | null = null;
  postMessage(message: { type: string }): void {
    this.sent.push(message);
  }
  terminate(): void {
    this.terminated = true;
  }
}

describe("legacy renderer", () => {
  const preset = normaliseButterchurn(butterchurn());
  if (!preset) throw new Error("invalid fixture");

  async function started() {
    const worker = new FakeWorker();
    const renderer = new LegacyRenderer(fakeGl(), preset!, {
      audio: new LegacyAudio(),
      spawn: () => worker as unknown as Worker,
      source: () => Promise.resolve("/* butterchurn */"),
    });
    renderer.resize(800, 450, 1);
    await Promise.resolve();
    await Promise.resolve();
    return { worker, renderer };
  }

  it("starts the sandbox with the preset and asks for frames once ready", async () => {
    const { worker, renderer } = await started();
    expect(worker.sent[0]).toMatchObject({ type: "init", width: 800, height: 450, source: "/* butterchurn */" });
    renderer.render({ dtSec: 1 / 60 });
    expect(worker.sent).toHaveLength(1);
    worker.onmessage?.({ data: { type: "ready" } });
    renderer.render({ dtSec: 1 / 60 });
    renderer.render({ dtSec: 1 / 60 });
    expect(worker.sent.map((m) => m.type)).toEqual(["init", "frame"]);
    expect(renderer.problem).toBeNull();
  });

  it("stops a preset that stops responding", async () => {
    const { worker, renderer } = await started();
    worker.onmessage?.({ data: { type: "ready" } });
    for (let i = 0; i < 50 && !renderer.problem; i++) renderer.render({ dtSec: 0.1 });
    expect(renderer.problem).toEqual({ where: "milkdrop", message: "the MilkDrop preset stopped responding" });
    expect(worker.terminated).toBe(true);
  });

  it("reports sandbox errors", async () => {
    const { worker, renderer } = await started();
    worker.onmessage?.({ data: { type: "error", message: "a.x is not defined" } });
    expect(renderer.problem?.message).toBe("the MilkDrop preset failed: a.x is not defined");
    expect(worker.terminated).toBe(true);
  });

  it("fails cleanly when no isolated worker can be made", () => {
    const renderer = new LegacyRenderer(fakeGl(), preset, {
      audio: new LegacyAudio(),
      spawn: () => {
        throw new Error("data: workers blocked");
      },
      source: () => Promise.resolve(""),
    });
    expect(renderer.problem?.message).toMatch(/isolated worker/);
  });
});
