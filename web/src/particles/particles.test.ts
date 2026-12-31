import { describe, expect, it } from "vitest";
import { LIMITS } from "../engine/limits";
import { SHAPE_FLOATS, ShapeBatch } from "../engine/shapes";
import { compile, type Program } from "../expr";
import { MAX_PARTICLE_SPEED, ParticleProgram, ParticleSystem, PARTICLE_KIND, withParticles } from "./index";

const STEP = LIMITS.fixedStepSec;

function program(source: string, schema = withParticles({ inputs: { "time.t": "float" } })): Program {
  const result = compile(source, schema);
  if (!result.ok) throw new Error(result.errors.map((e) => e.message).join("\n"));
  return result.program;
}

function steps(system: ParticleSystem, n: number): void {
  for (let i = 0; i < n; i++) system.step();
}

describe("emitters", () => {
  it("spawns at the configured rate and expires after the lifetime", () => {
    const system = new ParticleSystem({ seed: 1 });
    system.addEmitter({ rate: 120, lifetime: [0.5, 0.5] });
    steps(system, 30);
    expect(system.count).toBe(30);
    steps(system, 120);
    expect(system.count).toBeLessThanOrEqual(61);
    expect(system.count).toBeGreaterThanOrEqual(59);
  });

  it("emits bursts and respects per-emitter caps", () => {
    const system = new ParticleSystem({ seed: 1 });
    const emitter = system.addEmitter({ maxParticles: 10, lifetime: [5, 5] });
    if (!emitter) throw new Error();
    expect(emitter.burst(25)).toBe(25);
    system.step();
    expect(system.count).toBe(10);
    expect(emitter.live).toBe(10);
    emitter.burst(Number.NaN);
    emitter.burst(-5);
    system.step();
    expect(system.count).toBe(10);
  });

  it("applies velocity, gravity and drag", () => {
    const system = new ParticleSystem({ seed: 1 });
    const emitter = system.addEmitter({ speed: [1, 1], direction: 0, cone: 0, gravity: [0, -1], lifetime: [10, 10] });
    emitter?.burst(1);
    steps(system, 120);
    expect(system.x[0]).toBeCloseTo(1, 1);
    expect(system.vy[0]).toBeCloseTo(-1, 1);
    const dragged = new ParticleSystem({ seed: 1 });
    dragged.addEmitter({ speed: [1, 1], direction: 0, cone: 0, drag: 2, lifetime: [10, 10] })?.burst(1);
    steps(dragged, 120);
    expect(dragged.vx[0]).toBeCloseTo(Math.exp(-2), 2);
  });

  it("interpolates colour and size over life and draws into a shape batch", () => {
    const system = new ParticleSystem({ seed: 1 });
    system
      .addEmitter({
        speed: [0, 0],
        lifetime: [1, 1],
        colorStart: [1, 0, 0, 1],
        colorEnd: [0, 0, 1, 0],
        sizeStart: 0.1,
        sizeEnd: 0.3,
        additive: true,
      })
      ?.burst(1);
    steps(system, 60);
    const batch = new ShapeBatch(8);
    expect(system.draw(batch, 1)).toBe(1);
    const d = batch.data;
    expect(d[5]).toBeCloseTo(0.2, 2);
    expect(d[11]).toBe(1);
    expect(d[12]).toBeCloseTo(0.5, 1);
    expect(d[14]).toBeCloseTo(0.5, 1);
    expect(d[15]).toBeCloseTo(0.5, 1);
  });

  it("reuses the lowest free slot so the active range stays compact", () => {
    const system = new ParticleSystem({ seed: 1 });
    const emitter = system.addEmitter({ lifetime: [10, 10] });
    emitter?.burst(5);
    system.step();
    expect(system.highWater).toBe(5);
    system.kill(1);
    system.kill(4);
    expect(system.highWater).toBe(4);
    emitter?.burst(1);
    system.step();
    expect(system.alive[1]).toBe(1);
    expect(system.count).toBe(4);
  });
});

describe("limits", () => {
  it("caps capacity to the engine-wide particle limit", () => {
    expect(new ParticleSystem({ capacity: 1e9 }).capacity).toBe(LIMITS.maxParticles);
    expect(new ParticleSystem({ capacity: Number.NaN }).capacity).toBe(LIMITS.maxParticles);
    expect(new ParticleSystem({ capacity: -1 }).capacity).toBe(0);
  });

  it("never exceeds capacity and counts dropped spawns", () => {
    const system = new ParticleSystem({ capacity: 100, seed: 3 });
    const a = system.addEmitter({ rate: 1e9, lifetime: [30, 30] });
    const b = system.addEmitter({ rate: 1e9, lifetime: [30, 30] });
    expect(a?.config.rate).toBe(LIMITS.maxParticleSpawnRate);
    expect(a?.config.maxParticles).toBe(100);
    steps(system, 10);
    expect(system.count).toBe(100);
    expect(system.dropped).toBeGreaterThan(0);
    expect((a?.live ?? 0) + (b?.live ?? 0)).toBe(100);
  });

  it("caps the number of emitters", () => {
    const system = new ParticleSystem();
    for (let i = 0; i < LIMITS.maxParticleEmitters; i++) expect(system.addEmitter()).not.toBeNull();
    expect(system.addEmitter()).toBeNull();
  });

  it("clamps emitter parameters and keeps previous values for non-finite updates", () => {
    const system = new ParticleSystem();
    const emitter = system.addEmitter({
      lifetime: [-5, 1e9],
      speed: [1e9, Number.NaN],
      position: [1e9, Number.NEGATIVE_INFINITY],
      sizeStart: 1e9,
      colorStart: [2, -1, Number.NaN, 0.5],
    });
    if (!emitter) throw new Error();
    expect(emitter.config.lifetime).toEqual([0.01, 30]);
    expect(emitter.config.speed).toEqual([0.5, 50]);
    expect(emitter.config.position).toEqual([100, 0]);
    expect(emitter.config.sizeStart).toBe(2);
    expect(emitter.config.colorStart).toEqual([1, 0, 1, 0.5]);
    emitter.set({ rate: Number.NaN, position: [0.5, 0.5] });
    expect(emitter.config.rate).toBe(0);
    expect(emitter.config.position).toEqual([0.5, 0.5]);
    expect(emitter.config.lifetime).toEqual([0.01, 30]);
  });

  it("handles a full pool within a frame budget", () => {
    const system = new ParticleSystem({ seed: 5 });
    system.addEmitter({ rate: LIMITS.maxParticleSpawnRate, lifetime: [5, 5], speed: [0.1, 1] });
    steps(system, 300);
    expect(system.count).toBe(LIMITS.maxParticles);
    const batch = new ShapeBatch(LIMITS.maxShapes);
    const start = performance.now();
    system.step();
    system.draw(batch);
    expect(performance.now() - start).toBeLessThan(500);
    expect(batch.count).toBe(LIMITS.maxShapes);
    expect(batch.dropped).toBe(LIMITS.maxParticles - LIMITS.maxShapes);
  });
});

describe("determinism", () => {
  const run = (seed: number) => {
    const system = new ParticleSystem({ seed });
    system.addEmitter({ rate: 500, lifetime: [0.2, 1.5], speed: [0.1, 2], spread: 0.3, gravity: [0, -1] });
    for (let frame = 0; frame < 120; frame++) system.advance(1 / 60);
    return system;
  };

  it("produces identical particles for the same seed", () => {
    const a = run(42);
    const b = run(42);
    expect(a.count).toBe(b.count);
    expect([...a.x]).toEqual([...b.x]);
    expect([...a.vy]).toEqual([...b.vy]);
    expect([...a.rand]).toEqual([...b.rand]);
  });

  it("differs across seeds and restarts deterministically after reset", () => {
    const a = run(42);
    const c = run(43);
    expect([...a.x]).not.toEqual([...c.x]);
    const again = run(43);
    again.reset(42);
    for (let frame = 0; frame < 120; frame++) again.advance(1 / 60);
    expect([...again.x.subarray(0, again.highWater)]).toEqual([...a.x.subarray(0, a.highWater)]);
  });

  it("caps catch-up steps", () => {
    const system = new ParticleSystem();
    expect(system.advance(5).steps).toBe(LIMITS.maxCatchUpSteps);
    expect(system.advance(Number.NaN).steps).toBe(0);
  });
});

describe("NaN handling", () => {
  it("kills particles whose state becomes non-finite or escapes the extent", () => {
    const system = new ParticleSystem({ seed: 1 });
    system.addEmitter({ lifetime: [10, 10] })?.burst(3);
    system.step();
    system.vx[0] = Number.NaN;
    system.x[1] = Number.POSITIVE_INFINITY;
    system.x[2] = 1e6;
    system.step();
    expect(system.count).toBe(0);
    expect(system.killed).toBe(3);
  });

  it("clamps speed", () => {
    const system = new ParticleSystem({ seed: 1 });
    system.addEmitter({ lifetime: [10, 10], speed: [0, 0] })?.burst(1);
    system.step();
    system.vx[0] = 1e30;
    system.step();
    expect(Math.hypot(system.vx[0] ?? 0, system.vy[0] ?? 0)).toBeCloseTo(MAX_PARTICLE_SPEED, 3);
  });
});

describe("expression adapter", () => {
  it("runs the per-particle pass with particle inputs and applies outputs", () => {
    const system = new ParticleSystem({ seed: 1 });
    system.addEmitter({ speed: [1, 1], direction: 0, cone: 0, lifetime: [2, 2] })?.burst(4);
    steps(system, 60);
    const adapter = new ParticleProgram(
      program(`each p {
  p.velocity = p.vel * 0.5
  p.accel = vec2(0, 1)
  p.color = hsv(p.t, 1, 1)
  p.alpha = 1 - p.t
  p.size = 0.05 + p.rand * 0.01 + p.index * 0
}`),
    );
    expect(adapter.active).toBe(true);
    const result = adapter.run(system);
    expect(result?.ok).toBe(true);
    expect(system.vx[0]).toBeCloseTo(0.5, 3);
    expect(system.ax[0]).toBe(0);
    expect(system.ay[0]).toBe(1);
    expect(system.overrides[0]).toBe(7);
    expect(system.color[3]).toBeCloseTo(0.75, 2);
    const batch = new ShapeBatch(8);
    system.draw(batch, 1);
    expect(batch.count).toBe(4);
    expect(batch.data[5]).toBeCloseTo(0.05 + (system.rand[0] ?? 0) * 0.01, 5);
    expect(batch.data[15]).toBeCloseTo(0.75, 2);
    steps(system, 60);
    expect(system.vy[0]).toBeCloseTo(0.5, 1);
  });

  it("only overrides outputs that the program assigns", () => {
    const system = new ParticleSystem({ seed: 1 });
    system.addEmitter({ speed: [1, 1], direction: 0, cone: 0, lifetime: [2, 2] })?.burst(1);
    system.step();
    const vx = system.vx[0];
    new ParticleProgram(program("each p { p.size = 0.2 }")).run(system);
    expect(system.vx[0]).toBe(vx);
    expect(system.overrides[0]).toBe(4);
  });

  it("is inactive without a particle pass", () => {
    const adapter = new ParticleProgram(program("frame { }"));
    expect(adapter.active).toBe(false);
    expect(adapter.run(new ParticleSystem())).toBeNull();
  });

  it("resets per-particle state when a slot is reused", () => {
    const system = new ParticleSystem({ seed: 1 });
    const emitter = system.addEmitter({ speed: [0, 0], lifetime: [10, 10] });
    emitter?.burst(2);
    system.step();
    const p = program("each p {\n state n = 0\n n += 1\n p.size = n * 0.01 }");
    const adapter = new ParticleProgram(p);
    adapter.run(system);
    adapter.run(system);
    expect(p.elementState(PARTICLE_KIND, "n", 0)).toBe(2);
    system.kill(0);
    emitter?.burst(1);
    system.step();
    adapter.run(system);
    expect(p.elementState(PARTICLE_KIND, "n", 0)).toBe(1);
    expect(p.elementState(PARTICLE_KIND, "n", 1)).toBe(3);
  });

  it("falls back to defaults and clamps for non-finite and huge outputs", () => {
    const system = new ParticleSystem({ seed: 1 });
    system.addEmitter({ lifetime: [10, 10] })?.burst(2);
    system.step();
    new ParticleProgram(program("each p {\n p.velocity = vec2(1 / 0, 0 / 0)\n p.accel = vec2(1e30, -1e30)\n p.size = 0 / 0 }")).run(system);
    for (const v of [system.vx[0], system.vy[0], system.ax[0], system.ay[0], system.size[0]]) expect(Number.isFinite(v)).toBe(true);
    expect(system.ax[0]).toBe(100);
    expect(system.ay[0]).toBe(-100);
    steps(system, 10);
    expect(system.count).toBe(2);
  });

  it("reports budget exhaustion from the expression program", () => {
    const system = new ParticleSystem({ seed: 1 });
    system.addEmitter({ lifetime: [10, 10] })?.burst(200);
    system.step();
    const result = compile("each p { p.size = sin(p.t) + sin(p.t) + sin(p.t) + sin(p.t) }", withParticles(), {
      budget: { each: 100 },
    });
    if (!result.ok) throw new Error();
    const outcome = new ParticleProgram(result.program).run(system);
    expect(outcome).toEqual({ ok: false, reason: "budget", pass: "each" });
    expect(system.overrides[0]).toBe(0);
  });

  it("skips dead slots when applying outputs", () => {
    const system = new ParticleSystem({ seed: 1 });
    system.addEmitter({ lifetime: [10, 10] })?.burst(3);
    system.step();
    system.kill(1);
    const p = program("each p { p.size = p.alive }");
    new ParticleProgram(p).run(system);
    expect([...(p.elementOutput(PARTICLE_KIND, "p.size") ?? [])]).toEqual([1, 0, 1]);
    expect(system.overrides[1]).toBe(0);
    expect(SHAPE_FLOATS).toBe(16);
  });
});
