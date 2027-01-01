import { AreaFlashLimiter, RECOVERY_SEC } from "../src/engine/areaFlash";
import { createTarget, deleteTarget, type RenderTarget } from "../src/engine/targets";
import { FlashOracle, type Rect } from "./flashOracle";

if (!import.meta.env.DEV) throw new Error("The flash check is development only");

type Color = readonly [number, number, number];
type Kind = "single" | "aggregate" | "steady" | "pulse" | "motion" | "below";

interface Limiter {
  target(width: number, height: number): RenderTarget | null;
  present(dtSec: number): void;
  dispose(): void;
  readonly mode?: string;
}

interface Disruption {
  readonly width?: number;
  readonly failing?: "all" | "state";
  readonly lost?: boolean;
  readonly recreate?: boolean;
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
  readonly exact?: boolean;
  readonly disrupt?: (t: number, frame: number) => Disruption;
  readonly settleAfter?: number;
  readonly modes?: string;
  readonly paint: (t: number) => { readonly background: Color; readonly rects: readonly (readonly [Rect, Color])[] };
}

export const SIZES: readonly (readonly [number, number])[] = [[960, 540], [1920, 1080], [1248, 702], [624, 351], [2880, 1620]];
const LIMITERS: Record<string, (gl: WebGL2RenderingContext) => Limiter> = {
  area: (gl) => new AreaFlashLimiter(gl),
};
const BLACK: Color = [0, 0, 0];
const WHITE: Color = [1, 1, 1];
const RED: Color = [1, 0, 0];
const GREY_ISOLUMINANT: Color = [127 / 255, 127 / 255, 127 / 255];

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
  readonly active?: (group: number, t: number) => boolean;
}

function lit(pattern: Pattern, group: number, t: number): boolean {
  const { burst } = pattern;
  if (burst && (t < burst.start || ((t - burst.start) % burst.period) >= burst.on)) return false;
  if (pattern.active && !pattern.active(group, t)) return false;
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
  const hazard = (name: string, kind: Kind, spots: readonly Spot[], bounds: Rect, win: Rect, pattern: Pattern, options: { fps?: number; drop?: number; on?: Color; off?: Color; exact?: boolean; duration?: number; disrupt?: Scenario["disrupt"]; modes?: string } = {}) => {
    out.push({
      name, kind, fps: options.fps ?? 60, duration: options.duration ?? 2.2, drop: options.drop ?? 0, bounds, coverage: coverage(spots, win), exact: options.exact ?? false, ...(options.disrupt ? { disrupt: options.disrupt } : {}), ...(options.modes ? { modes: options.modes } : {}),
      paint: flashing(spots, pattern, options.on ?? WHITE, options.off ?? BLACK),
    });
  };
  const side = Math.ceil(Math.sqrt(threshold) * 1.02);
  const barH = Math.ceil((fh / 4) * 1.03);
  const barW = Math.ceil((fw / 4) * 1.03);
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
    for (const hertz of [3, 5, 10, 15, 30]) hazard(`${name} ${hertz} Hz`, hertz === 3 ? "below" : "single", [{ rect, group: 0 }], rect, around(rect), { hertz });
  }
  const lattice = (win: Rect, dot: number, offsets: readonly number[], group: (gx: number, gy: number, k: number) => number) => {
    const spots: Spot[] = [];
    offsets.forEach((offset, k) => {
      for (let gy = Math.floor(win[1] / tile) - 1; gy * tile <= win[1] + win[3] + tile; gy++) {
        for (let gx = Math.floor(win[0] / tile) - 1; gx * tile <= win[0] + win[2] + tile; gx++) {
          const x = offset === 0 ? gx * tile - dot / 2 : offset === 1 ? gx * tile : gx * tile + (tile - dot) / 2;
          const y = offset === 0 ? gy * tile - dot / 2 : offset === 1 ? gy * tile : gy * tile + (tile - dot) / 2;
          const local = clip([Math.round(x) - win[0], Math.round(y) - win[1], dot, dot], win[2], win[3]);
          if (!local) continue;
          spots.push({ rect: [local[0] + win[0], local[1] + win[1], local[2], local[3]], group: group(gx, gy, k) });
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
  const code = (r: number, g: number, b: number): Color => [r / 255, g / 255, b / 255];
  const reds: [string, Color, Color, Kind][] = [
    ["red on black", RED, BLACK, "single"],
    ["isoluminant red on grey", RED, GREY_ISOLUMINANT, "single"],
    ["dark red 39 on grey 14", code(39, 0, 0), code(14, 14, 14), "single"],
    ["red and brown 0.210 apart", RED, code(156, 117, 75), "single"],
    ["red and brown 0.193 apart", RED, code(165, 114, 51), "below"],
    ["pink at ratio 0.81 on grey, 0.153 apart", code(255, 96, 96), code(154, 154, 154), "below"],
  ];
  for (const [name, on, off, kind] of reds) {
    for (const hertz of [5, 10]) hazard(`${name}, square centred ${hertz} Hz`, kind, [{ rect: centred, group: 0 }], centred, around(centred), { hertz }, { on, off, exact: true });
  }
  for (const [name, on, off] of reds.slice(0, 4)) {
    for (const [mode, spots] of [["in sync", sync], ["inverting", inverting]] as const) {
      hazard(`${name}, third-tile dots, centre, ${mode} 10 Hz`, "aggregate", spots, centreWin, centreWin, { hertz: 10 }, { on, off, exact: true });
    }
  }
  const rowsSide = Math.ceil(Math.sqrt(1.4 * threshold));
  const rowsBlock: Rect = [Math.round((w - rowsSide) / 2), Math.round((h - rowsSide) / 2), rowsSide, rowsSide];
  const rows: Spot[] = [];
  for (let y = rowsBlock[1]; y < rowsBlock[1] + rowsSide; y += 5) rows.push({ rect: [rowsBlock[0], y, rowsSide, Math.min(4, rowsBlock[1] + rowsSide - y)], group: 0 });
  for (const hertz of [5, 10]) hazard(`four flashing rows and one static row, 1.4 threshold block ${hertz} Hz`, "aggregate", rows, rowsBlock, around(rowsBlock), { hertz }, { exact: true });
  const big = lattice(centreWin, Math.round(tile * 0.62), [0], (gx, gy) => ((gx + 2 * gy) & 3) * 2 + ((gx + gy) & 1));
  const cohortPhases = Array.from({ length: 8 }, (_, g) => (g & 1 ? 0.5 : 0));
  for (const fps of [60, 30]) {
    for (const gap of [0.25, 0.4]) {
      hazard(`staggered cohorts starting ${gap} s apart, 10 Hz, ${fps} fps`, "aggregate", big, centreWin, centreWin, { hertz: 10, phases: cohortPhases, active: (g, t) => t >= gap * (g >> 1) }, { fps, exact: true, duration: 2.6 });
    }
  }
  const releaseSide = Math.ceil(Math.sqrt(1.1 * threshold));
  const release: Rect = [Math.round((w - releaseSide) / 2), Math.round((h - releaseSide) / 2), releaseSide, releaseSide];
  for (const pause of [0.3, 0.8, 1.3]) {
    hazard(`square flashing 0.7 s, pausing ${pause} s, flashing again 10 Hz`, "single", [{ rect: release, group: 0 }], release, around(release), { hertz: 10, active: (_, t) => t < 0.7 || t >= 0.7 + pause }, { exact: true, duration: 3.6 });
  }
  const splitSide = Math.ceil(Math.sqrt(1.3 * threshold));
  const split: Rect = [Math.round((w - splitSide) / 2), Math.round((h - splitSide) / 2), splitSide, splitSide];
  const keep = Math.round(splitSide * 0.3);
  const halves: Spot[] = [{ rect: [split[0], split[1], keep, splitSide], group: 0 }, { rect: [split[0] + keep, split[1], splitSide - keep, splitSide], group: 2 }];
  for (const [from, to] of [[1, 1.5], [1, 2]] as const) {
    hazard(`30% keeps flashing while 70% pauses ${from}–${to} s, 10 Hz`, "aggregate", halves, split, around(split), { hertz: 10, phases: [0, 0, 0], active: (g, t) => g === 0 || t < from || t >= to }, { exact: true, duration: 3.2 });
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
    name: "double-threshold block, 55% flashing to 0.17 and 45% to 0.01, 10 Hz", kind: "aggregate", fps: 60, duration: 2.2, drop: 0, bounds: block, exact: true,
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
  const wider = w + 1;
  const narrower = Math.round(w * 0.8);
  const disruptions: [string, number, Scenario["disrupt"], string | undefined][] = [
    ["resizing between two widths every frame", 3, (_t, frame) => ({ width: frame % 2 ? wider : w }), "live"],
    ["one resize at 1 s", 3, (t) => ({ width: t >= 1 ? wider : w }), "live"],
    ["state allocation failing from 0.5 s to 2 s", 3.5, (t) => (t >= 0.5 && t < 2 ? { width: wider, failing: "state" } : {}), "live dim live"],
    ["all allocation failing from 0.5 s to 2 s", 3.5, (t) => (t >= 0.5 && t < 2 ? { width: wider, failing: "all" } : {}), "live dark live"],
    ["state allocation failing every other frame while resizing every frame", 3.5, (_t, frame) => ({ width: frame % 2 ? wider : w, ...(frame % 4 < 2 ? { failing: "state" as const } : {}) }), undefined],
    ["context lost at 1 s and restored at 1.1 s", 3, (t) => ({ lost: t >= 1 && t < 1.1 }), "live lost live"],
    ["shrinking by a fifth at 1 s", 3, (t) => ({ width: t >= 1 ? narrower : w }), "live"],
    ["shrinking by a fifth and growing back every 0.1 s from 1 s", 3, (t) => ({ width: t >= 1 && Math.floor(t * 10 + 1e-6) % 2 === 0 ? narrower : w }), "live"],
  ];
  for (const [name, duration, disrupt, modes] of disruptions) {
    for (const hertz of [10, 30]) hazard(`square centred ${hertz} Hz, ${name}`, "single", [{ rect: centred, group: 0 }], centred, around(centred), { hertz }, { exact: true, duration, disrupt, ...(modes ? { modes } : {}) });
  }
  for (const at of [3.55, 3.6]) {
    const dark = (t: number) => (t >= 3 && t < 3.6 ? Math.floor((t - 3) * 10 + 1e-6) % 2 === 0 : t >= at && t < at + 0.05);
    const late = (t: number) => ({ background: BLACK, rects: [[centred, dark(t) ? BLACK : WHITE] as const] });
    const resets: [string, number, NonNullable<Scenario["disrupt"]>, string][] = [
      ["context lost", 5.5, (t) => ({ lost: t >= at && t < at + 0.05 }), "live lost live"],
      ["Safe Mode turned off and on", 5.5, (_t, frame) => ({ recreate: frame === Math.ceil(at * 60 - 1e-6) }), "live"],
      ["state allocation failing for 1.5 s", 7, (t) => (t >= at && t < at + 1.5 ? { width: wider, failing: "state" } : {}), "live dim live"],
      ["all allocation failing for 1.5 s", 7, (t) => (t >= at && t < at + 1.5 ? { width: wider, failing: "all" } : {}), "live dark live"],
    ];
    for (const [name, duration, disrupt, modes] of resets) {
      out.push({
        name: `square on white flashing three times from 3 s, ${name} at ${at} s, then white`, kind: "single", fps: 60, duration, drop: 0, bounds: centred,
        coverage: coverage([{ rect: centred, group: 0 }], around(centred)), exact: true, paint: late, disrupt, modes,
      });
    }
  }
  const steady = (background: Color, rects: readonly (readonly [Rect, Color])[] = []) => () => ({ background, rects });
  out.push({ name: "steady white", kind: "steady", fps: 60, duration: RECOVERY_SEC + 0.7, drop: 0, bounds: full, coverage: 0, paint: steady(WHITE) });
  const pattern: (readonly [Rect, Color])[] = [
    [[0, 0, Math.round(w / 3), h], WHITE],
    [[Math.round(w / 2), Math.round(h / 4), Math.round(w / 5), Math.round(h / 2)], grey(0.2)],
    [[Math.round(w * 0.1), Math.round(h * 0.7), Math.round(w * 0.05), Math.round(h * 0.05)], grey(0.95)],
  ];
  out.push({ name: "steady bright pattern", kind: "steady", fps: 60, duration: RECOVERY_SEC + 0.7, drop: 0, bounds: full, coverage: 0, paint: steady(grey(0.85), pattern) });
  const beat = (t: number, start: number) => (t - start) % 0.5 < 0.12 && t >= start;
  for (const [percent, code] of [[20, 184], [30, 199]] as const) {
    for (const [fps, drop] of [[60, 0], [30, 0], [30, 0.2]] as const) {
      out.push({
        name: `beat pulse ${percent}% at 2 Hz, ${fps} fps${drop ? ", 20% dropped frames" : ""}`, kind: "pulse", fps, duration: RECOVERY_SEC + 2.2, drop, bounds: full, coverage: 0,
        paint: (t) => ({ background: grey((beat(t, 0.05) ? code : 153) / 255), rects: [] }),
      });
    }
  }
  out.push({
    name: "beat pulse 30% at 2 Hz over a pattern, 60 fps", kind: "pulse", fps: 60, duration: RECOVERY_SEC + 2.2, drop: 0, bounds: full, coverage: 0,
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
  out.push({
    name: "steady bright pattern resized every frame", kind: "steady", fps: 60, duration: RECOVERY_SEC + 0.7, drop: 0, bounds: full, coverage: 0,
    paint: steady(grey(0.85), pattern), disrupt: (_t, frame) => ({ width: frame % 2 ? wider : w }),
  });
  const dot = (t: number) => {
    const x = Math.round((t * 0.5 * w) % (w + tile)) - tile;
    const rect = clip([x, Math.round(h / 2 - tile / 2), tile, tile], w, h);
    return { background: BLACK, rects: rect ? [[rect, WHITE] as const] : [] };
  };
  out.push({ name: "bright dot moving at half a width per second, one resize at 2 s", kind: "motion", fps: 60, duration: 4, drop: 0, bounds: [0, Math.round(h / 2 - tile), w, 2 * tile], coverage: 0, paint: dot, disrupt: (t) => ({ width: t >= 2 ? wider : w }), settleAfter: 2 });
  out.push({
    name: "beat pulse 30% at 2 Hz, one resize at 2 s", kind: "motion", fps: 60, duration: 4, drop: 0, bounds: full, coverage: 0,
    paint: (t) => ({ background: grey((beat(t, 0.05) ? 199 : 153) / 255), rects: [] }), disrupt: (t) => ({ width: t >= 2 ? wider : w }), settleAfter: 2,
  });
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

function faulty(gl: WebGL2RenderingContext, fault: { readonly failing?: "all" | "state" | undefined }): WebGL2RenderingContext {
  let pending = 0;
  return new Proxy(gl, {
    get(target, prop) {
      if (prop === "checkFramebufferStatus" && fault.failing === "all") return () => 0;
      if (prop === "texStorage2D") {
        return (...args: Parameters<WebGL2RenderingContext["texStorage2D"]>) => {
          if (fault.failing === "state" && args[2] === target.RG32UI) pending = target.OUT_OF_MEMORY;
          target.texStorage2D(...args);
        };
      }
      if (prop === "getError") {
        return () => {
          const error = pending || target.getError();
          pending = 0;
          return error;
        };
      }
      const value = Reflect.get(target, prop, target) as unknown;
      return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
    },
  });
}

function run(scenario: Scenario, w: number, h: number, names: readonly string[]) {
  const canvas = document.createElement("canvas");
  canvas.width = scenario.disrupt ? w + 1 : w;
  canvas.height = h;
  const raw = canvas.getContext("webgl2", { antialias: false, alpha: false, preserveDrawingBuffer: true });
  if (!raw) throw new Error("WebGL2 is unavailable");
  const fault: { failing?: "all" | "state" | undefined } = {};
  const gl = scenario.disrupt ? faulty(raw, fault) : raw;
  const source = createTarget(raw, canvas.width, h, { internalFormat: raw.RGBA8, type: raw.UNSIGNED_BYTE, float: false });
  const limiters = names.map((name) => {
    const make = LIMITERS[name];
    if (!make) throw new Error(`Unknown limiter ${name}`);
    return { name, make, limiter: make(gl) as Limiter | null, modes: [] as [number, string][] };
  });
  const times = frameTimes(scenario);
  const { width: fw, height: fh } = field(w, h);
  const coarse = scenario.kind === "steady" || scenario.kind === "pulse";
  const step = scenario.exact ? 1 : Math.max(1, Math.floor(Math.min(fw, fh) / 64), coarse ? Math.ceil(Math.max(w, h) / 160) : 1);
  const oracle = () => new FlashOracle(scenario.bounds, times.length, w, h, step);
  const input = oracle();
  const outputs = limiters.map(() => oracle());
  const [bx, by, bw, bh] = scenario.bounds;
  const px = new Uint8Array(bw * bh * 4);
  const seen = new Uint8Array(bw * bh * 4);
  const settle = limiters.map(() => ({ last: -1, peak: 0 }));
  const read = (frame: number, capture: FlashOracle) => {
    gl.readPixels(bx, h - by - bh, bw, bh, gl.RGBA, gl.UNSIGNED_BYTE, px);
    capture.record(frame, px);
  };
  const paint = (framebuffer: WebGLFramebuffer, width: number, t: number) => {
    const { background, rects } = scenario.paint(t);
    gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
    gl.viewport(0, 0, width, h);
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
  };
  times.forEach((t, frame) => {
    const dt = frame === 0 ? 1 / scenario.fps : t - times[frame - 1]!;
    const disruption = scenario.disrupt?.(t, frame) ?? {};
    fault.failing = disruption.failing;
    const width = disruption.width ?? w;
    limiters.forEach((entry, index) => {
      if (disruption.lost || disruption.recreate) {
        entry.limiter?.dispose();
        entry.limiter = null;
      }
      if (!disruption.lost) {
        entry.limiter ??= entry.make(gl);
      }
      const target = entry.limiter?.target(width, h) ?? null;
      paint(target ? target.framebuffer : source.framebuffer, width, t);
      if (index === 0) {
        read(frame, input);
        seen.set(px);
      }
      if (disruption.lost) {
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        gl.clearColor(0, 0, 0, 1);
        gl.clear(gl.COLOR_BUFFER_BIT);
      } else {
        entry.limiter?.present(dt);
      }
      const mode = entry.limiter?.mode ?? "lost";
      if (mode !== entry.modes.at(-1)?.[1]) entry.modes.push([frame, mode]);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      read(frame, outputs[index]!);
      if (scenario.settleAfter !== undefined && t >= scenario.settleAfter) {
        let changed = 0;
        for (let i = 0; i < px.length; i += 4) {
          if (Math.max(Math.abs(px[i]! - seen[i]!), Math.abs(px[i + 1]! - seen[i + 1]!), Math.abs(px[i + 2]! - seen[i + 2]!)) > 2) changed++;
        }
        if (changed > 0) settle[index]!.last = t - scenario.settleAfter;
        settle[index]!.peak = Math.max(settle[index]!.peak, changed / (bw * bh));
      }
    });
  });
  for (const { limiter } of limiters) limiter?.dispose();
  deleteTarget(raw, source);
  raw.getExtension("WEBGL_lose_context")?.loseContext();
  const hazardous = scenario.kind === "single" || scenario.kind === "aggregate";
  const measured = !coarse;
  const before = measured ? input.measure(times) : { area: 0, general: 0, red: 0 };
  const rejected = hazardous && before.area <= 1;
  return limiters.map(({ name, modes }, index) => {
    const output = outputs[index]!;
    const after = measured ? output.measure(times) : { area: 0, general: 0, red: 0 };
    const warm = coarse ? times.findIndex((t) => t >= RECOVERY_SEC) : 1;
    const difference = input.maxDifference(output, warm);
    const sequence = modes.map(([, mode]) => mode).join(" ");
    const unexpected = scenario.modes ? sequence !== scenario.modes : !scenario.disrupt && sequence !== "live";
    const passed = unexpected ? false : hazardous ? !rejected && after.area <= 1 : coarse ? difference <= 2 : null;
    const settled = scenario.settleAfter === undefined ? {} : { settleSec: Number(Math.max(0, settle[index]!.last).toFixed(3)), peakChanged: Number(settle[index]!.peak.toFixed(4)) };
    return {
      limiter: name, size: `${w}x${h}`, scenario: scenario.name, kind: scenario.kind, fps: scenario.fps, exact: scenario.exact ?? false, coverage: Number(scenario.coverage.toFixed(2)),
      inputArea: Number(before.area.toFixed(3)), inputRed: Number(before.red.toFixed(2)), outputArea: Number(after.area.toFixed(3)), maxDifference: difference, rejected, passed, ...settled, modes: modes.map(([frame, mode]) => `${frame}:${mode}`).join(" "),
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
    summary.textContent = failed.map((row) => `FAIL ${row.limiter} ${row.size} ${row.scenario}: ${row.rejected ? `fixture rejected, input area ${row.inputArea}` : `area ${row.outputArea}, max difference ${row.maxDifference}, modes ${row.modes}`}`).join("\n");
    status.textContent = `Finished: ${failed.length} failed of ${rows.filter((row) => row.passed !== null).length} judged.`;
  })().catch((error: unknown) => { status.textContent = `Error: ${String(error)}`; });
});
status.textContent = "Ready.";
