import { LIMITS } from "../engine/limits";

export type Vec2 = readonly [number, number];

export interface PointDef {
  readonly x: number;
  readonly y: number;
  readonly mass?: number;
  readonly pinned?: boolean;
  readonly radius?: number;
}

export interface LinkDef {
  readonly a: number;
  readonly b: number;
  readonly stiffness?: number;
  readonly length?: number;
}

export interface BendDef {
  readonly a: number;
  readonly b: number;
  readonly c: number;
  readonly stiffness?: number;
  readonly angle?: number;
}

export interface PressureDef {
  readonly lift?: number;
  readonly stiffness?: number;
  readonly kink?: number;
  readonly leak?: number;
  readonly fill?: number;
  readonly vent?: number;
  readonly surge?: number;
  readonly thrust?: number;
  readonly fold?: number;
  readonly hold?: number;
}

export type PressureModel = { readonly [K in keyof PressureDef]-?: number };

export interface BodyDef {
  readonly points: readonly PointDef[];
  readonly links?: readonly LinkDef[];
  readonly bends?: readonly BendDef[];
  readonly damping?: number;
  readonly gravityScale?: number;
  readonly collide?: boolean;
  readonly pressure?: PressureDef;
}

export const MIN_MASS = 0.01;
export const MAX_MASS = 100;
export const MAX_DAMPING = 20;
export const MAX_GRAVITY_SCALE = 10;
export const MAX_POINT_RADIUS = 10;
export const MAX_AIR = 4;
export const MAX_PRESSURE = 4;
export const MAX_LIFT = 50;
export const MAX_THRUST = 50;
export const MAX_PRESSURE_RATE = 120;
const LIFT_SATURATION = 0.25;
const KINK_FLOOR = 0.5;
const SELF_HOPS = 3;
const SELF_REACH = 0.9;
const MAX_SELF_PAIRS = 4096;

export function pressureModel(def: PressureDef): PressureModel {
  return {
    lift: clamp(def.lift, 0, MAX_LIFT, 3),
    stiffness: clamp(def.stiffness, 0, 1, 0.05),
    kink: clamp(def.kink, 0.05, Math.PI, 0.7),
    leak: clamp(def.leak, 0, 1, 0.1),
    fill: clamp(def.fill, 0.1, MAX_PRESSURE_RATE, 30),
    vent: clamp(def.vent, 0.1, MAX_PRESSURE_RATE, 8),
    surge: clamp(def.surge, 0, 4, 1),
    thrust: clamp(def.thrust, 0, MAX_THRUST, 0),
    fold: clamp(def.fold, 0.1, Math.PI, Math.PI),
    hold: clamp(def.hold, 0.01, 10, 0.5),
  };
}

export const finite = (value: unknown, fallback: number): number =>
  typeof value === "number" && Number.isFinite(value) ? value : fallback;

export const clamp = (value: unknown, min: number, max: number, fallback: number): number =>
  Math.max(min, Math.min(max, finite(value, fallback)));

export const extent = (value: unknown): number => clamp(value, -LIMITS.maxSimExtent, LIMITS.maxSimExtent, 0);

export type Pair = [number, number] | Float64Array;

const clamped = new Float64Array(2);

export function clampVector<T extends Pair = [number, number]>(x: number, y: number, max: number, out: T = [0, 0] as T): T {
  const fx = Number.isNaN(x) ? 0 : x;
  const fy = Number.isNaN(y) ? 0 : y;
  const length = Math.hypot(fx, fy);
  if (!Number.isFinite(length)) {
    const sx = Math.sign(fx);
    const sy = Math.sign(fy);
    const norm = Math.hypot(sx, sy) || 1;
    out[0] = (sx / norm) * max;
    out[1] = (sy / norm) * max;
    return out;
  }
  if (length <= max) {
    out[0] = fx;
    out[1] = fy;
    return out;
  }
  const scale = max / length;
  out[0] = fx * scale;
  out[1] = fy * scale;
  return out;
}

const TAU = 2 * Math.PI;

const WRAP_FAST_LIMIT = 1024;

export function wrapAngle(angle: number): number {
  if (!(Math.abs(angle) <= WRAP_FAST_LIMIT)) return Math.atan2(Math.sin(angle), Math.cos(angle));
  let a = angle;
  if (a > Math.PI || a < -Math.PI) {
    a -= TAU * Math.round(a / TAU);
    if (a > Math.PI) a -= TAU;
    else if (a < -Math.PI) a += TAU;
  }
  return a;
}

export function signedAngle(ax: number, ay: number, bx: number, by: number, cx: number, cy: number): number {
  const ux = ax - bx;
  const uy = ay - by;
  const vx = cx - bx;
  const vy = cy - by;
  return Math.atan2(ux * vy - uy * vx, ux * vx + uy * vy);
}

const validIndex = (index: unknown, count: number): index is number =>
  typeof index === "number" && Number.isInteger(index) && index >= 0 && index < count;

export class Body {
  asleep = false;
  readonly pointCount: number;
  readonly linkCount: number;
  readonly bendCount: number;
  readonly x: Float64Array;
  readonly y: Float64Array;
  readonly px: Float64Array;
  readonly py: Float64Array;
  readonly ox: Float64Array;
  readonly oy: Float64Array;
  readonly restX: Float64Array;
  readonly restY: Float64Array;
  readonly pinX: Float64Array;
  readonly pinY: Float64Array;
  readonly invMass: Float64Array;
  readonly mass: Float64Array;
  readonly radius: Float64Array;
  readonly pinned: Uint8Array;
  readonly fx: Float64Array;
  readonly fy: Float64Array;
  readonly linkA: Uint32Array;
  readonly linkB: Uint32Array;
  readonly linkLength: Float64Array;
  readonly linkStiffness: ArrayLike<number>;
  private readonly linkStiffnessValues: Float64Array;
  readonly bendA: Uint32Array;
  readonly bendB: Uint32Array;
  readonly bendC: Uint32Array;
  readonly bendAngle: Float64Array;
  readonly bendStiffness: ArrayLike<number>;
  private readonly bendStiffnessValues: Float64Array;
  readonly linkStep: Float64Array;
  readonly bendStep: Float64Array;
  stiffnessDirty = true;
  readonly parent: Int32Array;
  readonly children: Uint16Array;
  readonly restTurn: Float64Array;
  readonly pressure: Float64Array;
  readonly open: Float64Array;
  readonly clear: Float64Array;
  readonly pfx: Float64Array;
  readonly pfy: Float64Array;
  readonly model: PressureModel | null;
  readonly pairA: Uint16Array;
  readonly pairB: Uint16Array;
  readonly pairDistance: Float64Array;
  air = 1;
  surge = 0;
  forceX = 0;
  forceY = 0;
  damping: number;
  gravityScale: number;
  collide: boolean;
  resets = 0;

  constructor(def: BodyDef) {
    const points = def.points;
    const n = points.length;
    this.pointCount = n;
    this.x = new Float64Array(n);
    this.y = new Float64Array(n);
    this.px = new Float64Array(n);
    this.py = new Float64Array(n);
    this.ox = new Float64Array(n);
    this.oy = new Float64Array(n);
    this.restX = new Float64Array(n);
    this.restY = new Float64Array(n);
    this.pinX = new Float64Array(n);
    this.pinY = new Float64Array(n);
    this.invMass = new Float64Array(n);
    this.mass = new Float64Array(n);
    this.radius = new Float64Array(n);
    this.pinned = new Uint8Array(n);
    this.fx = new Float64Array(n);
    this.fy = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      const p = points[i];
      const x = extent(p?.x);
      const y = extent(p?.y);
      this.restX[i] = x;
      this.restY[i] = y;
      this.pinX[i] = x;
      this.pinY[i] = y;
      const mass = clamp(p?.mass, MIN_MASS, MAX_MASS, 1);
      this.mass[i] = mass;
      this.pinned[i] = p?.pinned === true ? 1 : 0;
      this.invMass[i] = this.pinned[i] === 1 ? 0 : 1 / mass;
      this.radius[i] = clamp(p?.radius, 0, MAX_POINT_RADIUS, 0);
    }

    const links = (def.links ?? []).filter((l) => validIndex(l.a, n) && validIndex(l.b, n) && l.a !== l.b);
    this.linkCount = links.length;
    this.linkA = new Uint32Array(links.length);
    this.linkB = new Uint32Array(links.length);
    this.linkLength = new Float64Array(links.length);
    this.linkStiffnessValues = new Float64Array(links.length);
    this.linkStiffness = this.linkStiffnessValues;
    this.linkStep = new Float64Array(links.length);
    links.forEach((link, i) => {
      this.linkA[i] = link.a;
      this.linkB[i] = link.b;
      const rest = Math.hypot(
        (this.restX[link.b] ?? 0) - (this.restX[link.a] ?? 0),
        (this.restY[link.b] ?? 0) - (this.restY[link.a] ?? 0),
      );
      this.linkLength[i] = clamp(link.length, 0, LIMITS.maxSimExtent * 2, rest);
      this.linkStiffnessValues[i] = clamp(link.stiffness, 0, 1, 1);
    });

    const bends = (def.bends ?? []).filter(
      (b) => validIndex(b.a, n) && validIndex(b.b, n) && validIndex(b.c, n) && b.a !== b.b && b.b !== b.c && b.a !== b.c,
    );
    this.bendCount = bends.length;
    this.bendA = new Uint32Array(bends.length);
    this.bendB = new Uint32Array(bends.length);
    this.bendC = new Uint32Array(bends.length);
    this.bendAngle = new Float64Array(bends.length);
    this.bendStiffnessValues = new Float64Array(bends.length);
    this.bendStiffness = this.bendStiffnessValues;
    this.bendStep = new Float64Array(bends.length);
    bends.forEach((bend, i) => {
      this.bendA[i] = bend.a;
      this.bendB[i] = bend.b;
      this.bendC[i] = bend.c;
      const rest = signedAngle(
        this.restX[bend.a] ?? 0,
        this.restY[bend.a] ?? 0,
        this.restX[bend.b] ?? 0,
        this.restY[bend.b] ?? 0,
        this.restX[bend.c] ?? 0,
        this.restY[bend.c] ?? 0,
      );
      this.bendAngle[i] = wrapAngle(finite(bend.angle, rest));
      this.bendStiffnessValues[i] = clamp(bend.stiffness, 0, 1, 0.5);
    });

    this.parent = new Int32Array(n).fill(-1);
    this.children = new Uint16Array(n);
    for (let l = 0; l < this.linkCount; l++) {
      const a = this.linkA[l] ?? 0;
      const b = this.linkB[l] ?? 0;
      const lo = Math.min(a, b);
      const hi = Math.max(a, b);
      if (this.parent[hi] !== -1) continue;
      this.parent[hi] = lo;
      this.children[lo] = (this.children[lo] ?? 0) + 1;
    }
    this.restTurn = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      const p = this.parent[i] ?? -1;
      const g = p >= 0 ? (this.parent[p] ?? -1) : -1;
      if (g < 0) continue;
      this.restTurn[i] = signedAngle(this.restX[g] ?? 0, this.restY[g] ?? 0, this.restX[p] ?? 0, this.restY[p] ?? 0, this.restX[i] ?? 0, this.restY[i] ?? 0);
    }
    this.model = def.pressure ? pressureModel(def.pressure) : null;
    const pairs: [number, number, number][] = [];
    if (this.model) {
      const depth = new Int32Array(n);
      for (let i = 0; i < n; i++) {
        const p = this.parent[i] ?? -1;
        depth[i] = p >= 0 ? (depth[p] ?? 0) + 1 : 0;
      }
      const hops = (a: number, b: number): number => {
        let i = a;
        let j = b;
        let count = 0;
        while (i !== j && i >= 0 && j >= 0) {
          if ((depth[i] ?? 0) >= (depth[j] ?? 0)) i = this.parent[i] ?? -1;
          else j = this.parent[j] ?? -1;
          count++;
        }
        return i === j ? count : Infinity;
      };
      for (let a = 0; a < n; a++) {
        for (let b = a + 1; b < n; b++) {
          if (this.pinned[a] === 1 && this.pinned[b] === 1) continue;
          if (hops(a, b) < SELF_HOPS) continue;
          const rest = Math.hypot((this.restX[b] ?? 0) - (this.restX[a] ?? 0), (this.restY[b] ?? 0) - (this.restY[a] ?? 0));
          const reach = Math.min(rest, (this.radius[a] ?? 0) + (this.radius[b] ?? 0)) * SELF_REACH;
          if (reach > 1e-6 && pairs.length < MAX_SELF_PAIRS) pairs.push([a, b, reach]);
        }
      }
    }
    this.pairA = Uint16Array.from(pairs, (q) => q[0]);
    this.pairB = Uint16Array.from(pairs, (q) => q[1]);
    this.pairDistance = Float64Array.from(pairs, (q) => q[2]);
    this.pressure = new Float64Array(n);
    this.open = new Float64Array(n).fill(1);
    this.clear = new Float64Array(n).fill(1);
    this.pfx = new Float64Array(n);
    this.pfy = new Float64Array(n);
    this.damping = clamp(def.damping, 0, MAX_DAMPING, 0.5);
    this.gravityScale = clamp(def.gravityScale, -MAX_GRAVITY_SCALE, MAX_GRAVITY_SCALE, 1);
    this.collide = def.collide !== false;
    this.reset();
    this.resets = 0;
  }

  get springCount(): number {
    return this.linkCount + this.bendCount;
  }

  reset(): void {
    this.x.set(this.restX);
    this.y.set(this.restY);
    this.px.set(this.restX);
    this.py.set(this.restY);
    this.ox.set(this.restX);
    this.oy.set(this.restY);
    this.pinX.set(this.restX);
    this.pinY.set(this.restY);
    this.fx.fill(0);
    this.fy.fill(0);
    this.forceX = 0;
    this.forceY = 0;
    this.surge = 0;
    this.pressure.fill(0);
    this.open.fill(1);
    this.clear.fill(1);
    this.pfx.fill(0);
    this.pfy.fill(0);
    this.resets++;
  }

  setForce(index: number, x: number, y: number): boolean {
    if (!validIndex(index, this.pointCount)) return false;
    clampVector(x, y, LIMITS.maxSimForce, clamped);
    this.fx[index] = clamped[0] as number;
    this.fy[index] = clamped[1] as number;
    return true;
  }

  addForce(index: number, x: number, y: number): boolean {
    if (!validIndex(index, this.pointCount)) return false;
    return this.setForce(index, (this.fx[index] ?? 0) + finite(x, 0), (this.fy[index] ?? 0) + finite(y, 0));
  }

  setBodyForce(x: number, y: number): void {
    clampVector(x, y, LIMITS.maxSimForce, clamped);
    this.forceX = clamped[0] as number;
    this.forceY = clamped[1] as number;
  }

  clearForces(): void {
    this.fx.fill(0);
    this.fy.fill(0);
    this.forceX = 0;
    this.forceY = 0;
  }

  setAir(value: number): void {
    this.air = clamp(value, 0, MAX_AIR, this.air);
  }

  turnAt(index: number): number {
    const p = this.parent[index] ?? -1;
    const g = p >= 0 ? (this.parent[p] ?? -1) : -1;
    if (g < 0) return 0;
    const turn = signedAngle(this.x[g] ?? 0, this.y[g] ?? 0, this.x[p] ?? 0, this.y[p] ?? 0, this.x[index] ?? 0, this.y[index] ?? 0);
    return wrapAngle(turn - (this.restTurn[index] ?? 0));
  }

  updatePressure(dt: number): void {
    const m = this.model;
    if (!m) return;
    const n = this.pointCount;
    const { parent, children, pressure, open, clear, pfx, pfy, x, y, pinned } = this;
    for (let i = 0; i < n; i++) {
      const p = parent[i] ?? -1;
      if (p < 0) {
        open[i] = 1;
        continue;
      }
      const threshold = m.kink * Math.max(KINK_FLOOR, pressure[p] ?? 0);
      const r = Math.abs(this.turnAt(i)) / threshold;
      const r2 = r * r;
      open[i] = m.leak + (1 - m.leak) / (1 + r2 * r2 * r2);
    }
    clear.fill(0);
    for (let i = n - 1; i >= 0; i--) {
      if ((children[i] ?? 0) === 0) clear[i] = 1;
      const p = parent[i] ?? -1;
      if (p >= 0) clear[p] = Math.max(clear[p] ?? 0, (open[i] ?? 1) * (clear[i] ?? 1));
    }
    const supply = Math.max(0.25, this.air);
    const fill = 1 - Math.exp(-m.fill * supply * dt);
    const vent = 1 - Math.exp(-m.vent * dt);
    const blocked = 1 - (clear[0] ?? 1);
    this.surge += (blocked - this.surge) * (1 - Math.exp(-dt / m.hold));
    for (let i = 0; i < n; i++) {
      const p = parent[i] ?? -1;
      const target = p < 0 ? this.air * (1 + m.surge * this.surge) : (pressure[p] ?? 0) * (open[i] ?? 1);
      const now = pressure[i] ?? 0;
      const next = now + (target - now) * (target > now ? fill : vent);
      pressure[i] = Math.max(0, Math.min(p < 0 ? MAX_PRESSURE : (pressure[p] ?? 0), next));
    }
    for (let i = 0; i < n; i++) {
      pfx[i] = 0;
      pfy[i] = 0;
      if (pinned[i] === 1) continue;
      const pi = pressure[i] ?? 0;
      pfy[i] = m.lift * (pi < 1 ? pi : 1 + LIFT_SATURATION * (pi - 1));
      const p = parent[i] ?? -1;
      if (m.thrust > 0 && p >= 0 && (children[i] ?? 0) === 0) {
        const tx = (x[i] ?? 0) - (x[p] ?? 0);
        const ty = (y[i] ?? 0) - (y[p] ?? 0);
        const length = Math.hypot(tx, ty);
        if (length > 1e-9) {
          const push = (m.thrust * pi * pi) / length;
          pfx[i] = (pfx[i] ?? 0) - tx * push;
          pfy[i] = (pfy[i] ?? 0) - ty * push;
        }
      }
    }
  }

  setDamping(value: number): void {
    this.damping = clamp(value, 0, MAX_DAMPING, this.damping);
  }

  setGravityScale(value: number): void {
    this.gravityScale = clamp(value, -MAX_GRAVITY_SCALE, MAX_GRAVITY_SCALE, this.gravityScale);
  }

  setLinkStiffness(index: number, value: number): boolean {
    if (!validIndex(index, this.linkCount)) return false;
    const next = clamp(value, 0, 1, this.linkStiffness[index] ?? 1);
    if (next !== this.linkStiffness[index]) {
      this.linkStiffnessValues[index] = next;
      this.stiffnessDirty = true;
    }
    return true;
  }

  setBendStiffness(index: number, value: number): boolean {
    if (!validIndex(index, this.bendCount)) return false;
    const next = clamp(value, 0, 1, this.bendStiffness[index] ?? 0.5);
    if (next !== this.bendStiffness[index]) {
      this.bendStiffnessValues[index] = next;
      this.stiffnessDirty = true;
    }
    return true;
  }

  movePin(index: number, x: number, y: number): boolean {
    if (!validIndex(index, this.pointCount) || this.pinned[index] !== 1) return false;
    this.pinX[index] = clamp(x, -LIMITS.maxSimExtent, LIMITS.maxSimExtent, this.pinX[index] ?? 0);
    this.pinY[index] = clamp(y, -LIMITS.maxSimExtent, LIMITS.maxSimExtent, this.pinY[index] ?? 0);
    return true;
  }

  positionAt<T extends Pair = [number, number]>(index: number, alpha: number, out: T = [0, 0] as T): T {
    if (!validIndex(index, this.pointCount)) {
      out[0] = 0;
      out[1] = 0;
      return out;
    }
    const t = clamp(alpha, 0, 1, 1);
    const ox = this.ox[index] ?? 0;
    const oy = this.oy[index] ?? 0;
    out[0] = ox + ((this.x[index] ?? 0) - ox) * t;
    out[1] = oy + ((this.y[index] ?? 0) - oy) * t;
    return out;
  }

  interpolate(alpha: number, out: Float32Array = new Float32Array(this.pointCount * 2)): Float32Array {
    const t = clamp(alpha, 0, 1, 1);
    const n = Math.min(this.pointCount, Math.floor(out.length / 2));
    for (let i = 0; i < n; i++) {
      const ox = this.ox[i] ?? 0;
      const oy = this.oy[i] ?? 0;
      out[i * 2] = ox + ((this.x[i] ?? 0) - ox) * t;
      out[i * 2 + 1] = oy + ((this.y[i] ?? 0) - oy) * t;
    }
    return out;
  }

  isStable(): boolean {
    const limit = LIMITS.maxSimExtent;
    for (let i = 0; i < this.pointCount; i++) {
      const x = this.x[i] ?? 0;
      const y = this.y[i] ?? 0;
      const px = this.px[i] ?? 0;
      const py = this.py[i] ?? 0;
      if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(px) || !Number.isFinite(py)) return false;
      if (Math.abs(x) > limit || Math.abs(y) > limit) return false;
    }
    return true;
  }
}
