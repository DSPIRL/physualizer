import { KEYWORDS } from "./parser";
import {
  componentCount,
  isValueType,
  type ElementDecl,
  type InputDecl,
  type Limits,
  type OutputDecl,
  type Schema,
  type Value,
  type ValueType,
} from "./types";

export class SchemaError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SchemaError";
  }
}

export interface NormalInput {
  readonly name: string;
  readonly type: ValueType;
  readonly length: number;
  readonly default: Value;
}

export interface NormalOutput {
  readonly name: string;
  readonly type: ValueType;
  readonly default: Value;
  readonly min: number;
  readonly max: number;
}

export interface NormalElement {
  readonly kind: string;
  readonly maxCount: number;
  readonly inputs: readonly NormalInput[];
  readonly outputs: readonly NormalOutput[];
}

export interface NormalSchema {
  readonly inputs: readonly NormalInput[];
  readonly outputs: readonly NormalOutput[];
  readonly elements: ReadonlyMap<string, NormalElement>;
}

const PATH = /^[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*$/;
const IDENT = /^[A-Za-z_][A-Za-z0-9_]*$/;

function entries<T>(record: Readonly<Record<string, T>> | undefined): [string, T][] {
  if (record === undefined) return [];
  if (typeof record !== "object" || record === null) throw new SchemaError("schema sections must be objects");
  return Object.entries(record);
}

function checkPath(name: string, limits: Limits): void {
  if (!PATH.test(name)) throw new SchemaError(`invalid schema name '${name}'`);
  for (const segment of name.split(".")) {
    if (segment.length > limits.maxIdentifierLength) throw new SchemaError(`schema name '${name}' is too long`);
  }
}

function zero(type: ValueType): Value {
  const n = componentCount(type);
  return n === 1 ? 0 : new Array<number>(n).fill(0);
}

export function isValue(type: ValueType, value: unknown): value is Value {
  const n = componentCount(type);
  if (n === 1) return typeof value === "number" && Number.isFinite(value);
  return (
    Array.isArray(value) &&
    value.length === n &&
    value.every((x: unknown) => typeof x === "number" && Number.isFinite(x))
  );
}

function input(name: string, decl: ValueType | InputDecl, limits: Limits): NormalInput {
  checkPath(name, limits);
  const spec: InputDecl = typeof decl === "string" ? { type: decl } : decl;
  if (!isValueType(spec.type)) throw new SchemaError(`input '${name}' has an unknown type`);
  const length = spec.length ?? 0;
  if (!Number.isInteger(length) || length < 0 || length > limits.maxArrayLength) {
    throw new SchemaError(`input '${name}' has an invalid length`);
  }
  if (length > 0 && spec.type !== "float") throw new SchemaError(`array input '${name}' must be float`);
  let fallback: Value;
  if (length > 0) {
    const given = spec.default;
    if (given === undefined) fallback = new Array<number>(length).fill(0);
    else if (Array.isArray(given) && given.length === length && given.every((x) => Number.isFinite(x))) {
      fallback = Object.freeze([...given]);
    } else throw new SchemaError(`input '${name}' has an invalid default`);
  } else {
    const given = spec.default;
    if (given === undefined) fallback = zero(spec.type);
    else if (isValue(spec.type, given)) fallback = typeof given === "number" ? given : Object.freeze([...given]);
    else throw new SchemaError(`input '${name}' has an invalid default`);
  }
  return { name, type: spec.type, length, default: fallback };
}

function output(name: string, decl: ValueType | OutputDecl, limits: Limits): NormalOutput {
  checkPath(name, limits);
  const spec: OutputDecl = typeof decl === "string" ? { type: decl } : decl;
  if (!isValueType(spec.type)) throw new SchemaError(`output '${name}' has an unknown type`);
  const min = spec.min ?? -Infinity;
  const max = spec.max ?? Infinity;
  if (Number.isNaN(min) || Number.isNaN(max) || min > max) throw new SchemaError(`output '${name}' has an invalid range`);
  const given = spec.default ?? zero(spec.type);
  if (!isValue(spec.type, given)) throw new SchemaError(`output '${name}' has an invalid default`);
  const clamp = (x: number): number => Math.min(Math.max(x, min), max);
  const fallback = typeof given === "number" ? clamp(given) : Object.freeze(given.map(clamp));
  return { name, type: spec.type, default: fallback, min, max };
}

function element(kind: string, decl: ElementDecl, limits: Limits): NormalElement {
  if (!IDENT.test(kind) || kind.length > limits.maxIdentifierLength || KEYWORDS.has(kind)) {
    throw new SchemaError(`invalid element kind '${kind}'`);
  }
  const maxCount = decl.maxCount;
  if (!Number.isInteger(maxCount) || maxCount < 0 || maxCount > limits.maxElementCount) {
    throw new SchemaError(`element kind '${kind}' has an invalid maxCount`);
  }
  const inputs = entries(decl.inputs).map(([name, d]) => input(name, d, limits));
  if (inputs.some((i) => i.length > 0)) throw new SchemaError(`element inputs of '${kind}' cannot be arrays`);
  for (const builtin of ["index", "count"]) {
    inputs.push({ name: `${kind}.${builtin}`, type: "float", length: 0, default: 0 });
  }
  const outputs = entries(decl.outputs).map(([name, d]) => output(name, d, limits));
  return { kind, maxCount, inputs, outputs };
}

export function normalizeSchema(schema: Schema, limits: Limits): NormalSchema {
  const inputs = entries(schema.inputs).map(([name, d]) => input(name, d, limits));
  const outputs = entries(schema.outputs).map(([name, d]) => output(name, d, limits));
  const elements = new Map<string, NormalElement>();
  for (const [kind, decl] of entries(schema.elements)) elements.set(kind, element(kind, decl, limits));
  const seen = new Set<string>();
  const claim = (name: string): void => {
    if (seen.has(name)) throw new SchemaError(`schema name '${name}' is declared more than once`);
    seen.add(name);
  };
  for (const i of inputs) claim(i.name);
  for (const o of outputs) claim(o.name);
  for (const e of elements.values()) {
    for (const i of e.inputs) claim(i.name);
    for (const o of e.outputs) claim(o.name);
  }
  return { inputs, outputs, elements };
}
