import { BUILTINS, CONSTANTS } from "./builtins";
import { ExprError, lineColumn } from "./lexer";
import { KEYWORDS, pathSegments, type Ast, type BinaryOp, type Block, type Expr, type StateDecl, type Stmt } from "./parser";
import { clampOutput, keepFinite, spend, tick, truthy, type Exec, type Fn, type Rt } from "./runtime";
import type { NormalElement, NormalInput, NormalOutput, NormalSchema } from "./schema";
import { componentCount, type Diagnostic, type Limits, type Value, type ValueType } from "./types";

type CType = ValueType | "invalid";

interface C {
  readonly type: CType;
  readonly fn: Fn;
  readonly constant?: number;
}

function constantFloat(value: number): C {
  return {
    type: "float",
    constant: value,
    fn: (r) => {
      tick(r);
      return value;
    },
  };
}

function floatOp(op: BinaryOp, a: Fn, b: Fn, left: number | undefined, right: number | undefined): Fn {
  if (right !== undefined) {
    switch (op) {
      case "+":
        return (r) => {
          tick(r);
          return (a(r) as number) + right;
        };
      case "-":
        return (r) => {
          tick(r);
          return (a(r) as number) - right;
        };
      case "*":
        return (r) => {
          tick(r);
          return (a(r) as number) * right;
        };
      case "/":
        return (r) => {
          tick(r);
          return (a(r) as number) / right;
        };
    }
  }
  if (left !== undefined) {
    switch (op) {
      case "+":
        return (r) => {
          tick(r);
          return left + (b(r) as number);
        };
      case "-":
        return (r) => {
          tick(r);
          return left - (b(r) as number);
        };
      case "*":
        return (r) => {
          tick(r);
          return left * (b(r) as number);
        };
      case "/":
        return (r) => {
          tick(r);
          return left / (b(r) as number);
        };
    }
  }
  switch (op) {
    case "+":
      return (r) => {
        tick(r);
        return (a(r) as number) + (b(r) as number);
      };
    case "-":
      return (r) => {
        tick(r);
        return (a(r) as number) - (b(r) as number);
      };
    case "*":
      return (r) => {
        tick(r);
        return (a(r) as number) * (b(r) as number);
      };
    case "/":
      return (r) => {
        tick(r);
        return (a(r) as number) / (b(r) as number);
      };
    default: {
      const f = ARITHMETIC[op] as (x: number, y: number) => number;
      return (r) => {
        tick(r);
        return f(a(r) as number, b(r) as number);
      };
    }
  }
}

const INVALID: C = { type: "invalid", fn: () => 0 };

interface InputBinding {
  readonly kind: "input";
  readonly name: string;
  readonly type: ValueType;
  readonly length: number;
  readonly slot: number;
}

interface StateBinding {
  readonly kind: "state" | "elementState";
  readonly name: string;
  readonly type: ValueType;
  readonly slot: number;
  readonly writable: boolean;
}

interface LocalBinding {
  readonly kind: "local";
  readonly name: string;
  readonly type: ValueType;
  readonly slot: number;
}

interface OutputBinding {
  readonly kind: "output";
  readonly name: string;
  readonly type: ValueType;
  readonly slot: number;
  readonly decl: NormalOutput;
}

type Binding = InputBinding | StateBinding | LocalBinding | OutputBinding;

class Scope {
  private readonly names = new Map<string, Binding>();
  private readonly parent: Scope | null;
  readonly hints: ReadonlyMap<string, string>;

  constructor(parent: Scope | null, hints?: ReadonlyMap<string, string>) {
    this.parent = parent;
    this.hints = hints ?? parent?.hints ?? new Map();
  }

  get(name: string): Binding | undefined {
    return this.names.get(name) ?? this.parent?.get(name);
  }

  set(binding: Binding): void {
    this.names.set(binding.name, binding);
  }
}

export interface InputPlan {
  readonly name: string;
  readonly type: ValueType;
  readonly length: number;
  readonly slot: number;
  readonly default: Value;
}

export interface StatePlan {
  readonly name: string;
  readonly type: ValueType;
  readonly slot: number;
  readonly init: Fn;
}

export interface OutputPlan {
  readonly name: string;
  readonly type: ValueType;
  readonly slot: number;
  readonly default: Value;
}

export interface EachPlan {
  readonly kind: string;
  readonly maxCount: number;
  readonly inputs: readonly InputPlan[];
  readonly indexSlot: number;
  readonly countSlot: number;
  readonly states: readonly StatePlan[];
  readonly outputs: readonly OutputPlan[];
  readonly body: Exec | null;
  readonly assigned: ReadonlySet<string>;
}

export interface Plan {
  readonly inputs: readonly InputPlan[];
  readonly inputSlots: number;
  readonly used: ReadonlySet<string>;
  readonly states: readonly StatePlan[];
  readonly init: Exec | null;
  readonly frame: Exec | null;
  readonly outputs: readonly OutputPlan[];
  readonly assigned: ReadonlySet<string>;
  readonly each: ReadonlyMap<string, EachPlan>;
  readonly locals: number;
}

class TooManyErrors extends Error {}

const SWIZZLE_SETS: Readonly<Record<ValueType, string>> = {
  float: "",
  vec2: "xy",
  vec3: "xyz",
  colour: "rgb",
};

const ARITHMETIC: Readonly<Record<string, (a: number, b: number) => number>> = {
  "+": (a, b) => a + b,
  "-": (a, b) => a - b,
  "*": (a, b) => a * b,
  "/": (a, b) => a / b,
  "%": (a, b) => a - b * Math.floor(a / b),
};

const COMPARISON: Readonly<Record<string, (a: number, b: number) => boolean>> = {
  "<": (a, b) => a < b,
  "<=": (a, b) => a <= b,
  ">": (a, b) => a > b,
  ">=": (a, b) => a >= b,
  "==": (a, b) => a === b,
  "!=": (a, b) => a !== b,
};

function sequence(execs: readonly Exec[]): Exec {
  return (r) => {
    for (const exec of execs) exec(r);
  };
}

function article(type: string): string {
  return /^[aeiou]/.test(type) ? `an ${type}` : `a ${type}`;
}

export class Compiler {
  readonly errors: Diagnostic[] = [];
  private readonly source: string;
  private readonly limits: Limits;
  private readonly schema: NormalSchema;
  private readonly namespaces = new Set<string>();
  private readonly used = new Set<string>();
  private inputSlots = 0;
  private stateSlots = 0;
  private localSlots = 0;
  private maxLocals = 0;
  private assigned = new Set<string>();

  constructor(source: string, schema: NormalSchema, limits: Limits) {
    this.source = source;
    this.schema = schema;
    this.limits = limits;
    const names: string[] = [];
    for (const i of schema.inputs) names.push(i.name);
    for (const o of schema.outputs) names.push(o.name);
    for (const e of schema.elements.values()) {
      for (const i of e.inputs) names.push(i.name);
      for (const o of e.outputs) names.push(o.name);
    }
    for (const name of names) this.namespaces.add(name.split(".")[0] ?? name);
  }

  private error(message: string, start: number, end: number): void {
    const { line, column } = lineColumn(this.source, start);
    this.errors.push({ message, offset: start, length: Math.max(1, end - start), line, column });
    if (this.errors.length >= this.limits.maxErrors) throw new TooManyErrors();
  }

  private invalid(message: string, node: { start: number; end: number }): C {
    this.error(message, node.start, node.end);
    return INVALID;
  }

  compile(ast: Ast): Plan | null {
    try {
      return this.program(ast);
    } catch (error) {
      if (error instanceof TooManyErrors) return null;
      throw error;
    }
  }

  private inputBindings(inputs: readonly NormalInput[]): { bindings: InputBinding[]; plans: InputPlan[] } {
    const bindings: InputBinding[] = [];
    const plans: InputPlan[] = [];
    for (const input of inputs) {
      const slot = this.inputSlots++;
      bindings.push({ kind: "input", name: input.name, type: input.type, length: input.length, slot });
      plans.push({ name: input.name, type: input.type, length: input.length, slot, default: input.default });
    }
    return { bindings, plans };
  }

  private outputBindings(outputs: readonly NormalOutput[]): { bindings: OutputBinding[]; plans: OutputPlan[] } {
    const bindings = outputs.map(
      (decl, slot): OutputBinding => ({ kind: "output", name: decl.name, type: decl.type, slot, decl }),
    );
    const plans = outputs.map((decl, slot): OutputPlan => ({ name: decl.name, type: decl.type, slot, default: decl.default }));
    return { bindings, plans };
  }

  private hints(pass: "init" | "frame" | string): Map<string, string> {
    const hints = new Map<string, string>();
    for (const element of this.schema.elements.values()) {
      if (element.kind === pass) continue;
      for (const item of [...element.inputs, ...element.outputs]) {
        hints.set(item.name, `'${item.name}' is only available in 'each ${element.kind}'`);
      }
    }
    if (pass !== "frame") {
      for (const o of this.schema.outputs) {
        hints.set(o.name, `'${o.name}' is a frame output and is only available in 'frame'`);
      }
    }
    return hints;
  }

  private program(ast: Ast): Plan {
    const globalInputs = this.inputBindings(this.schema.inputs);
    const root = new Scope(null, new Map());
    for (const b of globalInputs.bindings) root.set(b);

    const initRoot = new Scope(root, this.hints("init"));
    const states: StateBinding[] = [];
    const statePlans: StatePlan[] = [];
    const stateScope = new Scope(initRoot);
    for (const decl of ast.states) {
      const plan = this.stateDecl(decl, stateScope, "state");
      if (plan === null) continue;
      states.push(plan.binding);
      statePlans.push(plan.plan);
      stateScope.set(plan.binding);
    }

    let init: Exec | null = null;
    if (ast.init !== null) init = this.block(ast.init, new Scope(stateScope));

    const frameRoot = new Scope(root, this.hints("frame"));
    for (const s of states) frameRoot.set(s);
    const frameOutputs = this.outputBindings(this.schema.outputs);
    for (const o of frameOutputs.bindings) frameRoot.set(o);
    let frame: Exec | null = null;
    const frameAssigned = new Set<string>();
    if (ast.frame !== null) {
      this.assigned = frameAssigned;
      frame = this.block(ast.frame, new Scope(frameRoot));
    }

    const each = new Map<string, EachPlan>();
    for (const element of this.schema.elements.values()) {
      const block = ast.each.find((b) => b.kind === element.kind) ?? null;
      each.set(element.kind, this.eachPlan(element, block, root, states));
    }
    for (const block of ast.each) {
      if (!this.schema.elements.has(block.kind)) {
        const known = [...this.schema.elements.keys()];
        this.error(
          `unknown element kind '${block.kind}'${known.length > 0 ? ` (known: ${known.join(", ")})` : ""}`,
          block.kindStart,
          block.kindEnd,
        );
      }
    }

    return {
      inputs: globalInputs.plans,
      inputSlots: this.inputSlots,
      used: this.used,
      states: statePlans,
      init,
      frame,
      outputs: frameOutputs.plans,
      assigned: frameAssigned,
      each,
      locals: this.maxLocals,
    };
  }

  private eachPlan(
    element: NormalElement,
    block: (Block & { kind: string }) | null,
    root: Scope,
    states: readonly StateBinding[],
  ): EachPlan {
    const inputs = this.inputBindings(element.inputs);
    const scope = new Scope(root, this.hints(element.kind));
    for (const b of inputs.bindings) scope.set(b);
    for (const s of states) scope.set({ ...s, writable: false });
    const outputs = this.outputBindings(element.outputs);
    const indexSlot = inputs.plans.find((p) => p.name === `${element.kind}.index`)?.slot ?? 0;
    const countSlot = inputs.plans.find((p) => p.name === `${element.kind}.count`)?.slot ?? 0;
    const assigned = new Set<string>();
    if (block === null) {
      return {
        kind: element.kind,
        maxCount: element.maxCount,
        inputs: inputs.plans,
        indexSlot,
        countSlot,
        states: [],
        outputs: outputs.plans,
        body: null,
        assigned,
      };
    }
    const savedStateSlots = this.stateSlots;
    this.stateSlots = 0;
    const statePlans: StatePlan[] = [];
    for (const decl of block.states) {
      const plan = this.stateDecl(decl, scope, "elementState");
      if (plan === null) continue;
      statePlans.push(plan.plan);
      scope.set(plan.binding);
    }
    this.stateSlots = savedStateSlots;
    const bodyScope = new Scope(scope);
    for (const o of outputs.bindings) bodyScope.set(o);
    this.assigned = assigned;
    const body = this.block(block, new Scope(bodyScope));
    return {
      kind: element.kind,
      maxCount: element.maxCount,
      inputs: inputs.plans,
      indexSlot,
      countSlot,
      states: statePlans,
      outputs: outputs.plans,
      body,
      assigned,
    };
  }

  private stateDecl(
    decl: StateDecl,
    scope: Scope,
    kind: "state" | "elementState",
  ): { binding: StateBinding; plan: StatePlan } | null {
    const value = this.expr(decl.value, scope);
    if (!this.checkNewName(decl.name, decl, scope)) return null;
    if (this.stateSlots >= this.limits.maxStates) {
      this.error(`too many state variables (limit ${this.limits.maxStates})`, decl.start, decl.end);
      return null;
    }
    if (value.type === "invalid") return null;
    const slot = this.stateSlots++;
    const binding: StateBinding = { kind, name: decl.name, type: value.type, slot, writable: true };
    return { binding, plan: { name: decl.name, type: value.type, slot, init: value.fn } };
  }

  private checkNewName(name: string, node: { start: number; end: number }, scope: Scope): boolean {
    let problem: string | null = null;
    if (KEYWORDS.has(name)) problem = `'${name}' is a reserved word`;
    else if (BUILTINS.has(name) || CONSTANTS.has(name)) problem = `'${name}' is a built-in name`;
    else if (this.namespaces.has(name)) problem = `'${name}' is already used by inputs or outputs`;
    else if (scope.get(name) !== undefined) problem = `'${name}' is already defined`;
    if (problem !== null) this.error(problem, node.start, node.end);
    return problem === null;
  }

  private block(block: Block, scope: Scope): Exec {
    const saved = this.localSlots;
    const execs: Exec[] = [];
    for (const stmt of block.body) {
      const exec = this.stmt(stmt, scope);
      if (exec !== null) execs.push(exec);
    }
    this.localSlots = saved;
    return sequence(execs);
  }

  private stmt(stmt: Stmt, scope: Scope): Exec | null {
    if (stmt.k === "let") {
      const value = this.expr(stmt.value, scope);
      if (!this.checkNewName(stmt.name, stmt, scope)) return null;
      if (this.localSlots >= this.limits.maxLocals) {
        this.error(`too many local variables (limit ${this.limits.maxLocals})`, stmt.start, stmt.end);
        return null;
      }
      if (value.type === "invalid") return null;
      const slot = this.localSlots++;
      this.maxLocals = Math.max(this.maxLocals, this.localSlots);
      scope.set({ kind: "local", name: stmt.name, type: value.type, slot });
      const fn = value.fn;
      return (r) => {
        r.locals[slot] = fn(r);
      };
    }
    const target = this.target(stmt.target, scope);
    let value = this.expr(stmt.value, scope);
    if (target === null || value.type === "invalid") return null;
    if (stmt.op !== "=") {
      const op = stmt.op.slice(0, 1) as BinaryOp;
      value = this.arithmetic(op, { type: target.type, fn: this.read(target) }, value, stmt.value);
      if (value.type === "invalid") return null;
    }
    if (value.type !== target.type) {
      this.error(
        `cannot assign ${article(value.type)} to '${target.name}', which is ${article(target.type)}`,
        stmt.value.start,
        stmt.value.end,
      );
      return null;
    }
    const fn = value.fn;
    const slot = target.slot;
    const name = target.name;
    switch (target.kind) {
      case "local":
        return (r) => {
          r.locals[slot] = fn(r);
        };
      case "state":
        return (r) => {
          r.state[slot] = keepFinite(fn(r), r.state[slot] ?? 0, r, name);
        };
      case "elementState":
        return (r) => {
          r.elementState[slot] = keepFinite(fn(r), r.elementState[slot] ?? 0, r, name);
        };
      case "output": {
        const { default: fallback, min, max } = target.decl;
        this.assigned.add(name);
        return (r) => {
          r.outputs[slot] = clampOutput(fn(r), fallback, min, max, r, name);
        };
      }
    }
  }

  private target(expr: Expr, scope: Scope): Exclude<Binding, InputBinding> | null {
    const segments = pathSegments(expr);
    if (segments === null) {
      this.error("only names can be assigned", expr.start, expr.end);
      return null;
    }
    const full = segments.join(".");
    const binding = scope.get(full);
    if (binding === undefined) {
      for (let k = segments.length - 1; k >= 1; k--) {
        if (scope.get(segments.slice(0, k).join(".")) !== undefined) {
          this.error(`cannot assign to a component of '${segments.slice(0, k).join(".")}'; assign the whole value`, expr.start, expr.end);
          return null;
        }
      }
      this.unknown(segments, expr, scope);
      return null;
    }
    if (binding.kind === "input") {
      this.error(`'${full}' is an input and cannot be assigned`, expr.start, expr.end);
      return null;
    }
    if ((binding.kind === "state" || binding.kind === "elementState") && !binding.writable) {
      this.error(`state '${full}' is read-only in 'each' blocks`, expr.start, expr.end);
      return null;
    }
    return binding;
  }

  private read(binding: Binding): Fn {
    const slot = binding.slot;
    switch (binding.kind) {
      case "input":
        return (r) => {
          tick(r);
          return r.inputs[slot] as Value;
        };
      case "state":
        return (r) => {
          tick(r);
          return r.state[slot] as Value;
        };
      case "elementState":
        return (r) => {
          tick(r);
          return r.elementState[slot] as Value;
        };
      case "local":
        return (r) => {
          tick(r);
          return r.locals[slot] as Value;
        };
      case "output":
        return (r) => {
          tick(r);
          return r.outputs[slot] as Value;
        };
    }
  }

  private unknown(segments: readonly string[], node: Expr, scope: Scope): C {
    for (let k = segments.length; k >= 1; k--) {
      const hint = scope.hints.get(segments.slice(0, k).join("."));
      if (hint !== undefined) return this.invalid(hint, node);
    }
    const root = segments[0] ?? "";
    if (segments.length === 1 && BUILTINS.has(root)) return this.invalid(`'${root}' is a function; call it with ( )`, node);
    if (this.namespaces.has(root)) return this.invalid(`unknown input or output '${segments.join(".")}'`, node);
    return this.invalid(`unknown name '${root}'`, node);
  }

  private expr(expr: Expr, scope: Scope): C {
    switch (expr.k) {
      case "number":
        return constantFloat(expr.value);
      case "name":
      case "member":
        return this.path(expr, scope);
      case "index":
        return this.index(expr, scope);
      case "call":
        return this.call(expr, scope);
      case "unary":
        return this.unary(expr, scope);
      case "binary":
        return this.binary(expr, scope);
    }
  }

  private path(expr: Expr & { k: "name" | "member" }, scope: Scope): C {
    const segments = pathSegments(expr);
    if (segments === null) {
      if (expr.k !== "member") return INVALID;
      return this.swizzle(this.expr(expr.object, scope), expr.name, expr);
    }
    for (let k = segments.length; k >= 1; k--) {
      const binding = scope.get(segments.slice(0, k).join("."));
      if (binding === undefined) continue;
      if (binding.kind === "input") {
        this.used.add(binding.name);
        if (binding.length > 0) {
          return this.invalid(`'${binding.name}' is an array; read it with ${binding.name}[index]`, expr);
        }
      }
      const base: C = { type: binding.type, fn: this.read(binding) };
      const rest = segments.slice(k);
      if (rest.length === 0) return base;
      if (rest.length === 1) return this.swizzle(base, rest[0] ?? "", expr);
      return this.invalid(`'${segments.join(".")}' is not a known name`, expr);
    }
    if (segments.length === 1) {
      const constant = CONSTANTS.get(segments[0] ?? "");
      if (constant !== undefined) return constantFloat(constant);
    }
    return this.unknown(segments, expr, scope);
  }

  private swizzle(base: C, letters: string, node: Expr): C {
    if (base.type === "invalid") return INVALID;
    if (base.type === "float") return this.invalid(`a float has no components (found '.${letters}')`, node);
    const set = SWIZZLE_SETS[base.type];
    const indices: number[] = [];
    for (const letter of letters) {
      const index = set.indexOf(letter);
      if (index < 0) {
        const list = set.split("").join(", ");
        return this.invalid(`'.${letters}' is not a swizzle of ${article(base.type)} (components: ${list})`, node);
      }
      indices.push(index);
    }
    if (letters.length > 3) return this.invalid(`swizzle '.${letters}' has more than 3 components`, node);
    const fn = base.fn;
    if (indices.length === 1) {
      const i = indices[0] ?? 0;
      return {
        type: "float",
        fn: (r) => {
          tick(r);
          return (fn(r) as readonly number[])[i] ?? 0;
        },
      };
    }
    const type: ValueType = indices.length === 2 ? "vec2" : base.type === "colour" ? "colour" : "vec3";
    return {
      type,
      fn: (r) => {
        tick(r);
        const v = fn(r) as readonly number[];
        return indices.map((i) => v[i] ?? 0);
      },
    };
  }

  private index(expr: Expr & { k: "index" }, scope: Scope): C {
    const segments = pathSegments(expr.object);
    const binding = segments === null ? undefined : scope.get(segments.join("."));
    const index = this.expr(expr.index, scope);
    if (binding === undefined || binding.kind !== "input" || binding.length === 0) {
      if (segments !== null && binding === undefined) return this.unknown(segments, expr.object, scope);
      return this.invalid("only array inputs can be indexed", expr.object);
    }
    this.used.add(binding.name);
    if (index.type === "invalid") return INVALID;
    if (index.type !== "float") return this.invalid(`an index must be a float, not ${article(index.type)}`, expr.index);
    const slot = binding.slot;
    const last = binding.length - 1;
    const fn = index.fn;
    return {
      type: "float",
      fn: (r) => {
        tick(r);
        const raw = fn(r) as number;
        const i = raw >= 0 ? (raw <= last ? Math.floor(raw) : last) : 0;
        return (r.inputs[slot] as readonly number[])[i] ?? 0;
      },
    };
  }

  private call(expr: Expr & { k: "call" }, scope: Scope): C {
    if (expr.callee === "if") return this.conditional(expr, scope);
    const args = expr.args.map((a) => this.expr(a, scope));
    const resolver = BUILTINS.get(expr.callee);
    if (resolver === undefined) {
      const bound = scope.get(expr.callee);
      if (bound !== undefined || CONSTANTS.has(expr.callee)) return this.invalid(`'${expr.callee}' is not a function`, expr);
      return this.invalid(`unknown function '${expr.callee}'`, expr);
    }
    const types: ValueType[] = [];
    for (const a of args) {
      if (a.type === "invalid") return INVALID;
      types.push(a.type);
    }
    const resolved = resolver(types);
    if (typeof resolved === "string") return this.invalid(`${expr.callee}() ${resolved}`, expr);
    const { impl, cost } = resolved;
    const fns = args.map((a) => a.fn);
    const n = fns.length;
    const values = new Array<Value>(n).fill(0);
    if (n === 1) {
      const f0 = fns[0] as Fn;
      return {
        type: resolved.type,
        fn: (r) => {
          spend(r, cost);
          values[0] = f0(r);
          return impl(values, r);
        },
      };
    }
    if (n === 2) {
      const f0 = fns[0] as Fn;
      const f1 = fns[1] as Fn;
      return {
        type: resolved.type,
        fn: (r) => {
          spend(r, cost);
          const x = f0(r);
          values[1] = f1(r);
          values[0] = x;
          return impl(values, r);
        },
      };
    }
    if (n === 3) {
      const f0 = fns[0] as Fn;
      const f1 = fns[1] as Fn;
      const f2 = fns[2] as Fn;
      return {
        type: resolved.type,
        fn: (r) => {
          spend(r, cost);
          const x = f0(r);
          const y = f1(r);
          values[2] = f2(r);
          values[0] = x;
          values[1] = y;
          return impl(values, r);
        },
      };
    }
    return {
      type: resolved.type,
      fn: (r) => {
        spend(r, cost);
        const local = new Array<Value>(n);
        for (let i = 0; i < n; i++) local[i] = (fns[i] as Fn)(r);
        return impl(local, r);
      },
    };
  }

  private conditional(expr: Expr & { k: "call" }, scope: Scope): C {
    if (expr.args.length !== 3) return this.invalid(`if() expects 3 arguments (condition, then, else), got ${expr.args.length}`, expr);
    const [condition, then, otherwise] = expr.args.map((a) => this.expr(a, scope)) as [C, C, C];
    if (condition.type === "invalid" || then.type === "invalid" || otherwise.type === "invalid") return INVALID;
    if (condition.type !== "float") {
      return this.invalid(`if() condition must be a float, not ${article(condition.type)}`, expr.args[0] ?? expr);
    }
    if (then.type !== otherwise.type) {
      return this.invalid(`if() branches have different types (${then.type} and ${otherwise.type})`, expr);
    }
    const c = condition.fn;
    const a = then.fn;
    const b = otherwise.fn;
    return {
      type: then.type,
      fn: (r) => {
        tick(r);
        return truthy(c(r) as number) ? a(r) : b(r);
      },
    };
  }

  private unary(expr: Expr & { k: "unary" }, scope: Scope): C {
    const arg = this.expr(expr.arg, scope);
    if (arg.type === "invalid") return INVALID;
    const fn = arg.fn;
    if (expr.op === "+") return arg;
    if (expr.op === "!") {
      if (arg.type !== "float") return this.invalid(`'!' needs a float, not ${article(arg.type)}`, expr);
      return {
        type: "float",
        fn: (r) => {
          tick(r);
          return truthy(fn(r) as number) ? 0 : 1;
        },
      };
    }
    if (arg.type === "float") {
      return {
        type: "float",
        fn: (r) => {
          tick(r);
          return -(fn(r) as number);
        },
      };
    }
    return {
      type: arg.type,
      fn: (r) => {
        tick(r);
        return (fn(r) as readonly number[]).map((x) => -x);
      },
    };
  }

  private binary(expr: Expr & { k: "binary" }, scope: Scope): C {
    const left = this.expr(expr.left, scope);
    const right = this.expr(expr.right, scope);
    if (left.type === "invalid" || right.type === "invalid") return INVALID;
    if (expr.op === "&&" || expr.op === "||") {
      if (left.type !== "float" || right.type !== "float") {
        return this.invalid(`'${expr.op}' needs float operands, got ${left.type} and ${right.type}`, expr);
      }
      const a = left.fn;
      const b = right.fn;
      const and = expr.op === "&&";
      return {
        type: "float",
        fn: (r) => {
          tick(r);
          const first = truthy(a(r) as number);
          if (and ? !first : first) return and ? 0 : 1;
          return truthy(b(r) as number) ? 1 : 0;
        },
      };
    }
    const compare = COMPARISON[expr.op];
    if (compare !== undefined) {
      if (left.type !== "float" || right.type !== "float") {
        return this.invalid(`'${expr.op}' compares floats, got ${left.type} and ${right.type}`, expr);
      }
      const a = left.fn;
      const b = right.fn;
      return {
        type: "float",
        fn: (r) => {
          tick(r);
          return compare(a(r) as number, b(r) as number) ? 1 : 0;
        },
      };
    }
    return this.arithmetic(expr.op, left, right, expr);
  }

  private arithmetic(op: BinaryOp, left: C, right: C, node: { start: number; end: number }): C {
    const f = ARITHMETIC[op];
    if (f === undefined || left.type === "invalid" || right.type === "invalid") return INVALID;
    const a = left.fn;
    const b = right.fn;
    if (left.type === "float" && right.type === "float") {
      if (left.constant !== undefined && right.constant !== undefined) return constantFloat(f(left.constant, right.constant));
      return { type: "float", fn: floatOp(op, a, b, left.constant, right.constant) };
    }
    if (left.type !== "float" && right.type !== "float" && left.type !== right.type) {
      return this.invalid(`cannot combine ${article(left.type)} and ${article(right.type)} with '${op}'`, node);
    }
    const type = left.type === "float" ? right.type : left.type;
    const n = componentCount(type);
    return {
      type,
      fn: (r) => {
        tick(r);
        const x = a(r);
        const y = b(r);
        const out = new Array<number>(n);
        for (let i = 0; i < n; i++) {
          out[i] = f(typeof x === "number" ? x : (x[i] ?? 0), typeof y === "number" ? y : (y[i] ?? 0));
        }
        return out;
      },
    };
  }
}

export function errorDiagnostic(source: string, error: ExprError): Diagnostic {
  const { line, column } = lineColumn(source, error.offset);
  return { message: error.message, offset: error.offset, length: error.length, line, column };
}
