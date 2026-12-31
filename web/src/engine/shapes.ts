import { LIMITS } from "./limits";

export const SHAPE_FLOATS = 16;

export const ShapeKind = Object.freeze({ circle: 0, capsule: 1, box: 2 });

export type Rgba = readonly [number, number, number, number];

export interface ShapeStyle {
  readonly color: Rgba;
  readonly stroke?: number;
  readonly glow?: number;
  readonly additive?: boolean;
  readonly artwork?: boolean;
}

export const ARTWORK_KIND_OFFSET = 4;

const MAX_EXTENT = 1_000;

const clampNumber = (value: number, min: number, max: number, fallback: number) =>
  Number.isFinite(value) ? Math.max(min, Math.min(max, value)) : fallback;

const position = (value: number) => clampNumber(value, -MAX_EXTENT, MAX_EXTENT, 0);
const size = (value: number) => clampNumber(value, 0, MAX_EXTENT, 0);
const unit = (value: number) => clampNumber(value, 0, 1, 0);

export class ShapeBatch {
  readonly data: Float32Array;
  count = 0;
  dropped = 0;

  constructor(readonly capacity: number = LIMITS.maxShapes) {
    this.data = new Float32Array(capacity * SHAPE_FLOATS);
  }

  clear(): void {
    this.count = 0;
    this.dropped = 0;
  }

  circle(x: number, y: number, radius: number, style: ShapeStyle, angle = 0): boolean {
    return this.push(ShapeKind.circle, x, y, 0, 0, radius, 0, 0, angle, style);
  }

  capsule(ax: number, ay: number, bx: number, by: number, radius: number, style: ShapeStyle): boolean {
    return this.push(ShapeKind.capsule, ax, ay, bx, by, radius, 0, 0, 0, style);
  }

  box(x: number, y: number, halfWidth: number, halfHeight: number, angle: number, corner: number, style: ShapeStyle): boolean {
    return this.push(ShapeKind.box, x, y, 0, 0, corner, halfWidth, halfHeight, angle, style);
  }

  polyline(points: ArrayLike<number>, radius: number, style: ShapeStyle, closed = false, count = points.length / 2): number {
    const pointCount = Math.min(Math.floor(Math.min(count, points.length / 2)), LIMITS.maxPolylinePoints);
    if (pointCount < 2) return 0;
    let added = 0;
    const segments = closed ? pointCount : pointCount - 1;
    for (let i = 0; i < segments; i++) {
      const j = (i + 1) % pointCount;
      if (
        this.capsule(points[i * 2] ?? 0, points[i * 2 + 1] ?? 0, points[j * 2] ?? 0, points[j * 2 + 1] ?? 0, radius, style)
      ) {
        added++;
      }
    }
    return added;
  }

  private push(
    kind: number,
    ax: number,
    ay: number,
    bx: number,
    by: number,
    radius: number,
    halfWidth: number,
    halfHeight: number,
    angle: number,
    style: ShapeStyle,
  ): boolean {
    if (this.count >= this.capacity) {
      this.dropped++;
      return false;
    }
    const color = style.color;
    const alpha = unit(color[3]);
    if (alpha <= 0) return false;
    const o = this.count * SHAPE_FLOATS;
    const d = this.data;
    d[o] = kind + (style.artwork && kind !== ShapeKind.capsule ? ARTWORK_KIND_OFFSET : 0);
    d[o + 1] = position(ax);
    d[o + 2] = position(ay);
    d[o + 3] = position(bx);
    d[o + 4] = position(by);
    d[o + 5] = size(radius);
    d[o + 6] = size(halfWidth);
    d[o + 7] = size(halfHeight);
    d[o + 8] = clampNumber(angle, -1e4, 1e4, 0);
    d[o + 9] = size(style.stroke ?? 0);
    d[o + 10] = clampNumber(style.glow ?? 0, 0, 2, 0);
    d[o + 11] = style.additive ? 1 : 0;
    d[o + 12] = unit(color[0]);
    d[o + 13] = unit(color[1]);
    d[o + 14] = unit(color[2]);
    d[o + 15] = alpha;
    this.count++;
    return true;
  }
}
