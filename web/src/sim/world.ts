import { LIMITS } from "../engine/limits";
import { FixedStepLoop, type StepResult } from "../engine/loop";
import { Body, type BodyDef, clamp, clampVector, signedAngle, type Vec2, wrapAngle } from "./body";

export interface Bounds {
  readonly minX: number;
  readonly minY: number;
  readonly maxX: number;
  readonly maxY: number;
}

export interface WorldOptions {
  readonly gravity?: Vec2;
  readonly bounds?: Bounds | null;
  readonly ground?: number | null;
  readonly restitution?: number;
  readonly friction?: number;
}

export type AddBodyResult =
  | { readonly ok: true; readonly body: Body }
  | { readonly ok: false; readonly reason: "bodies" | "points" | "springs" | "empty" };

export const SIM_STEP_SEC = LIMITS.fixedStepSec;
export const SIM_ITERATIONS = LIMITS.simIterations;
export const MAX_GRAVITY = 50;

function sanitizeBounds(bounds: Bounds | null | undefined): Bounds | null {
  if (!bounds) return null;
  const e = LIMITS.maxSimExtent;
  const minX = clamp(bounds.minX, -e, e, -e);
  const maxX = clamp(bounds.maxX, -e, e, e);
  const minY = clamp(bounds.minY, -e, e, -e);
  const maxY = clamp(bounds.maxY, -e, e, e);
  return {
    minX: Math.min(minX, maxX),
    maxX: Math.max(minX, maxX),
    minY: Math.min(minY, maxY),
    maxY: Math.max(minY, maxY),
  };
}

const pressureTorque = (upstream: number, downstream: number, open: number): number =>
  upstream * open + Math.max(0, upstream - downstream) * (1 - open);

const iterationStiffness = (k: number, iterations: number): number =>
  k >= 1 ? 1 : k <= 0 ? 0 : 1 - Math.pow(1 - k, 1 / iterations);

const force = new Float64Array(2);
const move = new Float64Array(2);

function refreshStiffness(body: Body, iterations: number): void {
  const { linkStiffness, linkStep, bendStiffness, bendStep, bendB, bendC, pressure, open } = body;
  if (body.stiffnessDirty) {
    for (let l = 0; l < body.linkCount; l++) linkStep[l] = iterationStiffness(linkStiffness[l] ?? 1, iterations);
  }
  if (!body.stiffnessDirty && !body.model) return;
  const boost = body.model?.stiffness ?? 0;
  for (let j = 0; j < body.bendCount; j++) {
    const b = bendB[j] ?? 0;
    const c = bendC[j] ?? 0;
    bendStep[j] = iterationStiffness(Math.min(1, (bendStiffness[j] ?? 0) + boost * pressureTorque(pressure[b] ?? 0, pressure[c] ?? 0, open[c] ?? 1)), iterations);
  }
  body.stiffnessDirty = false;
}

export class SimWorld {
  readonly bodies: Body[] = [];
  readonly loop = new FixedStepLoop(SIM_STEP_SEC, LIMITS.maxCatchUpSteps);
  gravityX = 0;
  gravityY = -2;
  globalForceX = 0;
  globalForceY = 0;
  bounds: Bounds | null;
  ground: number | null;
  restitution: number;
  friction: number;
  alpha = 1;
  steps = 0;
  resets = 0;
  private points = 0;
  private springs = 0;

  constructor(options: WorldOptions = {}) {
    if (options.gravity) this.setGravity(options.gravity[0], options.gravity[1]);
    this.bounds = sanitizeBounds(options.bounds);
    this.ground =
      options.ground === null || options.ground === undefined
        ? null
        : clamp(options.ground, -LIMITS.maxSimExtent, LIMITS.maxSimExtent, 0);
    this.restitution = clamp(options.restitution, 0, 1, 0.2);
    this.friction = clamp(options.friction, 0, 1, 0.3);
  }

  get pointCount(): number {
    return this.points;
  }

  get springCount(): number {
    return this.springs;
  }

  addBody(def: BodyDef): AddBodyResult {
    if (this.bodies.length >= LIMITS.maxSimBodies) return { ok: false, reason: "bodies" };
    const pointCount = Array.isArray(def.points) ? def.points.length : 0;
    if (pointCount === 0) return { ok: false, reason: "empty" };
    if (this.points + pointCount > LIMITS.maxSimulationPoints) return { ok: false, reason: "points" };
    const springCount = (def.links?.length ?? 0) + (def.bends?.length ?? 0);
    if (this.springs + springCount > LIMITS.maxSprings) return { ok: false, reason: "springs" };
    const body = new Body(def);
    this.bodies.push(body);
    this.points += body.pointCount;
    this.springs += body.springCount;
    return { ok: true, body };
  }

  removeBody(body: Body): boolean {
    const index = this.bodies.indexOf(body);
    if (index < 0) return false;
    this.bodies.splice(index, 1);
    this.points -= body.pointCount;
    this.springs -= body.springCount;
    return true;
  }

  clear(): void {
    this.bodies.length = 0;
    this.points = 0;
    this.springs = 0;
    this.loop.reset();
    this.alpha = 1;
  }

  setGravity(x: number, y: number): void {
    clampVector(x, y, MAX_GRAVITY, force);
    this.gravityX = force[0] as number;
    this.gravityY = force[1] as number;
  }

  setGlobalForce(x: number, y: number): void {
    clampVector(x, y, LIMITS.maxSimForce, force);
    this.globalForceX = force[0] as number;
    this.globalForceY = force[1] as number;
  }

  setBounds(bounds: Bounds | null): void {
    this.bounds = sanitizeBounds(bounds);
  }

  setGround(y: number | null): void {
    this.ground = y === null ? null : clamp(y, -LIMITS.maxSimExtent, LIMITS.maxSimExtent, this.ground ?? 0);
  }

  advance(dtSec: number): StepResult {
    const result = this.loop.advance(dtSec);
    for (let i = 0; i < result.steps; i++) this.step();
    this.alpha = result.alpha;
    return result;
  }

  resync(): void {
    this.loop.reset();
    this.alpha = 1;
  }

  reset(): void {
    for (const body of this.bodies) body.reset();
    this.resync();
  }

  step(): void {
    for (const body of this.bodies) {
      if (body.asleep) {
        body.ox.set(body.x);
        body.oy.set(body.y);
      } else this.stepBody(body);
    }
    this.steps++;
  }

  private stepBody(body: Body): void {
    const dt = SIM_STEP_SEC;
    const dt2 = dt * dt;
    const keep = Math.exp(-body.damping * dt);
    const maxMove = LIMITS.maxSimSpeed * dt;
    const gx = this.gravityX * body.gravityScale;
    const gy = this.gravityY * body.gravityScale;
    const { x, y, px, py, ox, oy, fx, fy, pfx, pfy, invMass, pinned, pinX, pinY } = body;
    const n = body.pointCount;
    body.updatePressure(dt);
    ox.set(x);
    oy.set(y);
    for (let i = 0; i < n; i++) {
      const xi = x[i] ?? 0;
      const yi = y[i] ?? 0;
      if (pinned[i] === 1) {
        px[i] = xi;
        py[i] = yi;
        x[i] = pinX[i] ?? xi;
        y[i] = pinY[i] ?? yi;
        continue;
      }
      const w = invMass[i] ?? 1;
      clampVector(
        (fx[i] ?? 0) + (pfx[i] ?? 0) + body.forceX + this.globalForceX,
        (fy[i] ?? 0) + (pfy[i] ?? 0) + body.forceY + this.globalForceY,
        LIMITS.maxSimForce,
        force,
      );
      clampVector(
        (xi - (px[i] ?? xi)) * keep + (gx + (force[0] as number) * w) * dt2,
        (yi - (py[i] ?? yi)) * keep + (gy + (force[1] as number) * w) * dt2,
        maxMove,
        move,
      );
      px[i] = xi;
      py[i] = yi;
      x[i] = xi + (move[0] as number);
      y[i] = yi + (move[1] as number);
    }
    const iterations = SIM_ITERATIONS;
    refreshStiffness(body, iterations);
    for (let iteration = 0; iteration < iterations; iteration++) {
      this.solveLinks(body);
      this.solveBends(body);
      this.solveSelf(body);
      if (body.collide) this.collide(body, iteration === iterations - 1);
    }
    if (!body.isStable()) {
      body.reset();
      this.resets++;
    }
  }

  private solveLinks(body: Body): void {
    const { x, y, invMass, linkA, linkB, linkLength, linkStep } = body;
    for (let l = 0; l < body.linkCount; l++) {
      const a = linkA[l] ?? 0;
      const b = linkB[l] ?? 0;
      const wa = invMass[a] ?? 0;
      const wb = invMass[b] ?? 0;
      const w = wa + wb;
      if (w <= 0) continue;
      const dx = (x[b] ?? 0) - (x[a] ?? 0);
      const dy = (y[b] ?? 0) - (y[a] ?? 0);
      const distance = Math.hypot(dx, dy);
      if (distance < 1e-9) continue;
      const k = linkStep[l] ?? 0;
      const offset = ((distance - (linkLength[l] ?? 0)) / distance) * (k / w);
      x[a] = (x[a] ?? 0) + dx * offset * wa;
      y[a] = (y[a] ?? 0) + dy * offset * wa;
      x[b] = (x[b] ?? 0) - dx * offset * wb;
      y[b] = (y[b] ?? 0) - dy * offset * wb;
    }
  }

  private solveBends(body: Body): void {
    const { x, y, invMass, bendA, bendB, bendC, bendAngle, bendStep } = body;
    const fold = body.model?.fold ?? Math.PI;
    for (let j = 0; j < body.bendCount; j++) {
      const a = bendA[j] ?? 0;
      const b = bendB[j] ?? 0;
      const c = bendC[j] ?? 0;
      const wa = invMass[a] ?? 0;
      const wb = invMass[b] ?? 0;
      const wc = invMass[c] ?? 0;
      if (wa + wb + wc <= 0) continue;
      const ax = x[a] ?? 0;
      const ay = y[a] ?? 0;
      const bx = x[b] ?? 0;
      const by = y[b] ?? 0;
      const cx = x[c] ?? 0;
      const cy = y[c] ?? 0;
      let theta = bendAngle[j] ?? 0;
      let k = bendStep[j] ?? 0;
      if (fold < Math.PI) {
        const turn = wrapAngle(signedAngle(ax, ay, bx, by, cx, cy) - theta);
        if (Math.abs(turn) > fold) {
          theta = wrapAngle(theta + Math.sign(turn) * fold);
          k = 1;
        }
      }
      if (k <= 0) continue;
      const la = Math.hypot(ax - bx, ay - by);
      const lc = Math.hypot(cx - bx, cy - by);
      const ex = lc * Math.cos(theta) - la;
      const ey = lc * Math.sin(theta);
      const rest = ex * ex + ey * ey;
      if (rest < 1e-12) continue;
      const along = (-la * ex) / rest;
      const across = (la * lc * Math.sin(theta)) / rest;
      const dx = cx - ax;
      const dy = cy - ay;
      const errX = bx - ax - along * dx + across * dy;
      const errY = by - ay - along * dy - across * dx;
      const denominator = wb + (1 - along) * (1 - along) * wa + along * along * wc;
      if (denominator <= 0) continue;
      const sx = (k * errX) / denominator;
      const sy = (k * errY) / denominator;
      x[b] = bx - wb * sx;
      y[b] = by - wb * sy;
      x[a] = ax + (1 - along) * wa * sx;
      y[a] = ay + (1 - along) * wa * sy;
      x[c] = cx + along * wc * sx;
      y[c] = cy + along * wc * sy;
    }
  }

  private solveSelf(body: Body): void {
    const { x, y, invMass, pairA, pairB, pairDistance } = body;
    for (let q = 0; q < pairA.length; q++) {
      const a = pairA[q] ?? 0;
      const b = pairB[q] ?? 0;
      const reach = pairDistance[q] ?? 0;
      const dx = (x[b] ?? 0) - (x[a] ?? 0);
      const dy = (y[b] ?? 0) - (y[a] ?? 0);
      const d2 = dx * dx + dy * dy;
      if (d2 >= reach * reach || d2 < 1e-18) continue;
      const wa = invMass[a] ?? 0;
      const wb = invMass[b] ?? 0;
      const w = wa + wb;
      if (w <= 0) continue;
      const d = Math.sqrt(d2);
      const push = (reach - d) / d / w;
      x[a] = (x[a] ?? 0) - dx * push * wa;
      y[a] = (y[a] ?? 0) - dy * push * wa;
      x[b] = (x[b] ?? 0) + dx * push * wb;
      y[b] = (y[b] ?? 0) + dy * push * wb;
    }
  }

  private collide(body: Body, respond: boolean): void {
    const { bounds, ground } = this;
    if (!bounds && ground === null) return;
    const { x, y, px, py, radius, pinned } = body;
    const restitution = this.restitution;
    const slide = 1 - this.friction;
    for (let i = 0; i < body.pointCount; i++) {
      if (pinned[i] === 1) continue;
      const r = radius[i] ?? 0;
      let xi = x[i] ?? 0;
      let yi = y[i] ?? 0;
      const vx = xi - (px[i] ?? xi);
      const vy = yi - (py[i] ?? yi);
      let floor = ground === null ? -Infinity : ground + r;
      let ceiling = Infinity;
      let left = -Infinity;
      let right = Infinity;
      if (bounds) {
        floor = Math.max(floor, bounds.minY + r);
        ceiling = bounds.maxY - r;
        left = bounds.minX + r;
        right = bounds.maxX - r;
      }
      let hitX = false;
      let hitY = false;
      if (yi < floor) {
        yi = floor;
        hitY = true;
      } else if (yi > ceiling) {
        yi = ceiling;
        hitY = true;
      }
      if (xi < left) {
        xi = left;
        hitX = true;
      } else if (xi > right) {
        xi = right;
        hitX = true;
      }
      if (!hitX && !hitY) continue;
      x[i] = xi;
      y[i] = yi;
      if (!respond) continue;
      const nvx = hitX ? -vx * restitution : vx * slide;
      const nvy = hitY ? -vy * restitution : vy * slide;
      px[i] = xi - nvx;
      py[i] = yi - nvy;
    }
  }
}
