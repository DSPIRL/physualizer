import { hashFloat, nextRandom, noise1, noise2, noise3 } from "./noise";
import type { Rt } from "./runtime";
import { componentCount, type Value, type ValueType } from "./types";

export type Impl = (args: Value[], r: Rt) => Value;

export interface Resolved {
  readonly type: ValueType;
  readonly impl: Impl;
  readonly cost: number;
}

type Resolver = (types: readonly ValueType[]) => Resolved | string;

function component(value: Value, i: number): number {
  return typeof value === "number" ? value : (value[i] ?? 0);
}

function commonType(types: readonly ValueType[]): ValueType | string {
  let result: ValueType = "float";
  for (const type of types) {
    if (type === "float") continue;
    if (result === "float") result = type;
    else if (result !== type) return `arguments mix ${result} and ${type}`;
  }
  return result;
}

function elementwiseImpl(arity: number, n: number, f: (...xs: number[]) => number): Impl {
  if (n === 1) {
    if (arity === 1) return (args) => f(args[0] as number);
    if (arity === 2) return (args) => f(args[0] as number, args[1] as number);
    if (arity === 3) return (args) => f(args[0] as number, args[1] as number, args[2] as number);
  } else {
    if (arity === 1) {
      return (args) => {
        const a = args[0] as Value;
        const out = new Array<number>(n);
        for (let i = 0; i < n; i++) out[i] = f(component(a, i));
        return out;
      };
    }
    if (arity === 2) {
      return (args) => {
        const a = args[0] as Value;
        const b = args[1] as Value;
        const out = new Array<number>(n);
        for (let i = 0; i < n; i++) out[i] = f(component(a, i), component(b, i));
        return out;
      };
    }
    if (arity === 3) {
      return (args) => {
        const a = args[0] as Value;
        const b = args[1] as Value;
        const c = args[2] as Value;
        const out = new Array<number>(n);
        for (let i = 0; i < n; i++) out[i] = f(component(a, i), component(b, i), component(c, i));
        return out;
      };
    }
  }
  const scratch: number[] = new Array<number>(arity).fill(0);
  return (args) => {
    if (n === 1) {
      for (let a = 0; a < arity; a++) scratch[a] = args[a] as number;
      return f(...scratch);
    }
    const out = new Array<number>(n);
    for (let i = 0; i < n; i++) {
      for (let a = 0; a < arity; a++) scratch[a] = component(args[a] as Value, i);
      out[i] = f(...scratch);
    }
    return out;
  };
}

function elementwise(arity: number, f: (...xs: number[]) => number, cost = 1): Resolver {
  return (types) => {
    if (types.length !== arity) return `expects ${arity} argument${arity === 1 ? "" : "s"}, got ${types.length}`;
    const type = commonType(types);
    if (!isType(type)) return type;
    return { type, impl: elementwiseImpl(arity, componentCount(type), f), cost };
  };
}

function isType(value: ValueType | string): value is ValueType {
  return value === "float" || value === "vec2" || value === "vec3" || value === "colour";
}

function exact(signature: readonly ValueType[], type: ValueType, impl: Impl, cost = 1): Resolver {
  return (types) => {
    if (types.length !== signature.length || types.some((t, i) => t !== signature[i])) {
      return `expects (${signature.join(", ")}), got (${types.join(", ")})`;
    }
    return { type, impl, cost };
  };
}

function overloads(...resolvers: Resolver[]): Resolver {
  return (types) => {
    const reasons: string[] = [];
    for (const resolve of resolvers) {
      const result = resolve(types);
      if (typeof result !== "string") return result;
      reasons.push(result);
    }
    return reasons.length === 1 ? (reasons[0] ?? "") : `has no form taking (${types.join(", ")})`;
  };
}

function vectorOnly(f: (v: readonly number[]) => Value, result: (type: ValueType) => ValueType): Resolver {
  return (types) => {
    if (types.length !== 1) return `expects 1 argument, got ${types.length}`;
    const type = types[0] as ValueType;
    if (type === "float") return { type: result(type), impl: (args) => f([args[0] as number]), cost: 1 };
    return { type: result(type), impl: (args) => f(args[0] as readonly number[]), cost: 1 };
  };
}

function pairwise(f: (a: readonly number[], b: readonly number[]) => Value, result: (type: ValueType) => ValueType): Resolver {
  return (types) => {
    if (types.length !== 2) return `expects 2 arguments, got ${types.length}`;
    if (types[0] !== types[1]) return `arguments mix ${types[0]} and ${types[1]}`;
    const type = types[0] as ValueType;
    const wrap = (v: Value): readonly number[] => (typeof v === "number" ? [v] : v);
    return { type: result(type), impl: (args) => f(wrap(args[0] as Value), wrap(args[1] as Value)), cost: 1 };
  };
}

function flatten(args: Value[]): number[] {
  const out: number[] = [];
  for (const arg of args) {
    if (typeof arg === "number") out.push(arg);
    else out.push(...arg);
  }
  return out;
}

function constructor(type: ValueType): Resolver {
  const n = componentCount(type);
  return (types) => {
    if (types.length === 1 && types[0] === "float") {
      return { type, impl: (args) => new Array<number>(n).fill(args[0] as number), cost: 1 };
    }
    let total = 0;
    for (const t of types) total += componentCount(t);
    if (types.length === 0 || total !== n) {
      return `needs ${n} components in total, got ${total} from (${types.join(", ")})`;
    }
    if (types.length === 1) return { type, impl: (args) => args[0] as Value, cost: 1 };
    return { type, impl: flatten, cost: 1 };
  };
}

const clamp = (x: number, lo: number, hi: number): number => (x !== x ? lo : x < lo ? lo : x > hi ? hi : x);
const unit = (x: number): number => (x < 0 ? 0 : x > 1 ? 1 : x);
const fract = (x: number): number => x - Math.floor(x);
const mod = (a: number, b: number): number => a - b * Math.floor(a / b);

function smoothstep(e0: number, e1: number, x: number): number {
  if (e0 === e1) return x < e0 ? 0 : 1;
  const t = unit((x - e0) / (e1 - e0));
  return t * t * (3 - 2 * t);
}

function hsv(h: number, s: number, v: number): number[] {
  const hue = Number.isFinite(h) ? fract(h) * 6 : 0;
  const sat = unit(s);
  const c = v * sat;
  const x = c * (1 - Math.abs(mod(hue, 2) - 1));
  const m = v - c;
  const sector = Math.floor(hue);
  const [r, g, b] =
    sector === 0
      ? [c, x, 0]
      : sector === 1
        ? [x, c, 0]
        : sector === 2
          ? [0, c, x]
          : sector === 3
            ? [0, x, c]
            : sector === 4
              ? [x, 0, c]
              : [c, 0, x];
  return [r + m, g + m, b + m];
}

function length(v: readonly number[]): number {
  let sum = 0;
  for (const x of v) sum += x * x;
  return Math.sqrt(sum);
}

const EASES: Readonly<Record<string, (t: number) => number>> = {
  easeIn: (t) => t * t,
  easeOut: (t) => t * (2 - t),
  easeInOut: (t) => (t < 0.5 ? 2 * t * t : -1 + (4 - 2 * t) * t),
  easeInCubic: (t) => t * t * t,
  easeOutCubic: (t) => 1 - (1 - t) ** 3,
  easeInOutCubic: (t) => (t < 0.5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2),
  easeInSine: (t) => 1 - Math.cos((t * Math.PI) / 2),
  easeOutSine: (t) => Math.sin((t * Math.PI) / 2),
  easeInOutSine: (t) => -(Math.cos(Math.PI * t) - 1) / 2,
};

const table = new Map<string, Resolver>([
  ["abs", elementwise(1, Math.abs)],
  ["sign", elementwise(1, Math.sign)],
  ["floor", elementwise(1, Math.floor)],
  ["ceil", elementwise(1, Math.ceil)],
  ["round", elementwise(1, Math.round)],
  ["fract", elementwise(1, fract)],
  ["sqrt", elementwise(1, Math.sqrt)],
  ["exp", elementwise(1, Math.exp)],
  ["log", elementwise(1, Math.log)],
  ["log2", elementwise(1, Math.log2)],
  ["sin", elementwise(1, Math.sin)],
  ["cos", elementwise(1, Math.cos)],
  ["tan", elementwise(1, Math.tan)],
  ["asin", elementwise(1, Math.asin)],
  ["acos", elementwise(1, Math.acos)],
  ["atan", elementwise(1, Math.atan)],
  ["saturate", elementwise(1, unit)],
  ["atan2", elementwise(2, Math.atan2)],
  ["min", elementwise(2, Math.min)],
  ["max", elementwise(2, Math.max)],
  ["pow", elementwise(2, Math.pow)],
  ["mod", elementwise(2, mod)],
  ["step", elementwise(2, (edge, x) => (x < edge ? 0 : 1))],
  ["clamp", elementwise(3, clamp)],
  ["mix", elementwise(3, (a, b, t) => a + (b - a) * t)],
  ["lerp", elementwise(3, (a, b, t) => a + (b - a) * t)],
  ["smoothstep", elementwise(3, smoothstep)],
  [
    "length",
    vectorOnly(length, () => "float"),
  ],
  [
    "normalize",
    vectorOnly(
      (v) => {
        const len = length(v);
        const out = v.map((x) => (len > 0 ? x / len : 0));
        return out.length === 1 ? (out[0] ?? 0) : out;
      },
      (type) => type,
    ),
  ],
  [
    "distance",
    pairwise(
      (a, b) => length(a.map((x, i) => x - (b[i] ?? 0))),
      () => "float",
    ),
  ],
  [
    "dot",
    pairwise(
      (a, b) => a.reduce((sum, x, i) => sum + x * (b[i] ?? 0), 0),
      () => "float",
    ),
  ],
  [
    "cross",
    exact(["vec3", "vec3"], "vec3", (args) => {
      const [ax, ay, az] = args[0] as readonly number[];
      const [bx, by, bz] = args[1] as readonly number[];
      const a = [ax ?? 0, ay ?? 0, az ?? 0] as const;
      const b = [bx ?? 0, by ?? 0, bz ?? 0] as const;
      return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
    }),
  ],
  [
    "rotate",
    exact(["vec2", "float"], "vec2", (args) => {
      const v = args[0] as readonly number[];
      const angle = args[1] as number;
      const x = v[0] ?? 0;
      const y = v[1] ?? 0;
      const c = Math.cos(angle);
      const s = Math.sin(angle);
      return [x * c - y * s, x * s + y * c];
    }),
  ],
  ["vec2", constructor("vec2")],
  ["vec3", constructor("vec3")],
  ["rgb", constructor("colour")],
  ["colour", constructor("colour")],
  [
    "hsv",
    overloads(
      exact(["float", "float", "float"], "colour", (args) => hsv(args[0] as number, args[1] as number, args[2] as number)),
      exact(["vec3"], "colour", (args) => {
        const v = args[0] as readonly number[];
        return hsv(v[0] ?? 0, v[1] ?? 0, v[2] ?? 0);
      }),
    ),
  ],
  [
    "rand",
    overloads(
      exact([], "float", (_args, r) => {
        const next = nextRandom(r.rng);
        r.rng = next.state;
        return next.value;
      }),
      exact(["float"], "float", (args, r) => hashFloat(r.seed, args[0] as number)),
    ),
  ],
  [
    "noise",
    overloads(
      exact(["float"], "float", (args) => noise1(args[0] as number), 4),
      exact(["vec2"], "float", (args) => {
        const v = args[0] as readonly number[];
        return noise2(v[0] ?? 0, v[1] ?? 0);
      }, 8),
      exact(["vec3"], "float", (args) => {
        const v = args[0] as readonly number[];
        return noise3(v[0] ?? 0, v[1] ?? 0, v[2] ?? 0);
      }, 16),
    ),
  ],
]);

for (const [name, ease] of Object.entries(EASES)) {
  table.set(
    name,
    elementwise(1, (t) => ease(unit(t))),
  );
}

export const BUILTINS: ReadonlyMap<string, Resolver> = table;

export const CONSTANTS: ReadonlyMap<string, number> = new Map([
  ["pi", Math.PI],
  ["tau", Math.PI * 2],
]);
