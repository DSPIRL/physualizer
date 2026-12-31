import { type AudioFeatures, BAND_COUNT, SCALAR_FEATURES } from "../analysis/features";
import type { InputDecl, InputHandle, OutputDecl, Program, Schema, Value } from "../expr";
import type { CameraState } from "../engine/camera";
import { DEFAULT_FEEDBACK_PARAMS, type FeedbackParams } from "../engine/feedback";
import { LIMITS } from "../engine/limits";
import { particleElement } from "../particles/expr";
import { MAX_AIR } from "../sim";
import { chainBodyPoints, type ParamDecl, PRESET_LIMITS, type Preset, type Rgb, type SceneElement } from "./format";

export const STREAM_STATES = Object.freeze({ playing: 0, silence: 1, paused: 2, ended: 3, no_audio: 4, waiting: 5 });
export type StreamState = keyof typeof STREAM_STATES;

export const Q_COUNT = 8;

export interface PaletteColours {
  readonly primary: Rgb;
  readonly secondary: Rgb;
  readonly background: Rgb;
  readonly foreground: Rgb;
}

export const DEFAULT_PALETTE: PaletteColours = Object.freeze({
  primary: [0.35, 0.55, 1] as Rgb,
  secondary: [1, 0.45, 0.75] as Rgb,
  background: [0.02, 0.02, 0.05] as Rgb,
  foreground: [0.95, 0.95, 1] as Rgb,
});

export interface FrameInputs {
  readonly timeSec: number;
  readonly dtSec: number;
  readonly frame: number;
  readonly aspect: number;
  readonly features: AudioFeatures;
  readonly beatPulse: number;
  readonly downbeat: number;
  readonly beatSource: number;
  readonly beatCount: number;
  readonly tempoBpm: number;
  readonly streamState: StreamState;
  readonly palette: PaletteColours;
  readonly trackDuration: number;
  readonly trackPosition: number;
  readonly artworkReady?: number;
}

export type ParamValues = Readonly<Record<string, number | Rgb | boolean | string>>;

const colour = (value: Rgb | undefined, fallback: Rgb): number[] => [...(value ?? fallback)];

function paramInput(decl: ParamDecl): InputDecl {
  switch (decl.type) {
    case "number":
      return { type: "float", default: decl.default };
    case "colour":
      return { type: "colour", default: [...decl.default] };
    case "boolean":
      return { type: "float", default: decl.default ? 1 : 0 };
    case "choice":
      return { type: "float", default: Math.max(0, decl.options.indexOf(decl.default)) };
  }
}

export function paramNumbers(preset: Preset, values: ParamValues = {}): Map<string, Value> {
  const out = new Map<string, Value>();
  for (const [id, decl] of Object.entries(preset.params ?? {})) {
    const given = values[id];
    switch (decl.type) {
      case "number": {
        const n = typeof given === "number" && Number.isFinite(given) ? given : decl.default;
        out.set(id, Math.min(decl.max, Math.max(decl.min, n)));
        break;
      }
      case "colour": {
        const ok = Array.isArray(given) && given.length === 3 && given.every((x) => Number.isFinite(x));
        out.set(id, (ok ? (given as Rgb) : decl.default).map((x) => Math.min(1, Math.max(0, x))));
        break;
      }
      case "boolean":
        out.set(id, (typeof given === "boolean" ? given : decl.default) ? 1 : 0);
        break;
      case "choice": {
        const index = decl.options.indexOf(typeof given === "string" ? given : decl.default);
        out.set(id, Math.max(0, index));
        break;
      }
    }
  }
  return out;
}

function elementOutputs(element: SceneElement): Record<string, OutputDecl> {
  const id = element.id;
  const style = {
    [`${id}.color`]: { type: "colour", default: colour(element.color, [1, 1, 1]), min: 0, max: 1 },
    [`${id}.alpha`]: { type: "float", default: element.alpha ?? 1, min: 0, max: 1 },
    [`${id}.glow`]: { type: "float", default: element.glow ?? 0, min: 0, max: 2 },
  } satisfies Record<string, OutputDecl>;
  switch (element.type) {
    case "wave":
      return {
        ...style,
        [`${id}.pos`]: { type: "vec2", default: [element.x ?? 0, element.y ?? 0], min: -100, max: 100 },
        [`${id}.span`]: { type: "vec2", default: [element.x0 ?? -1, element.x1 ?? 1], min: -100, max: 100 },
        [`${id}.ring_radius`]: { type: "float", default: element.ring_radius ?? 0.4, min: 0, max: 100 },
        [`${id}.amplitude`]: { type: "float", default: element.amplitude ?? 0.2, min: -100, max: 100 },
        [`${id}.thickness`]: { type: "float", default: element.thickness ?? 0.004, min: 0, max: 1 },
        [`${id}.rotation`]: { type: "float", default: element.rotation ?? 0, min: -1e4, max: 1e4 },
      };
    case "spectrum":
      return {
        ...style,
        [`${id}.span`]: { type: "vec2", default: [element.x0 ?? -1, element.x1 ?? 1], min: -100, max: 100 },
        [`${id}.y`]: { type: "float", default: element.y ?? -0.95, min: -100, max: 100 },
        [`${id}.height`]: { type: "float", default: element.height ?? 0.3, min: 0, max: 100 },
      };
    case "shapes":
      return { [`${id}.active`]: { type: "float", default: element.count, min: 0, max: element.count } };
    case "chain":
      return {
        [`${id}.glow`]: { type: "float", default: element.glow ?? 0, min: 0, max: 2 },
        [`${id}.anchor`]: { type: "vec2", default: [0, 0], min: -100, max: 100 },
        [`${id}.wind`]: { type: "vec2", default: [0, 0], min: -LIMITS.maxSimForce, max: LIMITS.maxSimForce },
        [`${id}.gravity_scale`]: { type: "float", default: element.gravity_scale ?? 1, min: 0, max: 10 },
        [`${id}.damping`]: { type: "float", default: element.damping ?? 1, min: 0, max: 20 },
      };
    case "particles":
      return {
        [`${id}.origin`]: { type: "vec2", default: [0, 0], min: -100, max: 100 },
        [`${id}.rate`]: { type: "float", default: 1, min: 0, max: 8 },
        [`${id}.burst`]: { type: "float", default: 0, min: 0, max: LIMITS.maxParticles },
      };
    case "text":
      return {
        ...style,
        [`${id}.pos`]: { type: "vec2", default: [element.x ?? 0, element.y ?? 0], min: -100, max: 100 },
        [`${id}.size`]: { type: "float", default: element.size ?? 0.08, min: 0.005, max: 2 },
        [`${id}.rotation`]: { type: "float", default: element.rotation ?? 0, min: -1e4, max: 1e4 },
      };
  }
}

function elementDecl(element: SceneElement): Schema["elements"] {
  const id = element.id;
  if (element.type === "particles") {
    return { [id]: particleElement(id, element.capacity ?? PRESET_LIMITS.defaultParticleCapacity) };
  }
  if (element.type === "chain") {
    const radius = typeof element.radius === "number" ? element.radius : (element.radius?.[0] ?? 0.02);
    return {
      [id]: {
        maxCount: chainBodyPoints(element) * (element.count ?? 1),
        inputs: {
          [`${id}.t`]: "float",
          [`${id}.body`]: "float",
          [`${id}.branch`]: "float",
          [`${id}.pos`]: "vec2",
          [`${id}.vel`]: "vec2",
          [`${id}.bend`]: "float",
          ...(element.pressure ? { [`${id}.flow`]: "float" as const } : {}),
        },
        outputs: {
          [`${id}.force`]: { type: "vec2", default: [0, 0], min: -LIMITS.maxSimForce, max: LIMITS.maxSimForce },
          [`${id}.radius`]: { type: "float", default: radius, min: 0, max: 10 },
          [`${id}.color`]: { type: "colour", default: colour(element.color, [1, 1, 1]), min: 0, max: 1 },
          [`${id}.alpha`]: { type: "float", default: element.alpha ?? 1, min: 0, max: 1 },
          [`${id}.stiffness`]: { type: "float", default: element.stiffness ?? 1, min: 0, max: 1 },
          [`${id}.bend_stiffness`]: { type: "float", default: element.bend ?? 0, min: 0, max: 1 },
          ...(element.pressure ? { [`${id}.air`]: { type: "float" as const, default: 1, min: 0, max: MAX_AIR } } : {}),
        },
      },
    };
  }
  if (element.type !== "shapes") return {};
  const size = element.size ?? [0.05, 0.05];
  return {
    [id]: {
      maxCount: Math.min(element.count, LIMITS.maxShapes),
      outputs: {
        [`${id}.pos`]: { type: "vec2", default: [0, 0], min: -100, max: 100 },
        [`${id}.end`]: { type: "vec2", default: [0, 0], min: -100, max: 100 },
        [`${id}.radius`]: { type: "float", default: element.radius ?? 0.05, min: 0, max: 100 },
        [`${id}.size`]: { type: "vec2", default: [...size], min: 0, max: 100 },
        [`${id}.angle`]: { type: "float", default: 0, min: -1e4, max: 1e4 },
        [`${id}.color`]: { type: "colour", default: colour(element.color, [1, 1, 1]), min: 0, max: 1 },
        [`${id}.alpha`]: { type: "float", default: element.alpha ?? 1, min: 0, max: 1 },
        [`${id}.glow`]: { type: "float", default: element.glow ?? 0, min: 0, max: 2 },
        [`${id}.stroke`]: { type: "float", default: element.stroke ?? 0, min: 0, max: 1 },
      },
    },
  };
}

export function buildSchema(preset: Preset): Schema {
  const inputs: Record<string, InputDecl | "float" | "colour"> = {
    "time.t": "float",
    "time.dt": "float",
    "time.frame": "float",
    "screen.aspect": { type: "float", default: 1 },
    "beat.pulse": "float",
    "beat.downbeat": "float",
    "beat.source": "float",
    "beat.count": "float",
    "beat.tempo": "float",
    "stream.state": "float",
    "track.duration": "float",
    "track.position": "float",
    "artwork.ready": "float",
    "palette.primary": { type: "colour", default: [...DEFAULT_PALETTE.primary] },
    "palette.secondary": { type: "colour", default: [...DEFAULT_PALETTE.secondary] },
    "palette.background": { type: "colour", default: [...DEFAULT_PALETTE.background] },
    "palette.foreground": { type: "colour", default: [...DEFAULT_PALETTE.foreground] },
    "audio.bands": { type: "float", length: BAND_COUNT },
    "audio.bands_fast": { type: "float", length: BAND_COUNT },
    "audio.bands_slow": { type: "float", length: BAND_COUNT },
  };
  for (const name of SCALAR_FEATURES) {
    inputs[`audio.${name}`] = "float";
    inputs[`audio.${name}_fast`] = "float";
    inputs[`audio.${name}_slow`] = "float";
  }
  for (const [id, decl] of Object.entries(preset.params ?? {})) inputs[`params.${id}`] = paramInput(decl);

  const camera = preset.layers.scene?.camera ?? {};
  const fb = preset.layers.feedback?.defaults ?? {};
  const d = DEFAULT_FEEDBACK_PARAMS;
  const outputs: Record<string, OutputDecl> = {
    "camera.pos": { type: "vec2", default: [...(camera.pos ?? [0, 0])], min: -100, max: 100 },
    "camera.zoom": { type: "float", default: camera.zoom ?? 1, min: 0.05, max: 20 },
    "camera.rotation": { type: "float", default: camera.rotation ?? 0, min: -1e4, max: 1e4 },
    "camera.shake": { type: "float", default: camera.shake ?? 0, min: 0, max: 1 },
    "feedback.zoom": { type: "float", default: fb.zoom ?? d.zoom, min: 0.5, max: 2 },
    "feedback.rotation": { type: "float", default: fb.rotation ?? d.rotation, min: -0.5, max: 0.5 },
    "feedback.center": { type: "vec2", default: [...(fb.center ?? [d.centerX, d.centerY])], min: -1, max: 2 },
    "feedback.translate": { type: "vec2", default: [...(fb.translate ?? [0, 0])], min: -0.25, max: 0.25 },
    "feedback.stretch": { type: "vec2", default: [...(fb.stretch ?? [1, 1])], min: 0.5, max: 2 },
    "feedback.warp": { type: "float", default: fb.warp ?? d.warp, min: 0, max: 10 },
    "feedback.warp_speed": { type: "float", default: fb.warp_speed ?? d.warpSpeed, min: 0, max: 20 },
    "feedback.warp_scale": { type: "float", default: fb.warp_scale ?? d.warpScale, min: 0, max: 20 },
    "feedback.decay": { type: "float", default: fb.decay ?? d.decay, min: 0, max: 1 },
  };
  for (let i = 1; i <= Q_COUNT; i++) outputs[`shader.q${i}`] = { type: "float", default: 0, min: -1e6, max: 1e6 };
  let elements: NonNullable<Schema["elements"]> = {};
  for (const element of preset.layers.scene?.elements ?? []) {
    if (element.type === "chain") {
      inputs[`${element.id}.tip`] = { type: "float", length: 3 * (element.count ?? 1) };
      const branches = element.branches?.length ?? 0;
      if (branches > 0) inputs[`${element.id}.hands`] = { type: "float", length: 3 * (element.count ?? 1) * branches };
    }
    Object.assign(outputs, elementOutputs(element));
    elements = { ...elements, ...elementDecl(element) };
  }
  return { inputs, outputs, elements };
}

type FrameValue = (frame: FrameInputs) => Value | ArrayLike<number>;

const FRAME_INPUTS: readonly (readonly [string, FrameValue])[] = [
  ["time.t", (f) => f.timeSec],
  ["time.dt", (f) => f.dtSec],
  ["time.frame", (f) => f.frame],
  ["screen.aspect", (f) => f.aspect],
  ["beat.pulse", (f) => f.beatPulse],
  ["beat.downbeat", (f) => f.downbeat],
  ["beat.source", (f) => f.beatSource],
  ["beat.count", (f) => f.beatCount],
  ["beat.tempo", (f) => f.tempoBpm],
  ["stream.state", (f) => STREAM_STATES[f.streamState]],
  ["track.duration", (f) => f.trackDuration],
  ["track.position", (f) => f.trackPosition],
  ["artwork.ready", (f) => f.artworkReady ?? 0],
  ["palette.primary", (f) => f.palette.primary],
  ["palette.secondary", (f) => f.palette.secondary],
  ["palette.background", (f) => f.palette.background],
  ["palette.foreground", (f) => f.palette.foreground],
  ...SCALAR_FEATURES.flatMap((name): (readonly [string, FrameValue])[] => [
    [`audio.${name}`, (f) => f.features.levels[name].value],
    [`audio.${name}_fast`, (f) => f.features.levels[name].fast],
    [`audio.${name}_slow`, (f) => f.features.levels[name].slow],
  ]),
  ["audio.bands", (f) => f.features.bands.value],
  ["audio.bands_fast", (f) => f.features.bands.fast],
  ["audio.bands_slow", (f) => f.features.bands.slow],
];

interface BoundInputs {
  readonly frame: readonly { readonly input: InputHandle; readonly read: FrameValue }[];
  readonly params: Map<string, InputHandle | null>;
}

const boundInputs = new WeakMap<Program, BoundInputs>();

function bindInputs(program: Program): BoundInputs {
  let bound = boundInputs.get(program);
  if (bound === undefined) {
    const frame: { input: InputHandle; read: FrameValue }[] = [];
    for (const [name, read] of FRAME_INPUTS) {
      const input = program.inputHandle(name);
      if (input) frame.push({ input, read });
    }
    bound = { frame, params: new Map() };
    boundInputs.set(program, bound);
  }
  return bound;
}

export function writeInputs(program: Program, frame: FrameInputs, params: ReadonlyMap<string, Value>): void {
  const bound = bindInputs(program);
  for (const { input, read } of bound.frame) program.setInputAt(input, read(frame));
  for (const [id, value] of params) {
    let input = bound.params.get(id);
    if (input === undefined) {
      input = program.inputHandle(`params.${id}`);
      bound.params.set(id, input);
    }
    if (input) program.setInputAt(input, value);
  }
}

export interface Outputs {
  float(name: string, fallback: number): number;
  vec2(name: string, fallback: readonly [number, number]): [number, number];
  colour(name: string, fallback: Rgb): Rgb;
}

const outputReaders = new WeakMap<object, { readonly schema: Schema; readonly outputs: Outputs }>();

export function readOutputs(program: Program | null, schema: Schema): Outputs {
  const key = program ?? schema;
  const cached = outputReaders.get(key);
  if (cached && cached.schema === schema) return cached.outputs;
  const outputs = createOutputs(program, schema);
  outputReaders.set(key, { schema, outputs });
  return outputs;
}

function createOutputs(program: Program | null, schema: Schema): Outputs {
  const declared = schema.outputs ?? {};
  const value = (name: string): Value | undefined => {
    const live = program?.output(name);
    if (live !== undefined) return live;
    const decl = declared[name];
    return typeof decl === "object" ? decl.default : undefined;
  };
  return {
    float: (name, fallback) => {
      const v = value(name);
      return typeof v === "number" && Number.isFinite(v) ? v : fallback;
    },
    vec2: (name, fallback) => {
      const v = value(name);
      return Array.isArray(v) && v.length >= 2 ? [v[0] ?? fallback[0], v[1] ?? fallback[1]] : [...fallback];
    },
    colour: (name, fallback) => {
      const v = value(name);
      return Array.isArray(v) && v.length >= 3 ? [v[0] ?? 0, v[1] ?? 0, v[2] ?? 0] : fallback;
    },
  };
}

export function cameraFrom(outputs: Outputs): CameraState {
  const [x, y] = outputs.vec2("camera.pos", [0, 0]);
  return {
    x,
    y,
    zoom: outputs.float("camera.zoom", 1),
    rotation: outputs.float("camera.rotation", 0),
    shake: outputs.float("camera.shake", 0),
  };
}

export function feedbackFrom(outputs: Outputs, wrap: boolean): FeedbackParams {
  const d = DEFAULT_FEEDBACK_PARAMS;
  const [centerX, centerY] = outputs.vec2("feedback.center", [d.centerX, d.centerY]);
  const [translateX, translateY] = outputs.vec2("feedback.translate", [0, 0]);
  const [stretchX, stretchY] = outputs.vec2("feedback.stretch", [1, 1]);
  return {
    zoom: outputs.float("feedback.zoom", d.zoom),
    rotation: outputs.float("feedback.rotation", d.rotation),
    centerX,
    centerY,
    translateX,
    translateY,
    stretchX,
    stretchY,
    warp: outputs.float("feedback.warp", d.warp),
    warpSpeed: outputs.float("feedback.warp_speed", d.warpSpeed),
    warpScale: outputs.float("feedback.warp_scale", d.warpScale),
    decay: outputs.float("feedback.decay", d.decay),
    wrap,
  };
}

export function shaderQ(outputs: Outputs): Float32Array {
  const q = new Float32Array(Q_COUNT);
  for (let i = 0; i < Q_COUNT; i++) q[i] = outputs.float(`shader.q${i + 1}`, 0);
  return q;
}

const qualifiedNames = new WeakMap<{ readonly id: string }, Map<string, string>>();

export function qualified(element: { readonly id: string }, name: string): string {
  let names = qualifiedNames.get(element);
  if (names === undefined) {
    names = new Map();
    qualifiedNames.set(element, names);
  }
  let full = names.get(name);
  if (full === undefined) {
    full = `${element.id}.${name}`;
    names.set(name, full);
  }
  return full;
}
