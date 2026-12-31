export type ValueType = "float" | "vec2" | "vec3" | "colour";

export type Value = number | readonly number[];

export type PassName = "init" | "frame" | "each";

export interface InputDecl {
  readonly type: ValueType;
  readonly length?: number;
  readonly default?: Value | readonly number[];
}

export interface OutputDecl {
  readonly type: ValueType;
  readonly default?: Value;
  readonly min?: number;
  readonly max?: number;
}

export interface ElementDecl {
  readonly maxCount: number;
  readonly inputs?: Readonly<Record<string, ValueType | InputDecl>>;
  readonly outputs?: Readonly<Record<string, ValueType | OutputDecl>>;
}

export interface Schema {
  readonly inputs?: Readonly<Record<string, ValueType | InputDecl>>;
  readonly outputs?: Readonly<Record<string, ValueType | OutputDecl>>;
  readonly elements?: Readonly<Record<string, ElementDecl>>;
}

export interface Limits {
  readonly maxSourceLength: number;
  readonly maxNodes: number;
  readonly maxDepth: number;
  readonly maxIdentifierLength: number;
  readonly maxStates: number;
  readonly maxLocals: number;
  readonly maxElementCount: number;
  readonly maxArrayLength: number;
  readonly maxErrors: number;
}

export const DEFAULT_LIMITS: Limits = Object.freeze({
  maxSourceLength: 65536,
  maxNodes: 20000,
  maxDepth: 128,
  maxIdentifierLength: 64,
  maxStates: 256,
  maxLocals: 512,
  maxElementCount: 65536,
  maxArrayLength: 4096,
  maxErrors: 20,
});

export interface Budget {
  readonly init: number;
  readonly frame: number;
  readonly each: number;
}

export const DEFAULT_BUDGET: Budget = Object.freeze({
  init: 100_000,
  frame: 100_000,
  each: 2_000_000,
});

export interface Diagnostic {
  readonly message: string;
  readonly offset: number;
  readonly length: number;
  readonly line: number;
  readonly column: number;
}

export interface RuntimeDiagnostic {
  readonly kind: "non-finite";
  readonly target: string;
  readonly count: number;
}

export type RunResult =
  | { readonly ok: true; readonly work: number }
  | { readonly ok: false; readonly reason: "budget" | "disabled"; readonly pass: PassName };

export function componentCount(type: ValueType): number {
  return type === "float" ? 1 : type === "vec2" ? 2 : 3;
}

export function isValueType(value: unknown): value is ValueType {
  return value === "float" || value === "vec2" || value === "vec3" || value === "colour";
}
