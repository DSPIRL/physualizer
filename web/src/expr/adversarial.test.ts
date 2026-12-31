import { describe, expect, it } from "vitest";
import { compile, DEFAULT_LIMITS, type Schema } from "./index";
import { build, errorsOf, evaluate, evaluateAs, firstError } from "./testing";

const schema = {
  inputs: {
    "audio.bass": "float",
    "audio.bands": { type: "float", length: 4 },
  },
  outputs: {
    out: { type: "float", default: 0.5 },
    pos: { type: "vec2", default: [0.25, 0.75] },
  },
  elements: {
    p: { maxCount: 1000, inputs: { "p.x": "float" }, outputs: { "p.y": { type: "float", default: 7 } } },
  },
} as const satisfies Schema;

function lcg(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

describe("nesting and size limits", () => {
  it("rejects deep parentheses without overflowing the stack", () => {
    const source = `frame { out = ${"(".repeat(30000)}1${")".repeat(30000)} }`;
    const error = firstError(source, schema);
    expect(error.message).toMatch(/nested too deeply/);
  });

  it("rejects long unary chains", () => {
    expect(firstError(`frame { out = ${"-".repeat(50000)}1 }`, schema).message).toMatch(/nested too deeply/);
    expect(firstError(`frame { out = ${"!".repeat(50000)}1 }`, schema).message).toMatch(/nested too deeply/);
  });

  it("rejects deep left-associative chains", () => {
    expect(firstError(`frame { out = 1${" + 1".repeat(5000)} }`, schema).message).toMatch(/nested too deeply/);
  });

  it("rejects deeply nested calls and long member chains", () => {
    expect(firstError(`frame { out = ${"abs(".repeat(5000)}1${")".repeat(5000)} }`, schema).message).toMatch(/nested too deeply/);
    expect(firstError(`frame { out = audio${".bass".repeat(5000)} }`, schema).message).toMatch(/nested too deeply/);
    expect(firstError(`frame { out = audio.bands[${"audio.bands[".repeat(5000)}0${"]".repeat(5001)} }`, schema).message).toMatch(
      /nested too deeply/,
    );
  });

  it("accepts nesting up to the limit and runs it", () => {
    const depth = DEFAULT_LIMITS.maxDepth - 2;
    expect(evaluate(`${"(".repeat(depth)}1${")".repeat(depth)}`)).toBe(1);
    expect(evaluate(`1${" + 1".repeat(depth - 2)}`)).toBe(depth - 1);
  });

  it("rejects sources over the length limit", () => {
    const error = firstError(`frame { out = 1 }${" ".repeat(DEFAULT_LIMITS.maxSourceLength)}`, schema);
    expect(error.message).toMatch(/source is too long/);
  });

  it("rejects programs with too many nodes", () => {
    const wide = `frame { out = max(${"1,".repeat(25000)}1) }`;
    expect(wide.length).toBeLessThan(DEFAULT_LIMITS.maxSourceLength);
    expect(firstError(wide, schema).message).toMatch(/program is too large \(more than 20000 nodes\)/);
    expect(firstError("frame { out = 1 + 2 + 3 }", schema, { limits: { maxNodes: 4 } }).message).toMatch(/too large/);
  });

  it("honours tighter limits but never looser ones", () => {
    expect(firstError("frame { out = ((1)) }", schema, { limits: { maxDepth: 2 } }).message).toMatch(/nested too deeply/);
    const deep = `frame { out = ${"(".repeat(200)}1${")".repeat(200)} }`;
    expect(firstError(deep, schema, { limits: { maxDepth: 1e9 } }).message).toMatch(/nested too deeply/);
    expect(firstError("frame { out = 1 }", schema, { limits: { maxSourceLength: 5 } }).message).toMatch(/too long/);
  });

  it("rejects very long names", () => {
    expect(firstError(`frame { let ${"a".repeat(1000)} = 1 }`, schema).message).toMatch(/name is too long/);
  });

  it("limits state and local counts", () => {
    const states = Array.from({ length: DEFAULT_LIMITS.maxStates + 1 }, (_, i) => `state s${i} = 0`).join("\n");
    expect(errorsOf(states, schema).some((m) => /too many state variables/.test(m))).toBe(true);
    const locals = Array.from({ length: DEFAULT_LIMITS.maxLocals + 1 }, (_, i) => `let l${i} = 0`).join("\n");
    expect(errorsOf(`frame {\n${locals}\n}`, schema).some((m) => /too many local variables/.test(m))).toBe(true);
  });

  it("caps the number of reported errors", () => {
    const lines = Array.from({ length: 500 }, (_, i) => `let a${i} = nope${i}`).join("\n");
    expect(errorsOf(`frame {\n${lines}\n}`, schema)).toHaveLength(DEFAULT_LIMITS.maxErrors);
  });

  it("refuses non-text sources", () => {
    expect(compile(42 as unknown as string, schema).ok).toBe(false);
  });
});

describe("work budget", () => {
  const heavy = `frame { out = ${Array.from({ length: 50 }, () => "noise(vec3(audio.bass, 1, 2))").join(" + ")} }`;

  it("disables the program when the frame budget runs out", () => {
    const program = build(`state n = 0\n${heavy.replace("frame {", "frame { n += 1\n")}`, schema, { budget: { frame: 200 } });
    const result = program.runFrame();
    expect(result).toEqual({ ok: false, reason: "budget", pass: "frame" });
    expect(program.status).toBe("disabled");
    expect(program.output("out")).toBe(0.5);
    expect(program.runFrame()).toEqual({ ok: false, reason: "disabled", pass: "frame" });
    expect(program.runEach("p", 1)).toEqual({ ok: false, reason: "disabled", pass: "each" });
    expect(program.reset()).toEqual({ ok: false, reason: "disabled", pass: "init" });
  });

  it("reports the work used when it fits", () => {
    const program = build(heavy, schema, { budget: { frame: 100000 } });
    const result = program.runFrame();
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.work).toBeGreaterThan(50 * 16);
  });

  it("charges the init budget for state initialisers and init", () => {
    const init = `state big = ${Array.from({ length: 100 }, () => "rand()").join(" + ")}`;
    expect(build(init, schema, { budget: { init: 50 } }).reset()).toEqual({ ok: false, reason: "budget", pass: "init" });
    expect(build(init, schema, { budget: { init: 50 } }).runFrame()).toEqual({ ok: false, reason: "budget", pass: "init" });
  });

  it("shares one budget across all elements of a pass", () => {
    const program = build("each p { p.y = sin(p.x) * cos(p.x) + noise(p.x) }", schema, { budget: { each: 5000 } });
    expect(program.runEach("p", 10).ok).toBe(true);
    expect(program.runEach("p", 1000)).toEqual({ ok: false, reason: "budget", pass: "each" });
    expect(program.status).toBe("disabled");
  });

  it("shares the each budget across the passes of one frame", () => {
    const program = build("each p { p.y = sin(p.x) * cos(p.x) + noise(p.x) }", schema, { budget: { each: 5000 } });
    const used = program.runEach("p", 10);
    if (!used.ok) throw new Error("first pass failed");
    const passes = Math.ceil(5000 / used.work);
    expect(program.runFrame().ok).toBe(true);
    for (let i = 0; i < passes - 1; i++) expect(program.runEach("p", 10).ok).toBe(true);
    expect(program.runEach("p", 10)).toEqual({ ok: false, reason: "budget", pass: "each" });
  });

  it("bounds the worst case: maximum nodes per pass cannot exceed the budget silently", () => {
    const lines = Array.from({ length: 400 }, (_, i) => `let v${i} = noise(vec3(${i}, audio.bass, 1)) * 2 + ${i}`).join("\n");
    const program = build(`frame {\n${lines}\n}`, schema, { budget: { frame: 5000 } });
    expect(program.runFrame().ok).toBe(false);
  });

  it("treats invalid budget options as defaults", () => {
    const program = build("frame { out = 1 }", schema, { budget: { frame: Number.NaN, each: -5 } });
    expect(program.runFrame().ok).toBe(true);
    expect(program.runEach("p", 3).ok).toBe(true);
  });
});

describe("work budget charging", () => {
  const nested =
    "frame { out = if(audio.bass > 0.5, if(audio.bass > 0.8, sin(audio.bass) * 2, noise(vec2(audio.bass, 1))), if(audio.bass < 0.2 && audio.bass > 0.1 || audio.bass == 0.3, 1 + audio.bass, -audio.bass)) }";
  const each = "each p { let t = p.x * 2\np.y = if(t > 1, if(t > 1.5, sin(t) + noise(t), cos(t) * 3), if(t < 0.2 || t > 0.9, t % 0.3, 1)) }";
  const xs = new Map([["p.x", Float64Array.from({ length: 30 }, (_, k) => (k * 0.37) % 2)]]);
  const failed = (pass: string) => ({ ok: false, reason: "budget", pass });

  it("charges nested if() and short-circuits for the branches taken", () => {
    const frame = (bass: number, budget?: number) => {
      const program = build(nested, schema, budget === undefined ? {} : { budget: { frame: budget } });
      program.setInput("audio.bass", bass);
      return program.runFrame();
    };
    for (const [bass, work] of [[0, 18], [0.15, 15], [0.3, 15], [0.6, 19], [0.9, 11]] as const) {
      expect(frame(bass)).toEqual({ ok: true, work });
      expect(frame(bass, work)).toEqual({ ok: true, work });
      expect(frame(bass, work - 1)).toEqual(failed("frame"));
    }
  });

  it("runs out at the same total cost across elements and each passes", () => {
    const passes = (budget: number, count: number) => {
      const program = build(each, schema, { budget: { each: budget } });
      program.runFrame();
      return Array.from({ length: count }, () => program.runEach("p", 30, xs));
    };
    expect(passes(489, 1)).toEqual([{ ok: true, work: 489 }]);
    expect(passes(488, 1)).toEqual([failed("each")]);
    expect(passes(978, 3)).toEqual([{ ok: true, work: 489 }, { ok: true, work: 489 }, failed("each")]);
    expect(passes(977, 2)).toEqual([{ ok: true, work: 489 }, failed("each")]);
  });

  it("stops before the statement that crosses the limit", () => {
    const source = "state a = 0\nstate b = 0\nframe { a += 1\nb = sin(a) + cos(a) + noise(vec2(a, 2))\nout = a }";
    const after = (budget: number) => {
      const program = build(source, schema, { budget: { frame: budget } });
      const result = program.runFrame();
      return { result, a: program.getState("a"), b: program.getState("b") };
    };
    expect(after(20).result).toEqual({ ok: true, work: 20 });
    const full = after(19);
    expect(full.result).toEqual(failed("frame"));
    expect(full.a).toBe(1);
    expect(full.b).not.toBe(0);
    expect(after(18)).toEqual({ result: failed("frame"), a: 1, b: 0 });
    expect(after(2)).toEqual({ result: failed("frame"), a: 1, b: 0 });
    expect(after(1)).toEqual({ result: failed("frame"), a: 0, b: 0 });
  });
});

describe("non-finite values", () => {
  it("propagates NaN through locals and stops it at sinks", () => {
    const program = build("frame { let a = 0 / 0\n let b = a * 2 + 1\n out = b\n pos = vec2(b, 0.1) }", schema);
    program.runFrame();
    expect(program.output("out")).toBe(0.5);
    expect(program.output("pos")).toEqual([0.25, 0.1]);
  });

  it("keeps the last finite state value", () => {
    const program = build("state s = 3\nstate v = vec2(1, 2)\nframe { s = s / 0\n v = vec2(log(0), v.y + 1) }", schema);
    program.runFrame();
    program.runFrame();
    expect(program.getState("s")).toBe(3);
    expect(program.getState("v")).toEqual([1, 4]);
  });

  it("replaces non-finite initial state with zero", () => {
    const program = build("state s = sqrt(-1)\nstate v = vec3(1, 1 / 0, -1 / 0)", schema);
    program.reset();
    expect(program.getState("s")).toBe(0);
    expect(program.getState("v")).toEqual([1, 0, 0]);
  });

  it("treats NaN as false and as index zero", () => {
    expect(evaluate("if(0 / 0, 1, 2)")).toBe(2);
    expect(evaluate("!(0 / 0)")).toBe(1);
    expect(evaluate("(0 / 0) < 1 || (0 / 0) >= 1")).toBe(0);
    expect(evaluate("(0 / 0) == (0 / 0)")).toBe(0);
    expect(evaluate("clamp(0 / 0, 2, 3)")).toBe(2);
    const program = build("frame { out = audio.bands[0 / 0] + audio.bands[1 / 0] }", schema);
    program.setInput("audio.bands", [1, 2, 3, 4]);
    program.runFrame();
    expect(program.output("out")).toBe(5);
  });

  it("falls back for overflow in maths helpers", () => {
    for (const expr of ["pow(10, 400)", "exp(1000)", "1 / 0", "-1 / 0", "log(0)", "sqrt(-1)", "asin(2)", "tan(pi / 2) * 1e300 * 1e300"]) {
      expect(evaluate(expr, schema)).toBe(0);
    }
    expect(evaluateAs("vec2", "normalize(vec2(1e300, 1e300)) * 0 + vec2(1 / 0)")).toEqual([0, 0]);
    expect(evaluateAs("colour", "hsv(0 / 0, 1, 1)")).toEqual([1, 0, 0]);
    expect(evaluateAs("colour", "hsv(1, 0 / 0, 1 / 0)")).toEqual([0, 0, 0]);
  });

  it("falls back per element and keeps element state finite", () => {
    const program = build("each p {\n state k = 1\n k = if(p.index == 1, k / 0, k + 1)\n p.y = if(p.index == 0, 0 / 0, k) }", schema);
    program.runEach("p", 3);
    expect([...(program.elementOutput("p", "p.y") ?? [])]).toEqual([7, 1, 2]);
  });

  it("is never fooled by NaN noise or rand inputs", () => {
    expect(evaluate("noise(0 / 0)")).toBe(0);
    expect(evaluate("noise(vec3(1 / 0))")).toBe(0);
    expect(evaluate("rand(0 / 0)")).toBe(evaluate("rand(0)"));
    expect(evaluate("rand(-0)")).toBe(evaluate("rand(0)"));
  });

  it("keeps all outputs finite under random programs", () => {
    const next = lcg(7);
    const atoms = ["audio.bass", "1", "0", "-1", "1e300", "(0 / 0)", "(1 / 0)", "audio.bands[audio.bass]", "rand()", "pi"];
    const unary = ["sin", "cos", "tan", "sqrt", "log", "exp", "abs", "fract", "noise", "easeInOut", "asin"];
    const binary = ["+", "-", "*", "/", "%", "<", "==", "&&", "||"];
    const gen = (depth: number): string => {
      const roll = next();
      if (depth <= 0 || roll < 0.25) return atoms[Math.floor(next() * atoms.length)] ?? "1";
      if (roll < 0.5) return `${unary[Math.floor(next() * unary.length)]}(${gen(depth - 1)})`;
      if (roll < 0.6) return `if(${gen(depth - 1)}, ${gen(depth - 1)}, ${gen(depth - 1)})`;
      if (roll < 0.7) return `pow(${gen(depth - 1)}, ${gen(depth - 1)})`;
      return `(${gen(depth - 1)} ${binary[Math.floor(next() * binary.length)]} ${gen(depth - 1)})`;
    };
    for (let i = 0; i < 300; i++) {
      const program = build(`state s = ${gen(3)}\nframe { s = ${gen(5)}\n out = s * ${gen(4)}\n pos = vec2(${gen(3)}, s) }`, schema, {
        seed: i,
      });
      program.setInput("audio.bass", next() * 4 - 2);
      for (let f = 0; f < 3; f++) expect(program.runFrame().ok).toBe(true);
      expect(Number.isFinite(program.output("out"))).toBe(true);
      expect(Number.isFinite(program.getState("s"))).toBe(true);
      expect((program.output("pos") as number[]).every(Number.isFinite)).toBe(true);
    }
  });
});

describe("hostile names", () => {
  const hostile = ["__proto__", "constructor", "prototype", "toString", "valueOf", "hasOwnProperty", "__defineGetter__"];

  it("treats prototype names as ordinary unknown names", () => {
    for (const name of hostile) {
      expect(firstError(`frame { out = ${name} }`, schema).message).toBe(`unknown name '${name}'`);
      expect(firstError(`frame { out = ${name}(1) }`, schema).message).toBe(`unknown function '${name}'`);
      expect(firstError(`frame { out = audio.${name} }`, schema).message).toBe(`unknown input or output 'audio.${name}'`);
      expect(firstError(`frame { out = vec2(1).${name}.x }`, schema).message).toMatch(/not a swizzle/);
      expect(firstError(`frame { ${name} = 1 }`, schema).message).toBe(`unknown name '${name}'`);
    }
  });

  it("allows prototype names as state and locals without polluting objects", () => {
    for (const name of hostile) {
      const program = build(`state ${name} = 2\nframe { let x_${name} = ${name} * 2\n ${name} += x_${name}\n out = ${name} }`, schema);
      program.runFrame();
      expect(program.output("out")).toBe(6);
      expect(program.getState(name)).toBe(6);
    }
    const probe: Record<string, unknown> = {};
    expect(probe["polluted"]).toBeUndefined();
    expect(Object.getPrototypeOf(probe)).toBe(Object.prototype);
    expect(typeof Object.prototype.toString).toBe("function");
    expect({}.constructor).toBe(Object);
  });

  it("accepts prototype names from a JSON schema safely", () => {
    const parsed = JSON.parse(
      '{"inputs":{"__proto__":"float","constructor.x":"float"},"outputs":{"toString":"float"},"elements":{"__proto__":{"maxCount":2,"outputs":{"__proto__.y":"float"}}}}',
    ) as Schema;
    const program = build(
      "frame { toString = __proto__ + constructor.x }\neach __proto__ { __proto__.y = __proto__.index + 1 }",
      parsed,
    );
    expect(program.setInput("__proto__", 2)).toBe(true);
    expect(program.setInput("constructor.x", 3)).toBe(true);
    program.runFrame();
    expect(program.output("toString")).toBe(5);
    program.runEach("__proto__", 2);
    expect([...(program.elementOutput("__proto__", "__proto__.y") ?? [])]).toEqual([1, 2]);
    expect(({} as Record<string, unknown>)["y"]).toBeUndefined();
  });

  it("never resolves inherited properties through the public API", () => {
    const program = build("frame { out = 1 }", schema);
    for (const name of hostile) {
      expect(program.setInput(name, 1)).toBe(false);
      expect(program.output(name)).toBeUndefined();
      expect(program.getState(name)).toBeUndefined();
      expect(() => program.runEach(name, 1)).toThrow(/unknown element kind/);
    }
    const columns = Object.create({ "p.x": [9, 9] }) as Record<string, number[]>;
    const elements = build("each p { p.y = p.x }", schema);
    elements.runEach("p", 2, columns);
    expect([...(elements.elementOutput("p", "p.y") ?? [])]).toEqual([0, 0]);
  });
});

describe("robustness", () => {
  it("never throws on random token soup", () => {
    const next = lcg(99);
    const pieces = ["frame", "init", "each", "p", "state", "let", "{", "}", "(", ")", "[", "]", ",", ".", ";", "\n", "=", "+=", "+", "-", "*", "/", "%", "<", "&&", "||", "!", "if", "x", "out", "pos", "audio", "bass", "bands", "1", "2.5", "vec2", "sin", "rand", "__proto__", "xy"];
    for (let i = 0; i < 2000; i++) {
      const length = 1 + Math.floor(next() * 30);
      let source = "";
      for (let t = 0; t < length; t++) source += `${pieces[Math.floor(next() * pieces.length)]} `;
      const result = compile(source, schema);
      if (result.ok) {
        expect(() => {
          result.program.runFrame();
          result.program.runEach("p", 3);
        }).not.toThrow();
      } else {
        expect(result.errors.length).toBeGreaterThan(0);
        for (const e of result.errors) {
          expect(e.line).toBeGreaterThanOrEqual(1);
          expect(e.column).toBeGreaterThanOrEqual(1);
          expect(e.offset).toBeLessThanOrEqual(source.length);
        }
      }
    }
  });

  it("contains no dynamic code execution", () => {
    const sources = import.meta.glob<string>(["./*.ts", "!./*.test.ts"], { query: "?raw", import: "default", eager: true });
    const files = Object.entries(sources);
    expect(files.length).toBeGreaterThan(5);
    for (const [, text] of files) {
      expect(text).not.toMatch(/\beval\s*\(/);
      expect(text).not.toMatch(/\bFunction\s*\(/);
      expect(text).not.toMatch(/\bimport\s*\(/);
      expect(text).not.toMatch(/\bsetTimeout\s*\(|\bsetInterval\s*\(/);
      expect(text).not.toMatch(/\bReflect\.|\b__proto__\b|\.prototype\b/);
    }
  });
});
