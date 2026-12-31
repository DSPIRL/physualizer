import { describe, expect, it } from "vitest";
import { build } from "./testing";

const schema = {
  inputs: {
    "time.dt": { type: "float", default: 0.5 },
    "audio.bass": "float",
    "audio.bands": { type: "float", length: 3 },
    "palette.bg": "colour",
  },
  outputs: {
    "camera.zoom": { type: "float", default: 1, min: 0.5, max: 4 },
    "camera.pos": { type: "vec2", default: [0, 0], min: -1, max: 1 },
  },
  elements: {
    seg: {
      maxCount: 8,
      inputs: { "seg.t": "float", "seg.p": "vec2" },
      outputs: { "seg.y": { type: "float", default: -1 }, "seg.p2": "vec2" },
    },
  },
} as const;

describe("passes", () => {
  it("runs state initializers, then init, then frames", () => {
    const program = build(
      "state a = 2\nstate b = a * 3\ninit { b += 1 }\nframe { a += time.dt\n camera.zoom = a + b / 10 }",
      schema,
    );
    expect(program.status).toBe("fresh");
    expect(program.runFrame().ok).toBe(true);
    expect(program.status).toBe("ready");
    expect(program.getState("b")).toBe(7);
    expect(program.output("camera.zoom")).toBeCloseTo(3.2);
    program.runFrame();
    expect(program.getState("a")).toBe(3);
  });

  it("keeps state across frames and resets it on reset()", () => {
    const program = build("state n = 0\nframe { n += 1 }", schema);
    for (let i = 0; i < 3; i++) program.runFrame();
    expect(program.getState("n")).toBe(3);
    program.reset();
    expect(program.getState("n")).toBe(0);
    program.runFrame();
    expect(program.getState("n")).toBe(1);
  });

  it("evaluates statements in order and lets later ones read earlier writes", () => {
    const program = build("frame { camera.zoom = 2\n camera.zoom = camera.zoom * 1.5\n let z = camera.zoom\n camera.pos = vec2(z / 10) }", schema);
    program.runFrame();
    expect(program.output("camera.zoom")).toBe(3);
    expect(program.output("camera.pos")).toEqual([0.3, 0.3]);
  });

  it("resets frame outputs to their defaults every frame", () => {
    const program = build("state n = 0\nframe { n += 1\n camera.zoom = if(n == 1, 3, camera.zoom) }", schema);
    program.runFrame();
    expect(program.output("camera.zoom")).toBe(3);
    program.runFrame();
    expect(program.output("camera.zoom")).toBe(1);
  });

  it("clamps writable outputs to their declared range", () => {
    const program = build("frame { camera.zoom = 100\n camera.pos = vec2(-5, 0.5) }", schema);
    program.runFrame();
    expect(program.output("camera.zoom")).toBe(4);
    expect(program.output("camera.pos")).toEqual([-1, 0.5]);
  });

  it("reads inputs, with defaults and sanitising", () => {
    const program = build("frame { camera.zoom = time.dt + audio.bass + audio.bands[2] + palette.bg.g }", schema);
    program.runFrame();
    expect(program.output("camera.zoom")).toBe(0.5);
    expect(program.setInput("audio.bass", 1)).toBe(true);
    expect(program.setInput("audio.bands", [0, 0, 0.25])).toBe(true);
    expect(program.setInput("palette.bg", [0, 0.25, 0])).toBe(true);
    program.runFrame();
    expect(program.output("camera.zoom")).toBe(2);
    expect(program.setInput("audio.bass", Number.NaN)).toBe(true);
    expect(program.setInput("time.dt", Infinity)).toBe(true);
    program.runFrame();
    expect(program.output("camera.zoom")).toBe(1);
    expect(program.setInput("audio.bands", [1, 2])).toBe(true);
    program.runFrame();
    expect(program.output("camera.zoom")).toBe(0.75);
    expect(program.setInput("nope", 1)).toBe(false);
    expect(program.setInput("audio.bass", [1])).toBe(false);
    expect(program.setInput("palette.bg", [1, 2])).toBe(false);
    expect(program.setInput("audio.bands", 3)).toBe(false);
  });

  it("does not let init write outputs", () => {
    expect(() => build("init { camera.zoom = 2 }", schema)).toThrow(/frame output/);
  });
});

describe("element passes", () => {
  it("runs once per element with element inputs and built-in index and count", () => {
    const program = build("each seg { seg.y = seg.t * 10 + seg.index / seg.count\n seg.p2 = seg.p.yx }", schema);
    expect(program.runEach("seg", 4, { "seg.t": [0, 1, 2, 3], "seg.p": [1, 2, 3, 4, 5, 6, 7, 8] }).ok).toBe(true);
    expect([...(program.elementOutput("seg", "seg.y") ?? [])]).toEqual([0, 10.25, 20.5, 30.75]);
    expect([...(program.elementOutput("seg", "seg.p2") ?? [])]).toEqual([2, 1, 4, 3, 6, 5, 8, 7]);
    expect(program.elementCount("seg")).toBe(4);
  });

  it("accepts columns as a Map and fills missing values with defaults", () => {
    const program = build("each seg { seg.y = seg.t }", schema);
    program.runEach("seg", 3, new Map([["seg.t", [5, Number.NaN]]]));
    expect([...(program.elementOutput("seg", "seg.y") ?? [])]).toEqual([5, 0, 0]);
  });

  it("uses output defaults for elements without a pass", () => {
    const program = build("frame { }", schema);
    program.runEach("seg", 2);
    expect([...(program.elementOutput("seg", "seg.y") ?? [])]).toEqual([-1, -1]);
  });

  it("reads global state after the frame pass but cannot write it", () => {
    const program = build("state k = 1\nframe { k += 1 }\neach seg { seg.y = k }", schema);
    program.runFrame();
    program.runEach("seg", 2);
    expect([...(program.elementOutput("seg", "seg.y") ?? [])]).toEqual([2, 2]);
    expect(() => build("state k = 1\neach seg { k = 2 }", schema)).toThrow(/read-only in 'each' blocks/);
  });

  it("keeps per-element state across runs", () => {
    const program = build("each seg {\n state age = seg.index * 10\n age += 1\n seg.y = age }", schema);
    program.runEach("seg", 3);
    program.runEach("seg", 3);
    expect([...(program.elementOutput("seg", "seg.y") ?? [])]).toEqual([2, 12, 22]);
    expect(program.elementState("seg", "age", 1)).toBe(12);
  });

  it("re-initialises element state on shrink, resetElement and reset", () => {
    const program = build("each seg {\n state age = 0\n age += 1\n seg.y = age }", schema);
    const ages = (): number[] => [...(program.elementOutput("seg", "seg.y") ?? [])];
    program.runEach("seg", 4);
    program.runEach("seg", 4);
    expect(ages()).toEqual([2, 2, 2, 2]);
    program.runEach("seg", 2);
    program.runEach("seg", 4);
    expect(ages()).toEqual([4, 4, 1, 1]);
    program.resetElement("seg", 0);
    program.runEach("seg", 4);
    expect(ages()).toEqual([1, 5, 2, 2]);
    program.reset();
    program.runEach("seg", 4);
    expect(ages()).toEqual([1, 1, 1, 1]);
    expect(program.elementState("seg", "age", 7)).toBeUndefined();
  });

  it("clamps the element count to the declared maximum", () => {
    const program = build("each seg { seg.y = 1 }", schema);
    program.runEach("seg", 1e9);
    expect(program.elementCount("seg")).toBe(8);
    program.runEach("seg", Number.NaN);
    expect(program.elementCount("seg")).toBe(0);
    program.runEach("seg", -3);
    expect(program.elementCount("seg")).toBe(0);
  });

  it("rejects unknown element kinds at run time", () => {
    const program = build("frame { }", schema);
    expect(() => program.runEach("nope", 1)).toThrow(/unknown element kind/);
  });
});

describe("diagnostics", () => {
  it("aggregates non-finite fallbacks and rate-limits draining", () => {
    const program = build("state s = 1\nframe { s = s / 0\n camera.zoom = 0 / 0 }", schema, { diagnosticIntervalMs: 1000 });
    program.runFrame();
    program.runFrame();
    expect(program.drainDiagnostics(0)).toEqual([
      { kind: "non-finite", target: "s", count: 2 },
      { kind: "non-finite", target: "camera.zoom", count: 2 },
    ]);
    program.runFrame();
    expect(program.drainDiagnostics(500)).toEqual([]);
    expect(program.drainDiagnostics(1000)).toEqual([
      { kind: "non-finite", target: "s", count: 1 },
      { kind: "non-finite", target: "camera.zoom", count: 1 },
    ]);
  });
});

describe("cached element plans", () => {
  it("reads each call's own columns and falls back when a column is missing", () => {
    const program = build("each seg {\n seg.y = seg.t * 10 + seg.p.x\n}", schema);
    expect(program.runEach("seg", 2, { "seg.t": [1, 2], "seg.p": [5, 0, 6, 0] }).ok).toBe(true);
    expect([...(program.elementOutput("seg", "seg.y") ?? [])]).toEqual([15, 26]);
    expect(program.runEach("seg", 3, { "seg.p": [1, 0, 2, 0, 3, 0] }).ok).toBe(true);
    expect([...(program.elementOutput("seg", "seg.y") ?? [])]).toEqual([1, 2, 3]);
    expect(program.runEach("seg", 1).ok).toBe(true);
    expect([...(program.elementOutput("seg", "seg.y") ?? [])]).toEqual([0]);
    expect(program.elementOutput("seg", "seg.p2")).toHaveLength(2);
  });

  it("sets inputs through handles only for inputs the program uses", () => {
    const program = build("frame { camera.zoom = 1 + audio.bass }", schema);
    expect(program.inputHandle("time.dt")).toBeNull();
    const handle = program.inputHandle("audio.bass");
    expect(handle).not.toBeNull();
    if (handle) expect(program.setInputAt(handle, 1.5)).toBe(true);
    program.runFrame();
    expect(program.output("camera.zoom")).toBe(2.5);
  });
});
