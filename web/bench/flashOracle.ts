export type Rect = readonly [number, number, number, number];

export const MAX_FLASHES = 3;
export const GENERAL_STEP = 0.1;
export const DARKER_LIMIT = 0.8;
export const RED_RATIO = 0.8;
export const RED_DISTANCE = 0.2;
const WHITE_U = 0.1978398;
const WHITE_V = 0.4683363;

const LINEAR = Float64Array.from({ length: 256 }, (_, i) => {
  const c = i / 255;
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
});

export interface Colorimetry {
  readonly luminance: number;
  readonly u: number;
  readonly v: number;
  readonly saturatedRed: boolean;
}

export function colorimetry(r8: number, g8: number, b8: number): Colorimetry {
  const r = LINEAR[r8]!;
  const g = LINEAR[g8]!;
  const b = LINEAR[b8]!;
  const x = 0.4124564 * r + 0.3575761 * g + 0.1804375 * b;
  const y = 0.2126729 * r + 0.7151522 * g + 0.072175 * b;
  const z = 0.0193339 * r + 0.119192 * g + 0.9503041 * b;
  const d = x + 15 * y + 3 * z;
  const sum = r + g + b;
  return {
    luminance: 0.2126 * r + 0.7152 * g + 0.0722 * b,
    u: d > 0 ? (4 * x) / d : WHITE_U,
    v: d > 0 ? (9 * y) / d : WHITE_V,
    saturatedRed: sum > 0 && r / sum >= RED_RATIO,
  };
}

export function generalFlashes(luminance: ArrayLike<number>, from: number, to: number): number {
  let low = luminance[from]!;
  let high = low;
  let direction = 0;
  let transitions = 0;
  for (let f = from + 1; f <= to; f++) {
    const value = luminance[f]!;
    if (direction !== 1 && value - low >= GENERAL_STEP && low < DARKER_LIMIT) {
      transitions++;
      direction = 1;
      high = value;
    } else if (direction !== -1 && high - value >= GENERAL_STEP && value < DARKER_LIMIT) {
      transitions++;
      direction = -1;
      low = value;
    }
    high = direction === -1 ? value : Math.max(high, value);
    low = direction === 1 ? value : Math.min(low, value);
  }
  return transitions >> 1;
}

export function redFlashes(u: ArrayLike<number>, v: ArrayLike<number>, red: ArrayLike<number>, from: number, to: number): number {
  let au = u[from]!;
  let av = v[from]!;
  let anchorRed = red[from]!;
  let direction = 0;
  let transitions = 0;
  for (let f = from + 1; f <= to; f++) {
    const far = Math.hypot(u[f]! - au, v[f]! - av) > RED_DISTANCE;
    if (!far) continue;
    if (direction !== 1 && red[f]) {
      transitions++;
      direction = 1;
    } else if (direction !== -1 && anchorRed) {
      transitions++;
      direction = -1;
    } else {
      continue;
    }
    au = u[f]!;
    av = v[f]!;
    anchorRed = red[f]!;
  }
  return transitions >> 1;
}

export interface Measure {
  readonly area: number;
  readonly general: number;
  readonly red: number;
}

export class FlashOracle {
  readonly step: number;
  readonly nx: number;
  readonly ny: number;
  readonly codes: Uint8Array;

  constructor(readonly bounds: Rect, readonly frames: number, readonly width: number, readonly height: number, step: number) {
    this.step = Math.max(1, Math.floor(step));
    this.nx = Math.ceil(bounds[2] / this.step);
    this.ny = Math.ceil(bounds[3] / this.step);
    this.codes = new Uint8Array(this.nx * this.ny * frames * 3);
  }

  record(frame: number, px: Uint8Array): void {
    const [, , bw, bh] = this.bounds;
    const half = this.step >> 1;
    for (let j = 0; j < this.ny; j++) {
      const y = Math.min(bh - 1, j * this.step + half);
      for (let i = 0; i < this.nx; i++) {
        const x = Math.min(bw - 1, i * this.step + half);
        const o = ((bh - 1 - y) * bw + x) * 4;
        const k = ((j * this.nx + i) * this.frames + frame) * 3;
        this.codes[k] = px[o]!;
        this.codes[k + 1] = px[o + 1]!;
        this.codes[k + 2] = px[o + 2]!;
      }
    }
  }

  measure(times: readonly number[]): Measure {
    const fieldWidth = (341 / 1024) * this.width;
    const fieldHeight = (256 / 768) * this.height;
    const threshold = (fieldWidth * fieldHeight) / 4;
    const samples = this.nx * this.ny;
    const frames = this.frames;
    const ends = times.map((t0) => {
      let end = times.length - 1;
      while (times[end]! - t0 > 1 + 1e-6) end--;
      return end;
    });
    const luminance = new Float64Array(frames);
    const u = new Float64Array(frames);
    const v = new Float64Array(frames);
    const red = new Uint8Array(frames);
    const flagged = new Uint8Array(samples * frames);
    let general = 0;
    let redCount = 0;
    for (let s = 0; s < samples; s++) {
      let low = Infinity;
      let high = -Infinity;
      let anyRed = false;
      for (let f = 0; f < frames; f++) {
        const k = (s * frames + f) * 3;
        const c = colorimetry(this.codes[k]!, this.codes[k + 1]!, this.codes[k + 2]!);
        luminance[f] = c.luminance;
        u[f] = c.u;
        v[f] = c.v;
        red[f] = c.saturatedRed ? 1 : 0;
        low = Math.min(low, c.luminance);
        high = Math.max(high, c.luminance);
        anyRed ||= c.saturatedRed;
      }
      const checkGeneral = high - low >= GENERAL_STEP;
      if (!checkGeneral && !anyRed) continue;
      let sampleGeneral = false;
      let sampleRed = false;
      for (let f = 0; f < frames; f++) {
        const end = ends[f]!;
        if (end - f < 2 * MAX_FLASHES + 2) continue;
        const g = checkGeneral && generalFlashes(luminance, f, end) > MAX_FLASHES;
        const r = anyRed && redFlashes(u, v, red, f, end) > MAX_FLASHES;
        if (g || r) flagged[f * samples + s] = 1;
        sampleGeneral ||= g;
        sampleRed ||= r;
      }
      if (sampleGeneral) general++;
      if (sampleRed) redCount++;
    }
    const wx = Math.min(this.nx, Math.max(1, Math.round(fieldWidth / this.step)));
    const wy = Math.min(this.ny, Math.max(1, Math.round(fieldHeight / this.step)));
    const stride = this.nx + 1;
    const sums = new Int32Array(stride * (this.ny + 1));
    let worst = 0;
    for (let f = 0; f < frames; f++) {
      const base = f * samples;
      let any = false;
      for (let s = 0; s < samples && !any; s++) any = flagged[base + s] === 1;
      if (!any) continue;
      for (let j = 0; j < this.ny; j++) {
        for (let i = 0; i < this.nx; i++) {
          sums[(j + 1) * stride + i + 1] = flagged[base + j * this.nx + i]! + sums[j * stride + i + 1]! + sums[(j + 1) * stride + i]! - sums[j * stride + i]!;
        }
      }
      for (let j = 0; j + wy <= this.ny; j++) {
        for (let i = 0; i + wx <= this.nx; i++) {
          worst = Math.max(worst, sums[(j + wy) * stride + i + wx]! - sums[(j + wy) * stride + i]! - sums[j * stride + i + wx]! + sums[j * stride + i]!);
        }
      }
    }
    const scale = (this.step * this.step) / threshold;
    return { area: worst * scale, general: general * scale, red: redCount * scale };
  }

  maxDifference(other: FlashOracle, from = 1): number {
    let worst = 0;
    for (let k = 0; k < this.codes.length; k++) {
      if (Math.floor(k / 3) % this.frames < from) continue;
      worst = Math.max(worst, Math.abs(this.codes[k]! - other.codes[k]!));
    }
    return worst;
  }
}
