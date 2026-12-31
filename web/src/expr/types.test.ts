import { describe, expect, it } from "vitest";
import { compile, SchemaError } from "./index";
import { build, evaluate, evaluateAs, firstError } from "./testing";

const schema = {
  inputs: {
    "audio.bass": "float",
    "audio.bands": { type: "float", length: 4, default: [1, 2, 3, 4] },
    "palette.fg": { type: "colour", default: [1, 0.5, 0] },
    "camera.target": "vec2",
  },
  outputs: {
    "camera.zoom": { type: "float", default: 1, min: 0.1, max: 10 },
    "camera.pos": "vec2",
    "wave.colour": "colour",
    "wave.dir": "vec3",
  },
} as const;

describe("types", () => {
  it("infers vector types from constructors", () => {
    expect(evaluateAs("vec2", "vec2(1, 2)")).toEqual([1, 2]);
    expect(evaluateAs("vec2", "vec2(3)")).toEqual([3, 3]);
    expect(evaluateAs("vec3", "vec3(vec2(1, 2), 3)")).toEqual([1, 2, 3]);
    expect(evaluateAs("vec3", "vec3(1, vec2(2, 3))")).toEqual([1, 2, 3]);
    expect(evaluateAs("colour", "rgb(0.1, 0.2, 0.3)")).toEqual([0.1, 0.2, 0.3]);
    expect(evaluateAs("colour", "colour(vec3(1, 0, 0))")).toEqual([1, 0, 0]);
    expect(evaluateAs("vec3", "vec3(rgb(1, 0, 1))")).toEqual([1, 0, 1]);
  });

  it("broadcasts floats over vectors in arithmetic", () => {
    expect(evaluateAs("vec2", "vec2(1, 2) * 2 + 1")).toEqual([3, 5]);
    expect(evaluateAs("vec2", "1 - vec2(1, 2)")).toEqual([0, -1]);
    expect(evaluateAs("vec3", "vec3(1, 2, 3) * vec3(2)")).toEqual([2, 4, 6]);
    expect(evaluateAs("vec2", "-vec2(1, -2)")).toEqual([-1, 2]);
    expect(evaluateAs("colour", "rgb(0.5) * 2")).toEqual([1, 1, 1]);
  });

  it("supports swizzles", () => {
    expect(evaluate("vec3(1, 2, 3).z")).toBe(3);
    expect(evaluateAs("vec2", "vec3(1, 2, 3).zx")).toEqual([3, 1]);
    expect(evaluateAs("vec3", "vec2(1, 2).yxy")).toEqual([2, 1, 2]);
    expect(evaluateAs("colour", "rgb(1, 2, 3).bgr")).toEqual([3, 2, 1]);
    expect(evaluateAs("vec2", "rgb(1, 2, 3).rg")).toEqual([1, 2]);
    expect(evaluate("palette.fg.g", schema)).toBe(0.5);
  });

  it("rejects invalid swizzles", () => {
    expect(firstError("frame { camera.zoom = vec2(1, 2).z }", schema).message).toMatch(
      /'\.z' is not a swizzle of a vec2 \(components: x, y\)/,
    );
    expect(firstError("frame { camera.zoom = rgb(1, 2, 3).x }", schema).message).toMatch(/components: r, g, b/);
    expect(firstError("frame { camera.zoom = (1).x }", schema).message).toMatch(/a float has no components/);
    expect(firstError("frame { camera.pos = vec2(1, 2).xxxx }", schema).message).toMatch(/more than 3/);
  });

  it("rejects mixing vector types", () => {
    expect(firstError("frame { wave.dir = vec3(1) + rgb(1) }", schema).message).toMatch(
      /cannot combine a vec3 and a colour with '\+'/,
    );
    expect(firstError("frame { wave.dir = vec3(1) + vec2(1) }", schema).message).toMatch(/vec3 and a vec2/);
  });

  it("checks assignment types", () => {
    expect(firstError("frame { camera.zoom = vec2(1) }", schema).message).toMatch(
      /cannot assign a vec2 to 'camera.zoom', which is a float/,
    );
    expect(firstError("frame { wave.colour = vec3(1) }", schema).message).toMatch(/vec3 to 'wave.colour'/);
    expect(firstError("state p = vec2(0)\nframe { p = 1 }", schema).message).toMatch(/a float to 'p'/);
    expect(firstError("frame { let a = 1\n a = vec2(1) }", schema).message).toMatch(/to 'a'/);
  });

  it("allows compound assignment with broadcasting", () => {
    const program = build("state p = vec2(1, 2)\nframe { p *= 3\n p += vec2(1)\n camera.pos = p }", schema);
    program.runFrame();
    expect(program.output("camera.pos")).toEqual([4, 7]);
  });

  it("requires float operands for comparisons, logic and conditions", () => {
    expect(firstError("frame { camera.zoom = vec2(1) < 2 }", schema).message).toMatch(/compares floats/);
    expect(firstError("frame { camera.zoom = vec2(1) && 1 }", schema).message).toMatch(/needs float operands/);
    expect(firstError("frame { camera.zoom = !vec2(1) }", schema).message).toMatch(/'!' needs a float/);
    expect(firstError("frame { camera.zoom = if(vec2(1), 1, 2) }", schema).message).toMatch(/condition must be a float/);
    expect(firstError("frame { camera.zoom = if(1, 1, vec2(2)) }", schema).message).toMatch(/different types/);
    expect(firstError("frame { camera.zoom = if(1, 2) }", schema).message).toMatch(/expects 3 arguments/);
  });

  it("checks built-in signatures", () => {
    expect(firstError("frame { camera.zoom = sin(1, 2) }", schema).message).toMatch(/sin\(\) expects 1 argument, got 2/);
    expect(firstError("frame { camera.zoom = vec2(1, 2, 3).x }", schema).message).toMatch(/needs 2 components/);
    expect(firstError("frame { camera.zoom = cross(vec2(1), vec2(1)).x }", schema).message).toMatch(/expects \(vec3, vec3\)/);
    expect(firstError("frame { camera.zoom = mix(vec2(1), vec3(1), 0).x }", schema).message).toMatch(/mix vec2 and vec3/);
    expect(firstError("frame { camera.zoom = noise(rgb(1)) }", schema).message).toMatch(/noise\(\) has no form/);
    expect(firstError("frame { camera.zoom = foo(1) }", schema).message).toMatch(/unknown function 'foo'/);
    expect(firstError("frame { camera.zoom = pi(1) }", schema).message).toMatch(/'pi' is not a function/);
    expect(firstError("frame { camera.zoom = sin }", schema).message).toMatch(/'sin' is a function/);
  });

  it("resolves inputs, outputs and arrays", () => {
    expect(evaluate("audio.bands[2]", schema)).toBe(3);
    expect(evaluate("audio.bands[-5] + audio.bands[99]", schema)).toBe(5);
    expect(evaluate("audio.bands[1.9]", schema)).toBe(2);
    expect(firstError("frame { camera.zoom = audio.bands }", schema).message).toMatch(/is an array/);
    expect(firstError("frame { camera.zoom = audio.bass[0] }", schema).message).toMatch(/only array inputs/);
    expect(firstError("frame { camera.zoom = audio.bands[vec2(0)] }", schema).message).toMatch(/index must be a float/);
    expect(firstError("frame { camera.zoom = audio.nope }", schema).message).toMatch(/unknown input or output 'audio.nope'/);
    expect(firstError("frame { camera.zoom = nope }", schema).message).toMatch(/unknown name 'nope'/);
    expect(firstError("frame { audio.bass = 1 }", schema).message).toMatch(/is an input and cannot be assigned/);
    expect(firstError("frame { camera.pos.x = 1 }", schema).message).toMatch(/cannot assign to a component/);
  });

  it("reports which pass a name belongs to", () => {
    const withElements = { ...schema, elements: { seg: { maxCount: 4, inputs: { "seg.t": "float" } } } } as const;
    expect(firstError("init { let a = camera.zoom }", withElements).message).toMatch(/frame output/);
    expect(firstError("frame { let a = seg.t }", withElements).message).toMatch(/only available in 'each seg'/);
    expect(firstError("each seg { camera.zoom = 1 }", withElements).message).toMatch(/frame output/);
    expect(firstError("each pt { }", withElements).message).toMatch(/unknown element kind 'pt' \(known: seg\)/);
  });

  it("guards names against clashes", () => {
    expect(firstError("state sin = 1", schema).message).toMatch(/built-in name/);
    expect(firstError("state pi = 1", schema).message).toMatch(/built-in name/);
    expect(firstError("state audio = 1", schema).message).toMatch(/already used by inputs or outputs/);
    expect(firstError("state a = 1\nstate a = 2", schema).message).toMatch(/already defined/);
    expect(firstError("state a = 1\nframe { let a = 2 }", schema).message).toMatch(/already defined/);
    expect(firstError("frame { let b = b }", schema).message).toMatch(/unknown name 'b'/);
  });

  it("collects several errors with positions", () => {
    const result = compile("frame {\n  let a = nope\n  let b = vec2(1) + vec3(1)\n}", schema);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errors.map((e) => [e.line, e.column])).toEqual([
      [2, 11],
      [3, 11],
    ]);
  });

  it("validates the schema", () => {
    expect(() => compile("", { inputs: { "bad name": "float" } })).toThrow(SchemaError);
    expect(() => compile("", { inputs: { a: "int" as never } })).toThrow(/unknown type/);
    expect(() => compile("", { inputs: { a: "float" }, outputs: { a: "float" } })).toThrow(/more than once/);
    expect(() => compile("", { outputs: { a: { type: "float", min: 2, max: 1 } } })).toThrow(/invalid range/);
    expect(() => compile("", { outputs: { a: { type: "vec2", default: [1] } } })).toThrow(/invalid default/);
    expect(() => compile("", { elements: { each: { maxCount: 1 } } })).toThrow(/invalid element kind/);
    expect(() => compile("", { elements: { seg: { maxCount: -1 } } })).toThrow(/invalid maxCount/);
    expect(() => compile("", { inputs: { a: { type: "vec2", length: 3 } } })).toThrow(/must be float/);
  });

  it("describes the program's typed interface", () => {
    const program = build(
      "state t = 0\nframe { t += audio.bass\n camera.zoom = 1 + t }",
      { ...schema, elements: { seg: { maxCount: 8, inputs: { "seg.t": "float" }, outputs: { "seg.y": "float" } } } },
    );
    expect([...program.inputs.keys()]).toEqual(["audio.bass"]);
    expect(program.outputs.get("camera.zoom")).toEqual({ type: "float", default: 1, assigned: true });
    expect(program.outputs.get("camera.pos")?.assigned).toBe(false);
    expect([...program.state]).toEqual([["t", "float"]]);
    expect(program.passes).toEqual({ init: false, frame: true, each: [] });
    expect(program.elements.get("seg")?.hasPass).toBe(false);
  });
});
