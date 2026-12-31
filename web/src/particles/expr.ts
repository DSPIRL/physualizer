import type { ElementDecl, Program, RunResult, Schema, ValueType } from "../expr";
import { LIMITS } from "../engine/limits";
import { MAX_PARTICLE_ACCEL, MAX_PARTICLE_SIZE, MAX_PARTICLE_SPEED, Override, type ParticleSystem } from "./system";

export const PARTICLE_KIND = "p";

export function particleInputs(kind: string) {
  return Object.freeze({
    pos: `${kind}.pos`,
    vel: `${kind}.vel`,
    age: `${kind}.age`,
    life: `${kind}.life`,
    t: `${kind}.t`,
    rand: `${kind}.rand`,
    emitter: `${kind}.emitter`,
    alive: `${kind}.alive`,
  });
}

export function particleOutputs(kind: string) {
  return Object.freeze({
    accel: `${kind}.accel`,
    velocity: `${kind}.velocity`,
    color: `${kind}.color`,
    alpha: `${kind}.alpha`,
    size: `${kind}.size`,
  });
}

export const PARTICLE_INPUTS = particleInputs(PARTICLE_KIND);
export const PARTICLE_OUTPUTS = particleOutputs(PARTICLE_KIND);

export function particleElement(kind: string, maxCount: number = LIMITS.maxParticles): ElementDecl {
  const i = particleInputs(kind);
  const o = particleOutputs(kind);
  const inputs: Record<string, ValueType> = {
    [i.pos]: "vec2",
    [i.vel]: "vec2",
    [i.age]: "float",
    [i.life]: "float",
    [i.t]: "float",
    [i.rand]: "float",
    [i.emitter]: "float",
    [i.alive]: "float",
  };
  return Object.freeze<ElementDecl>({
    maxCount: Math.max(1, Math.min(LIMITS.maxParticles, maxCount)),
    inputs,
    outputs: {
      [o.accel]: { type: "vec2", default: [0, 0], min: -MAX_PARTICLE_ACCEL, max: MAX_PARTICLE_ACCEL },
      [o.velocity]: { type: "vec2", default: [0, 0], min: -MAX_PARTICLE_SPEED, max: MAX_PARTICLE_SPEED },
      [o.color]: { type: "colour", default: [1, 1, 1], min: 0, max: 1 },
      [o.alpha]: { type: "float", default: 1, min: 0, max: 1 },
      [o.size]: { type: "float", default: 0.02, min: 0, max: MAX_PARTICLE_SIZE },
    },
  });
}

export const PARTICLE_ELEMENT: ElementDecl = particleElement(PARTICLE_KIND);

export function withParticles(schema: Schema = {}): Schema {
  return { ...schema, elements: { ...schema.elements, [PARTICLE_KIND]: PARTICLE_ELEMENT } };
}

const finiteOr = (value: number | undefined, fallback: number): number =>
  value !== undefined && Number.isFinite(value) ? value : fallback;

export class ParticleProgram {
  readonly active: boolean;
  private readonly assigned: { accel: boolean; velocity: boolean; color: boolean; alpha: boolean; size: boolean };
  private readonly seen: Uint32Array;
  private readonly pos: Float64Array;
  private readonly vel: Float64Array;
  private readonly age: Float64Array;
  private readonly life: Float64Array;
  private readonly t: Float64Array;
  private readonly rand: Float64Array;
  private readonly emitter: Float64Array;
  private readonly alive: Float64Array;
  private readonly columns: Map<string, Float64Array>;

  private readonly kind: string;
  private readonly outputNames: ReturnType<typeof particleOutputs>;

  constructor(
    readonly program: Program,
    capacity: number = LIMITS.maxParticles,
    kind: string = PARTICLE_KIND,
  ) {
    this.kind = kind;
    const names = particleInputs(kind);
    const outputNames = particleOutputs(kind);
    this.outputNames = outputNames;
    const info = program.elements.get(kind);
    this.active = info?.hasPass === true;
    const assigned = (name: string) => info?.outputs.get(name)?.assigned === true;
    this.assigned = {
      accel: assigned(outputNames.accel),
      velocity: assigned(outputNames.velocity),
      color: assigned(outputNames.color),
      alpha: assigned(outputNames.alpha),
      size: assigned(outputNames.size),
    };
    const n = Math.max(0, Math.min(capacity, info?.maxCount ?? 0));
    this.seen = new Uint32Array(n);
    this.pos = new Float64Array(n * 2);
    this.vel = new Float64Array(n * 2);
    this.age = new Float64Array(n);
    this.life = new Float64Array(n);
    this.t = new Float64Array(n);
    this.rand = new Float64Array(n);
    this.emitter = new Float64Array(n);
    this.alive = new Float64Array(n);
    this.columns = new Map([
      [names.pos, this.pos],
      [names.vel, this.vel],
      [names.age, this.age],
      [names.life, this.life],
      [names.t, this.t],
      [names.rand, this.rand],
      [names.emitter, this.emitter],
      [names.alive, this.alive],
    ]);
  }

  run(system: ParticleSystem): RunResult | null {
    if (!this.active) return null;
    const count = Math.min(system.highWater, this.seen.length);
    for (let i = 0; i < count; i++) {
      const alive = system.alive[i] === 1;
      this.alive[i] = alive ? 1 : 0;
      const generation = system.generation[i] ?? 0;
      if (alive && this.seen[i] !== generation) {
        this.program.resetElement(this.kind, i);
        this.seen[i] = generation;
      }
      this.pos[i * 2] = system.x[i] ?? 0;
      this.pos[i * 2 + 1] = system.y[i] ?? 0;
      this.vel[i * 2] = system.vx[i] ?? 0;
      this.vel[i * 2 + 1] = system.vy[i] ?? 0;
      const age = system.age[i] ?? 0;
      const life = system.life[i] ?? 1;
      this.age[i] = age;
      this.life[i] = life;
      this.t[i] = life > 0 ? Math.min(1, age / life) : 1;
      this.rand[i] = system.rand[i] ?? 0;
      this.emitter[i] = system.emitter[i] ?? 0;
    }
    const result = this.program.runEach(this.kind, count, this.columns);
    if (!result.ok) return result;
    this.apply(system, count);
    return result;
  }

  private apply(system: ParticleSystem, count: number): void {
    const { assigned, program, kind, outputNames: o } = this;
    const accel = assigned.accel ? program.elementOutput(kind, o.accel) : undefined;
    const velocity = assigned.velocity ? program.elementOutput(kind, o.velocity) : undefined;
    const color = assigned.color ? program.elementOutput(kind, o.color) : undefined;
    const alpha = assigned.alpha ? program.elementOutput(kind, o.alpha) : undefined;
    const size = assigned.size ? program.elementOutput(kind, o.size) : undefined;
    for (let i = 0; i < count; i++) {
      if (system.alive[i] !== 1) continue;
      if (accel) {
        system.ax[i] = finiteOr(accel[i * 2], 0);
        system.ay[i] = finiteOr(accel[i * 2 + 1], 0);
      }
      if (velocity) {
        system.vx[i] = finiteOr(velocity[i * 2], system.vx[i] ?? 0);
        system.vy[i] = finiteOr(velocity[i * 2 + 1], system.vy[i] ?? 0);
      }
      let flags = system.overrides[i] ?? 0;
      if (color) {
        system.color[i * 4] = finiteOr(color[i * 3], 1);
        system.color[i * 4 + 1] = finiteOr(color[i * 3 + 1], 1);
        system.color[i * 4 + 2] = finiteOr(color[i * 3 + 2], 1);
        flags |= Override.color;
      }
      if (alpha) {
        system.color[i * 4 + 3] = finiteOr(alpha[i], 1);
        flags |= Override.alpha;
      }
      if (size) {
        system.size[i] = finiteOr(size[i], 0);
        flags |= Override.size;
      }
      system.overrides[i] = flags;
    }
  }
}
