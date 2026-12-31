import type { RuntimeDiagnostic, Value } from "./types";

export class BudgetExceeded extends Error {
  constructor() {
    super("expression work budget exceeded");
    this.name = "BudgetExceeded";
  }
}

const BUDGET_EXCEEDED = new BudgetExceeded();

const MAX_DIAGNOSTIC_TARGETS = 64;

export class Rt {
  work = 0;
  inputs: Value[] = [];
  state: Value[] = [];
  elementState: Value[] = [];
  locals: Value[] = [];
  outputs: Value[] = [];
  rng = 0;
  seed = 0;
  private readonly counts = new Map<string, number>();
  private dropped = 0;

  report(target: string): void {
    const count = this.counts.get(target);
    if (count !== undefined) this.counts.set(target, count + 1);
    else if (this.counts.size < MAX_DIAGNOSTIC_TARGETS) this.counts.set(target, 1);
    else this.dropped++;
  }

  drain(): RuntimeDiagnostic[] {
    const out: RuntimeDiagnostic[] = [];
    for (const [target, count] of this.counts) out.push({ kind: "non-finite", target, count });
    if (this.dropped > 0) out.push({ kind: "non-finite", target: "*", count: this.dropped });
    this.counts.clear();
    this.dropped = 0;
    return out;
  }
}

export type Fn = (r: Rt) => Value;
export type Exec = (r: Rt) => void;

export function tick(r: Rt): void {
  if (--r.work < 0) throw BUDGET_EXCEEDED;
}

export function spend(r: Rt, cost: number): void {
  r.work -= cost;
  if (r.work < 0) throw BUDGET_EXCEEDED;
}

export function truthy(value: number): boolean {
  return value !== 0 && value === value;
}

export function keepFinite(value: Value, previous: Value, r: Rt, target: string): Value {
  if (typeof value === "number") {
    if (Number.isFinite(value)) return value;
    r.report(target);
    return typeof previous === "number" && Number.isFinite(previous) ? previous : 0;
  }
  let bad = false;
  for (const component of value) if (!Number.isFinite(component)) bad = true;
  if (!bad) return value;
  r.report(target);
  return value.map((component, i) => {
    if (Number.isFinite(component)) return component;
    const fallback = typeof previous === "number" ? previous : previous[i];
    return fallback !== undefined && Number.isFinite(fallback) ? fallback : 0;
  });
}

export function clampOutput(
  value: Value,
  fallback: Value,
  min: number,
  max: number,
  r: Rt,
  target: string,
): Value {
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      r.report(target);
      return fallback;
    }
    return value < min ? min : value > max ? max : value;
  }
  let reported = false;
  return value.map((component, i) => {
    if (!Number.isFinite(component)) {
      if (!reported) r.report(target);
      reported = true;
      return typeof fallback === "number" ? fallback : (fallback[i] ?? 0);
    }
    return component < min ? min : component > max ? max : component;
  });
}
