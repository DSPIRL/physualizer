import { describe, expect, it } from "vitest";
import { LIMITS } from "../engine/limits";
import { ShapeBatch, ShapeKind, SHAPE_FLOATS } from "../engine/shapes";
import { clampVector, wrapAngle } from "./body";
import { Body, BodyBuilder, chain, drawBody, drawChain, MAX_AIR, MAX_PRESSURE, type PressureDef, SIM_STEP_SEC, SimWorld } from "./index";

function tubeGuy(world: SimWorld) {
  const builder = new BodyBuilder();
  const tube = builder.chain({ from: [0, -1], to: [0, 0.6], segments: 12, radius: [0.12, 0.09], bend: 0.4, pinStart: true });
  const shoulder = tube[9] as number;
  const left = builder.chain({ from: [0, 0.35], to: [-0.5, 0.35], segments: 5, radius: 0.04, bend: 0.1, attachTo: shoulder, attachBend: 0.2 });
  const right = builder.chain({ from: [0, 0.35], to: [0.5, 0.35], segments: 5, radius: 0.04, bend: 0.1, attachTo: shoulder, attachBend: 0.2 });
  const result = world.addBody(builder.build({ damping: 1.5 }));
  if (!result.ok) throw new Error(result.reason);
  return { body: result.body, tube, left, right };
}

function blow(body: Body, tube: readonly number[], strength: number, time: number): void {
  tube.forEach((index, k) => {
    const wobble = Math.sin(time * 7 + k * 0.8) * strength * 0.6;
    body.setForce(index, wobble, strength * (1 + k / tube.length));
  });
}

function maxAbs(body: Body): number {
  let m = 0;
  for (let i = 0; i < body.pointCount; i++) m = Math.max(m, Math.abs(body.x[i] ?? 0), Math.abs(body.y[i] ?? 0));
  return m;
}

function allFinite(body: Body): boolean {
  for (let i = 0; i < body.pointCount; i++) {
    if (!Number.isFinite(body.x[i]) || !Number.isFinite(body.y[i])) return false;
  }
  return true;
}

describe("SimWorld basics", () => {
  it("drops an unpinned point under gravity with the engine-owned step", () => {
    const world = new SimWorld({ gravity: [0, -2] });
    const result = world.addBody({ points: [{ x: 0, y: 0 }], damping: 0 });
    if (!result.ok) throw new Error();
    for (let i = 0; i < 120; i++) world.step();
    expect(result.body.y[0]).toBeCloseTo(-1, 1);
  });

  it("freezes an asleep body and resumes it when woken", () => {
    const world = new SimWorld({ gravity: [0, -2] });
    const result = world.addBody({ points: [{ x: 0, y: 0 }], damping: 0 });
    if (!result.ok) throw new Error(result.reason);
    const body = result.body;
    body.asleep = true;
    world.advance(0.5);
    expect(body.x[0]).toBe(0);
    expect(body.y[0]).toBe(0);
    expect(body.positionAt(0, world.alpha)).toEqual([0, 0]);
    body.asleep = false;
    world.advance(0.5);
    expect(body.y[0]).toBeLessThan(0);
  });

  it("keeps pinned points fixed and lets presets move pins", () => {
    const world = new SimWorld();
    const result = world.addBody(chain({ from: [0, 0], to: [1, 0], segments: 4, pinStart: true }, { damping: 6 }));
    if (!result.ok) throw new Error();
    const body = result.body;
    for (let i = 0; i < 1200; i++) world.step();
    expect(body.x[0]).toBe(0);
    expect(body.y[0]).toBe(0);
    expect(body.y[4]).toBeLessThan(-0.8);
    expect(body.movePin(0, 0.5, 0.25)).toBe(true);
    expect(body.movePin(1, 9, 9)).toBe(false);
    world.step();
    expect(body.x[0]).toBe(0.5);
    expect(body.y[0]).toBe(0.25);
  });

  it("keeps a lifted stiff chain upright under a small sideways push", () => {
    const world = new SimWorld({ gravity: [0, -2] });
    const result = world.addBody(chain({ from: [0, -0.8], to: [0, 0.6], segments: 16, pinStart: true, bend: 0.8 }, { damping: 2 }));
    if (!result.ok) throw new Error();
    const body = result.body;
    for (let i = 0; i < 1200; i++) {
      for (let k = 1; k <= 16; k++) body.setForce(k, 0.4, 4.4 * (0.6 + 0.05 * k));
      world.step();
    }
    expect(body.y[16]).toBeGreaterThan(0.45);
    expect(Math.abs(body.x[16] ?? 0)).toBeLessThan(0.4);
  });

  it("keeps link lengths near rest with full stiffness", () => {
    const world = new SimWorld();
    const result = world.addBody(chain({ from: [0, 0], to: [1, 0], segments: 10, pinStart: true, stiffness: 1 }));
    if (!result.ok) throw new Error();
    const body = result.body;
    for (let i = 0; i < 600; i++) world.step();
    for (let l = 0; l < body.linkCount; l++) {
      const a = body.linkA[l] ?? 0;
      const b = body.linkB[l] ?? 0;
      const d = Math.hypot((body.x[b] ?? 0) - (body.x[a] ?? 0), (body.y[b] ?? 0) - (body.y[a] ?? 0));
      expect(Math.abs(d - 0.1)).toBeLessThan(0.01);
    }
  });

  it("holds its rest shape against gravity with bending stiffness", () => {
    const world = new SimWorld();
    const stiff = world.addBody(chain({ from: [0, 0], to: [0, 1], segments: 6, pinStart: true, bend: 1 }, { damping: 4 }));
    const limp = world.addBody(
      chain({ from: [0, 0], to: [0, 1], segments: 6, pinStart: true, bend: 0 }, { damping: 4, collide: false }),
    );
    if (!stiff.ok || !limp.ok) throw new Error();
    for (let i = 0; i < 400; i++) {
      stiff.body.setForce(6, 0.2, 0);
      limp.body.setForce(6, 0.2, 0);
      world.step();
    }
    expect(stiff.body.y[6]).toBeGreaterThan(0.5);
    expect(limp.body.y[6]).toBeLessThan(stiff.body.y[6] ?? 0);
  });

  it("collides with ground and bounds including point radius", () => {
    const world = new SimWorld({ ground: -0.5, bounds: { minX: -1, maxX: 1, minY: -10, maxY: 10 } });
    const result = world.addBody({ points: [{ x: 0.9, y: 0, radius: 0.05 }] });
    if (!result.ok) throw new Error();
    result.body.setForce(0, 50, 0);
    for (let i = 0; i < 600; i++) world.step();
    expect(result.body.y[0]).toBeCloseTo(-0.45, 5);
    expect(result.body.x[0]).toBeLessThanOrEqual(0.95 + 1e-9);
  });

  it("ignores collision for bodies that opt out", () => {
    const world = new SimWorld({ ground: 0 });
    const result = world.addBody({ points: [{ x: 0, y: 0.1 }], collide: false });
    if (!result.ok) throw new Error();
    for (let i = 0; i < 240; i++) world.step();
    expect(result.body.y[0]).toBeLessThan(-0.5);
  });

  it("supports multiple bodies independently", () => {
    const world = new SimWorld();
    const a = world.addBody(chain({ from: [-1, 0], to: [-1, 1], segments: 3, pinStart: true }));
    const b = world.addBody(chain({ from: [1, 0], to: [1, 1], segments: 3 }));
    if (!a.ok || !b.ok) throw new Error();
    for (let i = 0; i < 60; i++) world.step();
    expect(world.bodies).toHaveLength(2);
    expect(world.pointCount).toBe(8);
    expect(a.body.y[0]).toBe(0);
    expect(b.body.y[0]).toBeLessThan(0);
    expect(world.removeBody(a.body)).toBe(true);
    expect(world.pointCount).toBe(4);
    expect(world.removeBody(a.body)).toBe(false);
  });
});

describe("fixed timestep", () => {
  it("is bit-for-bit deterministic for the same inputs", () => {
    const run = () => {
      const world = new SimWorld({ ground: -1.2 });
      const guy = tubeGuy(world);
      for (let frame = 0; frame < 240; frame++) {
        blow(guy.body, guy.tube, 3 + Math.sin(frame * 0.1) * 2, frame / 60);
        world.advance(1 / 60);
      }
      return guy.body;
    };
    const a = run();
    const b = run();
    expect([...a.x]).toEqual([...b.x]);
    expect([...a.y]).toEqual([...b.y]);
    expect(a.y[12]).not.toBe(a.restY[12]);
  });

  it("produces the same result however frame time is sliced", () => {
    const run = (frames: readonly number[]) => {
      const world = new SimWorld();
      const guy = tubeGuy(world);
      guy.body.setBodyForce(0.5, 3);
      for (const dt of frames) world.advance(dt);
      return { world, body: guy.body };
    };
    const a = run(new Array<number>(240).fill(1 / 60));
    const slices: number[] = [];
    for (let i = 0; i < 120; i++) slices.push(1 / 120, 1 / 120, 1 / 60);
    const b = run(slices);
    expect(a.world.steps).toBe(480);
    expect(b.world.steps).toBe(480);
    expect([...b.body.x]).toEqual([...a.body.x]);
    expect([...b.body.y]).toEqual([...a.body.y]);
  });

  it("caps catch-up steps and does not fast-forward after a long pause", () => {
    const world = new SimWorld();
    world.addBody(chain({ from: [0, 0], to: [1, 0], segments: 3 }));
    const result = world.advance(10);
    expect(result.steps).toBe(LIMITS.maxCatchUpSteps);
    expect(world.steps).toBe(LIMITS.maxCatchUpSteps);
    expect(result.droppedSec).toBeGreaterThan(9);
  });

  it("exposes interpolation alpha and interpolates between the last two steps", () => {
    const world = new SimWorld({ gravity: [0, -10] });
    const result = world.addBody({ points: [{ x: 0, y: 0 }], damping: 0 });
    if (!result.ok) throw new Error();
    world.advance(LIMITS.fixedStepSec * 3.5);
    expect(world.alpha).toBeCloseTo(0.5, 5);
    const body = result.body;
    const [, mid] = body.positionAt(0, 0.5);
    expect(mid).toBeCloseTo(((body.oy[0] ?? 0) + (body.y[0] ?? 0)) / 2, 12);
    expect(body.positionAt(0, Number.NaN)[1]).toBe(body.y[0]);
    expect(body.positionAt(99, 0.5)).toEqual([0, 0]);
  });

  it("treats invalid frame times as zero", () => {
    const world = new SimWorld();
    for (const dt of [Number.NaN, -1, Number.POSITIVE_INFINITY, 0]) expect(world.advance(dt).steps).toBe(0);
  });
});

describe("stability", () => {
  it("keeps the tube guy bounded and upright over a long run with audio-like forces", () => {
    const world = new SimWorld({ ground: -1.2 });
    const guy = tubeGuy(world);
    for (let i = 0; i < 120 * 120; i++) {
      const t = i * LIMITS.fixedStepSec;
      const bass = Math.max(0, Math.sin(t * 2.1)) * 4 + (i % 60 === 0 ? 20 : 0);
      blow(guy.body, guy.tube, bass, t);
      world.step();
      expect(allFinite(guy.body)).toBe(true);
    }
    expect(world.resets).toBe(0);
    expect(maxAbs(guy.body)).toBeLessThan(5);
    expect(guy.body.x[0]).toBe(0);
    expect(guy.body.y[0]).toBe(-1);
  });

  it("clamps extreme forces, gravity and speed", () => {
    const world = new SimWorld();
    world.setGravity(1e12, -1e12);
    expect(Math.hypot(world.gravityX, world.gravityY)).toBeCloseTo(50, 6);
    world.setGlobalForce(Number.POSITIVE_INFINITY, 0);
    expect(world.globalForceX).toBe(LIMITS.maxSimForce);
    const result = world.addBody(chain({ from: [0, 0], to: [0.5, 0], segments: 5 }));
    if (!result.ok) throw new Error();
    const body = result.body;
    body.setForce(2, 1e30, -1e30);
    expect(Math.hypot(body.fx[2] ?? 0, body.fy[2] ?? 0)).toBeCloseTo(LIMITS.maxSimForce, 6);
    body.setBodyForce(-1e300, 1e300);
    expect(Math.hypot(body.forceX, body.forceY)).toBeCloseTo(LIMITS.maxSimForce, 6);
    const before = body.x[0] ?? 0;
    world.step();
    expect(Math.abs((body.x[0] ?? 0) - before)).toBeLessThanOrEqual(LIMITS.maxSimSpeed * LIMITS.fixedStepSec * 3);
    for (let i = 0; i < 2000; i++) world.step();
    for (let i = 0; i < body.pointCount; i++) expect(Math.abs(body.x[i] ?? 0)).toBeLessThanOrEqual(LIMITS.maxSimExtent);
  });

  it("treats NaN and Infinity inputs as zero or keeps previous values", () => {
    const world = new SimWorld({ gravity: [Number.NaN, Number.NaN], ground: Number.NaN, restitution: Number.NaN });
    expect(world.gravityX).toBe(0);
    expect(world.gravityY).toBe(0);
    expect(world.ground).toBe(0);
    const result = world.addBody({
      points: [{ x: Number.NaN, y: Number.POSITIVE_INFINITY, mass: Number.NaN, radius: -5 }, { x: 1e9, y: -1e9, mass: -3 }],
      links: [{ a: 0, b: 1, stiffness: Number.NaN, length: Number.NaN }, { a: 0, b: 7 }, { a: 1, b: 1 }],
      bends: [{ a: 0, b: 1, c: 1 }],
      damping: Number.NaN,
    });
    if (!result.ok) throw new Error();
    const body = result.body;
    expect(body.x[0]).toBe(0);
    expect(body.y[0]).toBe(0);
    expect(body.x[1]).toBe(LIMITS.maxSimExtent);
    expect(body.mass[1]).toBe(0.01);
    expect(body.radius[0]).toBe(0);
    expect(body.linkCount).toBe(1);
    expect(body.bendCount).toBe(0);
    expect(body.linkStiffness[0]).toBe(1);
    body.setForce(0, Number.NaN, Number.NaN);
    body.setDamping(Number.NaN);
    body.setGravityScale(Number.POSITIVE_INFINITY);
    expect(body.fx[0]).toBe(0);
    expect(body.damping).toBe(0.5);
    expect(body.gravityScale).toBe(1);
    expect(body.setForce(-1, 1, 1)).toBe(false);
    expect(body.setForce(1.5, 1, 1)).toBe(false);
    for (let i = 0; i < 100; i++) world.step();
    expect(allFinite(body)).toBe(true);
  });

  it("resets an unstable body to its rest pose and leaves others alone", () => {
    const world = new SimWorld();
    const good = world.addBody(chain({ from: [0, 0], to: [0, 1], segments: 4, pinStart: true }));
    const bad = world.addBody(chain({ from: [2, 0], to: [2, 1], segments: 4, pinStart: true }));
    if (!good.ok || !bad.ok) throw new Error();
    for (let i = 0; i < 30; i++) world.step();
    const goodY = [...good.body.y];
    bad.body.x[2] = Number.NaN;
    world.step();
    expect(world.resets).toBe(1);
    expect(bad.body.resets).toBe(1);
    expect([...bad.body.x]).toEqual([...bad.body.restX]);
    expect([...bad.body.y]).toEqual([...bad.body.restY]);
    expect(good.body.resets).toBe(0);
    expect(good.body.y[4]).not.toBe(goodY[4]);
    bad.body.y[1] = Number.NEGATIVE_INFINITY;
    world.step();
    expect(world.resets).toBe(2);
    bad.body.px[3] = Number.POSITIVE_INFINITY;
    world.step();
    expect(allFinite(bad.body)).toBe(true);
    expect(world.resets).toBe(2);
  });

  it("enforces engine-wide limits on bodies, points and springs", () => {
    const world = new SimWorld();
    const tooMany = world.addBody({ points: new Array(LIMITS.maxSimulationPoints + 1).fill({ x: 0, y: 0 }) });
    expect(tooMany).toEqual({ ok: false, reason: "points" });
    const links = new Array(LIMITS.maxSprings + 1).fill({ a: 0, b: 1 });
    expect(world.addBody({ points: [{ x: 0, y: 0 }, { x: 1, y: 0 }], links })).toEqual({ ok: false, reason: "springs" });
    expect(world.addBody({ points: [] })).toEqual({ ok: false, reason: "empty" });
    for (let i = 0; i < LIMITS.maxSimBodies; i++) expect(world.addBody({ points: [{ x: 0, y: 0 }] }).ok).toBe(true);
    expect(world.addBody({ points: [{ x: 0, y: 0 }] })).toEqual({ ok: false, reason: "bodies" });
    world.clear();
    const half = Math.floor(LIMITS.maxSimulationPoints / 2);
    expect(world.addBody({ points: new Array(half).fill({ x: 0, y: 0 }) }).ok).toBe(true);
    expect(world.addBody({ points: new Array(half).fill({ x: 0, y: 0 }) }).ok).toBe(true);
    expect(world.addBody({ points: [{ x: 0, y: 0 }] })).toEqual({ ok: false, reason: "points" });
  });

  it("keeps a full-size world within budget", () => {
    const world = new SimWorld({ ground: -1 });
    const perBody = Math.floor(LIMITS.maxSimulationPoints / 16);
    for (let b = 0; b < 16; b++) {
      expect(world.addBody(chain({ from: [b / 8 - 1, -1], to: [b / 8 - 1, 1], segments: perBody - 1, pinStart: true, bend: 0.3 })).ok).toBe(
        true,
      );
    }
    const start = performance.now();
    for (let i = 0; i < 120; i++) world.step();
    expect(performance.now() - start).toBeLessThan(5000);
    expect(world.resets).toBe(0);
  });
});

describe("rendering", () => {
  it("emits capsules for links and circles for points at the interpolated pose", () => {
    const world = new SimWorld({ gravity: [0, 0] });
    const result = world.addBody(chain({ from: [0, 0], to: [1, 0], segments: 2, radius: 0.1 }));
    if (!result.ok) throw new Error();
    const body = result.body;
    body.ox[2] = 0.5;
    const batch = new ShapeBatch(16);
    const style = { color: [1, 1, 1, 1] as const };
    const drawn = drawBody(batch, body, { alpha: 0.5, links: style, points: style });
    expect(drawn).toEqual({ links: 2, points: 3 });
    expect(batch.count).toBe(5);
    expect(batch.data[0]).toBe(ShapeKind.capsule);
    expect(batch.data[SHAPE_FLOATS + 3]).toBeCloseTo(0.75, 6);
    expect(batch.data[5]).toBeCloseTo(0.1, 6);
    expect(batch.data[2 * SHAPE_FLOATS]).toBe(ShapeKind.circle);
  });

  it("draws an index chain with tapered radii", () => {
    const builder = new BodyBuilder();
    const tube = builder.chain({ from: [0, 0], to: [0, 1], segments: 4, radius: [0.2, 0.1] });
    const world = new SimWorld();
    const result = world.addBody(builder.build());
    if (!result.ok) throw new Error();
    const batch = new ShapeBatch(2);
    expect(drawChain(batch, result.body, tube, 1, { color: [1, 0, 0, 1] })).toBe(2);
    expect(batch.dropped).toBe(2);
    expect(batch.data[5]).toBeCloseTo(0.1875, 6);
  });
});

const BLOWER = { lift: 2.5, stiffness: 0.1, kink: 0.6, leak: 0.1, fill: 30, vent: 8, surge: 2.5, hold: 0.5, thrust: 6, fold: 1.4 };

function airDancer(world: SimWorld, pressure: PressureDef = BLOWER) {
  const builder = new BodyBuilder();
  const tube = builder.chain({ from: [0, -0.78], to: [0, 0.62], segments: 16, radius: 0.07, bend: 0.01, pinStart: true });
  const y = -0.78 + (1.4 * 13) / 16;
  for (const angle of [0.5, 2.64]) {
    builder.chain({ from: [0, y], to: [0.34 * Math.cos(angle), y + 0.34 * Math.sin(angle)], segments: 6, radius: 0.02, bend: 0.004, attachTo: 13, attachBend: 0.004 });
  }
  const result = world.addBody(builder.build({ damping: 1.1, pressure }));
  if (!result.ok) throw new Error(result.reason);
  return { body: result.body, tube };
}

function crosses(body: Body, tube: readonly number[]): boolean {
  const side = (a: number, b: number, c: number) =>
    ((body.x[b] ?? 0) - (body.x[a] ?? 0)) * ((body.y[c] ?? 0) - (body.y[a] ?? 0)) -
    ((body.y[b] ?? 0) - (body.y[a] ?? 0)) * ((body.x[c] ?? 0) - (body.x[a] ?? 0));
  for (let i = 0; i + 1 < tube.length; i++) {
    for (let j = i + 2; j + 1 < tube.length; j++) {
      const [a, b, c, d] = [tube[i], tube[i + 1], tube[j], tube[j + 1]] as [number, number, number, number];
      if (side(a, b, c) * side(a, b, d) < 0 && side(c, d, a) * side(c, d, b) < 0) return true;
    }
  }
  return false;
}

describe("pressure", () => {
  it("collapses at a kink and whips back upright, again and again, under steady air", () => {
    const world = new SimWorld({ ground: -0.78 });
    const { body, tube } = airDancer(world);
    const tip = tube[tube.length - 1] as number;
    const steps = 40 * 120;
    let collapsedAt = -1;
    let cycles = 0;
    let slowest = 0;
    let sum = 0;
    let count = 0;
    let crossed = 0;
    for (let i = 0; i < steps; i++) {
      body.setAir(1.4);
      world.step();
      expect(allFinite(body)).toBe(true);
      if (i < 4 * 120) continue;
      const y = body.y[tip] ?? 0;
      sum += y;
      count++;
      if (crosses(body, tube)) crossed++;
      if (collapsedAt < 0 && y < 0) collapsedAt = i;
      if (collapsedAt >= 0 && y > 0.35) {
        cycles++;
        slowest = Math.max(slowest, (i - collapsedAt) / 120);
        collapsedAt = -1;
      }
    }
    expect(cycles).toBeGreaterThanOrEqual(2);
    expect(slowest).toBeLessThan(4);
    expect(collapsedAt).toBe(-1);
    expect(sum / count).toBeGreaterThan(0.15);
    expect(crossed).toBe(0);
    expect(world.resets).toBe(0);
    expect(maxAbs(body)).toBeLessThan(2);
    expect(body.y[0]).toBe(-0.78);
  });

  it("is deterministic at the fixed step", () => {
    const run = () => {
      const world = new SimWorld({ ground: -0.78 });
      const { body } = airDancer(world);
      for (let i = 0; i < 1200; i++) {
        body.setAir(1 + 0.5 * Math.sin(i / 60));
        world.step();
      }
      return [...body.x, ...body.y, ...body.pressure];
    };
    expect(run()).toEqual(run());
  });

  it("chokes the flow above a sharp kink and builds pressure below it", () => {
    const world = new SimWorld();
    const result = world.addBody(chain({ from: [0, 0], to: [0, 1], segments: 10, pinStart: true }, { pressure: { kink: 0.5, surge: 2, hold: 0.05 } }));
    if (!result.ok) throw new Error(result.reason);
    const body = result.body;
    body.setAir(1);
    for (let i = 0; i < 240; i++) body.updatePressure(SIM_STEP_SEC);
    expect(body.pressure[10]).toBeCloseTo(1, 2);
    for (let i = 6; i <= 10; i++) {
      body.x[i] = (i - 5) * 0.05;
      body.y[i] = 0.5 - (i - 5) * 0.09;
    }
    for (let i = 0; i < 480; i++) body.updatePressure(SIM_STEP_SEC);
    expect(body.open[6]).toBeLessThan(0.2);
    expect(body.pressure[5]).toBeGreaterThan(2);
    expect(body.pressure[10]).toBeLessThan(0.5);
    for (let i = 1; i <= 10; i++) expect(body.pressure[i]).toBeLessThanOrEqual(body.pressure[i - 1] ?? 0);
  });

  it("deflates when the blower stops and keeps pressure, air and forces bounded", () => {
    const world = new SimWorld({ ground: -0.78 });
    const { body, tube } = airDancer(world);
    const tip = tube[tube.length - 1] as number;
    for (let i = 0; i < 600; i++) {
      body.setAir(99);
      world.step();
    }
    expect(body.air).toBe(MAX_AIR);
    expect(Math.max(...body.pressure)).toBeLessThanOrEqual(MAX_PRESSURE);
    body.setAir(Number.NaN);
    expect(body.air).toBe(MAX_AIR);
    for (let i = 0; i < 1200; i++) {
      body.setAir(0);
      world.step();
    }
    expect(Math.max(...body.pressure)).toBeLessThan(0.01);
    expect(body.y[tip]).toBeLessThan(-0.4);
    expect(world.resets).toBe(0);
  });

  it("limits how far one joint folds and keeps the tube from passing through itself", () => {
    const world = new SimWorld({ ground: -0.78 });
    const { body, tube } = airDancer(world, { ...BLOWER, thrust: 20 });
    let worst = 0;
    for (let i = 0; i < 20 * 120; i++) {
      body.setAir(2 + Math.sin(i / 50));
      world.step();
      for (const k of tube) worst = Math.max(worst, Math.abs(body.turnAt(k)));
      expect(crosses(body, tube)).toBe(false);
    }
    expect(worst).toBeLessThan(BLOWER.fold + 0.35);
    expect(body.pairA.length).toBeGreaterThan(0);
    for (let q = 0; q < body.pairA.length; q++) expect(body.parent[body.pairB[q] ?? 0]).not.toBe(body.pairA[q]);
  });

  it("leaves bodies without a pressure model unchanged", () => {
    const body = new Body(chain({ from: [0, 0], to: [0, 1], segments: 4, pinStart: true }));
    expect(body.model).toBeNull();
    expect(body.pairA.length).toBe(0);
    body.updatePressure(SIM_STEP_SEC);
    expect([...body.pfx, ...body.pfy].every((v) => v === 0)).toBe(true);
  });
});

describe("solver caches", () => {
  it("clamps vectors into a reused output", () => {
    const out = new Float64Array(2);
    expect(clampVector(3, 4, 10, out)).toBe(out);
    expect([...out]).toEqual([3, 4]);
    clampVector(30, 40, 10, out);
    expect([...out]).toEqual(clampVector(30, 40, 10));
    clampVector(Number.POSITIVE_INFINITY, Number.NaN, 2, out);
    expect([...out]).toEqual([2, 0]);
  });

  it("applies a stiffness change on the next step and ignores unchanged values", () => {
    const make = () => {
      const world = new SimWorld({ gravity: [0, -2] });
      const result = world.addBody(chain({ from: [0, 0], to: [1, 0], segments: 6, stiffness: 0.3, bend: 0.2, pinStart: true }));
      if (!result.ok) throw new Error(result.reason);
      return { world, body: result.body };
    };
    const a = make();
    const b = make();
    for (let i = 0; i < 50; i++) {
      a.world.step();
      b.world.step();
    }
    expect(b.body.stiffnessDirty).toBe(false);
    b.body.setLinkStiffness(0, 0.3);
    b.body.setBendStiffness(0, b.body.bendStiffness[0] ?? 0);
    expect(b.body.stiffnessDirty).toBe(false);
    b.body.setLinkStiffness(0, 0.9);
    b.body.setBendStiffness(1, 0.9);
    expect(b.body.stiffnessDirty).toBe(true);
    a.world.step();
    b.world.step();
    expect(b.body.stiffnessDirty).toBe(false);
    expect([...b.body.x]).not.toEqual([...a.body.x]);
    expect(b.body.linkStep[0]).toBeCloseTo(1 - Math.pow(0.1, 1 / 8), 12);
  });
});

describe("wrapAngle", () => {
  it("matches atan2 wrapping within 1e-12 across many turns", () => {
    const reference = (a: number) => Math.atan2(Math.sin(a), Math.cos(a));
    for (let i = -20000; i <= 20000; i++) {
      const a = i * 0.0137 + Math.sin(i) * 1e-3;
      const wrapped = wrapAngle(a);
      expect(wrapped).toBeGreaterThanOrEqual(-Math.PI);
      expect(wrapped).toBeLessThanOrEqual(Math.PI);
      const difference = Math.abs(wrapped - reference(a));
      expect(Math.min(difference, Math.abs(difference - 2 * Math.PI))).toBeLessThan(1e-12);
    }
    for (const a of [0, Math.PI, -Math.PI, 1e-300, -0.5]) expect(wrapAngle(a)).toBe(a);
    for (const a of [Number.NaN, Number.POSITIVE_INFINITY]) expect(wrapAngle(a)).toBeNaN();
  });

  it("falls back to atan2 for huge angles and stays close at the boundary", () => {
    const reference = (a: number) => Math.atan2(Math.sin(a), Math.cos(a));
    for (const a of [1e20, -1e20, 1e300, -1e300, 1024.000001, -1024.000001, 5e3, -7.5e6]) expect(wrapAngle(a)).toBe(reference(a));
    expect(wrapAngle(1e20)).toBeCloseTo(-0.7014, 3);
    for (const a of [1024, -1024, 1023.999, -1023.999, 1000.5, -999.25]) {
      const difference = Math.abs(wrapAngle(a) - reference(a));
      expect(Math.min(difference, Math.abs(difference - 2 * Math.PI))).toBeLessThan(1e-12);
    }
  });
});
