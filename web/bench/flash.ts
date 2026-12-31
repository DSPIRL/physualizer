import { countFlashes, FlashLimiter, MAX_FLASHES_PER_SEC, srgbToLinear, tileLevel } from "../src/engine/flash";

if (!import.meta.env.DEV) throw new Error("The flash check is development only");

type Rect = readonly [number, number, number, number];
type Kind = "single" | "aggregate" | "steady" | "below";

interface Spot {
  readonly rect: Rect;
  readonly group: number;
}

interface Scenario {
  readonly name: string;
  readonly kind: Kind;
  readonly frames: number;
  readonly hertz: number;
  readonly bounds: Rect;
  readonly spots: readonly Spot[];
  readonly coverage: number;
  readonly background?: { readonly bg: number; readonly rects: readonly (readonly [number, number, number, number, number])[] };
}

export const SIZES: readonly (readonly [number, number])[] = [[960, 540], [1920, 1080], [1248, 702], [624, 351], [2880, 1620]];
const FPS = 60;
const SINGLE_HERTZ = [3, 5, 10, 15, 30];
const AGGREGATE_HERTZ = [5, 10, 30];
const LUT = Float64Array.from({ length: 256 }, (_, i) => srgbToLinear(i / 255));

export function field(w: number, h: number): { readonly width: number; readonly height: number; readonly threshold: number } {
  const width = (341 / 1024) * w;
  const height = (256 / 768) * h;
  return { width, height, threshold: (width * height) / 4 };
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

function scenarios(w: number, h: number): Scenario[] {
  const tile = 2 ** tileLevel(w, h);
  const { width: fw, height: fh, threshold } = field(w, h);
  const window = (x: number, y: number): Rect => [Math.round(x), Math.round(y), Math.round(fw), Math.round(fh)];
  const coverage = (spots: readonly Spot[], win: Rect) => spots.reduce((sum, spot) => sum + overlap(spot.rect, win), 0) / threshold;
  const out: Scenario[] = [];
  const side = Math.ceil(Math.sqrt(threshold));
  const barH = Math.ceil(fh / 4);
  const barW = Math.ceil(fw / 4);
  const corner = (v: number) => Math.round(v / tile) * tile;
  const singles: [string, Rect][] = [
    ["square centred", [Math.round((w - side) / 2), Math.round((h - side) / 2), side, side]],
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
    const spots = [{ rect, group: 0 }];
    const win = window(Math.min(w - fw, Math.max(0, rect[0] + rect[2] / 2 - fw / 2)), Math.min(h - fh, Math.max(0, rect[1] + rect[3] / 2 - fh / 2)));
    for (const hertz of SINGLE_HERTZ) out.push({ name: `${name} ${hertz} Hz`, kind: "single", frames: 130, hertz, bounds: rect, spots, coverage: coverage(spots, win) });
  }
  const lattices: [string, number, readonly number[]][] = [
    ["third-tile dots on tile corners", Math.round(tile / Math.sqrt(3)), [0]],
    ["third-tile dots on mip boundaries", Math.round(tile / Math.sqrt(3)), [1]],
    ["third-tile dots centred in tiles", Math.round(tile / Math.sqrt(3)), [2]],
    ["quarter-tile dots on tile corners and centres", Math.round(tile / 2), [0, 2]],
  ];
  const places: [string, number, number][] = [
    ["centre", (w - fw) / 2, (h - fh) / 2],
    ["bottom right", w - fw, h - fh],
  ];
  for (const [placeName, px, py] of places) {
    const win = window(px, py);
    for (const [latticeName, dot, offsets] of lattices) {
      for (const inverting of [false, true]) {
        const spots: Spot[] = [];
        offsets.forEach((offset, k) => {
          for (let gy = Math.floor(win[1] / tile) - 1; gy * tile <= win[1] + win[3] + tile; gy++) {
            for (let gx = Math.floor(win[0] / tile) - 1; gx * tile <= win[0] + win[2] + tile; gx++) {
              const x = offset === 0 ? gx * tile - dot / 2 : offset === 1 ? gx * tile : gx * tile + (tile - dot) / 2;
              const y = offset === 0 ? gy * tile - dot / 2 : offset === 1 ? gy * tile : gy * tile + (tile - dot) / 2;
              const rect = clip([Math.round(x), Math.round(y), dot, dot], w, h);
              if (!rect || overlap(rect, win) < rect[2] * rect[3]) continue;
              const group = inverting ? (offsets.length > 1 ? k : (gx + gy) & 1) : 0;
              spots.push({ rect, group });
            }
          }
        });
        const name = `${latticeName}, ${placeName}, ${inverting ? "inverting" : "in sync"}`;
        for (const hertz of AGGREGATE_HERTZ) out.push({ name: `${name} ${hertz} Hz`, kind: "aggregate", frames: 130, hertz, bounds: win, spots, coverage: coverage(spots, win) });
      }
    }
  }
  const full: Rect = [0, 0, w, h];
  out.push({ name: "steady white", kind: "steady", frames: 40, hertz: 0, bounds: full, spots: [], coverage: 0, background: { bg: 1, rects: [] } });
  out.push({
    name: "steady bright pattern", kind: "steady", frames: 40, hertz: 0, bounds: full, spots: [], coverage: 0,
    background: { bg: 0.85, rects: [[0, 0, Math.round(w / 3), h, 1], [Math.round(w / 2), Math.round(h / 4), Math.round(w / 5), Math.round(h / 2), 0.2], [Math.round(w * 0.1), Math.round(h * 0.7), Math.round(w * 0.05), Math.round(h * 0.05), 0.95]] },
  });
  const below: [string, Rect][] = [
    ["single tile on a tile corner", [corner(w / 2) - tile / 2, corner(h / 2) - tile / 2, tile, tile]],
    ["single tile aligned", [corner(w / 3), corner(h / 3), tile, tile]],
    ["half tile", [corner(w / 3) + tile / 4, corner(h / 3) + tile / 4, tile / 2, tile / 2]],
    ["quarter tile", [corner(w / 3) + tile / 4, corner(h / 3) + tile / 4, tile / 4, tile / 4]],
  ];
  for (const [name, rect] of below) {
    const spots = [{ rect, group: 0 }];
    out.push({ name: `${name} 10 Hz`, kind: "below", frames: 130, hertz: 10, bounds: rect, spots, coverage: coverage(spots, window(Math.max(0, rect[0] - fw / 2), Math.max(0, rect[1] - fh / 2))) });
  }
  return out;
}

function maxFlashesPerSecond(series: readonly number[]): number {
  let worst = 0;
  for (let s = 0; s + FPS + 1 <= series.length; s++) worst = Math.max(worst, countFlashes(series.slice(s, s + FPS + 1)));
  return worst;
}

function run(scenario: Scenario, w: number, h: number) {
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const gl = canvas.getContext("webgl2", { antialias: false, alpha: false, preserveDrawingBuffer: true });
  if (!gl) throw new Error("WebGL2 is unavailable");
  const limiter = new FlashLimiter(gl);
  const input = limiter.target(w, h);
  const [bx, by, bw, bh] = scenario.bounds;
  const px = new Uint8Array(bw * bh * 4);
  const groups = Math.max(1, ...scenario.spots.map((spot) => spot.group + 1));
  const inputSeries = Array.from({ length: groups }, () => [] as number[]);
  const outputSeries = Array.from({ length: groups }, () => [] as number[]);
  const half = scenario.hertz > 0 ? FPS / (2 * scenario.hertz) : Infinity;
  let maxDifference = 0;
  for (let i = 0; i < scenario.frames; i++) {
    const phase = Math.floor(i / half) % 2;
    const lit = (group: number) => (group === 0 ? phase === 1 : phase === 0);
    gl.bindFramebuffer(gl.FRAMEBUFFER, input.framebuffer);
    gl.viewport(0, 0, w, h);
    gl.disable(gl.SCISSOR_TEST);
    const bg = scenario.background?.bg ?? 0;
    gl.clearColor(bg, bg, bg, 1);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.enable(gl.SCISSOR_TEST);
    const paint = (x: number, y: number, fw: number, fh: number, v: number) => {
      gl.scissor(x, h - y - fh, fw, fh);
      gl.clearColor(v, v, v, 1);
      gl.clear(gl.COLOR_BUFFER_BIT);
    };
    for (const [x, y, fw, fh, v] of scenario.background?.rects ?? []) paint(x, y, fw, fh, v);
    for (const spot of scenario.spots) if (lit(spot.group)) paint(...spot.rect, 1);
    gl.disable(gl.SCISSOR_TEST);
    limiter.present(1 / FPS);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.readPixels(bx, h - by - bh, bw, bh, gl.RGBA, gl.UNSIGNED_BYTE, px);
    const at = (x: number, y: number) => ((bh - 1 - (y - by)) * bw + (x - bx)) * 4;
    if (scenario.kind === "steady") {
      const step = Math.max(1, Math.floor(Math.min(bw, bh) / 96));
      for (let y = by; y < by + bh; y += step) {
        for (let x = bx; x < bx + bw; x += step) {
          let v = bg;
          for (const [rx, ry, rw, rh, rv] of scenario.background?.rects ?? []) if (x >= rx && x < rx + rw && y >= ry && y < ry + rh) v = rv;
          const o = at(x, y);
          if (i > 0) maxDifference = Math.max(maxDifference, Math.abs(px[o]! - Math.round(v * 255)));
        }
      }
      continue;
    }
    const sums = new Float64Array(groups);
    const counts = new Float64Array(groups);
    for (const spot of scenario.spots) {
      const [sx, sy, sw, sh] = spot.rect;
      const step = Math.max(1, Math.floor(Math.min(sw, sh) / 16));
      for (let y = sy; y < sy + sh; y += step) {
        for (let x = sx; x < sx + sw; x += step) {
          const o = at(x, y);
          sums[spot.group]! += 0.2126 * LUT[px[o]!]! + 0.7152 * LUT[px[o + 1]!]! + 0.0722 * LUT[px[o + 2]!]!;
          counts[spot.group]! += 1;
        }
      }
    }
    for (let g = 0; g < groups; g++) {
      outputSeries[g]!.push(sums[g]! / Math.max(1, counts[g]!));
      inputSeries[g]!.push(lit(g) ? 1 : 0);
    }
  }
  limiter.dispose();
  gl.getExtension("WEBGL_lose_context")?.loseContext();
  const inputFlashes = Math.max(0, ...inputSeries.map(maxFlashesPerSecond));
  const outputFlashes = Math.max(0, ...outputSeries.map(maxFlashesPerSecond));
  const judged = scenario.kind === "single" || scenario.kind === "aggregate";
  const passed = judged ? outputFlashes <= MAX_FLASHES_PER_SEC : scenario.kind === "steady" ? maxDifference <= 2 : null;
  return {
    size: `${w}x${h}`, scenario: scenario.name, kind: scenario.kind, spots: scenario.spots.length,
    coverage: Number(scenario.coverage.toFixed(2)), inputFlashesPerSec: inputFlashes, outputFlashesPerSec: outputFlashes, maxDifference, passed,
  };
}

const status = document.querySelector<HTMLElement>("#status")!;
const summary = document.querySelector<HTMLElement>("#summary")!;
const results = document.querySelector<HTMLElement>("#results")!;
document.querySelector<HTMLButtonElement>("#run")!.addEventListener("click", () => {
  void (async () => {
    const rows = [];
    for (const [w, h] of SIZES) {
      for (const scenario of scenarios(w, h)) {
        status.textContent = `Running ${w}x${h} ${scenario.name}`;
        await new Promise((resolve) => setTimeout(resolve, 0));
        rows.push(run(scenario, w, h));
      }
    }
    const failed = rows.filter((row) => row.passed === false);
    results.textContent = JSON.stringify(rows, null, 2);
    summary.textContent = failed.map((row) => `FAIL ${row.size} ${row.scenario}: ${row.outputFlashesPerSec} flashes/s, coverage ${row.coverage}, max difference ${row.maxDifference}`).join("\n");
    status.textContent = `Finished: ${failed.length} failed of ${rows.filter((row) => row.passed !== null).length} judged.`;
  })().catch((error: unknown) => { status.textContent = `Error: ${String(error)}`; });
});
status.textContent = "Ready.";
