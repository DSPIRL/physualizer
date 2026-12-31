export interface CameraState {
  x: number;
  y: number;
  zoom: number;
  rotation: number;
  shake: number;
}

export const IDENTITY_CAMERA: Readonly<CameraState> = Object.freeze({ x: 0, y: 0, zoom: 1, rotation: 0, shake: 0 });

const MIN_ZOOM = 0.05;
const MAX_ZOOM = 20;
const MAX_SHAKE = 1;
const SHAKE_OFFSET = 0.06;
const SHAKE_ROTATION = 0.03;

const finite = (value: number, fallback: number) => (Number.isFinite(value) ? value : fallback);

export function sanitizeCamera(camera: Readonly<CameraState>): CameraState {
  return {
    x: Math.max(-100, Math.min(100, finite(camera.x, 0))),
    y: Math.max(-100, Math.min(100, finite(camera.y, 0))),
    zoom: Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, finite(camera.zoom, 1))),
    rotation: finite(camera.rotation, 0) % (Math.PI * 2),
    shake: Math.max(0, Math.min(MAX_SHAKE, finite(camera.shake, 0))),
  };
}

export function lerpCamera(a: Readonly<CameraState>, b: Readonly<CameraState>, t: number): CameraState {
  const mix = (x: number, y: number) => x + (y - x) * t;
  let rotation = b.rotation - a.rotation;
  rotation = Math.atan2(Math.sin(rotation), Math.cos(rotation));
  return {
    x: mix(a.x, b.x),
    y: mix(a.y, b.y),
    zoom: a.zoom * Math.pow(b.zoom / a.zoom, t),
    rotation: a.rotation + rotation * t,
    shake: mix(a.shake, b.shake),
  };
}

function smoothNoise(t: number, seed: number): number {
  return (
    Math.sin(t * 13.1 + seed * 1.7) * 0.5 + Math.sin(t * 23.7 + seed * 4.3) * 0.3 + Math.sin(t * 41.3 + seed * 7.9) * 0.2
  );
}

export interface ViewOptions {
  readonly aspect: number;
  readonly timeSec: number;
  readonly allowShake: boolean;
}

export function viewMatrix(input: Readonly<CameraState>, options: ViewOptions): Float32Array {
  const camera = sanitizeCamera(input);
  const shake = options.allowShake ? camera.shake : 0;
  const offsetX = shake * SHAKE_OFFSET * smoothNoise(options.timeSec, 1);
  const offsetY = shake * SHAKE_OFFSET * smoothNoise(options.timeSec, 2);
  const angle = -(camera.rotation + shake * SHAKE_ROTATION * smoothNoise(options.timeSec, 3));
  const cos = Math.cos(angle) * camera.zoom;
  const sin = Math.sin(angle) * camera.zoom;
  const aspect = options.aspect > 0 && Number.isFinite(options.aspect) ? options.aspect : 1;
  const tx = -(cos * camera.x - sin * camera.y) + offsetX;
  const ty = -(sin * camera.x + cos * camera.y) + offsetY;
  return Float32Array.of(cos / aspect, sin, 0, -sin / aspect, cos, 0, tx / aspect, ty, 1);
}

export function applyView(matrix: Float32Array, x: number, y: number): [number, number] {
  return [
    (matrix[0] ?? 0) * x + (matrix[3] ?? 0) * y + (matrix[6] ?? 0),
    (matrix[1] ?? 0) * x + (matrix[4] ?? 0) * y + (matrix[7] ?? 0),
  ];
}

export function worldUnitsPerPixel(camera: Readonly<CameraState>, viewportHeight: number): number {
  return 2 / (Math.max(1, viewportHeight) * sanitizeCamera(camera).zoom);
}
