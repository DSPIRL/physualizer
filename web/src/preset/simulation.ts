import type { Program, RunResult } from "../expr";
import type { ShapeBatch, ShapeStyle } from "../engine/shapes";
import { type EmitterDef, ParticleProgram, ParticleSystem } from "../particles";
import { type Body, BodyBuilder, SIM_STEP_SEC, SimWorld } from "../sim";
import { signedAngle } from "../sim/body";
import type { TextLabelSpec } from "../text";
import { type Outputs, qualified } from "./bindings";
import {
  type ChainElement,
  chainBodyPoints,
  type EmitterSpec,
  type ParticlesElement,
  PRESET_LIMITS,
  type Radius,
  type SceneElement,
  type TextElement,
} from "./format";

export interface TrackText {
  readonly title: string;
  readonly artist: string;
  readonly album: string;
}

export const NO_TRACK: TrackText = Object.freeze({ title: "", artist: "", album: "" });

interface ChainState {
  readonly element: ChainElement;
  readonly bodies: Body[];
  readonly perBody: number;
  readonly t: Float64Array;
  readonly branch: Float64Array;
  readonly bodyIndex: Float64Array;
  readonly pos: Float64Array;
  readonly vel: Float64Array;
  readonly bend: Float64Array;
  readonly flow: Float64Array;
  readonly bendAt: Int32Array;
  readonly columns: Map<string, Float64Array>;
  readonly tip: Float64Array;
  readonly hands: Float64Array;
}

interface ParticleState {
  readonly element: ParticlesElement;
  readonly system: ParticleSystem;
  readonly base: EmitterDef[];
  readonly program: ParticleProgram | null;
}

function bendAngle(body: Body, n: number): number {
  const a = body.bendA[n] ?? 0;
  const b = body.bendB[n] ?? 0;
  const c = body.bendC[n] ?? 0;
  return signedAngle(body.x[a] ?? 0, body.y[a] ?? 0, body.x[b] ?? 0, body.y[b] ?? 0, body.x[c] ?? 0, body.y[c] ?? 0);
}

const here = new Float64Array(2);
const there = new Float64Array(2);
const chainStyle = { color: [0, 0, 0, 0] as [number, number, number, number], glow: 0, additive: false };

const radiusPair = (radius: Radius | undefined, fallback: number): readonly [number, number] =>
  typeof radius === "number" ? [radius, radius] : (radius ?? [fallback, fallback]);

function buildChainBody(element: ChainElement, offset: readonly [number, number]): { def: ReturnType<BodyBuilder["build"]>; t: number[]; branch: number[] } {
  const builder = new BodyBuilder();
  const pin = element.pin ?? "start";
  const [r0, r1] = radiusPair(element.radius, 0.02);
  const from: [number, number] = [element.from[0] + offset[0], element.from[1] + offset[1]];
  const to: [number, number] = [element.to[0] + offset[0], element.to[1] + offset[1]];
  const main = builder.chain({
    from,
    to,
    segments: element.points,
    radius: [r0, r1],
    pinStart: pin === "start" || pin === "both",
    pinEnd: pin === "end" || pin === "both",
    ...(element.mass === undefined ? {} : { mass: element.mass }),
    ...(element.stiffness === undefined ? {} : { stiffness: element.stiffness }),
    ...(element.bend === undefined ? {} : { bend: element.bend }),
  });
  const t = main.map((_, i) => i / element.points);
  const branch = main.map(() => 0);
  (element.branches ?? []).forEach((spec, k) => {
    const at = main[Math.round(spec.at * element.points)] ?? main[main.length - 1] ?? 0;
    const u = Math.round(spec.at * element.points) / element.points;
    const sx = from[0] + (to[0] - from[0]) * u;
    const sy = from[1] + (to[1] - from[1]) * u;
    const fallback = r0 + (r1 - r0) * u;
    const [b0, b1] = radiusPair(spec.radius, fallback);
    const stiffness = spec.stiffness ?? element.stiffness;
    const indices = builder.chain({
      from: [sx, sy],
      to: [sx + Math.cos(spec.angle) * spec.length, sy + Math.sin(spec.angle) * spec.length],
      segments: spec.points,
      radius: [b0, b1],
      attachTo: at,
      ...(element.mass === undefined ? {} : { mass: element.mass }),
      ...(stiffness === undefined ? {} : { stiffness }),
      ...(spec.bend === undefined ? {} : { bend: spec.bend, attachBend: spec.bend }),
    });
    for (let j = 1; j < indices.length; j++) {
      t.push(j / spec.points);
      branch.push(k + 1);
    }
  });
  return {
    def: builder.build({
      ...(element.damping === undefined ? {} : { damping: element.damping }),
      ...(element.gravity_scale === undefined ? {} : { gravityScale: element.gravity_scale }),
      ...(element.pressure ? { pressure: element.pressure } : {}),
    }),
    t,
    branch,
  };
}

function emitterDef(spec: EmitterSpec, element: ParticlesElement): EmitterDef {
  const start = spec.color_start ?? element.color ?? [1, 1, 1];
  const end = spec.color_end ?? start;
  const alpha = element.alpha ?? 1;
  return {
    ...(spec.position ? { position: spec.position } : {}),
    ...(spec.spread === undefined ? {} : { spread: spec.spread }),
    ...(spec.rate === undefined ? {} : { rate: spec.rate }),
    ...(spec.lifetime ? { lifetime: spec.lifetime } : {}),
    ...(spec.speed ? { speed: spec.speed } : {}),
    ...(spec.direction === undefined ? {} : { direction: spec.direction }),
    ...(spec.cone === undefined ? {} : { cone: spec.cone }),
    ...(spec.gravity ? { gravity: spec.gravity } : {}),
    ...(spec.drag === undefined ? {} : { drag: spec.drag }),
    ...(spec.size_start === undefined ? {} : { sizeStart: spec.size_start }),
    ...(spec.size_end === undefined ? {} : { sizeEnd: spec.size_end }),
    ...(spec.max_particles === undefined ? {} : { maxParticles: spec.max_particles }),
    colorStart: [start[0], start[1], start[2], (spec.alpha_start ?? 1) * alpha],
    colorEnd: [end[0], end[1], end[2], (spec.alpha_end ?? 0) * alpha],
    additive: element.additive ?? true,
    glow: element.glow ?? 0,
  };
}

export class SceneSim {
  readonly world: SimWorld;
  private readonly chains: ChainState[] = [];
  private readonly particles: ParticleState[] = [];
  private readonly texts: TextElement[] = [];
  readonly labels: TextLabelSpec[] = [];

  constructor(
    elements: readonly SceneElement[],
    private readonly program: Program | null,
    seed = 1,
    ground: number | null = null,
  ) {
    this.world = new SimWorld({ ground });
    for (const element of elements) {
      if (element.type === "chain") this.addChain(element);
      else if (element.type === "particles") this.addParticles(element, seed + this.particles.length);
      else if (element.type === "text") this.texts.push(element);
    }
  }

  get empty(): boolean {
    return this.chains.length === 0 && this.particles.length === 0 && this.texts.length === 0;
  }

  get particleCount(): number {
    return this.particles.reduce((sum, p) => sum + p.system.count, 0);
  }

  private addChain(element: ChainElement): void {
    const count = element.count ?? 1;
    const perBody = chainBodyPoints(element);
    const total = perBody * count;
    const state: ChainState = {
      element,
      bodies: [],
      perBody,
      t: new Float64Array(total),
      branch: new Float64Array(total),
      bodyIndex: new Float64Array(total),
      pos: new Float64Array(total * 2),
      vel: new Float64Array(total * 2),
      bend: new Float64Array(total),
      flow: new Float64Array(total),
      bendAt: new Int32Array(total).fill(-1),
      columns: new Map(),
      tip: new Float64Array(count * 3),
      hands: new Float64Array(count * 3 * (element.branches?.length ?? 0)),
    };
    const spacing = element.spacing ?? [0, 0];
    for (let b = 0; b < count; b++) {
      const centre = b - (count - 1) / 2;
      const built = buildChainBody(element, [spacing[0] * centre, spacing[1] * centre]);
      const added = this.world.addBody(built.def);
      if (!added.ok) break;
      const body = added.body;
      state.bodies.push(body);
      for (let i = 0; i < perBody; i++) {
        const k = b * perBody + i;
        state.t[k] = built.t[i] ?? 0;
        state.branch[k] = built.branch[i] ?? 0;
        state.bodyIndex[k] = b;
      }
      for (let n = 0; n < body.bendCount; n++) {
        const centrePoint = body.bendB[n] ?? 0;
        if ((state.bendAt[b * perBody + centrePoint] ?? -1) < 0) state.bendAt[b * perBody + centrePoint] = n;
      }
    }
    state.columns.set(qualified(element, "t"), state.t);
    state.columns.set(qualified(element, "branch"), state.branch);
    state.columns.set(qualified(element, "body"), state.bodyIndex);
    state.columns.set(qualified(element, "pos"), state.pos);
    state.columns.set(qualified(element, "vel"), state.vel);
    state.columns.set(qualified(element, "bend"), state.bend);
    if (element.pressure) state.columns.set(qualified(element, "flow"), state.flow);
    this.chains.push(state);
  }

  private addParticles(element: ParticlesElement, seed: number): void {
    const capacity = element.capacity ?? PRESET_LIMITS.defaultParticleCapacity;
    const system = new ParticleSystem({ capacity, seed });
    const base = element.emitters.map((spec) => emitterDef(spec, element));
    for (const def of base) system.addEmitter(def);
    const program = this.program?.elements.get(element.id)?.hasPass ? new ParticleProgram(this.program, capacity, element.id) : null;
    this.particles.push({ element, system, base, program });
  }

  writeInputs(program: Program): void {
    for (const chain of this.chains) {
      const name = qualified(chain.element, "tip");
      const last = chain.element.points;
      const alpha = this.world.alpha;
      if (program.inputs.has(name)) {
        const tip = chain.tip;
        for (let b = 0; b < chain.bodies.length; b++) {
          const body = chain.bodies[b] as Body;
          body.positionAt(last, alpha, here);
          body.positionAt(last - 1, alpha, there);
          const x = here[0] as number;
          const y = here[1] as number;
          tip[b * 3] = x;
          tip[b * 3 + 1] = y;
          tip[b * 3 + 2] = Math.atan2(y - (there[1] as number), x - (there[0] as number));
        }
        program.setInput(name, tip);
      }
      const handsName = qualified(chain.element, "hands");
      const branches = chain.element.branches ?? [];
      if (branches.length === 0 || !program.inputs.has(handsName)) continue;
      const hands = chain.hands;
      for (let b = 0; b < chain.bodies.length; b++) {
        const body = chain.bodies[b] as Body;
        let end = last;
        for (let k = 0; k < branches.length; k++) {
          end += (branches[k] as (typeof branches)[number]).points;
          body.positionAt(end, alpha, here);
          body.positionAt(Math.max(0, body.parent[end] ?? end - 1), alpha, there);
          const x = here[0] as number;
          const y = here[1] as number;
          const at = (b * branches.length + k) * 3;
          hands[at] = x;
          hands[at + 1] = y;
          hands[at + 2] = Math.atan2(y - (there[1] as number), x - (there[0] as number));
        }
      }
      program.setInput(handsName, hands);
    }
  }

  step(dtSec: number, outputs: Outputs): Extract<RunResult, { ok: false }> | null {
    for (const chain of this.chains) {
      const result = this.stepChain(chain, outputs);
      if (result && !result.ok) return result;
    }
    this.world.advance(dtSec);
    for (const p of this.particles) {
      const result = this.stepParticles(p, outputs);
      if (result && !result.ok) return result;
      p.system.advance(dtSec);
    }
    return null;
  }

  private assigned(kind: string, name: string): Float64Array | undefined {
    const info = this.program?.elements.get(kind);
    if (!info?.outputs.get(name)?.assigned) return undefined;
    return this.program?.elementOutput(kind, name);
  }

  private stepChain(chain: ChainState, outputs: Outputs): RunResult | null {
    const { element, bodies, perBody } = chain;
    const id = element.id;
    const [ax, ay] = outputs.vec2(qualified(element, "anchor"), [0, 0]);
    const [wx, wy] = outputs.vec2(qualified(element, "wind"), [0, 0]);
    const gravity = outputs.float(qualified(element, "gravity_scale"), element.gravity_scale ?? 1);
    const damping = outputs.float(qualified(element, "damping"), element.damping ?? 1);
    const shown = outputs.float(qualified(element, "alpha"), element.alpha ?? 1) > 0;
    for (const body of bodies) {
      body.asleep = !shown;
      for (let i = 0; i < body.pointCount; i++) {
        if (body.pinned[i] === 1) body.movePin(i, (body.restX[i] ?? 0) + ax, (body.restY[i] ?? 0) + ay);
      }
      body.setBodyForce(wx, wy);
      body.setGravityScale(gravity);
      body.setDamping(damping);
    }
    const program = this.program;
    if (!program?.elements.get(id)?.hasPass) return null;
    const total = bodies.length * perBody;
    for (let b = 0; b < bodies.length; b++) {
      const body = bodies[b] as Body;
      for (let i = 0; i < perBody; i++) {
        const k = b * perBody + i;
        const x = body.x[i] ?? 0;
        const y = body.y[i] ?? 0;
        chain.pos[k * 2] = x;
        chain.pos[k * 2 + 1] = y;
        chain.vel[k * 2] = (x - (body.px[i] ?? x)) / SIM_STEP_SEC;
        chain.vel[k * 2 + 1] = (y - (body.py[i] ?? y)) / SIM_STEP_SEC;
        const n = chain.bendAt[k] ?? -1;
        chain.bend[k] = n >= 0 ? bendAngle(body, n) - (body.bendAngle[n] ?? 0) : 0;
        chain.flow[k] = body.pressure[i] ?? 0;
      }
    }
    const result = program.runEach(id, total, chain.columns);
    if (!result.ok) return result;
    const force = this.assigned(id, qualified(element, "force"));
    const stiffness = this.assigned(id, qualified(element, "stiffness"));
    const bendStiffness = this.assigned(id, qualified(element, "bend_stiffness"));
    const air = element.pressure ? this.assigned(id, qualified(element, "air")) : undefined;
    const pointAlpha = this.assigned(id, qualified(element, "alpha"));
    for (let b = 0; b < bodies.length; b++) {
      const body = bodies[b] as Body;
      const base = b * perBody;
      if (pointAlpha) {
        let hidden = true;
        for (let i = 0; i < perBody && hidden; i++) hidden = !((pointAlpha[base + i] ?? 0) > 0);
        body.asleep = hidden;
      }
      if (air) body.setAir(air[base] ?? 1);
      if (force) for (let i = 0; i < perBody; i++) body.setForce(i, force[(base + i) * 2] ?? 0, force[(base + i) * 2 + 1] ?? 0);
      if (stiffness) for (let l = 0; l < body.linkCount; l++) body.setLinkStiffness(l, stiffness[base + (body.linkB[l] ?? 0)] ?? 1);
      if (bendStiffness) for (let n = 0; n < body.bendCount; n++) body.setBendStiffness(n, bendStiffness[base + (body.bendB[n] ?? 0)] ?? 0);
    }
    return result;
  }

  private stepParticles(p: ParticleState, outputs: Outputs): RunResult | null {
    const element = p.element;
    const [ox, oy] = outputs.vec2(qualified(element, "origin"), [0, 0]);
    const rate = outputs.float(qualified(element, "rate"), 1);
    const burst = Math.floor(outputs.float(qualified(element, "burst"), 0));
    p.system.emitters.forEach((emitter, i) => {
      const base = p.base[i] ?? {};
      const [bx, by] = base.position ?? [0, 0];
      emitter.set({ position: [bx + ox, by + oy], rate: (base.rate ?? emitter.config.rate) * rate });
      if (burst > 0) emitter.burst(burst);
    });
    return p.program?.run(p.system) ?? null;
  }

  drawElement(batch: ShapeBatch, id: string, outputs: Outputs): void {
    const chain = this.chains.find((c) => c.element.id === id);
    if (chain) {
      this.drawChain(batch, chain, outputs);
      return;
    }
    this.particles.find((p) => p.element.id === id)?.system.draw(batch);
  }

  private drawChain(batch: ShapeBatch, chain: ChainState, outputs: Outputs): void {
    const { element, bodies, perBody } = chain;
    const id = element.id;
    const alpha = this.world.alpha;
    const frameColour = element.color ?? [1, 1, 1];
    const frameAlpha = element.alpha ?? 1;
    const glow = outputs.float(qualified(element, "glow"), element.glow ?? 0);
    const additive = element.additive ?? false;
    const radius = this.assigned(id, qualified(element, "radius"));
    const colour = this.assigned(id, qualified(element, "color"));
    const pointAlpha = this.assigned(id, qualified(element, "alpha"));
    const style = chainStyle;
    style.glow = glow;
    style.additive = additive;
    const styleAt = (k: number): ShapeStyle => {
      style.color[0] = colour?.[k * 3] ?? frameColour[0];
      style.color[1] = colour?.[k * 3 + 1] ?? frameColour[1];
      style.color[2] = colour?.[k * 3 + 2] ?? frameColour[2];
      style.color[3] = pointAlpha?.[k] ?? frameAlpha;
      return style;
    };
    for (let b = 0; b < bodies.length; b++) {
      const body = bodies[b] as Body;
      const base = b * perBody;
      for (let l = 0; l < body.linkCount; l++) {
        const a = body.linkA[l] ?? 0;
        const c = body.linkB[l] ?? 0;
        if (!((pointAlpha?.[base + c] ?? frameAlpha) > 0)) continue;
        body.positionAt(a, alpha, here);
        body.positionAt(c, alpha, there);
        const rc = radius?.[base + c] ?? body.radius[c] ?? 0;
        const width = a === c - 1 ? ((radius?.[base + a] ?? body.radius[a] ?? 0) + rc) / 2 : rc;
        batch.capsule(here[0] as number, here[1] as number, there[0] as number, there[1] as number, width, styleAt(base + c));
      }
      if (element.joints) {
        for (let i = 0; i < body.pointCount; i++) {
          if (!((pointAlpha?.[base + i] ?? frameAlpha) > 0)) continue;
          body.positionAt(i, alpha, here);
          batch.circle(here[0] as number, here[1] as number, radius?.[base + i] ?? body.radius[i] ?? 0, styleAt(base + i));
        }
      }
    }
  }

  updateLabels(outputs: Outputs, track: TrackText): readonly TextLabelSpec[] {
    this.labels.length = 0;
    for (const element of this.texts) {
      const text = element.source === "literal" ? (element.text ?? "") : track[element.source];
      if (!text) continue;
      const [x, y] = outputs.vec2(qualified(element, "pos"), [element.x ?? 0, element.y ?? 0]);
      const colour = outputs.colour(qualified(element, "color"), element.color ?? [1, 1, 1]);
      this.labels.push({
        text,
        x,
        y,
        size: outputs.float(qualified(element, "size"), element.size ?? 0.08),
        color: [colour[0], colour[1], colour[2], outputs.float(qualified(element, "alpha"), element.alpha ?? 1)],
        rotation: outputs.float(qualified(element, "rotation"), element.rotation ?? 0),
        ...(element.font ? { font: element.font } : {}),
        ...(element.align ? { align: element.align } : {}),
        ...(element.baseline ? { baseline: element.baseline } : {}),
        ...(element.max_width === undefined ? {} : { maxWidth: element.max_width }),
        ...(element.max_lines === undefined ? {} : { maxLines: element.max_lines }),
      });
    }
    return this.labels;
  }
}
