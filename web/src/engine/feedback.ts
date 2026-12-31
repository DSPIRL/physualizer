import { LIMITS } from "./limits";

export interface FeedbackParams {
  zoom: number;
  rotation: number;
  centerX: number;
  centerY: number;
  translateX: number;
  translateY: number;
  stretchX: number;
  stretchY: number;
  warp: number;
  warpSpeed: number;
  warpScale: number;
  decay: number;
  wrap: boolean;
}

export const DEFAULT_FEEDBACK_PARAMS: Readonly<FeedbackParams> = Object.freeze({
  zoom: 1,
  rotation: 0,
  centerX: 0.5,
  centerY: 0.5,
  translateX: 0,
  translateY: 0,
  stretchX: 1,
  stretchY: 1,
  warp: 0,
  warpSpeed: 1,
  warpScale: 1,
  decay: 0.95,
  wrap: false,
});

export interface FrameFeedback {
  readonly zoom: number;
  readonly rotation: number;
  readonly centerX: number;
  readonly centerY: number;
  readonly translateX: number;
  readonly translateY: number;
  readonly stretchX: number;
  readonly stretchY: number;
  readonly warp: number;
  readonly warpSpeed: number;
  readonly warpScale: number;
  readonly decay: number;
  readonly wrap: number;
}

const clamp = (value: number, min: number, max: number, fallback: number) =>
  Number.isFinite(value) ? Math.max(min, Math.min(max, value)) : fallback;

const REFERENCE_FPS = 60;

export function frameFeedback(params: Readonly<FeedbackParams>, dtSec: number): FrameFeedback {
  const frames = clamp(dtSec * REFERENCE_FPS, 0, 6, 1);
  const zoom = clamp(params.zoom, 0.5, 2, 1);
  const decay = clamp(params.decay, 0, 1, DEFAULT_FEEDBACK_PARAMS.decay);
  return {
    zoom: Math.pow(zoom, frames),
    rotation: clamp(params.rotation, -0.5, 0.5, 0) * frames,
    centerX: clamp(params.centerX, -1, 2, 0.5),
    centerY: clamp(params.centerY, -1, 2, 0.5),
    translateX: clamp(params.translateX, -0.25, 0.25, 0) * frames,
    translateY: clamp(params.translateY, -0.25, 0.25, 0) * frames,
    stretchX: Math.pow(clamp(params.stretchX, 0.5, 2, 1), frames),
    stretchY: Math.pow(clamp(params.stretchY, 0.5, 2, 1), frames),
    warp: clamp(params.warp, 0, 10, 0) * frames,
    warpSpeed: clamp(params.warpSpeed, 0, 20, 1),
    warpScale: clamp(params.warpScale, 0, 20, 1),
    decay: Math.pow(decay, frames),
    wrap: params.wrap ? 1 : 0,
  };
}

export interface FeedbackGrid {
  readonly columns: number;
  readonly rows: number;
  readonly vertexCount: number;
  readonly positions: Float32Array<ArrayBuffer>;
  readonly indices: Uint16Array<ArrayBuffer>;
}

export function feedbackGrid(columns: number = LIMITS.feedbackGridColumns, rows: number = LIMITS.feedbackGridRows): FeedbackGrid {
  const vertexCount = (columns + 1) * (rows + 1);
  const positions = new Float32Array(vertexCount * 2);
  for (let y = 0; y <= rows; y++) {
    for (let x = 0; x <= columns; x++) {
      const i = y * (columns + 1) + x;
      positions[i * 2] = x / columns;
      positions[i * 2 + 1] = y / rows;
    }
  }
  const indices = new Uint16Array(columns * rows * 6);
  let k = 0;
  for (let y = 0; y < rows; y++) {
    for (let x = 0; x < columns; x++) {
      const i = y * (columns + 1) + x;
      indices.set([i, i + 1, i + columns + 1, i + 1, i + columns + 2, i + columns + 1], k);
      k += 6;
    }
  }
  return { columns, rows, vertexCount, positions, indices };
}

export function sanitizeOffsets(offsets: Float32Array, limit = 0.5): Float32Array {
  for (let i = 0; i < offsets.length; i++) {
    const value = offsets[i] ?? 0;
    offsets[i] = Number.isFinite(value) ? Math.max(-limit, Math.min(limit, value)) : 0;
  }
  return offsets;
}
