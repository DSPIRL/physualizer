import { describe, expect, it } from "vitest";
import { tokenize } from "./lexer";
import { parse } from "./parser";
import { DEFAULT_LIMITS } from "./types";
import { evaluate, firstError } from "./testing";

describe("tokenize", () => {
  it("reads numbers, names and operators", () => {
    const tokens = tokenize("a.b += 1.5e2 * .25 // note\n<= x", DEFAULT_LIMITS);
    expect(tokens.map((t) => t.text)).toEqual(["a", ".", "b", "+=", "1.5e2", "*", ".25", "<=", "x", ""]);
    expect(tokens[4]?.value).toBe(150);
    expect(tokens[7]?.newline).toBe(true);
  });

  it("skips block comments and keeps the line break they contain", () => {
    const tokens = tokenize("a /* one\ntwo */ b", DEFAULT_LIMITS);
    expect(tokens.map((t) => t.text)).toEqual(["a", "b", ""]);
    expect(tokens[1]?.newline).toBe(true);
  });

  it("rejects malformed numbers and stray characters", () => {
    expect(() => tokenize("1.2.3", DEFAULT_LIMITS)).toThrow(/invalid number/);
    expect(() => tokenize("12abc", DEFAULT_LIMITS)).toThrow(/invalid number/);
    expect(() => tokenize("1e999", DEFAULT_LIMITS)).toThrow(/too large/);
    expect(() => tokenize("a @ b", DEFAULT_LIMITS)).toThrow(/unexpected character '@'/);
    expect(() => tokenize("a \u00e9", DEFAULT_LIMITS)).toThrow(/U\+00E9/);
    expect(() => tokenize("/* open", DEFAULT_LIMITS)).toThrow(/unterminated/);
  });
});

describe("parse", () => {
  it("builds passes, state and blocks", () => {
    const ast = parse(
      "state a = 1\nstate b = 2; init { a = 3 }\nframe { let x = a\n b = x }\neach seg { state s = 0\n s = 1 }",
      DEFAULT_LIMITS,
    );
    expect(ast.states.map((s) => s.name)).toEqual(["a", "b"]);
    expect(ast.init?.body).toHaveLength(1);
    expect(ast.frame?.body).toHaveLength(2);
    expect(ast.each[0]?.kind).toBe("seg");
    expect(ast.each[0]?.states).toHaveLength(1);
  });

  it("follows operator precedence and associativity", () => {
    expect(evaluate("1 + 2 * 3")).toBe(7);
    expect(evaluate("(1 + 2) * 3")).toBe(9);
    expect(evaluate("10 - 4 - 3")).toBe(3);
    expect(evaluate("16 / 4 / 2")).toBe(2);
    expect(evaluate("-2 * -3")).toBe(6);
    expect(evaluate("1 + 2 < 4 && 2 > 1")).toBe(1);
    expect(evaluate("0 || 0 && 1")).toBe(0);
    expect(evaluate("1 == 1 != 0")).toBe(1);
    expect(evaluate("!0 + 1")).toBe(2);
  });

  it("continues expressions across lines inside brackets only", () => {
    expect(evaluate("(1\n + 2)")).toBe(3);
    expect(evaluate("max(1,\n 5)")).toBe(5);
    expect(firstError("frame {\n  let x = 1\n  + 2\n}").message).toMatch(/expected an assignment/);
  });

  it("requires statement separators", () => {
    expect(firstError("frame { let a = 1 let b = 2 }").message).toMatch(/expected ';' or a new line/);
  });

  it("reports positions as line and column", () => {
    const error = firstError("frame {\n  let x = 1 +\n}");
    expect(error.line).toBe(3);
    expect(error.column).toBe(1);
    expect(error.message).toMatch(/expected a value but found '}'/);
  });

  it("rejects duplicate and unknown top-level blocks", () => {
    expect(firstError("frame {}\nframe {}").message).toMatch(/duplicate 'frame'/);
    expect(firstError("each a {}\neach a {}").message).toMatch(/duplicate 'each a'/);
    expect(firstError("loop {}").message).toMatch(/expected 'state', 'init', 'frame' or 'each'/);
    expect(firstError("frame { x = 1").message).toMatch(/missing '}'/);
  });

  it("restricts where state is declared", () => {
    expect(firstError("frame { state x = 1 }").message).toMatch(/top level or at the start of an 'each'/);
    expect(firstError("each seg { let a = 1\n state x = 1 }").message).toMatch(/before the other statements/);
  });

  it("rejects reserved words as names", () => {
    expect(firstError("state let = 1").message).toMatch(/reserved word/);
    expect(firstError("frame { let if = 1 }").message).toMatch(/reserved word/);
  });

  it("only allows calls to built-in names and assignment to names", () => {
    expect(firstError("frame { let a = vec2(1, 2)(3) }").message).toMatch(/only built-in functions can be called/);
    expect(firstError("frame { 1 = 2 }").message).toMatch(/only names can be assigned/);
    expect(firstError("frame { sin(1) = 2 }").message).toMatch(/only names can be assigned/);
    expect(firstError("frame { sin(1) }").message).toMatch(/expected an assignment/);
  });

  it("accepts true and false as 1 and 0", () => {
    expect(evaluate("true + true + false")).toBe(2);
  });
});
