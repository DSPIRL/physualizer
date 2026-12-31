import { LIMITS } from "../engine/limits";
import type { BendDef, BodyDef, LinkDef, PointDef, PressureDef, Vec2 } from "./body";

export interface ChainOptions {
  readonly from: Vec2;
  readonly to: Vec2;
  readonly segments: number;
  readonly mass?: number;
  readonly radius?: number | readonly [number, number];
  readonly stiffness?: number;
  readonly bend?: number;
  readonly pinStart?: boolean;
  readonly pinEnd?: boolean;
  readonly attachTo?: number;
  readonly attachBend?: number;
}

export interface BodyOptions {
  readonly damping?: number;
  readonly gravityScale?: number;
  readonly collide?: boolean;
  readonly pressure?: PressureDef;
}

export class BodyBuilder {
  private readonly points: PointDef[] = [];
  private readonly links: LinkDef[] = [];
  private readonly bends: BendDef[] = [];
  private readonly parent = new Map<number, number>();

  get pointCount(): number {
    return this.points.length;
  }

  point(def: PointDef): number {
    this.points.push({ ...def });
    return this.points.length - 1;
  }

  link(a: number, b: number, stiffness?: number): this {
    this.links.push(stiffness === undefined ? { a, b } : { a, b, stiffness });
    return this;
  }

  bend(a: number, b: number, c: number, stiffness?: number): this {
    this.bends.push(stiffness === undefined ? { a, b, c } : { a, b, c, stiffness });
    return this;
  }

  chain(options: ChainOptions): number[] {
    const segments = Math.max(1, Math.min(LIMITS.maxSimulationPoints, Math.floor(Number.isFinite(options.segments) ? options.segments : 1)));
    const [fx, fy] = options.from;
    const [tx, ty] = options.to;
    const [r0, r1] = typeof options.radius === "number" ? [options.radius, options.radius] : (options.radius ?? [0, 0]);
    const indices: number[] = [];
    const attach = options.attachTo;
    const attached = attach !== undefined && Number.isInteger(attach) && attach >= 0 && attach < this.points.length;
    const start = attached ? 1 : 0;
    if (attached) indices.push(attach);
    for (let s = start; s <= segments; s++) {
      const t = s / segments;
      const pinned = (s === 0 && options.pinStart === true) || (s === segments && options.pinEnd === true);
      const def: PointDef = {
        x: fx + (tx - fx) * t,
        y: fy + (ty - fy) * t,
        radius: r0 + (r1 - r0) * t,
        pinned,
        ...(options.mass === undefined ? {} : { mass: options.mass }),
      };
      indices.push(this.point(def));
    }
    for (let i = 0; i + 1 < indices.length; i++) {
      const a = indices[i] as number;
      const b = indices[i + 1] as number;
      this.link(a, b, options.stiffness);
      this.parent.set(b, a);
    }
    if (options.bend !== undefined) {
      for (let i = 0; i + 2 < indices.length; i++) {
        this.bend(indices[i] as number, indices[i + 1] as number, indices[i + 2] as number, options.bend);
      }
    }
    if (attached && options.attachBend !== undefined && indices.length > 1) {
      const grand = this.parent.get(attach);
      if (grand !== undefined) this.bend(grand, attach, indices[1] as number, options.attachBend);
    }
    return indices;
  }

  build(options: BodyOptions = {}): BodyDef {
    return {
      points: this.points.map((p) => ({ ...p })),
      links: this.links.map((l) => ({ ...l })),
      bends: this.bends.map((b) => ({ ...b })),
      ...options,
    };
  }
}

export function chain(options: ChainOptions, body: BodyOptions = {}): BodyDef {
  const builder = new BodyBuilder();
  builder.chain(options);
  return builder.build(body);
}
