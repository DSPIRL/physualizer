const view = new DataView(new ArrayBuffer(8));

export function mix32(value: number): number {
  let h = value | 0;
  h = Math.imul(h ^ (h >>> 16), 0x7feb352d);
  h = Math.imul(h ^ (h >>> 15), 0x846ca68b);
  return (h ^ (h >>> 16)) >>> 0;
}

export function hashFloat(seed: number, value: number): number {
  const x = value === value && value !== 0 ? value : 0;
  view.setFloat64(0, x);
  let h = mix32(seed ^ 0x9e3779b9);
  h = mix32(h ^ view.getUint32(0));
  h = mix32(h ^ view.getUint32(4));
  return h / 4294967296;
}

export function nextRandom(state: number): { state: number; value: number } {
  const next = (state + 0x6d2b79f5) | 0;
  let t = next;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return { state: next, value: ((t ^ (t >>> 14)) >>> 0) / 4294967296 };
}

function lattice(x: number, y: number, z: number): number {
  return mix32(Math.imul(x | 0, 0x8da6b343) ^ Math.imul(y | 0, 0xd8163841) ^ Math.imul(z | 0, 0xcb1ab31f));
}

function fade(t: number): number {
  return t * t * t * (t * (t * 6 - 15) + 10);
}

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

function clampUnit(value: number): number {
  return value < -1 ? -1 : value > 1 ? 1 : value;
}

function wrap(value: number): number {
  return value - 4294967296 * Math.floor(value / 4294967296);
}

function grad1(h: number, x: number): number {
  const g = ((h & 7) + 1) / 8;
  return (h & 8 ? -g : g) * x;
}

export function noise1(x: number): number {
  const xi = Math.floor(x);
  const xf = x - xi;
  const i = wrap(xi);
  const a = grad1(lattice(i, 0, 0), xf);
  const b = grad1(lattice(i + 1, 0, 0), xf - 1);
  return clampUnit(lerp(a, b, fade(xf)) * 2);
}

const G2 = [1, 0, -1, 0, 0, 1, 0, -1, 0.7071, 0.7071, -0.7071, 0.7071, 0.7071, -0.7071, -0.7071, -0.7071];

function grad2(h: number, x: number, y: number): number {
  const k = (h & 7) * 2;
  return (G2[k] ?? 0) * x + (G2[k + 1] ?? 0) * y;
}

export function noise2(x: number, y: number): number {
  const xi = Math.floor(x);
  const yi = Math.floor(y);
  const xf = x - xi;
  const yf = y - yi;
  const i = wrap(xi);
  const j = wrap(yi);
  const u = fade(xf);
  const v = fade(yf);
  const a = lerp(grad2(lattice(i, j, 0), xf, yf), grad2(lattice(i + 1, j, 0), xf - 1, yf), u);
  const b = lerp(grad2(lattice(i, j + 1, 0), xf, yf - 1), grad2(lattice(i + 1, j + 1, 0), xf - 1, yf - 1), u);
  return clampUnit(lerp(a, b, v) * 1.4142);
}

const G3 = [1, 1, 0, -1, 1, 0, 1, -1, 0, -1, -1, 0, 1, 0, 1, -1, 0, 1, 1, 0, -1, -1, 0, -1, 0, 1, 1, 0, -1, 1, 0, 1, -1, 0, -1, -1];

function grad3(h: number, x: number, y: number, z: number): number {
  const k = (h % 12) * 3;
  return (G3[k] ?? 0) * x + (G3[k + 1] ?? 0) * y + (G3[k + 2] ?? 0) * z;
}

export function noise3(x: number, y: number, z: number): number {
  const xi = Math.floor(x);
  const yi = Math.floor(y);
  const zi = Math.floor(z);
  const xf = x - xi;
  const yf = y - yi;
  const zf = z - zi;
  const i = wrap(xi);
  const j = wrap(yi);
  const k = wrap(zi);
  const u = fade(xf);
  const v = fade(yf);
  const w = fade(zf);
  const corner = (di: number, dj: number, dk: number): number =>
    grad3(lattice(i + di, j + dj, k + dk), xf - di, yf - dj, zf - dk);
  const x00 = lerp(corner(0, 0, 0), corner(1, 0, 0), u);
  const x10 = lerp(corner(0, 1, 0), corner(1, 1, 0), u);
  const x01 = lerp(corner(0, 0, 1), corner(1, 0, 1), u);
  const x11 = lerp(corner(0, 1, 1), corner(1, 1, 1), u);
  return clampUnit(lerp(lerp(x00, x10, v), lerp(x01, x11, v), w));
}
