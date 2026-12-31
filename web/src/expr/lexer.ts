import type { Limits } from "./types";

export type TokenKind = "number" | "ident" | "punct" | "eof";

export interface Token {
  readonly kind: TokenKind;
  readonly text: string;
  readonly value: number;
  readonly start: number;
  readonly end: number;
  readonly newline: boolean;
}

export class ExprError extends Error {
  readonly offset: number;
  readonly length: number;

  constructor(message: string, offset: number, length = 1) {
    super(message);
    this.name = "ExprError";
    this.offset = offset;
    this.length = Math.max(1, length);
  }
}

const PUNCTUATION = [
  "&&",
  "||",
  "==",
  "!=",
  "<=",
  ">=",
  "+=",
  "-=",
  "*=",
  "/=",
  "+",
  "-",
  "*",
  "/",
  "%",
  "<",
  ">",
  "!",
  "=",
  "(",
  ")",
  "{",
  "}",
  "[",
  "]",
  ",",
  ".",
  ";",
];

const NUMBER = /(?:[0-9]+\.?[0-9]*|\.[0-9]+)(?:[eE][+-]?[0-9]+)?/y;
const IDENT = /[A-Za-z_][A-Za-z0-9_]*/y;

function isDigit(code: number): boolean {
  return code >= 48 && code <= 57;
}

function isIdentChar(code: number): boolean {
  return isDigit(code) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95;
}

function describeChar(source: string, offset: number): string {
  const code = source.codePointAt(offset) ?? 0;
  if (code >= 32 && code < 127) return `'${String.fromCodePoint(code)}'`;
  return `U+${code.toString(16).toUpperCase().padStart(4, "0")}`;
}

export function tokenize(source: string, limits: Limits): Token[] {
  if (source.length > limits.maxSourceLength) {
    throw new ExprError(
      `source is too long (${source.length} characters, limit ${limits.maxSourceLength})`,
      limits.maxSourceLength,
    );
  }
  const tokens: Token[] = [];
  let i = 0;
  let newline = false;
  const push = (kind: TokenKind, text: string, value: number, start: number): void => {
    tokens.push({ kind, text, value, start, end: start + text.length, newline });
    newline = false;
  };
  while (i < source.length) {
    const code = source.charCodeAt(i);
    if (code === 10) {
      newline = true;
      i++;
      continue;
    }
    if (code === 32 || code === 9 || code === 13) {
      i++;
      continue;
    }
    if (code === 47 && source.charCodeAt(i + 1) === 47) {
      while (i < source.length && source.charCodeAt(i) !== 10) i++;
      continue;
    }
    if (code === 47 && source.charCodeAt(i + 1) === 42) {
      const close = source.indexOf("*/", i + 2);
      if (close < 0) throw new ExprError("unterminated block comment", i, 2);
      if (source.slice(i, close).includes("\n")) newline = true;
      i = close + 2;
      continue;
    }
    const start = i;
    if (isDigit(code) || (code === 46 && isDigit(source.charCodeAt(i + 1)))) {
      NUMBER.lastIndex = i;
      const match = NUMBER.exec(source);
      const text = match?.[0] ?? "";
      i += text.length;
      if (i < source.length && (isIdentChar(source.charCodeAt(i)) || source.charCodeAt(i) === 46)) {
        throw new ExprError(`invalid number '${source.slice(start, i + 1)}'`, start, i + 1 - start);
      }
      const value = Number(text);
      if (!Number.isFinite(value)) throw new ExprError(`number '${text}' is too large`, start, text.length);
      push("number", text, value, start);
      continue;
    }
    if (isIdentChar(code)) {
      IDENT.lastIndex = i;
      const text = IDENT.exec(source)?.[0] ?? "";
      if (text.length > limits.maxIdentifierLength) {
        throw new ExprError(
          `name is too long (${text.length} characters, limit ${limits.maxIdentifierLength})`,
          start,
          text.length,
        );
      }
      i += text.length;
      push("ident", text, 0, start);
      continue;
    }
    const punct = PUNCTUATION.find((p) => source.startsWith(p, i));
    if (punct === undefined) throw new ExprError(`unexpected character ${describeChar(source, i)}`, i);
    i += punct.length;
    push("punct", punct, 0, start);
  }
  push("eof", "", 0, source.length);
  return tokens;
}

export function lineColumn(source: string, offset: number): { line: number; column: number } {
  let line = 1;
  let lineStart = 0;
  const end = Math.min(Math.max(0, offset), source.length);
  for (let i = 0; i < end; i++) {
    if (source.charCodeAt(i) === 10) {
      line++;
      lineStart = i + 1;
    }
  }
  return { line, column: end - lineStart + 1 };
}
