import type { EachPlan, InputPlan, Plan, StatePlan } from "./compiler";
import { BudgetExceeded, Rt } from "./runtime";
import {
  componentCount,
  DEFAULT_BUDGET,
  type Budget,
  type PassName,
  type RunResult,
  type RuntimeDiagnostic,
  type Value,
  type ValueType,
} from "./types";

export interface InputInfo {
  readonly type: ValueType;
  readonly length: number;
  readonly element: string | null;
}

export interface OutputInfo {
  readonly type: ValueType;
  readonly default: Value;
  readonly assigned: boolean;
}

export interface ElementInfo {
  readonly maxCount: number;
  readonly hasPass: boolean;
  readonly state: ReadonlyMap<string, ValueType>;
  readonly outputs: ReadonlyMap<string, OutputInfo>;
}

export interface ProgramOptions {
  readonly seed?: number;
  readonly budget?: Partial<Budget>;
  readonly diagnosticIntervalMs?: number;
}

export type ElementColumns = Readonly<Record<string, ArrayLike<number>>> | ReadonlyMap<string, ArrayLike<number>>;

export type ProgramStatus = "fresh" | "ready" | "disabled";

export type InputHandle = InputPlan;

interface ColumnPlan<P> {
  readonly plan: P;
  readonly n: number;
  readonly column: Float64Array;
}

interface ElementStore {
  readonly plan: EachPlan;
  readonly state: Float64Array[];
  readonly outputs: Map<string, Float64Array>;
  readonly fresh: Uint8Array;
  readonly inputPlans: readonly { readonly input: InputPlan; readonly n: number }[];
  readonly inputColumns: (ArrayLike<number> | undefined)[];
  readonly outputPlans: readonly ColumnPlan<EachPlan["outputs"][number]>[];
  readonly statePlans: readonly ColumnPlan<StatePlan>[];
  readonly outputWidths: ReadonlyMap<string, number>;
  readonly stateIndex: ReadonlyMap<string, number>;
  readonly elementState: Value[];
  readonly elementOutputs: Value[];
  count: number;
}

function budgetValue(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value) || value < 0) return fallback;
  return Math.floor(value);
}

function sanitizeInitial(value: Value): Value {
  if (typeof value === "number") return Number.isFinite(value) ? value : 0;
  return value.some((x) => !Number.isFinite(x)) ? value.map((x) => (Number.isFinite(x) ? x : 0)) : value;
}

function readColumn(columns: ElementColumns | undefined, name: string): ArrayLike<number> | undefined {
  if (columns === undefined) return undefined;
  if (columns instanceof Map) return columns.get(name);
  const record = columns as Readonly<Record<string, ArrayLike<number>>>;
  return Object.hasOwn(record, name) ? record[name] : undefined;
}

function pack(column: Float64Array, offset: number, value: Value): void {
  if (typeof value === "number") column[offset] = value;
  else for (let i = 0; i < value.length; i++) column[offset + i] = value[i] ?? 0;
}

function unpack(column: Float64Array, offset: number, n: number): Value {
  if (n === 1) return column[offset] ?? 0;
  const out = new Array<number>(n);
  for (let i = 0; i < n; i++) out[i] = column[offset + i] ?? 0;
  return out;
}

export class Program {
  readonly inputs: ReadonlyMap<string, InputInfo>;
  readonly outputs: ReadonlyMap<string, OutputInfo>;
  readonly state: ReadonlyMap<string, ValueType>;
  readonly elements: ReadonlyMap<string, ElementInfo>;
  readonly passes: { readonly init: boolean; readonly frame: boolean; readonly each: readonly string[] };

  private readonly plan: Plan;
  private readonly rt = new Rt();
  private readonly budget: Budget;
  private readonly inputSlots = new Map<string, InputPlan>();
  private readonly frameOutputSlots = new Map<string, number>();
  private readonly stores = new Map<string, ElementStore>();
  private readonly diagnosticInterval: number;
  private lastDrain = -Infinity;
  private seed: number;
  private current: ProgramStatus = "fresh";
  private frameOutputs: Value[] = [];
  private eachLeft = 0;

  constructor(plan: Plan, options: ProgramOptions = {}) {
    this.plan = plan;
    this.seed = (options.seed ?? 0) >>> 0;
    this.budget = {
      init: budgetValue(options.budget?.init, DEFAULT_BUDGET.init),
      frame: budgetValue(options.budget?.frame, DEFAULT_BUDGET.frame),
      each: budgetValue(options.budget?.each, DEFAULT_BUDGET.each),
    };
    this.eachLeft = this.budget.each;
    this.diagnosticInterval = Math.max(0, options.diagnosticIntervalMs ?? 1000);

    const inputs = new Map<string, InputInfo>();
    this.rt.inputs = new Array<Value>(plan.inputSlots).fill(0);
    for (const input of plan.inputs) {
      this.inputSlots.set(input.name, input);
      this.rt.inputs[input.slot] = input.default;
      if (plan.used.has(input.name)) inputs.set(input.name, { type: input.type, length: input.length, element: null });
    }
    const outputs = new Map<string, OutputInfo>();
    for (const output of plan.outputs) {
      this.frameOutputSlots.set(output.name, output.slot);
      outputs.set(output.name, { type: output.type, default: output.default, assigned: plan.assigned.has(output.name) });
    }
    this.frameOutputs = plan.outputs.map((o) => o.default);

    const elements = new Map<string, ElementInfo>();
    for (const each of plan.each.values()) {
      for (const input of each.inputs) {
        this.rt.inputs[input.slot] = input.default;
        if (plan.used.has(input.name)) inputs.set(input.name, { type: input.type, length: 0, element: each.kind });
      }
      const elementOutputs = new Map<string, OutputInfo>();
      for (const o of each.outputs) {
        elementOutputs.set(o.name, { type: o.type, default: o.default, assigned: each.assigned.has(o.name) });
      }
      elements.set(each.kind, {
        maxCount: each.maxCount,
        hasPass: each.body !== null,
        state: new Map(each.states.map((s) => [s.name, s.type])),
        outputs: elementOutputs,
      });
    }

    this.inputs = inputs;
    this.outputs = outputs;
    this.state = new Map(plan.states.map((s) => [s.name, s.type]));
    this.elements = elements;
    this.passes = {
      init: plan.init !== null,
      frame: plan.frame !== null,
      each: [...plan.each.values()].filter((e) => e.body !== null).map((e) => e.kind),
    };
    this.rt.locals = new Array<Value>(plan.locals).fill(0);
    this.rt.state = new Array<Value>(plan.states.length).fill(0);
  }

  get status(): ProgramStatus {
    return this.current;
  }

  setInput(name: string, value: Value | ArrayLike<number>): boolean {
    const input = this.inputSlots.get(name);
    if (input === undefined) return false;
    return this.setInputAt(input, value);
  }

  inputHandle(name: string): InputHandle | null {
    return this.inputs.has(name) ? (this.inputSlots.get(name) ?? null) : null;
  }

  setInputAt(input: InputHandle, value: Value | ArrayLike<number>): boolean {
    const fallback = input.default;
    if (input.length > 0) {
      if (typeof value === "number") return false;
      const out = new Array<number>(input.length);
      const given = value as ArrayLike<number>;
      for (let i = 0; i < input.length; i++) {
        const x = i < given.length ? given[i] : undefined;
        out[i] = typeof x === "number" && Number.isFinite(x) ? x : ((fallback as readonly number[])[i] ?? 0);
      }
      this.rt.inputs[input.slot] = out;
      return true;
    }
    const n = componentCount(input.type);
    if (n === 1) {
      if (typeof value !== "number") return false;
      this.rt.inputs[input.slot] = Number.isFinite(value) ? value : fallback;
      return true;
    }
    if (typeof value === "number" || value.length !== n) return false;
    const out = new Array<number>(n);
    for (let i = 0; i < n; i++) {
      const x = value[i];
      out[i] = typeof x === "number" && Number.isFinite(x) ? x : ((fallback as readonly number[])[i] ?? 0);
    }
    this.rt.inputs[input.slot] = out;
    return true;
  }

  private fail(pass: PassName, error: unknown): RunResult {
    if (!(error instanceof BudgetExceeded)) throw error;
    this.current = "disabled";
    this.frameOutputs = this.plan.outputs.map((o) => o.default);
    return { ok: false, reason: "budget", pass };
  }

  private disabled(pass: PassName): RunResult {
    return { ok: false, reason: "disabled", pass };
  }

  private initStates(states: readonly StatePlan[], target: Value[]): void {
    for (const state of states) target[state.slot] = sanitizeInitial(state.init(this.rt));
  }

  reset(seed?: number): RunResult {
    if (this.current === "disabled") return this.disabled("init");
    if (seed !== undefined) this.seed = seed >>> 0;
    const rt = this.rt;
    rt.seed = this.seed;
    rt.rng = this.seed;
    rt.work = this.budget.init;
    rt.outputs = [];
    for (const store of this.stores.values()) {
      store.fresh.fill(1);
      store.count = 0;
    }
    this.frameOutputs = this.plan.outputs.map((o) => o.default);
    try {
      this.initStates(this.plan.states, rt.state);
      this.plan.init?.(rt);
    } catch (error) {
      return this.fail("init", error);
    }
    this.current = "ready";
    return { ok: true, work: this.budget.init - rt.work };
  }

  private ensureReady(pass: PassName): RunResult | null {
    if (this.current === "disabled") return this.disabled(pass);
    if (this.current === "fresh") {
      const result = this.reset();
      if (!result.ok) return result;
    }
    return null;
  }

  runFrame(): RunResult {
    const blocked = this.ensureReady("frame");
    if (blocked !== null) return blocked;
    const rt = this.rt;
    const outputs = this.plan.outputs.map((o) => o.default);
    rt.outputs = outputs;
    rt.work = this.budget.frame;
    this.eachLeft = this.budget.each;
    try {
      this.plan.frame?.(rt);
    } catch (error) {
      return this.fail("frame", error);
    }
    this.frameOutputs = outputs;
    return { ok: true, work: this.budget.frame - rt.work };
  }

  output(name: string): Value | undefined {
    const slot = this.frameOutputSlots.get(name);
    return slot === undefined ? undefined : this.frameOutputs[slot];
  }

  getState(name: string): Value | undefined {
    const plan = this.plan.states.find((s) => s.name === name);
    return plan === undefined ? undefined : this.rt.state[plan.slot];
  }

  private store(kind: string): ElementStore {
    const existing = this.stores.get(kind);
    if (existing !== undefined) return existing;
    const plan = this.plan.each.get(kind);
    if (plan === undefined) throw new Error(`unknown element kind '${kind}'`);
    const state = plan.states.map((s) => new Float64Array(plan.maxCount * componentCount(s.type)));
    const outputs = new Map(plan.outputs.map((o) => [o.name, new Float64Array(plan.maxCount * componentCount(o.type))]));
    const inputPlans = plan.inputs
      .filter((i) => i.slot !== plan.indexSlot && i.slot !== plan.countSlot)
      .map((input) => ({ input, n: componentCount(input.type) }));
    const store: ElementStore = {
      plan,
      state,
      outputs,
      fresh: new Uint8Array(plan.maxCount).fill(1),
      inputPlans,
      inputColumns: new Array<ArrayLike<number> | undefined>(inputPlans.length).fill(undefined),
      outputPlans: plan.outputs.map((o) => ({ plan: o, n: componentCount(o.type), column: outputs.get(o.name) as Float64Array })),
      statePlans: plan.states.map((s, i) => ({ plan: s, n: componentCount(s.type), column: state[i] as Float64Array })),
      outputWidths: new Map(plan.outputs.map((o) => [o.name, componentCount(o.type)])),
      stateIndex: new Map(plan.states.map((s, i) => [s.name, i])),
      elementState: new Array<Value>(plan.states.length).fill(0),
      elementOutputs: new Array<Value>(plan.outputs.length).fill(0),
      count: 0,
    };
    this.stores.set(kind, store);
    return store;
  }

  runEach(kind: string, count: number, columns?: ElementColumns): RunResult {
    const store = this.store(kind);
    const blocked = this.ensureReady("each");
    if (blocked !== null) return blocked;
    const plan = store.plan;
    const n = Number.isFinite(count) ? Math.min(Math.max(0, Math.floor(count)), plan.maxCount) : 0;
    if (n < store.count) store.fresh.fill(1, n, store.count);
    store.count = n;
    const rt = this.rt;
    const before = this.eachLeft;
    rt.work = before;
    const { inputPlans, inputColumns, outputPlans, statePlans, elementState } = store;
    const outputs = store.elementOutputs;
    for (let i = 0; i < inputPlans.length; i++) inputColumns[i] = readColumn(columns, (inputPlans[i] as { input: InputPlan }).input.name);
    rt.elementState = elementState;
    rt.outputs = outputs;
    rt.inputs[plan.countSlot] = n;
    try {
      for (let index = 0; index < n; index++) {
        rt.inputs[plan.indexSlot] = index;
        for (let i = 0; i < inputPlans.length; i++) {
          const { input, n: c } = inputPlans[i] as { input: InputPlan; n: number };
          rt.inputs[input.slot] = this.elementInput(input, inputColumns[i], index, c);
        }
        if (store.fresh[index] === 1) {
          this.initStates(plan.states, elementState);
          store.fresh[index] = 0;
        } else {
          for (const { plan: s, n: c, column } of statePlans) elementState[s.slot] = unpack(column, index * c, c);
        }
        for (const { plan: o } of outputPlans) outputs[o.slot] = o.default;
        plan.body?.(rt);
        for (const { plan: s, n: c, column } of statePlans) pack(column, index * c, elementState[s.slot] ?? 0);
        for (const { plan: o, n: c, column } of outputPlans) pack(column, index * c, outputs[o.slot] ?? 0);
      }
    } catch (error) {
      inputColumns.fill(undefined);
      this.eachLeft = 0;
      return this.fail("each", error);
    }
    inputColumns.fill(undefined);
    this.eachLeft = rt.work;
    return { ok: true, work: before - rt.work };
  }

  private elementInput(input: InputPlan, column: ArrayLike<number> | undefined, index: number, n: number): Value {
    const fallback = input.default;
    const base = index * n;
    if (n === 1) {
      const x = column !== undefined && base < column.length ? column[base] : undefined;
      return typeof x === "number" && Number.isFinite(x) ? x : typeof fallback === "number" ? fallback : (fallback[0] ?? 0);
    }
    const out = new Array<number>(n);
    for (let i = 0; i < n; i++) {
      const x = column !== undefined && base + i < column.length ? column[base + i] : undefined;
      out[i] = typeof x === "number" && Number.isFinite(x) ? x : typeof fallback === "number" ? fallback : (fallback[i] ?? 0);
    }
    return out;
  }

  elementOutput(kind: string, name: string): Float64Array | undefined {
    const store = this.store(kind);
    const column = store.outputs.get(name);
    if (column === undefined) return undefined;
    return column.subarray(0, store.count * (store.outputWidths.get(name) ?? 1));
  }

  elementCount(kind: string): number {
    return this.store(kind).count;
  }

  elementState(kind: string, name: string, index: number): Value | undefined {
    const store = this.store(kind);
    const i = store.stateIndex.get(name) ?? -1;
    const plan = store.plan.states[i];
    const column = store.state[i];
    if (plan === undefined || column === undefined || index < 0 || index >= store.count || store.fresh[index] === 1) {
      return undefined;
    }
    const n = componentCount(plan.type);
    return unpack(column, index * n, n);
  }

  resetElement(kind: string, index: number): void {
    const store = this.store(kind);
    if (Number.isInteger(index) && index >= 0 && index < store.fresh.length) store.fresh[index] = 1;
  }

  drainDiagnostics(nowMs: number): RuntimeDiagnostic[] {
    if (nowMs - this.lastDrain < this.diagnosticInterval) return [];
    this.lastDrain = nowMs;
    return this.rt.drain();
  }
}
