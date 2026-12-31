import type { ShapeBatch, ShapeStyle } from "../engine/shapes";
import type { Body } from "./body";

export interface BodyRenderOptions {
  readonly alpha: number;
  readonly links?: ShapeStyle | null;
  readonly points?: ShapeStyle | null;
  readonly linkRadius?: number | ArrayLike<number>;
  readonly pointRadius?: number | ArrayLike<number>;
}

export interface BodyRenderResult {
  readonly links: number;
  readonly points: number;
}

const scratch = new Map<number, Float32Array>();

function buffer(size: number): Float32Array {
  let out = scratch.get(size);
  if (!out) {
    out = new Float32Array(size);
    scratch.set(size, out);
  }
  return out;
}

function radiusAt(radius: number | ArrayLike<number> | undefined, body: Body, i: number): number {
  if (typeof radius === "number") return radius;
  if (radius !== undefined) return radius[i] ?? 0;
  return body.radius[i] ?? 0;
}

export function drawBody(batch: ShapeBatch, body: Body, options: BodyRenderOptions): BodyRenderResult {
  const positions = body.interpolate(options.alpha, buffer(body.pointCount * 2));
  let links = 0;
  let points = 0;
  if (options.links) {
    for (let l = 0; l < body.linkCount; l++) {
      const a = body.linkA[l] ?? 0;
      const b = body.linkB[l] ?? 0;
      const radius =
        typeof options.linkRadius === "number"
          ? options.linkRadius
          : options.linkRadius !== undefined
            ? (options.linkRadius[l] ?? 0)
            : ((body.radius[a] ?? 0) + (body.radius[b] ?? 0)) / 2;
      if (
        batch.capsule(
          positions[a * 2] ?? 0,
          positions[a * 2 + 1] ?? 0,
          positions[b * 2] ?? 0,
          positions[b * 2 + 1] ?? 0,
          radius,
          options.links,
        )
      ) {
        links++;
      }
    }
  }
  if (options.points) {
    for (let i = 0; i < body.pointCount; i++) {
      const radius = radiusAt(options.pointRadius, body, i);
      if (batch.circle(positions[i * 2] ?? 0, positions[i * 2 + 1] ?? 0, radius, options.points)) points++;
    }
  }
  return { links, points };
}

export function drawChain(
  batch: ShapeBatch,
  body: Body,
  indices: readonly number[],
  alpha: number,
  style: ShapeStyle,
  radius: number | ArrayLike<number> = body.radius,
): number {
  let added = 0;
  for (let i = 0; i + 1 < indices.length; i++) {
    const a = indices[i] as number;
    const b = indices[i + 1] as number;
    const [ax, ay] = body.positionAt(a, alpha);
    const [bx, by] = body.positionAt(b, alpha);
    const r = typeof radius === "number" ? radius : ((radius[a] ?? 0) + (radius[b] ?? 0)) / 2;
    if (batch.capsule(ax, ay, bx, by, r, style)) added++;
  }
  return added;
}
