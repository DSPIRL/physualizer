import { LIMITS } from "../engine/limits";
import { FixedStepLoop, type StepResult } from "../engine/loop";
import type { Rgba, ShapeBatch } from "../engine/shapes";

export type Vec2 = readonly [number, number];
export type Range = readonly [number, number];

export interface EmitterDef {
  readonly position?: Vec2;
  readonly spread?: number;
  readonly rate?: number;
  readonly lifetime?: Range;
  readonly speed?: Range;
  readonly direction?: number;
  readonly cone?: number;
  readonly gravity?: Vec2;
  readonly drag?: number;
  readonly colorStart?: Rgba;
  readonly colorEnd?: Rgba;
  readonly sizeStart?: number;
  readonly sizeEnd?: number;
  readonly maxParticles?: number;
  readonly additive?: boolean;
  readonly glow?: number;
  readonly active?: boolean;
}

export interface EmitterConfig {
  readonly position: Vec2;
  readonly spread: number;
  readonly rate: number;
  readonly lifetime: Range;
  readonly speed: Range;
  readonly direction: number;
  readonly cone: number;
  readonly gravity: Vec2;
  readonly drag: number;
  readonly colorStart: Rgba;
  readonly colorEnd: Rgba;
  readonly sizeStart: number;
  readonly sizeEnd: number;
  readonly maxParticles: number;
  readonly additive: boolean;
  readonly glow: number;
  readonly active: boolean;
}

export interface ParticleSystemOptions {
  readonly capacity?: number;
  readonly seed?: number;
}

export const MIN_LIFETIME = 0.01;
export const MAX_LIFETIME = 30;
export const MAX_PARTICLE_SPEED = 50;
export const MAX_PARTICLE_ACCEL = 100;
export const MAX_PARTICLE_DRAG = 20;
export const MAX_PARTICLE_SIZE = 2;
export const MAX_SPREAD = 10;
export const PARTICLE_EXTENT = 100;

export const Override = Object.freeze({ color: 1, alpha: 2, size: 4 });

const finite = (value: unknown, fallback: number): number =>
  typeof value === "number" && Number.isFinite(value) ? value : fallback;

const clamp = (value: unknown, min: number, max: number, fallback: number): number =>
  Math.max(min, Math.min(max, finite(value, fallback)));

const particleStyle = { color: [0, 0, 0, 0] as [number, number, number, number], additive: false, glow: 0 };

function range(value: Range | undefined, min: number, max: number, fallback: Range): Range {
  const lo = clamp(value?.[0], min, max, fallback[0]);
  const hi = clamp(value?.[1], min, max, fallback[1]);
  return [Math.min(lo, hi), Math.max(lo, hi)];
}

function vec(value: Vec2 | undefined, limit: number, fallback: Vec2): Vec2 {
  return [clamp(value?.[0], -limit, limit, fallback[0]), clamp(value?.[1], -limit, limit, fallback[1])];
}

function colour(value: Rgba | undefined, fallback: Rgba): Rgba {
  return [
    clamp(value?.[0], 0, 1, fallback[0]),
    clamp(value?.[1], 0, 1, fallback[1]),
    clamp(value?.[2], 0, 1, fallback[2]),
    clamp(value?.[3], 0, 1, fallback[3]),
  ];
}

export const DEFAULT_EMITTER: EmitterConfig = Object.freeze<EmitterConfig>({
  position: [0, 0],
  spread: 0,
  rate: 0,
  lifetime: [1, 1],
  speed: [0.5, 0.5],
  direction: Math.PI / 2,
  cone: Math.PI * 2,
  gravity: [0, 0],
  drag: 0,
  colorStart: [1, 1, 1, 1],
  colorEnd: [1, 1, 1, 0],
  sizeStart: 0.02,
  sizeEnd: 0.02,
  maxParticles: LIMITS.maxParticles,
  additive: false,
  glow: 0,
  active: true,
});

export function sanitizeEmitter(def: EmitterDef, base: EmitterConfig = DEFAULT_EMITTER, capacity: number = LIMITS.maxParticles): EmitterConfig {
  return {
    position: vec(def.position, PARTICLE_EXTENT, base.position),
    spread: clamp(def.spread, 0, MAX_SPREAD, base.spread),
    rate: clamp(def.rate, 0, LIMITS.maxParticleSpawnRate, base.rate),
    lifetime: range(def.lifetime, MIN_LIFETIME, MAX_LIFETIME, base.lifetime),
    speed: range(def.speed, 0, MAX_PARTICLE_SPEED, base.speed),
    direction: finite(def.direction, base.direction) % (Math.PI * 2),
    cone: clamp(def.cone, 0, Math.PI * 2, base.cone),
    gravity: vec(def.gravity, MAX_PARTICLE_ACCEL, base.gravity),
    drag: clamp(def.drag, 0, MAX_PARTICLE_DRAG, base.drag),
    colorStart: colour(def.colorStart, base.colorStart),
    colorEnd: colour(def.colorEnd, base.colorEnd),
    sizeStart: clamp(def.sizeStart, 0, MAX_PARTICLE_SIZE, base.sizeStart),
    sizeEnd: clamp(def.sizeEnd, 0, MAX_PARTICLE_SIZE, base.sizeEnd),
    maxParticles: Math.floor(clamp(def.maxParticles, 0, capacity, Math.min(base.maxParticles, capacity))),
    additive: def.additive ?? base.additive,
    glow: clamp(def.glow, 0, 2, base.glow),
    active: def.active ?? base.active,
  };
}

export function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export class Emitter {
  config: EmitterConfig;
  live = 0;
  pending = 0;
  private accumulator = 0;

  constructor(
    readonly index: number,
    config: EmitterConfig,
    private readonly capacity: number,
  ) {
    this.config = config;
  }

  set(def: EmitterDef): void {
    this.config = sanitizeEmitter(def, this.config, this.capacity);
  }

  burst(count: number): number {
    const n = Math.floor(clamp(count, 0, this.capacity, 0));
    this.pending = Math.min(this.capacity, this.pending + n);
    return n;
  }

  takeSpawns(dt: number): number {
    if (this.config.active) this.accumulator += this.config.rate * dt;
    else this.accumulator = 0;
    const fromRate = Math.floor(this.accumulator);
    this.accumulator -= fromRate;
    const total = fromRate + this.pending;
    this.pending = 0;
    return Math.min(total, Math.max(0, this.config.maxParticles - this.live));
  }

  clear(): void {
    this.accumulator = 0;
    this.pending = 0;
  }
}

class FreeSlots {
  private readonly heap: Int32Array;
  private size = 0;

  constructor(capacity: number) {
    this.heap = new Int32Array(capacity);
    this.reset();
  }

  get count(): number {
    return this.size;
  }

  reset(): void {
    for (let i = 0; i < this.heap.length; i++) this.heap[i] = i;
    this.size = this.heap.length;
  }

  push(value: number): void {
    const heap = this.heap;
    let i = this.size++;
    heap[i] = value;
    while (i > 0) {
      const parent = (i - 1) >> 1;
      if ((heap[parent] ?? 0) <= value) break;
      heap[i] = heap[parent] ?? 0;
      heap[parent] = value;
      i = parent;
    }
  }

  pop(): number {
    const heap = this.heap;
    const top = heap[0] ?? -1;
    const last = heap[--this.size] ?? 0;
    let i = 0;
    heap[0] = last;
    for (;;) {
      const l = i * 2 + 1;
      const r = l + 1;
      let m = i;
      if (l < this.size && (heap[l] ?? 0) < (heap[m] ?? 0)) m = l;
      if (r < this.size && (heap[r] ?? 0) < (heap[m] ?? 0)) m = r;
      if (m === i) break;
      const t = heap[m] ?? 0;
      heap[m] = heap[i] ?? 0;
      heap[i] = t;
      i = m;
    }
    return top;
  }
}

export class ParticleSystem {
  readonly capacity: number;
  readonly emitters: Emitter[] = [];
  readonly alive: Uint8Array;
  readonly generation: Uint32Array;
  readonly emitter: Uint8Array;
  readonly x: Float32Array;
  readonly y: Float32Array;
  readonly ox: Float32Array;
  readonly oy: Float32Array;
  readonly vx: Float32Array;
  readonly vy: Float32Array;
  readonly ax: Float32Array;
  readonly ay: Float32Array;
  readonly age: Float32Array;
  readonly life: Float32Array;
  readonly rand: Float32Array;
  readonly overrides: Uint8Array;
  readonly color: Float32Array;
  readonly size: Float32Array;
  readonly loop = new FixedStepLoop(LIMITS.fixedStepSec, LIMITS.maxCatchUpSteps);
  count = 0;
  highWater = 0;
  dropped = 0;
  killed = 0;
  alpha = 1;
  private readonly free: FreeSlots;
  private random: () => number;

  constructor(options: ParticleSystemOptions = {}) {
    const capacity = Math.floor(clamp(options.capacity, 0, LIMITS.maxParticles, LIMITS.maxParticles));
    this.capacity = capacity;
    this.alive = new Uint8Array(capacity);
    this.generation = new Uint32Array(capacity);
    this.emitter = new Uint8Array(capacity);
    this.x = new Float32Array(capacity);
    this.y = new Float32Array(capacity);
    this.ox = new Float32Array(capacity);
    this.oy = new Float32Array(capacity);
    this.vx = new Float32Array(capacity);
    this.vy = new Float32Array(capacity);
    this.ax = new Float32Array(capacity);
    this.ay = new Float32Array(capacity);
    this.age = new Float32Array(capacity);
    this.life = new Float32Array(capacity);
    this.rand = new Float32Array(capacity);
    this.overrides = new Uint8Array(capacity);
    this.color = new Float32Array(capacity * 4);
    this.size = new Float32Array(capacity);
    this.free = new FreeSlots(capacity);
    this.random = mulberry32(finite(options.seed, 1));
  }

  addEmitter(def: EmitterDef = {}): Emitter | null {
    if (this.emitters.length >= LIMITS.maxParticleEmitters) return null;
    const emitter = new Emitter(this.emitters.length, sanitizeEmitter(def, DEFAULT_EMITTER, this.capacity), this.capacity);
    this.emitters.push(emitter);
    return emitter;
  }

  reset(seed?: number): void {
    this.alive.fill(0);
    this.overrides.fill(0);
    this.ax.fill(0);
    this.ay.fill(0);
    for (let i = 0; i < this.highWater; i++) this.generation[i] = ((this.generation[i] ?? 0) + 1) >>> 0;
    this.free.reset();
    this.count = 0;
    this.highWater = 0;
    this.dropped = 0;
    this.killed = 0;
    for (const emitter of this.emitters) {
      emitter.live = 0;
      emitter.clear();
    }
    if (seed !== undefined) this.random = mulberry32(finite(seed, 1));
    this.loop.reset();
    this.alpha = 1;
  }

  resync(): void {
    this.loop.reset();
    this.alpha = 1;
  }

  advance(dtSec: number): StepResult {
    const result = this.loop.advance(dtSec);
    for (let i = 0; i < result.steps; i++) this.step();
    this.alpha = result.alpha;
    return result;
  }

  step(): void {
    const dt = this.loop.stepSec;
    this.integrate(dt);
    for (const emitter of this.emitters) {
      const n = emitter.takeSpawns(dt);
      for (let i = 0; i < n; i++) {
        if (!this.spawn(emitter)) {
          this.dropped += n - i;
          break;
        }
      }
    }
  }

  kill(index: number): void {
    if (index < 0 || index >= this.capacity || this.alive[index] !== 1) return;
    this.alive[index] = 0;
    this.count--;
    const emitter = this.emitters[this.emitter[index] ?? 0];
    if (emitter) emitter.live--;
    this.free.push(index);
    while (this.highWater > 0 && this.alive[this.highWater - 1] !== 1) this.highWater--;
  }

  private spawn(emitter: Emitter): boolean {
    if (this.free.count === 0) return false;
    const i = this.free.pop();
    const c = emitter.config;
    const r = this.random;
    const angle = c.direction + (r() - 0.5) * c.cone;
    const speed = c.speed[0] + (c.speed[1] - c.speed[0]) * r();
    const radius = c.spread * Math.sqrt(r());
    const theta = r() * Math.PI * 2;
    const x = c.position[0] + Math.cos(theta) * radius;
    const y = c.position[1] + Math.sin(theta) * radius;
    this.alive[i] = 1;
    this.generation[i] = ((this.generation[i] ?? 0) + 1) >>> 0;
    this.emitter[i] = emitter.index;
    this.x[i] = x;
    this.y[i] = y;
    this.ox[i] = x;
    this.oy[i] = y;
    this.vx[i] = Math.cos(angle) * speed;
    this.vy[i] = Math.sin(angle) * speed;
    this.ax[i] = 0;
    this.ay[i] = 0;
    this.age[i] = 0;
    this.life[i] = c.lifetime[0] + (c.lifetime[1] - c.lifetime[0]) * r();
    this.rand[i] = r();
    this.overrides[i] = 0;
    this.count++;
    emitter.live++;
    if (i + 1 > this.highWater) this.highWater = i + 1;
    return true;
  }

  private integrate(dt: number): void {
    const emitters = this.emitters;
    for (let i = 0; i < this.highWater; i++) {
      if (this.alive[i] !== 1) continue;
      const age = (this.age[i] ?? 0) + dt;
      if (age >= (this.life[i] ?? 0)) {
        this.kill(i);
        continue;
      }
      this.age[i] = age;
      const c = emitters[this.emitter[i] ?? 0]?.config ?? DEFAULT_EMITTER;
      const keep = Math.exp(-c.drag * dt);
      let vx = ((this.vx[i] ?? 0) + (c.gravity[0] + (this.ax[i] ?? 0)) * dt) * keep;
      let vy = ((this.vy[i] ?? 0) + (c.gravity[1] + (this.ay[i] ?? 0)) * dt) * keep;
      const speed = Math.hypot(vx, vy);
      if (!Number.isFinite(speed)) {
        this.killed++;
        this.kill(i);
        continue;
      }
      if (speed > MAX_PARTICLE_SPEED) {
        vx *= MAX_PARTICLE_SPEED / speed;
        vy *= MAX_PARTICLE_SPEED / speed;
      }
      const x = this.x[i] ?? 0;
      const y = this.y[i] ?? 0;
      this.ox[i] = x;
      this.oy[i] = y;
      const nx = x + vx * dt;
      const ny = y + vy * dt;
      if (!Number.isFinite(nx) || !Number.isFinite(ny) || Math.abs(nx) > PARTICLE_EXTENT || Math.abs(ny) > PARTICLE_EXTENT) {
        this.killed++;
        this.kill(i);
        continue;
      }
      this.vx[i] = vx;
      this.vy[i] = vy;
      this.x[i] = nx;
      this.y[i] = ny;
    }
  }

  draw(batch: ShapeBatch, alpha = this.alpha): number {
    const t = clamp(alpha, 0, 1, 1);
    let drawn = 0;
    for (let i = 0; i < this.highWater; i++) {
      if (this.alive[i] !== 1) continue;
      const emitter = this.emitters[this.emitter[i] ?? 0];
      const c = emitter?.config ?? DEFAULT_EMITTER;
      const life = this.life[i] ?? 1;
      const u = Math.min(1, Math.max(0, (this.age[i] ?? 0) / life));
      const flags = this.overrides[i] ?? 0;
      const o = i * 4;
      const color = particleStyle.color;
      if ((flags & Override.color) !== 0) {
        color[0] = this.color[o] ?? 1;
        color[1] = this.color[o + 1] ?? 1;
        color[2] = this.color[o + 2] ?? 1;
      } else {
        color[0] = c.colorStart[0] + (c.colorEnd[0] - c.colorStart[0]) * u;
        color[1] = c.colorStart[1] + (c.colorEnd[1] - c.colorStart[1]) * u;
        color[2] = c.colorStart[2] + (c.colorEnd[2] - c.colorStart[2]) * u;
      }
      color[3] =
        (flags & Override.alpha) !== 0 ? (this.color[o + 3] ?? 1) : c.colorStart[3] + (c.colorEnd[3] - c.colorStart[3]) * u;
      const size = (flags & Override.size) !== 0 ? (this.size[i] ?? 0) : c.sizeStart + (c.sizeEnd - c.sizeStart) * u;
      const ox = this.ox[i] ?? 0;
      const oy = this.oy[i] ?? 0;
      const x = ox + ((this.x[i] ?? 0) - ox) * t;
      const y = oy + ((this.y[i] ?? 0) - oy) * t;
      particleStyle.additive = c.additive;
      particleStyle.glow = c.glow;
      if (batch.circle(x, y, size, particleStyle)) drawn++;
    }
    return drawn;
  }
}
