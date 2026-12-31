import { LIMITS } from "../engine/limits";
import { checkMilkdropSection, type MilkdropSection } from "../legacy/preset";

export const FORMAT_MAJOR = 1;
export const FORMAT_MINOR = 5;

export const INTENSITIES = ["chill", "energetic", "high-flash"] as const;
export type Intensity = (typeof INTENSITIES)[number];

export const ENGINE_CAPABILITIES = ["feedback", "scene", "shadertoy", "expressions", "params", "simulation", "particles", "text", "spectrogram", "milkdrop"] as const;

export type Rgb = readonly [number, number, number];

export interface PresetMeta {
  readonly name: string;
  readonly author?: string;
  readonly licence?: string;
  readonly intensity: Intensity;
  readonly tags?: readonly string[];
  readonly description?: string;
}

export type ParamDecl =
  | {
      readonly type: "number";
      readonly default: number;
      readonly min: number;
      readonly max: number;
      readonly step?: number;
      readonly label?: string;
    }
  | { readonly type: "colour"; readonly default: Rgb; readonly label?: string }
  | { readonly type: "boolean"; readonly default: boolean; readonly label?: string }
  | { readonly type: "choice"; readonly options: readonly string[]; readonly default: string; readonly label?: string };

export interface ShaderLayer {
  readonly shader: string;
  readonly shadertoy?: boolean;
}

export interface FeedbackDefaults {
  readonly zoom?: number;
  readonly rotation?: number;
  readonly center?: readonly [number, number];
  readonly translate?: readonly [number, number];
  readonly stretch?: readonly [number, number];
  readonly warp?: number;
  readonly warp_speed?: number;
  readonly warp_scale?: number;
  readonly decay?: number;
}

export interface FeedbackLayer {
  readonly shader?: string;
  readonly wrap?: boolean;
  readonly defaults?: FeedbackDefaults;
}

interface ElementStyle {
  readonly color?: Rgb;
  readonly alpha?: number;
  readonly glow?: number;
  readonly additive?: boolean;
}

export interface WaveElement extends ElementStyle {
  readonly type: "wave";
  readonly id: string;
  readonly mode?: "ring" | "line";
  readonly channel?: 0 | 1;
  readonly points?: number;
  readonly x?: number;
  readonly y?: number;
  readonly x0?: number;
  readonly x1?: number;
  readonly ring_radius?: number;
  readonly amplitude?: number;
  readonly thickness?: number;
  readonly rotation?: number;
}

export interface SpectrumElement extends ElementStyle {
  readonly type: "spectrum";
  readonly id: string;
  readonly bars?: number;
  readonly x0?: number;
  readonly x1?: number;
  readonly y?: number;
  readonly height?: number;
  readonly gap?: number;
  readonly corner?: number;
}

export interface ShapesElement extends ElementStyle {
  readonly type: "shapes";
  readonly id: string;
  readonly shape: "circle" | "box" | "capsule";
  readonly count: number;
  readonly radius?: number;
  readonly size?: readonly [number, number];
  readonly stroke?: number;
  readonly fill?: "colour" | "artwork";
}

export type Radius = number | readonly [number, number];

export interface ChainBranch {
  readonly at: number;
  readonly points: number;
  readonly length: number;
  readonly angle: number;
  readonly radius?: Radius;
  readonly stiffness?: number;
  readonly bend?: number;
}

export type ChainPin = "start" | "end" | "both" | "none";

export interface ChainPressure {
  readonly lift?: number;
  readonly stiffness?: number;
  readonly kink?: number;
  readonly leak?: number;
  readonly fill?: number;
  readonly vent?: number;
  readonly surge?: number;
  readonly thrust?: number;
  readonly fold?: number;
  readonly hold?: number;
}

export const PRESSURE_RANGES: Readonly<Record<keyof ChainPressure, readonly [number, number]>> = Object.freeze({
  lift: [0, 50],
  stiffness: [0, 1],
  kink: [0.05, Math.PI],
  leak: [0, 1],
  fill: [0.1, 120],
  vent: [0.1, 120],
  surge: [0, 4],
  thrust: [0, 50],
  fold: [0.1, Math.PI],
  hold: [0.01, 10],
});

export interface ChainElement extends ElementStyle {
  readonly type: "chain";
  readonly id: string;
  readonly count?: number;
  readonly points: number;
  readonly from: readonly [number, number];
  readonly to: readonly [number, number];
  readonly spacing?: readonly [number, number];
  readonly radius?: Radius;
  readonly stiffness?: number;
  readonly bend?: number;
  readonly mass?: number;
  readonly damping?: number;
  readonly gravity_scale?: number;
  readonly pin?: ChainPin;
  readonly branches?: readonly ChainBranch[];
  readonly joints?: boolean;
  readonly pressure?: ChainPressure;
}

export interface EmitterSpec {
  readonly position?: readonly [number, number];
  readonly spread?: number;
  readonly rate?: number;
  readonly lifetime?: readonly [number, number];
  readonly speed?: readonly [number, number];
  readonly direction?: number;
  readonly cone?: number;
  readonly gravity?: readonly [number, number];
  readonly drag?: number;
  readonly color_start?: Rgb;
  readonly color_end?: Rgb;
  readonly alpha_start?: number;
  readonly alpha_end?: number;
  readonly size_start?: number;
  readonly size_end?: number;
  readonly max_particles?: number;
}

export interface ParticlesElement extends ElementStyle {
  readonly type: "particles";
  readonly id: string;
  readonly capacity?: number;
  readonly emitters: readonly EmitterSpec[];
}

export const TEXT_SOURCES = ["title", "artist", "album", "literal"] as const;
export type TextSource = (typeof TEXT_SOURCES)[number];

export interface TextElement extends ElementStyle {
  readonly type: "text";
  readonly id: string;
  readonly source: TextSource;
  readonly text?: string;
  readonly x?: number;
  readonly y?: number;
  readonly size?: number;
  readonly align?: "left" | "center" | "right";
  readonly baseline?: "top" | "middle" | "bottom";
  readonly font?: string;
  readonly max_width?: number;
  readonly max_lines?: number;
  readonly rotation?: number;
}

export type SceneElement = WaveElement | SpectrumElement | ShapesElement | ChainElement | ParticlesElement | TextElement;

export const ELEMENT_CAPABILITY: Readonly<Record<SceneElement["type"], string | null>> = Object.freeze({
  wave: null,
  spectrum: null,
  shapes: null,
  chain: "simulation",
  particles: "particles",
  text: "text",
});

export interface CameraDefaults {
  readonly pos?: readonly [number, number];
  readonly zoom?: number;
  readonly rotation?: number;
  readonly shake?: number;
}

export interface SceneLayer {
  readonly camera?: CameraDefaults;
  readonly ground?: number;
  readonly elements: readonly SceneElement[];
}

export interface PresetLayers {
  readonly background?: ShaderLayer;
  readonly feedback?: FeedbackLayer;
  readonly scene?: SceneLayer;
  readonly post?: ShaderLayer;
}

export interface Preset {
  readonly format: number;
  readonly format_minor?: number;
  readonly meta: PresetMeta;
  readonly requires?: readonly string[];
  readonly params?: Readonly<Record<string, ParamDecl>>;
  readonly code?: string;
  readonly layers: PresetLayers;
  readonly milkdrop?: MilkdropSection;
}

export interface ValidationError {
  readonly path: string;
  readonly message: string;
}

export type ValidationResult =
  | { readonly ok: true; readonly preset: Preset }
  | { readonly ok: false; readonly errors: readonly ValidationError[] };

export const PRESET_LIMITS = Object.freeze({
  maxBytes: 256 * 1024,
  maxElements: 32,
  maxParams: 32,
  maxChoiceOptions: 32,
  maxTextLength: 200,
  maxTags: 16,
  maxCodeLength: 65_536,
  maxWavePoints: 512,
  maxBars: 256,
  maxChainBodies: 8,
  maxChainPoints: 64,
  maxBranches: 8,
  maxBranchPoints: 32,
  maxEmitters: LIMITS.maxParticleEmitters,
  defaultParticleCapacity: 1024,
});

export function chainBodyPoints(element: Pick<ChainElement, "points" | "branches">): number {
  return element.points + 1 + (element.branches ?? []).reduce((sum, b) => sum + b.points, 0);
}

export function chainBodyLinks(element: Pick<ChainElement, "points" | "branches">): number {
  return element.points + (element.branches ?? []).reduce((sum, b) => sum + b.points, 0);
}

const ID = /^[A-Za-z][A-Za-z0-9_]{0,31}$/;
const RESERVED_IDS = new Set([
  "audio",
  "beat",
  "time",
  "stream",
  "palette",
  "track",
  "params",
  "camera",
  "feedback",
  "shader",
  "screen",
  "state",
  "let",
  "init",
  "frame",
  "each",
  "true",
  "false",
  "if",
]);

type Json = unknown;

class Checker {
  readonly errors: ValidationError[] = [];

  fail(path: string, message: string): void {
    if (this.errors.length < 50) this.errors.push({ path, message });
  }

  object(value: Json, path: string): Record<string, Json> | null {
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      this.fail(path, "must be an object");
      return null;
    }
    return value as Record<string, Json>;
  }

  known(record: Record<string, Json>, path: string, keys: readonly string[]): void {
    for (const key of Object.keys(record)) {
      if (!keys.includes(key)) this.fail(`${path}.${key}`, "is not a known field");
    }
  }

  text(value: Json, path: string, required: boolean, max: number = PRESET_LIMITS.maxTextLength): string | undefined {
    if (value === undefined && !required) return undefined;
    if (typeof value !== "string" || (required && value.trim() === "")) {
      this.fail(path, required ? "must be non-empty text" : "must be text");
      return undefined;
    }
    if (value.length > max) this.fail(path, `must be at most ${max} characters`);
    return value;
  }

  number(value: Json, path: string, min = -1e6, max = 1e6, required = false): number | undefined {
    if (value === undefined && !required) return undefined;
    if (typeof value !== "number" || !Number.isFinite(value)) {
      this.fail(path, "must be a finite number");
      return undefined;
    }
    if (value < min || value > max) this.fail(path, `must be between ${min} and ${max}`);
    return value;
  }

  integer(value: Json, path: string, min: number, max: number, required = false): number | undefined {
    const result = this.number(value, path, min, max, required);
    if (result !== undefined && !Number.isInteger(result)) this.fail(path, "must be a whole number");
    return result;
  }

  boolean(value: Json, path: string): void {
    if (value !== undefined && typeof value !== "boolean") this.fail(path, "must be true or false");
  }

  tuple(value: Json, path: string, length: number, min = -1e6, max = 1e6): void {
    if (value === undefined) return;
    if (!Array.isArray(value) || value.length !== length) {
      this.fail(path, `must be a list of ${length} numbers`);
      return;
    }
    value.forEach((item, i) => this.number(item, `${path}[${i}]`, min, max, true));
  }

  colour(value: Json, path: string): void {
    this.tuple(value, path, 3, 0, 1);
  }

  oneOf(value: Json, path: string, options: readonly (string | number)[], required = false): void {
    if (value === undefined && !required) return;
    if (!options.includes(value as string | number)) this.fail(path, `must be one of ${options.join(", ")}`);
  }

  shader(value: Json, path: string): void {
    this.text(value, path, true, LIMITS.maxShaderSourceBytes);
  }
}

function checkMeta(c: Checker, value: Json): void {
  const meta = c.object(value, "meta");
  if (!meta) return;
  c.known(meta, "meta", ["name", "author", "licence", "intensity", "tags", "description"]);
  c.text(meta.name, "meta.name", true);
  c.text(meta.author, "meta.author", false);
  c.text(meta.licence, "meta.licence", false);
  c.text(meta.description, "meta.description", false, 2_000);
  c.oneOf(meta.intensity, "meta.intensity", INTENSITIES, true);
  if (meta.tags !== undefined) {
    if (!Array.isArray(meta.tags) || meta.tags.length > PRESET_LIMITS.maxTags) {
      c.fail("meta.tags", `must be a list of at most ${PRESET_LIMITS.maxTags} tags`);
    } else meta.tags.forEach((tag, i) => c.text(tag, `meta.tags[${i}]`, true, 40));
  }
}

function checkParams(c: Checker, value: Json): void {
  if (value === undefined) return;
  const params = c.object(value, "params");
  if (!params) return;
  const ids = Object.keys(params);
  if (ids.length > PRESET_LIMITS.maxParams) c.fail("params", `must declare at most ${PRESET_LIMITS.maxParams} params`);
  for (const id of ids) {
    const path = `params.${id}`;
    if (!ID.test(id)) c.fail(path, "id must start with a letter and use letters, digits or _");
    const param = c.object(params[id], path);
    if (!param) continue;
    c.text(param.label, `${path}.label`, false, 60);
    switch (param.type) {
      case "number": {
        c.known(param, path, ["type", "default", "min", "max", "step", "label"]);
        const min = c.number(param.min, `${path}.min`, -1e6, 1e6, true);
        const max = c.number(param.max, `${path}.max`, -1e6, 1e6, true);
        const fallback = c.number(param.default, `${path}.default`, -1e6, 1e6, true);
        c.number(param.step, `${path}.step`, 0, 1e6);
        if (min !== undefined && max !== undefined) {
          if (min >= max) c.fail(path, "min must be below max");
          else if (fallback !== undefined && (fallback < min || fallback > max)) {
            c.fail(`${path}.default`, "must be within min and max");
          }
        }
        break;
      }
      case "colour":
        c.known(param, path, ["type", "default", "label"]);
        if (param.default === undefined) c.fail(`${path}.default`, "is required");
        c.colour(param.default, `${path}.default`);
        break;
      case "boolean":
        c.known(param, path, ["type", "default", "label"]);
        if (typeof param.default !== "boolean") c.fail(`${path}.default`, "must be true or false");
        break;
      case "choice": {
        c.known(param, path, ["type", "options", "default", "label"]);
        const options = param.options;
        if (!Array.isArray(options) || options.length < 2 || options.length > PRESET_LIMITS.maxChoiceOptions) {
          c.fail(`${path}.options`, `must list 2 to ${PRESET_LIMITS.maxChoiceOptions} options`);
          break;
        }
        options.forEach((option, i) => c.text(option, `${path}.options[${i}]`, true, 40));
        c.oneOf(param.default, `${path}.default`, options as string[], true);
        break;
      }
      default:
        c.fail(`${path}.type`, "must be number, colour, boolean or choice");
    }
  }
}

function checkStyle(c: Checker, element: Record<string, Json>, path: string): void {
  c.colour(element.color, `${path}.color`);
  c.number(element.alpha, `${path}.alpha`, 0, 1);
  c.number(element.glow, `${path}.glow`, 0, 2);
  c.boolean(element.additive, `${path}.additive`);
}

const STYLE_KEYS = ["type", "id", "color", "alpha", "glow", "additive"];

function shapeCost(element: Record<string, Json>): number {
  switch (element.type) {
    case "wave": {
      const points = typeof element.points === "number" ? element.points : 128;
      return element.mode === "line" ? points - 1 : points;
    }
    case "spectrum":
      return typeof element.bars === "number" ? element.bars : 32;
    case "shapes":
      return typeof element.count === "number" ? element.count : 0;
    case "chain": {
      const chain = element as unknown as ChainElement;
      if (typeof chain.points !== "number") return 0;
      const branches = Array.isArray(chain.branches) ? chain.branches.filter((b) => typeof b?.points === "number") : [];
      const shape = { points: chain.points, branches };
      const perBody = chainBodyLinks(shape) + (chain.joints ? chainBodyPoints(shape) : 0);
      return perBody * (typeof chain.count === "number" ? chain.count : 1);
    }
    case "particles":
      return typeof element.capacity === "number" ? element.capacity : PRESET_LIMITS.defaultParticleCapacity;
    default:
      return 0;
  }
}

function radius(c: Checker, value: Json, path: string): void {
  if (value === undefined) return;
  if (typeof value === "number") c.number(value, path, 0, 10);
  else c.tuple(value, path, 2, 0, 10);
}

function checkChain(c: Checker, element: Record<string, Json>, path: string): void {
  c.known(element, path, [
    ...STYLE_KEYS,
    "count",
    "points",
    "from",
    "to",
    "spacing",
    "radius",
    "stiffness",
    "bend",
    "mass",
    "damping",
    "gravity_scale",
    "pin",
    "branches",
    "joints",
    "pressure",
  ]);
  c.integer(element.count, `${path}.count`, 1, PRESET_LIMITS.maxChainBodies);
  c.integer(element.points, `${path}.points`, 1, PRESET_LIMITS.maxChainPoints, true);
  for (const key of ["from", "to"]) {
    if (element[key] === undefined) c.fail(`${path}.${key}`, "is required");
    c.tuple(element[key], `${path}.${key}`, 2, -100, 100);
  }
  c.tuple(element.spacing, `${path}.spacing`, 2, -100, 100);
  radius(c, element.radius, `${path}.radius`);
  c.number(element.stiffness, `${path}.stiffness`, 0, 1);
  c.number(element.bend, `${path}.bend`, 0, 1);
  c.number(element.mass, `${path}.mass`, 0.01, 100);
  c.number(element.damping, `${path}.damping`, 0, 20);
  c.number(element.gravity_scale, `${path}.gravity_scale`, 0, 10);
  c.oneOf(element.pin, `${path}.pin`, ["start", "end", "both", "none"]);
  c.boolean(element.joints, `${path}.joints`);
  if (element.pressure !== undefined) {
    const pressure = c.object(element.pressure, `${path}.pressure`);
    if (pressure) {
      const keys = Object.keys(PRESSURE_RANGES) as (keyof ChainPressure)[];
      c.known(pressure, `${path}.pressure`, keys);
      for (const key of keys) {
        const [min, max] = PRESSURE_RANGES[key];
        c.number(pressure[key], `${path}.pressure.${key}`, min, max);
      }
    }
  }
  if (element.branches === undefined) return;
  if (!Array.isArray(element.branches) || element.branches.length > PRESET_LIMITS.maxBranches) {
    c.fail(`${path}.branches`, `must be a list of at most ${PRESET_LIMITS.maxBranches} branches`);
    return;
  }
  element.branches.forEach((value, i) => {
    const bpath = `${path}.branches[${i}]`;
    const branch = c.object(value, bpath);
    if (!branch) return;
    c.known(branch, bpath, ["at", "points", "length", "angle", "radius", "stiffness", "bend"]);
    c.number(branch.at, `${bpath}.at`, 0, 1, true);
    c.integer(branch.points, `${bpath}.points`, 1, PRESET_LIMITS.maxBranchPoints, true);
    c.number(branch.length, `${bpath}.length`, 0.001, 100, true);
    c.number(branch.angle, `${bpath}.angle`, -100, 100, true);
    radius(c, branch.radius, `${bpath}.radius`);
    c.number(branch.stiffness, `${bpath}.stiffness`, 0, 1);
    c.number(branch.bend, `${bpath}.bend`, 0, 1);
  });
}

function checkParticles(c: Checker, element: Record<string, Json>, path: string): void {
  c.known(element, path, [...STYLE_KEYS, "capacity", "emitters"]);
  c.integer(element.capacity, `${path}.capacity`, 1, LIMITS.maxParticles);
  const emitters = element.emitters;
  if (!Array.isArray(emitters) || emitters.length < 1 || emitters.length > PRESET_LIMITS.maxEmitters) {
    c.fail(`${path}.emitters`, `must list 1 to ${PRESET_LIMITS.maxEmitters} emitters`);
    return;
  }
  emitters.forEach((value, i) => {
    const epath = `${path}.emitters[${i}]`;
    const e = c.object(value, epath);
    if (!e) return;
    c.known(e, epath, [
      "position",
      "spread",
      "rate",
      "lifetime",
      "speed",
      "direction",
      "cone",
      "gravity",
      "drag",
      "color_start",
      "color_end",
      "alpha_start",
      "alpha_end",
      "size_start",
      "size_end",
      "max_particles",
    ]);
    c.tuple(e.position, `${epath}.position`, 2, -100, 100);
    c.number(e.spread, `${epath}.spread`, 0, 10);
    c.number(e.rate, `${epath}.rate`, 0, LIMITS.maxParticleSpawnRate);
    c.tuple(e.lifetime, `${epath}.lifetime`, 2, 0.01, 30);
    c.tuple(e.speed, `${epath}.speed`, 2, 0, 50);
    c.number(e.direction, `${epath}.direction`, -100, 100);
    c.number(e.cone, `${epath}.cone`, 0, 7);
    c.tuple(e.gravity, `${epath}.gravity`, 2, -100, 100);
    c.number(e.drag, `${epath}.drag`, 0, 20);
    c.colour(e.color_start, `${epath}.color_start`);
    c.colour(e.color_end, `${epath}.color_end`);
    c.number(e.alpha_start, `${epath}.alpha_start`, 0, 1);
    c.number(e.alpha_end, `${epath}.alpha_end`, 0, 1);
    c.number(e.size_start, `${epath}.size_start`, 0, 2);
    c.number(e.size_end, `${epath}.size_end`, 0, 2);
    c.integer(e.max_particles, `${epath}.max_particles`, 1, LIMITS.maxParticles);
  });
}

function checkElement(c: Checker, value: Json, path: string, ids: Set<string>): number {
  const element = c.object(value, path);
  if (!element) return 0;
  const id = c.text(element.id, `${path}.id`, true, 32);
  if (id !== undefined) {
    if (!ID.test(id)) c.fail(`${path}.id`, "must start with a letter and use letters, digits or _");
    else if (RESERVED_IDS.has(id)) c.fail(`${path}.id`, `'${id}' is reserved`);
    else if (ids.has(id)) c.fail(`${path}.id`, `'${id}' is used twice`);
    ids.add(id);
  }
  checkStyle(c, element, path);
  switch (element.type) {
    case "wave":
      c.known(element, path, [
        ...STYLE_KEYS,
        "mode",
        "channel",
        "points",
        "x",
        "y",
        "x0",
        "x1",
        "ring_radius",
        "amplitude",
        "thickness",
        "rotation",
      ]);
      c.oneOf(element.mode, `${path}.mode`, ["ring", "line"]);
      c.oneOf(element.channel, `${path}.channel`, [0, 1]);
      c.integer(element.points, `${path}.points`, 2, PRESET_LIMITS.maxWavePoints);
      for (const key of ["x", "y", "x0", "x1", "ring_radius", "amplitude", "rotation"]) c.number(element[key], `${path}.${key}`, -100, 100);
      c.number(element.thickness, `${path}.thickness`, 0, 1);
      break;
    case "spectrum":
      c.known(element, path, [...STYLE_KEYS, "bars", "x0", "x1", "y", "height", "gap", "corner"]);
      c.integer(element.bars, `${path}.bars`, 1, PRESET_LIMITS.maxBars);
      for (const key of ["x0", "x1", "y", "height"]) c.number(element[key], `${path}.${key}`, -100, 100);
      c.number(element.gap, `${path}.gap`, 0, 0.95);
      c.number(element.corner, `${path}.corner`, 0, 1);
      break;
    case "shapes":
      c.known(element, path, [...STYLE_KEYS, "shape", "count", "radius", "size", "stroke", "fill"]);
      c.oneOf(element.fill, `${path}.fill`, ["colour", "artwork"]);
      if (element.fill === "artwork" && element.shape === "capsule") c.fail(`${path}.fill`, "artwork fills circles and boxes only");
      c.oneOf(element.shape, `${path}.shape`, ["circle", "box", "capsule"], true);
      c.integer(element.count, `${path}.count`, 1, LIMITS.maxShapes, true);
      c.number(element.radius, `${path}.radius`, 0, 100);
      c.tuple(element.size, `${path}.size`, 2, 0, 100);
      c.number(element.stroke, `${path}.stroke`, 0, 1);
      break;
    case "chain":
      checkChain(c, element, path);
      break;
    case "particles":
      checkParticles(c, element, path);
      break;
    case "text":
      c.known(element, path, [...STYLE_KEYS, "source", "text", "x", "y", "size", "align", "baseline", "font", "max_width", "max_lines", "rotation"]);
      c.oneOf(element.source, `${path}.source`, TEXT_SOURCES, true);
      if (element.source === "literal") c.text(element.text, `${path}.text`, true, LIMITS.maxTextLength);
      else if (element.text !== undefined) c.fail(`${path}.text`, "is only used with source literal");
      for (const key of ["x", "y", "rotation"]) c.number(element[key], `${path}.${key}`, -100, 100);
      c.number(element.size, `${path}.size`, 0.005, 2);
      c.oneOf(element.align, `${path}.align`, ["left", "center", "right"]);
      c.oneOf(element.baseline, `${path}.baseline`, ["top", "middle", "bottom"]);
      c.text(element.font, `${path}.font`, false, 64);
      c.number(element.max_width, `${path}.max_width`, 0.01, 10);
      c.integer(element.max_lines, `${path}.max_lines`, 1, LIMITS.maxTextLines);
      break;
    default:
      c.fail(`${path}.type`, "must be wave, spectrum, shapes, chain, particles or text");
      return 0;
  }
  return shapeCost(element);
}

function checkTotals(c: Checker, elements: readonly SceneElement[]): void {
  let points = 0;
  let bodies = 0;
  let particles = 0;
  let texts = 0;
  for (const element of elements) {
    if (element.type === "chain") {
      const count = element.count ?? 1;
      bodies += count;
      points += chainBodyPoints(element) * count;
    } else if (element.type === "particles") particles += element.capacity ?? PRESET_LIMITS.defaultParticleCapacity;
    else if (element.type === "text") texts++;
  }
  const path = "layers.scene.elements";
  if (points > LIMITS.maxSimulationPoints) c.fail(path, `simulate at most ${LIMITS.maxSimulationPoints} points (this has ${points})`);
  if (bodies > LIMITS.maxSimBodies) c.fail(path, `simulate at most ${LIMITS.maxSimBodies} bodies (this has ${bodies})`);
  if (particles > LIMITS.maxParticles) c.fail(path, `hold at most ${LIMITS.maxParticles} particles (this has ${particles})`);
  if (texts > LIMITS.maxTextLabels) c.fail(path, `show at most ${LIMITS.maxTextLabels} text labels (this has ${texts})`);
}

export function presetCapabilities(preset: Preset): string[] {
  const needed = new Set<string>();
  if (preset.milkdrop) needed.add("milkdrop");
  for (const element of preset.layers.scene?.elements ?? []) {
    const capability = ELEMENT_CAPABILITY[element.type];
    if (capability) needed.add(capability);
  }
  const { background, feedback, post } = preset.layers;
  if ([background?.shader, feedback?.shader, post?.shader].some((source) => source && /\b(spectrogram(Line)?\s*\(|u_spectrogram)/.test(source))) needed.add("spectrogram");
  return [...needed];
}

function checkLayers(c: Checker, value: Json): void {
  const layers = c.object(value, "layers");
  if (!layers) return;
  c.known(layers, "layers", ["background", "feedback", "scene", "post"]);
  for (const name of ["background", "post"] as const) {
    if (layers[name] === undefined) continue;
    const layer = c.object(layers[name], `layers.${name}`);
    if (!layer) continue;
    c.known(layer, `layers.${name}`, ["shader", "shadertoy"]);
    c.shader(layer.shader, `layers.${name}.shader`);
    c.boolean(layer.shadertoy, `layers.${name}.shadertoy`);
  }
  if (layers.feedback !== undefined) {
    const feedback = c.object(layers.feedback, "layers.feedback");
    if (feedback) {
      c.known(feedback, "layers.feedback", ["shader", "wrap", "defaults"]);
      if (feedback.shader !== undefined) c.shader(feedback.shader, "layers.feedback.shader");
      c.boolean(feedback.wrap, "layers.feedback.wrap");
      if (feedback.defaults !== undefined) {
        const d = c.object(feedback.defaults, "layers.feedback.defaults");
        if (d) {
          const path = "layers.feedback.defaults";
          c.known(d, path, ["zoom", "rotation", "center", "translate", "stretch", "warp", "warp_speed", "warp_scale", "decay"]);
          c.number(d.zoom, `${path}.zoom`, 0.5, 2);
          c.number(d.rotation, `${path}.rotation`, -0.5, 0.5);
          c.tuple(d.center, `${path}.center`, 2, -1, 2);
          c.tuple(d.translate, `${path}.translate`, 2, -0.25, 0.25);
          c.tuple(d.stretch, `${path}.stretch`, 2, 0.5, 2);
          c.number(d.warp, `${path}.warp`, 0, 10);
          c.number(d.warp_speed, `${path}.warp_speed`, 0, 20);
          c.number(d.warp_scale, `${path}.warp_scale`, 0, 20);
          c.number(d.decay, `${path}.decay`, 0, 1);
        }
      }
    }
  }
  if (layers.scene !== undefined) {
    const scene = c.object(layers.scene, "layers.scene");
    if (!scene) return;
    c.known(scene, "layers.scene", ["camera", "ground", "elements"]);
    c.number(scene.ground, "layers.scene.ground", -100, 100);
    if (scene.camera !== undefined) {
      const camera = c.object(scene.camera, "layers.scene.camera");
      if (camera) {
        c.known(camera, "layers.scene.camera", ["pos", "zoom", "rotation", "shake"]);
        c.tuple(camera.pos, "layers.scene.camera.pos", 2, -100, 100);
        c.number(camera.zoom, "layers.scene.camera.zoom", 0.05, 20);
        c.number(camera.rotation, "layers.scene.camera.rotation", -100, 100);
        c.number(camera.shake, "layers.scene.camera.shake", 0, 1);
      }
    }
    const elements = scene.elements;
    if (!Array.isArray(elements)) {
      c.fail("layers.scene.elements", "must be a list");
      return;
    }
    if (elements.length > PRESET_LIMITS.maxElements) {
      c.fail("layers.scene.elements", `must have at most ${PRESET_LIMITS.maxElements} elements`);
    }
    const ids = new Set<string>();
    let cost = 0;
    elements.forEach((element, i) => (cost += checkElement(c, element, `layers.scene.elements[${i}]`, ids)));
    if (cost > LIMITS.maxShapes) c.fail("layers.scene.elements", `draw at most ${LIMITS.maxShapes} shapes in total (this draws ${cost})`);
    if (c.errors.length === 0) checkTotals(c, elements as SceneElement[]);
  }
}

export function validatePreset(value: Json, capabilities: readonly string[] = ENGINE_CAPABILITIES): ValidationResult {
  const c = new Checker();
  const root = c.object(value, "preset");
  if (!root) return { ok: false, errors: c.errors };
  c.known(root, "preset", ["format", "format_minor", "meta", "requires", "params", "code", "layers", "milkdrop"]);
  if (root.format !== FORMAT_MAJOR) {
    c.fail(
      "format",
      typeof root.format === "number" && root.format > FORMAT_MAJOR
        ? `format ${root.format} is newer than this Physualizer supports (${FORMAT_MAJOR})`
        : `must be ${FORMAT_MAJOR}`,
    );
    return { ok: false, errors: c.errors };
  }
  c.integer(root.format_minor, "format_minor", 0, 1_000);
  checkMeta(c, root.meta);
  if (root.requires !== undefined) {
    if (!Array.isArray(root.requires)) c.fail("requires", "must be a list");
    else {
      root.requires.forEach((item, i) => {
        if (typeof item !== "string") c.fail(`requires[${i}]`, "must be text");
        else if (!capabilities.includes(item)) c.fail(`requires[${i}]`, `needs '${item}', which this Physualizer does not support`);
      });
    }
  }
  if (root.milkdrop !== undefined) {
    checkMilkdropSection(root.milkdrop, (path, message) => c.fail(path, message));
    if (root.params !== undefined) c.fail("params", "cannot be used with a MilkDrop preset");
    if (root.code !== undefined) c.fail("code", "cannot be used with a MilkDrop preset");
    const layers = root.layers;
    if (layers !== undefined && (typeof layers !== "object" || layers === null || Array.isArray(layers) || Object.keys(layers).length > 0)) {
      c.fail("layers", "must be empty or left out in a MilkDrop preset");
    }
    if (c.errors.length > 0) return { ok: false, errors: c.errors };
    return { ok: true, preset: { ...root, layers: {} } as unknown as Preset };
  }
  checkParams(c, root.params);
  c.text(root.code, "code", false, PRESET_LIMITS.maxCodeLength);
  checkLayers(c, root.layers);
  if (c.errors.length > 0) return { ok: false, errors: c.errors };
  return { ok: true, preset: root as unknown as Preset };
}

export function parsePresetText(text: string, capabilities?: readonly string[]): ValidationResult {
  if (new TextEncoder().encode(text).length > PRESET_LIMITS.maxBytes) {
    return { ok: false, errors: [{ path: "preset", message: `is larger than ${PRESET_LIMITS.maxBytes / 1024} KiB` }] };
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    return { ok: false, errors: [{ path: "preset", message: `is not valid JSON: ${(error as Error).message}` }] };
  }
  return validatePreset(value, capabilities);
}

export function presetUsesShaders(preset: Preset): boolean {
  const { background, feedback, post } = preset.layers;
  return Boolean(background?.shader || feedback?.shader || post?.shader);
}
