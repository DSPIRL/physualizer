import { describe, expect, it } from "vitest";
import { noise1, noise2, noise3 } from "./noise";
import { build, evaluate, evaluateAs } from "./testing";

describe("helpers", () => {
  it("computes maths functions", () => {
    expect(evaluate("abs(-2) + floor(1.7) + ceil(1.2) + round(2.5)")).toBe(8);
    expect(evaluate("fract(-0.25)")).toBe(0.75);
    expect(evaluate("mod(-1, 3)")).toBe(2);
    expect(evaluate("-1 % 3")).toBe(2);
    expect(evaluate("sqrt(16) + pow(2, 3) + exp(0) + log(1) + log2(8)")).toBe(16);
    expect(evaluate("atan2(1, 0)")).toBeCloseTo(Math.PI / 2);
    expect(evaluate("sin(pi / 2) + cos(0) + tan(0)")).toBeCloseTo(2);
    expect(evaluate("tau")).toBeCloseTo(Math.PI * 2);
    expect(evaluate("min(3, 4) + max(3, 4) + sign(-3)")).toBe(6);
  });

  it("clamps, mixes and steps", () => {
    expect(evaluate("clamp(5, 0, 1)")).toBe(1);
    expect(evaluate("clamp(-5, 0, 1)")).toBe(0);
    expect(evaluate("saturate(1.5)")).toBe(1);
    expect(evaluate("lerp(2, 4, 0.5)")).toBe(3);
    expect(evaluate("mix(2, 4, 0.25)")).toBe(2.5);
    expect(evaluate("step(0.5, 0.4) + step(0.5, 0.5)")).toBe(1);
    expect(evaluate("smoothstep(0, 1, 0.5)")).toBe(0.5);
    expect(evaluate("smoothstep(0, 1, 2)")).toBe(1);
    expect(evaluate("smoothstep(1, 1, 0) + smoothstep(1, 1, 2)")).toBe(1);
    expect(evaluateAs("vec2", "clamp(vec2(-1, 2), 0, 1)")).toEqual([0, 1]);
    expect(evaluateAs("vec2", "mix(vec2(0), vec2(2, 4), vec2(0.5, 0.25))")).toEqual([1, 1]);
  });

  it("eases between 0 and 1", () => {
    for (const name of ["easeIn", "easeOut", "easeInOut", "easeInCubic", "easeOutCubic", "easeInOutCubic", "easeInSine", "easeOutSine", "easeInOutSine"]) {
      expect(evaluate(`${name}(0)`)).toBeCloseTo(0);
      expect(evaluate(`${name}(1)`)).toBeCloseTo(1);
      expect(evaluate(`${name}(-3)`)).toBeCloseTo(0);
      expect(evaluate(`${name}(7)`)).toBeCloseTo(1);
    }
    expect(evaluate("easeInOut(0.5)")).toBeCloseTo(0.5);
  });

  it("does vector geometry", () => {
    expect(evaluate("length(vec2(3, 4))")).toBe(5);
    expect(evaluate("distance(vec3(1, 1, 1), vec3(1, 1, 3))")).toBe(2);
    expect(evaluate("dot(vec2(1, 2), vec2(3, 4))")).toBe(11);
    expect(evaluateAs("vec2", "normalize(vec2(0, 5))")).toEqual([0, 1]);
    expect(evaluateAs("vec2", "normalize(vec2(0))")).toEqual([0, 0]);
    expect(evaluateAs("vec3", "cross(vec3(1, 0, 0), vec3(0, 1, 0))")).toEqual([0, 0, 1]);
    const rotated = evaluateAs("vec2", "rotate(vec2(1, 0), pi / 2)") as number[];
    expect(rotated[0]).toBeCloseTo(0);
    expect(rotated[1]).toBeCloseTo(1);
  });

  it("converts hsv to colour", () => {
    expect(evaluateAs("colour", "hsv(0, 1, 1)")).toEqual([1, 0, 0]);
    expect(evaluateAs("colour", "hsv(1 / 3, 1, 1)")).toEqual([0, 1, expect.closeTo(0, 10)]);
    expect(evaluateAs("colour", "hsv(vec3(2 / 3, 0, 0.5))")).toEqual([0.5, 0.5, 0.5]);
    expect(evaluateAs("colour", "hsv(1.5, 1, 1)")).toEqual([0, 1, 1]);
  });

  it("evaluates if() lazily", () => {
    const schema = { outputs: { a: "float", b: "float" } } as const;
    const program = build(
      "state hits = 0\nframe {\n a = if(1, 10, rand())\n b = if(0, rand(), 20)\n hits = if(0, hits + 1, hits) }",
      schema,
    );
    program.runFrame();
    expect(program.output("a")).toBe(10);
    expect(program.output("b")).toBe(20);
    const stream = build("frame { a = rand() }", schema);
    stream.runFrame();
    const lazy = build("frame { b = if(1, 0, rand())\n a = rand() }", schema);
    lazy.runFrame();
    expect(lazy.output("a")).toBe(stream.output("a"));
  });

  it("short-circuits && and ||", () => {
    const schema = { outputs: { a: "float" } } as const;
    const reference = build("frame { a = rand() }", schema);
    reference.runFrame();
    const program = build("frame { let x = 0 && rand()\n let y = 1 || rand()\n a = rand() + x + y - 1 }", schema);
    program.runFrame();
    expect(program.output("a")).toBe(reference.output("a"));
    expect(evaluate("2 && 3")).toBe(1);
    expect(evaluate("0 || 0")).toBe(0);
  });

  it("generates seeded deterministic random numbers", () => {
    const schema = { outputs: { a: "float", b: "float" } } as const;
    const source = "frame { a = rand()\n b = rand(7) }";
    const first = build(source, schema, { seed: 42 });
    const second = build(source, schema, { seed: 42 });
    const other = build(source, schema, { seed: 43 });
    const sequence = (p: typeof first): number[] => {
      const values: number[] = [];
      for (let i = 0; i < 5; i++) {
        p.runFrame();
        values.push(p.output("a") as number, p.output("b") as number);
      }
      return values;
    };
    const a = sequence(first);
    expect(sequence(second)).toEqual(a);
    expect(sequence(other)).not.toEqual(a);
    expect(new Set(a.filter((_, i) => i % 2 === 0)).size).toBe(5);
    expect(new Set(a.filter((_, i) => i % 2 === 1)).size).toBe(1);
    for (const x of a) {
      expect(x).toBeGreaterThanOrEqual(0);
      expect(x).toBeLessThan(1);
    }
    first.reset();
    expect(sequence(first)).toEqual(a);
    first.reset(43);
    expect(sequence(first)).toEqual(sequence(build(source, schema, { seed: 43 })));
  });

  it("spreads rand() roughly uniformly", () => {
    const program = build("frame { a = rand() }", { outputs: { a: "float" } }, { seed: 1 });
    const buckets = new Array<number>(10).fill(0);
    for (let i = 0; i < 5000; i++) {
      program.runFrame();
      const v = program.output("a") as number;
      buckets[Math.floor(v * 10)]! += 1;
    }
    for (const b of buckets) expect(b).toBeGreaterThan(400);
  });

  it("produces bounded deterministic smooth noise", () => {
    for (let i = 0; i < 2000; i++) {
      const x = (i - 1000) * 0.137;
      const y = i * 0.071;
      for (const v of [noise1(x), noise2(x, y), noise3(x, y, x - y)]) {
        expect(v).toBeGreaterThanOrEqual(-1);
        expect(v).toBeLessThanOrEqual(1);
      }
      expect(Math.abs(noise1(x + 1e-4) - noise1(x))).toBeLessThan(0.01);
      expect(Math.abs(noise2(x + 1e-4, y) - noise2(x, y))).toBeLessThan(0.01);
    }
    expect(noise1(3)).toBe(0);
    expect(noise2(1.5, 2.5)).toBe(noise2(1.5, 2.5));
    expect(new Set([0.3, 1.3, 2.3, 3.3].map(noise1)).size).toBe(4);
    expect(evaluate("noise(0.5)")).toBe(noise1(0.5));
    expect(evaluate("noise(vec2(0.5, 1.5))")).toBe(noise2(0.5, 1.5));
    expect(evaluate("noise(vec3(0.5, 1.5, 2.5))")).toBe(noise3(0.5, 1.5, 2.5));
    expect(Number.isFinite(noise3(1e300, -1e300, 5e15))).toBe(true);
  });
});
