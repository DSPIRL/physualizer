import { AreaFlashLimiter } from "../src/engine/areaFlash";
import { FlashLimiter } from "../src/engine/flash";
import type { RenderTarget } from "../src/engine/targets";

if (!import.meta.env.DEV) throw new Error("The flash check is development only");

type Rect = readonly [number, number, number, number];
type Color = readonly [number, number, number];
type Kind = "single" | "aggregate" | "steady" | "pulse" | "motion" | "below";

interface Limiter {
  target(width: number, height: number): RenderTarget;
  present(dtSec: number): void;
  dispose(): void;
}

interface Spot {
  readonly rect: Rect;
  readonly group: number;
  readonly on?: Color;
}

interface Scenario {
  readonly name: string;
  readonly kind: Kind;
  readonly fps: number;
  readonly duration: number;
  readonly drop: number;
  readonly bounds: Rect;
  readonly coverage: number;
  readonly paint: (t: number) => { readonly background: Color; readonly rects: readonly (readonly [Rect, Color])[] };
}

export const SIZES: readonly (readonly [number, number])[] = [[960, 540], [1920, 1080], [1248, 702], [624, 351], [2880, 1620]];
const LIMITERS: Record<string, (gl: WebGL2RenderingContext) => Limiter> = {
  v1: (gl) => new FlashLimiter(gl),
  v2: (gl) => new AreaFlashLimiter(gl),
};
const MAX_FLASHES = 3;
const LUMINANCE_STEP = 0.1;
const DARK_LIMIT = 0.8;
const RED_STEP = 20;
const RED_SATURATION = 0.8;
const BLACK: Color = [0, 0, 0];
const WHITE: Color = [1, 1, 1];
const RED: Color = [1, 0, 0];
const GREY_ISOLUMINANT: Color = [127 / 255, 127 / 255, 127 / 255];
const LUT = Float64Array.from({ length: 256 }, (_, i) => {
  const c = i / 255;
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
});

export function field(w: number, h: number): { readonly width: number; readonly height: number; readonly threshold: number } {
  const width = (341 / 1024) * w;
  const height = (256 / 768) * h;
  return { width, height, threshold: (width * height) / 4 };
}

function tileSize(w: number, h: number): number {
  return 2 ** Math.max(0, Math.floor(Math.log2(Math.max(w, h))) - 4);
}

function overlap(a: Rect, b: Rect): number {
  const x = Math.max(0, Math.min(a[0] + a[2], b[0] + b[2]) - Math.max(a[0], b[0]));
  const y = Math.max(0, Math.min(a[1] + a[3], b[1] + b[3]) - Math.max(a[1], b[1]));
  return x * y;
}

function clip(rect: Rect, w: number, h: number): Rect | null {
  const x0 = Math.max(0, rect[0]);
  const y0 = Math.max(0, rect[1]);
  const x1 = Math.min(w, rect[0] + rect[2]);
  const y1 = Math.min(h, rect[1] + rect[3]);
  return x1 > x0 && y1 > y0 ? [x0, y0, x1 - x0, y1 - y0] : null;
}

function grey(v: number): Color {
  return [v, v, v];
}

interface Pattern {
  readonly hertz: number;
  readonly phases?: readonly number[];
  readonly burst?: { readonly start: number; readonly period: number; readonly on: number };
}

function lit(pattern: Pattern, group: number, t: number): boolean {
  const { burst } = pattern;
  if (burst && (t < burst.start || ((t - burst.start) % burst.period) >= burst.on)) return false;
  const offset = pattern.phases ? (pattern.phases[group] ?? 0) : group === 0 ? 0 : 0.5;
  return Math.floor(2 * (t * pattern.hertz + offset) + 1e-6) % 2 === 1;
}

function flashing(spots: readonly Spot[], pattern: Pattern, on: Color, off: Color, background = off) {
  return (t: number) => ({
    background,
    rects: spots.map((spot) => [spot.rect, lit(pattern, spot.group, t) ? (spot.on ?? on) : off] as const),
  });
}

function scenarios(w: number, h: number): Scenario[] {
  const tile = tileSize(w, h);
  const { width: fw, height: fh, threshold } = field(w, h);
  const window = (x: number, y: number): Rect => [Math.round(x), Math.round(y), Math.round(fw), Math.round(fh)];
  const coverage = (spots: readonly Spot[], win: Rect) => spots.reduce((sum, spot) => sum + overlap(spot.rect, win), 0) / threshold;
  const around = (rect: Rect) => window(Math.min(w - fw, Math.max(0, rect[0] + rect[2] / 2 - fw / 2)), Math.min(h - fh, Math.max(0, rect[1] + rect[3] / 2 - fh / 2)));
  const out: Scenario[] = [];
  const hazard = (name: string, kind: Kind, spots: readonly Spot[], bounds: Rect, win: Rect, pattern: Pattern, options: { fps?: number; drop?: number; on?: Color; off?: Color } = {}) => {
    out.push({
      name, kind, fps: options.fps ?? 60, duration: 2.2, drop: options.drop ?? 0, bounds, coverage: coverage(spots, win),
      paint: flashing(spots, pattern, options.on ?? WHITE, options.off ?? BLACK),
    });
  };
  const side = Math.ceil(Math.sqrt(threshold));
  const barH = Math.ceil(fh / 4);
  const barW = Math.ceil(fw / 4);
  const corner = (v: number) => Math.round(v / tile) * tile;
  const centred: Rect = [Math.round((w - side) / 2), Math.round((h - side) / 2), side, side];
  const singles: [string, Rect][] = [
    ["square centred", centred],
    ["square centred on a tile corner", [corner(w / 2) - Math.round(side / 2), corner(h / 2) - Math.round(side / 2), side, side]],
    ["square on mip boundaries", [tile * Math.floor(w / (2 * tile)), tile * Math.floor(h / (2 * tile)), side, side]],
    ["square on the bottom edge", [Math.round((w - side) / 2), h - side, side, side]],
    ["square on the right edge", [w - side, Math.round((h - side) / 2), side, side]],
    ["square in the bottom right corner", [w - side, h - side, side, side]],
    ["wide bar centred", [0, Math.round((h - barH) / 2), w, barH]],
    ["wide bar on the bottom edge", [0, h - barH, w, barH]],
    ["tall bar centred", [Math.round((w - barW) / 2), 0, barW, h]],
    ["tall bar on the right edge", [w - barW, 0, barW, h]],
  ];
  for (const [name, rect] of singles) {
    for (const hertz of [3, 5, 10, 15, 30]) hazard(`${name} ${hertz} Hz`, "single", [{ rect, group: 0 }], rect, around(rect), { hertz });
  }
  const lattice = (win: Rect, dot: number, offsets: readonly number[], group: (gx: number, gy: number, k: number) => number) => {
    const spots: Spot[] = [];
    offsets.forEach((offset, k) => {
      for (let gy = Math.floor(win[1] / tile) - 1; gy * tile <= win[1] + win[3] + tile; gy++) {
        for (let gx = Math.floor(win[0] / tile) - 1; gx * tile <= win[0] + win[2] + tile; gx++) {
          const x = offset === 0 ? gx * tile - dot / 2 : offset === 1 ? gx * tile : gx * tile + (tile - dot) / 2;
          const y = offset === 0 ? gy * tile - dot / 2 : offset === 1 ? gy * tile : gy * tile + (tile - dot) / 2;
          const rect = clip([Math.round(x), Math.round(y), dot, dot], w, h);
          if (!rect || overlap(rect, win) < rect[2] * rect[3]) continue;
          spots.push({ rect, group: group(gx, gy, k) });
        }
      }
    });
    return spots;
  };
  const third = Math.round(tile / Math.sqrt(3));
  const lattices: [string, number, readonly number[]][] = [
    ["third-tile dots on tile corners", third, [0]],
    ["third-tile dots on mip boundaries", third, [1]],
    ["third-tile dots centred in tiles", third, [2]],
    ["quarter-tile dots on tile corners and centres", Math.round(tile / 2), [0, 2]],
  ];
  const centreWin = window((w - fw) / 2, (h - fh) / 2);
  const places: [string, Rect][] = [["centre", centreWin], ["bottom right", window(w - fw, h - fh)]];
  for (const [placeName, win] of places) {
    for (const [latticeName, dot, offsets] of lattices) {
      for (const inverting of [false, true]) {
        const spots = lattice(win, dot, offsets, (gx, gy, k) => (inverting ? (offsets.length > 1 ? k : (gx + gy) & 1) : 0));
        for (const hertz of [5, 10, 30]) hazard(`${latticeName}, ${placeName}, ${inverting ? "inverting" : "in sync"} ${hertz} Hz`, "aggregate", spots, win, win, { hertz });
      }
    }
  }
  const sync = lattice(centreWin, third, [0], () => 0);
  const inverting = lattice(centreWin, third, [0], (gx, gy) => (gx + gy) & 1);
  const quarters = lattice(centreWin, third, [0], (gx, gy) => (gx + 2 * gy) & 3);
  const quarterPhases = { phases: [0, 0.25, 0.5, 0.75] };
  for (const hertz of [5, 10]) {
    hazard(`red square centred ${hertz} Hz`, "single", [{ rect: centred, group: 0 }], centred, around(centred), { hertz }, { on: RED });
    hazard(`isoluminant red square centred ${hertz} Hz`, "single", [{ rect: centred, group: 0 }], centred, around(centred), { hertz }, { on: RED, off: GREY_ISOLUMINANT });
  }
  for (const [name, spots] of [["in sync", sync], ["inverting", inverting]] as const) {
    hazard(`red third-tile dots, centre, ${name} 10 Hz`, "aggregate", spots, centreWin, centreWin, { hertz: 10 }, { on: RED });
    hazard(`isoluminant red third-tile dots, centre, ${name} 10 Hz`, "aggregate", spots, centreWin, centreWin, { hertz: 10 }, { on: RED, off: GREY_ISOLUMINANT });
  }
  const unit = Math.max(1, Math.floor(Math.min(fw, fh) / 64));
  const blockSide = Math.ceil(Math.sqrt(2 * threshold));
  const block: Rect = [Math.round((w - blockSide) / 2), Math.round((h - blockSide) / 2), blockSide, blockSide];
  const stripes: Spot[] = [];
  for (let x = block[0], k = 0; x < block[0] + blockSide; k++) {
    const width = (k % 2 === 0 ? 11 : 9) * unit;
    const rect = clip([x, block[1], Math.min(width, block[0] + blockSide - x), blockSide], w, h);
    if (rect) stripes.push({ rect, group: 0, on: k % 2 === 0 ? grey(115 / 255) : grey(25 / 255) });
    x += width;
  }
  out.push({
    name: "double-threshold block, 55% flashing to 0.17 and 45% to 0.01, 10 Hz", kind: "aggregate", fps: 60, duration: 2.2, drop: 0, bounds: block,
    coverage: coverage(stripes.filter((spot) => spot.on?.[0] === 115 / 255), around(block)),
    paint: flashing(stripes, { hertz: 10 }, WHITE, BLACK),
  });
  for (const fps of [60, 30]) {
    const rate = `${fps} fps`;
    for (const hertz of [5, 10]) {
      if (fps === 30) {
        hazard(`square centred ${hertz} Hz, ${rate}`, "single", [{ rect: centred, group: 0 }], centred, around(centred), { hertz }, { fps });
        hazard(`third-tile dots, centre, inverting ${hertz} Hz, ${rate}`, "aggregate", inverting, centreWin, centreWin, { hertz }, { fps });
      }
      hazard(`third-tile dots, centre, four phases ${hertz} Hz, ${rate}`, "aggregate", quarters, centreWin, centreWin, { hertz, ...quarterPhases }, { fps });
      hazard(`square centred ${hertz} Hz, ${rate}, 20% dropped frames`, "single", [{ rect: centred, group: 0 }], centred, around(centred), { hertz }, { fps, drop: 0.2 });
      hazard(`third-tile dots, centre, inverting ${hertz} Hz, ${rate}, 20% dropped frames`, "aggregate", inverting, centreWin, centreWin, { hertz }, { fps, drop: 0.2 });
      hazard(`third-tile dots, centre, four phases ${hertz} Hz, ${rate}, 20% dropped frames`, "aggregate", quarters, centreWin, centreWin, { hertz, ...quarterPhases }, { fps, drop: 0.2 });
    }
    const burst = { start: 0.3, period: 0.8, on: 0.45 };
    hazard(`square centred 10 Hz in bursts, ${rate}`, "single", [{ rect: centred, group: 0 }], centred, around(centred), { hertz: 10, burst }, { fps });
    hazard(`third-tile dots, centre, inverting 10 Hz in bursts, ${rate}`, "aggregate", inverting, centreWin, centreWin, { hertz: 10, burst }, { fps });
    hazard(`third-tile dots, centre, four phases 10 Hz in bursts, ${rate}`, "aggregate", quarters, centreWin, centreWin, { hertz: 10, burst, ...quarterPhases }, { fps });
  }
  const full: Rect = [0, 0, w, h];
  const steady = (background: Color, rects: readonly (readonly [Rect, Color])[] = []) => () => ({ background, rects });
  out.push({ name: "steady white", kind: "steady", fps: 60, duration: 0.7, drop: 0, bounds: full, coverage: 0, paint: steady(WHITE) });
  const pattern: (readonly [Rect, Color])[] = [
    [[0, 0, Math.round(w / 3), h], WHITE],
    [[Math.round(w / 2), Math.round(h / 4), Math.round(w / 5), Math.round(h / 2)], grey(0.2)],
    [[Math.round(w * 0.1), Math.round(h * 0.7), Math.round(w * 0.05), Math.round(h * 0.05)], grey(0.95)],
  ];
  out.push({ name: "steady bright pattern", kind: "steady", fps: 60, duration: 0.7, drop: 0, bounds: full, coverage: 0, paint: steady(grey(0.85), pattern) });
  const beat = (t: number, start: number) => (t - start) % 0.5 < 0.12 && t >= start;
  for (const [percent, code] of [[20, 184], [30, 199]] as const) {
    for (const [fps, drop] of [[60, 0], [30, 0], [30, 0.2]] as const) {
      out.push({
        name: `beat pulse ${percent}% at 2 Hz, ${fps} fps${drop ? ", 20% dropped frames" : ""}`, kind: "pulse", fps, duration: 2.2, drop, bounds: full, coverage: 0,
        paint: (t) => ({ background: grey((beat(t, 0.05) ? code : 153) / 255), rects: [] }),
      });
    }
  }
  out.push({
    name: "beat pulse 30% at 2 Hz over a pattern, 60 fps", kind: "pulse", fps: 60, duration: 2.2, drop: 0, bounds: full, coverage: 0,
    paint: (t) => {
      const up = beat(t, 0.05) ? 1.3 : 1;
      return { background: grey(Math.min(1, 0.45 * up)), rects: pattern.map(([rect, color]) => [rect, color.map((c) => Math.min(1, c * 0.75 * up)) as unknown as Color] as const) };
    },
  });
  const moving = (name: string, size: [number, number], y: number, speed: number, flashes?: readonly Spot[]) => {
    const band: Rect = [0, Math.max(0, Math.round(y - size[1])), w, Math.min(h, Math.round(size[1] * 3))];
    out.push({
      name, kind: "motion", fps: 60, duration: 2.2, drop: 0, bounds: band, coverage: 0,
      paint: (t) => {
        const x = Math.round((((t * speed * w) % (w + size[0])) + w + size[0]) % (w + size[0])) - size[0];
        const rects: (readonly [Rect, Color])[] = (flashes ?? []).map((spot) => [spot.rect, lit({ hertz: 10 }, spot.group, t) ? WHITE : BLACK] as const);
        const rect = clip([x, Math.round(y), size[0], size[1]], w, h);
        if (rect) rects.push([rect, WHITE]);
        return { background: BLACK, rects };
      },
    });
  };
  moving("bright dot moving at half a width per second", [tile, tile], h / 2 - tile / 2, 0.5);
  moving("bright dot moving at one and a half widths per second", [tile, tile], h / 2 - tile / 2, 1.5);
  out.push({
    name: "tall bar moving at half a width per second", kind: "motion", fps: 60, duration: 2.2, drop: 0, bounds: [0, Math.round(h / 2 - tile), w, 2 * tile], coverage: 0,
    paint: (t) => ({ background: BLACK, rects: [[[Math.round(((t * 0.5 * w) % (w + barW)) - barW), 0, barW, h], WHITE]] }),
  });
  moving("bright dot crossing inverting 10 Hz third-tile dots", [tile, tile], h / 2 - tile / 2 + tile / 4, 0.5, inverting);
  const below: [string, Rect][] = [
    ["single tile on a tile corner", [corner(w / 2) - tile / 2, corner(h / 2) - tile / 2, tile, tile]],
    ["single tile aligned", [corner(w / 3), corner(h / 3), tile, tile]],
    ["half tile", [corner(w / 3) + tile / 4, corner(h / 3) + tile / 4, tile / 2, tile / 2]],
    ["quarter tile", [corner(w / 3) + tile / 4, corner(h / 3) + tile / 4, tile / 4, tile / 4]],
  ];
  for (const [name, rect] of below) hazard(`${name} 10 Hz`, "below", [{ rect, group: 0 }], rect, around(rect), { hertz: 10 });
  return out;
}

function random(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function frameTimes(scenario: Scenario): number[] {
  const next = random(0x5eed);
  const times = [0];
  while (true) {
    const step = (next() < scenario.drop ? 2 : 1) / scenario.fps;
    const t = (times[times.length - 1] ?? 0) + step;
    if (t > scenario.duration + 1e-9) return times;
    times.push(t);
  }
}

function sliceFlashes(values: Float32Array, base: number, from: number, to: number): number {
  let low = values[base + from]!;
  let high = low;
  let direction = 0;
  let transitions = 0;
  for (let f = from + 1; f <= to; f++) {
    const value = values[base + f]!;
    if (direction !== 1 && value - low >= LUMINANCE_STEP && low < DARK_LIMIT) {
      transitions++;
      direction = 1;
      high = value;
    } else if (direction !== -1 && high - value >= LUMINANCE_STEP && value < DARK_LIMIT) {
      transitions++;
      direction = -1;
      low = value;
    }
    if (direction === -1) high = value;
    else high = Math.max(high, value);
    if (direction === 1) low = value;
    else low = Math.min(low, value);
  }
  return transitions >> 1;
}

function sliceRedFlashes(values: Float32Array, saturated: Uint8Array, base: number, from: number, to: number): number {
  let low = values[base + from]!;
  let high = low;
  let highSaturated = saturated[base + from]!;
  let direction = 0;
  let transitions = 0;
  for (let f = from + 1; f <= to; f++) {
    const value = values[base + f]!;
    const sat = saturated[base + f]!;
    if (direction !== 1 && value - low > RED_STEP && sat) {
      transitions++;
      direction = 1;
      high = value;
      highSaturated = sat;
    } else if (direction !== -1 && high - value > RED_STEP && highSaturated) {
      transitions++;
      direction = -1;
      low = value;
    }
    if (direction === -1 || value >= high) {
      high = value;
      highSaturated = sat;
    }
    if (direction === 1) low = value;
    else low = Math.min(low, value);
  }
  return transitions >> 1;
}

interface Capture {
  readonly luminance: Float32Array;
  readonly red: Float32Array;
  readonly saturated: Uint8Array;
  readonly codes: Uint8Array;
}

class Sampler {
  readonly step: number;
  readonly nx: number;
  readonly ny: number;
  constructor(readonly bounds: Rect, readonly frames: number, w: number, h: number, coarse: boolean) {
    const { width, height } = field(w, h);
    this.step = Math.max(1, Math.floor(Math.min(width, height) / 64), coarse ? Math.ceil(Math.max(w, h) / 160) : 1);
    this.nx = Math.ceil(bounds[2] / this.step);
    this.ny = Math.ceil(bounds[3] / this.step);
  }

  create(): Capture {
    const n = this.nx * this.ny * this.frames;
    return { luminance: new Float32Array(n), red: new Float32Array(n), saturated: new Uint8Array(n), codes: new Uint8Array(n * 3) };
  }

  record(capture: Capture, frame: number, px: Uint8Array): void {
    const [, , bw, bh] = this.bounds;
    const half = this.step >> 1;
    for (let j = 0; j < this.ny; j++) {
      const y = Math.min(bh - 1, j * this.step + half);
      for (let i = 0; i < this.nx; i++) {
        const x = Math.min(bw - 1, i * this.step + half);
        const o = ((bh - 1 - y) * bw + x) * 4;
        const r = LUT[px[o]!]!;
        const g = LUT[px[o + 1]!]!;
        const b = LUT[px[o + 2]!]!;
        const k = (j * this.nx + i) * this.frames + frame;
        capture.luminance[k] = 0.2126 * r + 0.7152 * g + 0.0722 * b;
        capture.red[k] = Math.max(0, r - g - b) * 320;
        capture.saturated[k] = r + g + b > 0 && r / (r + g + b) >= RED_SATURATION ? 1 : 0;
        capture.codes[k * 3] = px[o]!;
        capture.codes[k * 3 + 1] = px[o + 1]!;
        capture.codes[k * 3 + 2] = px[o + 2]!;
      }
    }
  }

  area(capture: Capture, times: readonly number[], w: number, h: number): number {
    const { width, height, threshold } = field(w, h);
    const samples = this.nx * this.ny;
    const frames = this.frames;
    const ends = times.map((t0) => {
      let end = times.length - 1;
      while (times[end]! - t0 > 1 + 1e-6) end--;
      return end;
    });
    const flagged = new Uint8Array(samples * frames);
    for (let s = 0; s < samples; s++) {
      const base = s * frames;
      let lowL = Infinity, highL = -Infinity, lowR = Infinity, highR = -Infinity;
      for (let f = 0; f < frames; f++) {
        lowL = Math.min(lowL, capture.luminance[base + f]!);
        highL = Math.max(highL, capture.luminance[base + f]!);
        lowR = Math.min(lowR, capture.red[base + f]!);
        highR = Math.max(highR, capture.red[base + f]!);
      }
      if (highL - lowL < LUMINANCE_STEP && highR - lowR <= RED_STEP) continue;
      for (let f = 0; f < frames; f++) {
        const end = ends[f]!;
        if (end - f < 2 * MAX_FLASHES + 1) continue;
        if (sliceFlashes(capture.luminance, base, f, end) > MAX_FLASHES || sliceRedFlashes(capture.red, capture.saturated, base, f, end) > MAX_FLASHES) flagged[f * samples + s] = 1;
      }
    }
    const wx = Math.min(this.nx, Math.max(1, Math.round(width / this.step)));
    const wy = Math.min(this.ny, Math.max(1, Math.round(height / this.step)));
    const sums = new Int32Array((this.nx + 1) * (this.ny + 1));
    let worst = 0;
    for (let f = 0; f < frames; f++) {
      let any = false;
      for (let s = 0; s < samples && !any; s++) any = flagged[f * samples + s] === 1;
      if (!any) continue;
      for (let j = 0; j < this.ny; j++) {
        for (let i = 0; i < this.nx; i++) {
          sums[(j + 1) * (this.nx + 1) + i + 1] = flagged[f * samples + j * this.nx + i]! + sums[j * (this.nx + 1) + i + 1]! + sums[(j + 1) * (this.nx + 1) + i]! - sums[j * (this.nx + 1) + i]!;
        }
      }
      for (let j = 0; j + wy <= this.ny; j++) {
        for (let i = 0; i + wx <= this.nx; i++) {
          const at = (x: number, y: number) => sums[y * (this.nx + 1) + x]!;
          worst = Math.max(worst, at(i + wx, j + wy) - at(i, j + wy) - at(i + wx, j) + at(i, j));
        }
      }
    }
    return (worst * this.step * this.step) / threshold;
  }
}

function maxDifference(a: Capture, b: Capture, frames: number): number {
  let worst = 0;
  for (let k = 0; k < a.codes.length; k++) {
    if (Math.floor(k / 3) % frames === 0) continue;
    worst = Math.max(worst, Math.abs(a.codes[k]! - b.codes[k]!));
  }
  return worst;
}

function run(scenario: Scenario, w: number, h: number, names: readonly string[]) {
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const gl = canvas.getContext("webgl2", { antialias: false, alpha: false, preserveDrawingBuffer: true });
  if (!gl) throw new Error("WebGL2 is unavailable");
  const limiters = names.map((name) => {
    const make = LIMITERS[name];
    if (!make) throw new Error(`Unknown limiter ${name}`);
    const limiter = make(gl);
    return { name, limiter, input: limiter.target(w, h) };
  });
  const times = frameTimes(scenario);
  const sampler = new Sampler(scenario.bounds, times.length, w, h, scenario.kind === "steady" || scenario.kind === "pulse");
  const input = sampler.create();
  const outputs = limiters.map(() => sampler.create());
  const [bx, by, bw, bh] = scenario.bounds;
  const px = new Uint8Array(bw * bh * 4);
  const read = (frame: number, capture: Capture) => {
    gl.readPixels(bx, h - by - bh, bw, bh, gl.RGBA, gl.UNSIGNED_BYTE, px);
    sampler.record(capture, frame, px);
  };
  times.forEach((t, frame) => {
    const { background, rects } = scenario.paint(t);
    const dt = frame === 0 ? 1 / scenario.fps : t - times[frame - 1]!;
    limiters.forEach(({ limiter, input: target }, index) => {
      gl.bindFramebuffer(gl.FRAMEBUFFER, target.framebuffer);
      gl.viewport(0, 0, w, h);
      gl.disable(gl.SCISSOR_TEST);
      gl.clearColor(background[0], background[1], background[2], 1);
      gl.clear(gl.COLOR_BUFFER_BIT);
      gl.enable(gl.SCISSOR_TEST);
      for (const [[x, y, rw, rh], color] of rects) {
        gl.scissor(x, h - y - rh, rw, rh);
        gl.clearColor(color[0], color[1], color[2], 1);
        gl.clear(gl.COLOR_BUFFER_BIT);
      }
      gl.disable(gl.SCISSOR_TEST);
      if (index === 0) read(frame, input);
      limiter.present(dt);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      read(frame, outputs[index]!);
    });
  });
  for (const { limiter } of limiters) limiter.dispose();
  gl.getExtension("WEBGL_lose_context")?.loseContext();
  const hazardous = scenario.kind === "single" || scenario.kind === "aggregate";
  const measured = scenario.kind !== "steady" && scenario.kind !== "pulse";
  const inputArea = measured ? sampler.area(input, times, w, h) : 0;
  return limiters.map(({ name }, index) => {
    const output = outputs[index]!;
    const outputArea = measured ? sampler.area(output, times, w, h) : 0;
    const difference = maxDifference(input, output, times.length);
    const passed = hazardous ? outputArea <= 1 : scenario.kind === "steady" || scenario.kind === "pulse" ? difference <= 2 : null;
    return {
      limiter: name, size: `${w}x${h}`, scenario: scenario.name, kind: scenario.kind, fps: scenario.fps, coverage: Number(scenario.coverage.toFixed(2)),
      inputArea: Number(inputArea.toFixed(2)), outputArea: Number(outputArea.toFixed(2)), maxDifference: difference, passed,
    };
  });
}

const params = new URLSearchParams(location.search);
const names = (params.get("limiters") ?? Object.keys(LIMITERS).join(",")).split(",");
const only = params.get("only");
const status = document.querySelector<HTMLElement>("#status")!;
const summary = document.querySelector<HTMLElement>("#summary")!;
const results = document.querySelector<HTMLElement>("#results")!;
document.querySelector<HTMLButtonElement>("#run")!.addEventListener("click", () => {
  void (async () => {
    const rows = [];
    for (const [w, h] of SIZES) {
      if (params.get("size") && params.get("size") !== `${w}x${h}`) continue;
      for (const scenario of scenarios(w, h)) {
        if (only && !scenario.name.includes(only)) continue;
        status.textContent = `Running ${w}x${h} ${scenario.name}`;
        await new Promise((resolve) => setTimeout(resolve, 0));
        rows.push(...run(scenario, w, h, names));
      }
    }
    const failed = rows.filter((row) => row.passed === false);
    results.textContent = JSON.stringify(rows, null, 2);
    summary.textContent = failed.map((row) => `FAIL ${row.limiter} ${row.size} ${row.scenario}: area ${row.outputArea}, max difference ${row.maxDifference}`).join("\n");
    status.textContent = `Finished: ${failed.length} failed of ${rows.filter((row) => row.passed !== null).length} judged.`;
  })().catch((error: unknown) => { status.textContent = `Error: ${String(error)}`; });
});
status.textContent = "Ready.";
