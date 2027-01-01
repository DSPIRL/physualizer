import { describe, expect, it } from "vitest";
import { contextAt, fixture, stateFor } from "../../bench/workloads";
import { SHAPE_FLOATS } from "../engine/shapes";
import { compile } from "../expr";
import { chain, SimWorld } from "../sim";
import { BUNDLED } from "./bundled";
import { validatePreset } from "./format";
import type { PresetEntry, PresetState } from "./runtime";

class Digest {
  private hash = 0x811c9dc5;
  private readonly view = new DataView(new ArrayBuffer(8));

  number(value: number): void {
    this.view.setFloat64(0, value);
    for (let i = 0; i < 8; i++) this.hash = Math.imul(this.hash ^ this.view.getUint8(i), 0x01000193) >>> 0;
  }

  numbers(values: ArrayLike<number>, count = values.length): void {
    this.number(count);
    for (let i = 0; i < count; i++) this.number(values[i] ?? Number.NaN);
  }

  text(value: string): void {
    for (let i = 0; i < value.length; i++) this.number(value.charCodeAt(i));
  }

  get value(): string {
    return this.hash.toString(16).padStart(8, "0");
  }
}

function particleEntry(): PresetEntry {
  const result = validatePreset({
    format: 1,
    format_minor: 1,
    meta: { name: "Golden particles", intensity: "chill" },
    code: "each sparks {\n sparks.accel = vec2(sin(time.t + sparks.rand), 0.1)\n sparks.color = hsv(sparks.t, 0.8, 1)\n sparks.size = 0.005 + 0.01 * sparks.t\n}\n",
    layers: {
      scene: {
        elements: [
          {
            type: "particles",
            id: "sparks",
            capacity: 512,
            emitters: [{ rate: 512, lifetime: [0.5, 1], speed: [0.1, 0.4], size_start: 0.01, size_end: 0.005 }],
          },
        ],
      },
    },
  });
  if (!result.ok) throw new Error(JSON.stringify(result.errors));
  return { id: "golden:particles", bundled: true, preset: result.preset };
}

function digestPreset(state: PresetState, frames: number): string {
  const digest = new Digest();
  const context = fixture();
  for (let frame = 0; frame < frames; frame++) {
    const outcome = state.frame(contextAt(context, frame));
    if (!outcome.ok) throw new Error(JSON.stringify(outcome.problem));
    const { input } = outcome;
    digest.numbers(input.shapes.data, input.shapes.count * SHAPE_FLOATS);
    digest.numbers(input.q ?? []);
    digest.numbers(Object.values(input.feedback).map(Number));
    digest.numbers(Object.values(input.camera));
    for (const label of input.labels ?? []) {
      digest.text(JSON.stringify(label));
    }
    for (const body of state.sim.world.bodies) {
      digest.numbers(body.x);
      digest.numbers(body.y);
      digest.numbers(body.pressure);
    }
  }
  return digest.value;
}

function byArch(arm64: string, x64: string): string {
  return process.arch === "x64" ? x64 : arm64;
}

const GOLDEN_PRESETS: Record<string, string> = {
  "Bass Ring": "e5f00a13",
  "Cascading Decay Swing": "5fc50d30",
  Fireflies: "7c88e26f",
  "Kaleido Bars": "157362e9",
  Orbit: byArch("17c2cc41", "e1703a84"),
  "Plasma Drift": byArch("bd9425ef", "6602ef9f"),
  "Pulse Grid": "af1ea9a5",
  "Tube Guy": byArch("4fac210a", "30b6e9ce"),
  Waterfall: "2ced226e",
  "Tube Guy (troupe=3)": byArch("210c574b", "83413cc8"),
  "Golden particles": "675e5218",
};

const GOLDEN_WORLDS = { chains: "70eb7144", dancer: byArch("a60f5dbd", "02a36527") };
const GOLDEN_EXPRESSIONS = byArch("03ab1e80", "20563c9f");

const cases: [string, () => PresetState][] = [
  ...BUNDLED.entries.map((entry): [string, () => PresetState] => [entry.preset.meta.name, () => stateFor(entry)]),
  ["Tube Guy (troupe=3)", () => stateFor(BUNDLED.entries.find((e) => e.preset.meta.name === "Tube Guy")!, { troupe: 3, flail: 2 })],
  ["Golden particles", () => stateFor(particleEntry())],
];

describe("golden preset output", () => {
  it.each(cases)("%s produces the pinned values", (name, make) => {
    expect(digestPreset(make(), 600)).toBe(GOLDEN_PRESETS[name]);
  });
});

function digestWorld(world: SimWorld, frames: number, drive: (frame: number) => void): string {
  const digest = new Digest();
  for (let frame = 0; frame < frames; frame++) {
    drive(frame);
    world.advance(1 / 60);
    for (const body of world.bodies) {
      digest.numbers(body.x);
      digest.numbers(body.y);
      digest.numbers(body.pressure);
    }
    digest.number(world.alpha);
  }
  return digest.value;
}

const BLOWER = { lift: 2.5, stiffness: 0.1, kink: 0.6, leak: 0.1, fill: 30, vent: 8, surge: 2.5, hold: 0.5, thrust: 6, fold: 1.4 };

describe("golden physics", () => {
  it("pins soft chains with bends, bounds and forces", () => {
    const world = new SimWorld({ gravity: [0, -2], ground: -1, bounds: { minX: -1.5, maxX: 1.5, minY: -2, maxY: 2 } });
    const bodies = [0.05, 0.4, 1].map((stiffness, i) => {
      const result = world.addBody(chain({ from: [i * 0.3 - 0.3, 0.5], to: [i * 0.3, -0.4], segments: 10, bend: 0.2 * stiffness, stiffness, radius: 0.03, pinStart: true }));
      if (!result.ok) throw new Error(result.reason);
      return result.body;
    });
    const value = digestWorld(world, 900, (frame) => {
      bodies.forEach((body, b) => body.setForce(body.pointCount - 1, Math.sin(frame * 0.07 + b) * 8, Math.cos(frame * 0.05) * 3));
      world.setGlobalForce(Math.sin(frame * 0.01) * 0.5, 0);
    });
    expect(value).toBe(GOLDEN_WORLDS.chains);
  });

  it("pins an air dancer with a pressure model through kinks and folds", () => {
    const world = new SimWorld({ ground: -0.78 });
    const result = world.addBody({
      ...chain({ from: [0, -0.78], to: [0, 0.62], segments: 16, radius: 0.07, bend: 0.01, pinStart: true }),
      damping: 1.1,
      pressure: BLOWER,
    });
    if (!result.ok) throw new Error(result.reason);
    const body = result.body;
    const value = digestWorld(world, 1800, (frame) => body.setAir(1 + 0.6 * Math.sin(frame / 50)));
    expect(value).toBe(GOLDEN_WORLDS.dancer);
  });
});

describe("golden expressions", () => {
  it("pins each-pass outputs and state across changing counts and columns", () => {
    const result = compile(
      `each item {\n state trail = vec2(item.index, 0)\n state hits = 0\n let wobble = sin(time.t * 3) * 0.5\n trail = trail * 0.9 + item.input * 0.1 + vec2(rand() - 0.5, wobble)\n hits = hits + item.weight\n item.out = trail.x + noise(vec2(trail.y, item.t)) * hits\n item.pos = trail\n}\n`,
      {
        inputs: { "time.t": "float" },
        elements: {
          item: {
            maxCount: 16,
            inputs: { "item.input": "vec2", "item.weight": "float", "item.t": "float" },
            outputs: { "item.out": "float", "item.pos": "vec2" },
          },
        },
      },
      { seed: 7 },
    );
    if (!result.ok) throw new Error(JSON.stringify(result.errors));
    const program = result.program;
    const digest = new Digest();
    const counts = [5, 12, 3, 0, 16, 7, 16, 2];
    for (let frame = 0; frame < 240; frame++) {
      program.setInput("time.t", frame / 60);
      const framed = program.runFrame();
      if (!framed.ok) throw new Error(framed.reason);
      const count = counts[frame % counts.length] ?? 0;
      const columns = new Map<string, Float64Array>([
        ["item.input", Float64Array.from({ length: count * 2 }, (_, i) => Math.sin(frame + i))],
        ["item.weight", Float64Array.from({ length: count }, (_, i) => (i + frame) % 3)],
        ...(frame % 5 === 0 ? [] : ([["item.t", Float64Array.from({ length: count }, (_, i) => i / 16)]] as const)),
      ]);
      const each = program.runEach("item", count, columns);
      if (!each.ok) throw new Error(each.reason);
      if (frame % 11 === 0) program.resetElement("item", frame % 16);
      digest.number(program.elementCount("item"));
      digest.numbers(program.elementOutput("item", "item.out") ?? []);
      digest.numbers(program.elementOutput("item", "item.pos") ?? []);
      for (let i = 0; i < count; i++) {
        const hits = program.elementState("item", "hits", i);
        digest.number(typeof hits === "number" ? hits : -1);
      }
    }
    expect(digest.value).toBe(GOLDEN_EXPRESSIONS);
  });
});
