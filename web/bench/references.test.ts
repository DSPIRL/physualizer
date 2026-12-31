import { beforeAll, describe, expect, test } from "vitest";
import { checkButterchurn } from "../src/legacy/preset";
import { butterchurnSource } from "../src/legacy/vendor";
import { PRESET_PACK, REFERENCES, VENDORED } from "./references";

type Vars = Record<string, unknown>;

const FILES = import.meta.glob<string>("./presets/*.json", { eager: true, query: "?raw", import: "default" });

const ASSIGNED = /\ba(?:\.([A-Za-z_]\w*)|\["([A-Za-z_]\w*)"\])\s*(?:[-+*/%]?=)(?!=)/g;

function assigned(source: string): string[] {
  return [...new Set([...source.matchAll(ASSIGNED)].map((m) => m[1] ?? m[2]!))];
}

function audio(time: number): Vars {
  return {
    time, frame: Math.round(time * 60), fps: 60, progress: 0.5, aspectx: 1, aspecty: 16 / 9, pixelsx: 960, pixelsy: 540,
    bass: 1.2, mid: 0.9, treb: 0.7, bass_att: 1.1, mid_att: 0.95, treb_att: 0.8, meshx: 48, meshy: 36,
    x: 0.3, y: 0.6, rad: 0.4, ang: 0.8, megabuf: [], gmegabuf: [],
    ...Object.fromEntries(Array.from({ length: 32 }, (_, i) => [`q${i + 1}`, 0.1 * (i + 1)])),
    ...Object.fromEntries(Array.from({ length: 8 }, (_, i) => [`t${i + 1}`, 0.2 * (i + 1)])),
  };
}

function run(source: string, vars: Vars): Vars {
  const before = { ...vars };
  const after = (new Function("a", `${source} return a;`) as (a: Vars) => Vars)(vars);
  const fields = assigned(source);
  expect(fields.length, source.slice(0, 80)).toBeGreaterThan(0);
  for (const field of fields) {
    const value = after[field];
    if (typeof value === "number") expect(Number.isFinite(value), field).toBe(true);
  }
  expect(fields.some((field) => !Object.is(before[field], after[field])), source.slice(0, 80)).toBe(true);
  return after;
}

const defaults: Record<"base" | "shape" | "wave", Vars> = { base: {}, shape: {}, wave: {} };

beforeAll(async () => {
  const scope = globalThis as unknown as Vars;
  scope["window"] ??= globalThis;
  const source = await butterchurnSource();
  (0, eval)(source);
  for (const [key, field] of [["base", "baseValsDefaults"], ["shape", "shapeBaseValsDefaults"], ["wave", "waveBaseValsDefaults"]] as const) {
    const literal = new RegExp(`this\\.${field}=(\\{[^}]*\\})`).exec(source)?.[1];
    if (!literal) throw new Error(`Butterchurn ${field} not found`);
    defaults[key] = (new Function(`return ${literal};`) as () => Vars)();
  }
});

describe("benchmark references", () => {
  test("vendored presets come from the pinned pack and pass the legacy checker", () => {
    expect(PRESET_PACK).toEqual({ name: "butterchurn-presets", version: "2.4.7" });
    const files = Object.keys(FILES).map((path) => path.replace("./presets/", "")).sort();
    expect(files).toHaveLength(4);
    expect(VENDORED.map(({ name }) => `${name}.json`).sort()).toEqual(files);
    for (const [file, text] of Object.entries(FILES)) {
      const { pixel_eqs: compiled, ...raw } = JSON.parse(text) as Vars;
      expect(compiled ?? "", file).toBe("");
      const problems: string[] = [];
      checkButterchurn(raw, file, (path, message) => problems.push(`${path} ${message}`));
      expect(problems, file).toEqual([]);
    }
    expect(new Set(REFERENCES.map(({ name }) => name)).size).toBe(REFERENCES.length);
  });

  test("synthetic mesh warp drives rotation, zoom and per-pixel offsets", () => {
    const preset = REFERENCES.find(({ name }) => name === "Synthetic mesh warp")!.preset;
    const frame = run(preset.frame_eqs_str, { ...defaults.base, ...preset.baseVals, ...audio(2) });
    expect(frame["rot"]).not.toBe(0);
    expect(frame["zoom"]).not.toBe(1);
    const pixel = run(preset.pixel_eqs_str, { ...frame });
    expect(pixel["dx"]).not.toBe(0);
    expect(pixel["dy"]).not.toBe(0);
  });

  for (const { name, preset } of REFERENCES) {
    test(`${name} equations run in Butterchurn's converted form`, () => {
      let vars: Vars = { ...defaults.base, ...preset.baseVals, ...audio(1.5) };
      if (preset.init_eqs_str) vars = run(preset.init_eqs_str, vars);
      for (const time of [1.5, 3.25]) {
        vars = { ...vars, ...audio(time) };
        if (preset.frame_eqs_str) vars = run(preset.frame_eqs_str, vars);
        if (preset.pixel_eqs_str) run(preset.pixel_eqs_str, { ...vars, x: 0.25, y: 0.75 });
      }
      for (const shape of preset.shapes.filter((s) => s.baseVals["enabled"])) {
        let s: Vars = { ...vars, ...defaults.shape, ...shape.baseVals, instance: 0 };
        if (shape.init_eqs_str) s = run(shape.init_eqs_str, s);
        if (shape.frame_eqs_str) run(shape.frame_eqs_str, s);
      }
      for (const wave of preset.waves.filter((w) => w.baseVals["enabled"])) {
        let w: Vars = { ...vars, ...defaults.wave, ...wave.baseVals };
        if (wave.init_eqs_str) w = run(wave.init_eqs_str, w);
        if (wave.frame_eqs_str) w = run(wave.frame_eqs_str, w);
        if (wave.point_eqs_str) run(wave.point_eqs_str, { ...w, sample: 0.4, value1: 0.2, value2: -0.1 });
      }
    });
  }
});
