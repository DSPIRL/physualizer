import { compile, type Program, type RuntimeDiagnostic, type Schema, SchemaError, type Value } from "../expr";
import { ShaderError } from "../engine/gl";
import type { FrameInput, LayerConfig } from "../engine/renderer";
import { LIMITS, LOW_POWER } from "../engine/limits";
import { ShapeBatch } from "../engine/shapes";
import type { BeatSource } from "../engine/beat";
import {
  buildSchema,
  cameraFrom,
  feedbackFrom,
  type FrameInputs,
  type ParamValues,
  paramNumbers,
  readOutputs,
  shaderQ,
  writeInputs,
} from "./bindings";
import { ENGINE_CAPABILITIES, type Preset, presetCapabilities, presetUsesShaders } from "./format";
import { drawScene } from "./scene";
import { NO_TRACK, SceneSim, type TrackText } from "./simulation";
import { paramUniformSource } from "./shadertoy";

export interface PresetEntry {
  readonly id: string;
  readonly bundled: boolean;
  readonly preset: Preset;
}

export interface RuntimeProblem {
  readonly where: string;
  readonly message: string;
}

export interface BuildOptions {
  readonly importedShaders: boolean;
  readonly params?: ParamValues;
  readonly seed?: number;
  readonly capabilities?: readonly string[];
  readonly budget?: { readonly init?: number; readonly frame?: number; readonly each?: number };
}

export function layerConfig(entry: PresetEntry): LayerConfig {
  const { preset } = entry;
  const header = paramUniformSource(
    Object.entries(preset.params ?? {}).map(([id, decl]) => ({ id, colour: decl.type === "colour" })),
  );
  const { background, feedback, scene, post } = preset.layers;
  return {
    id: entry.id,
    bundled: entry.bundled,
    header,
    ...(background ? { background: background.shader, backgroundShadertoy: background.shadertoy ?? false } : {}),
    ...(feedback ? { feedback: feedback.shader ? { shader: feedback.shader } : {} } : {}),
    scene: Boolean(scene && scene.elements.length > 0),
    ...(post ? { post: post.shader, postShadertoy: post.shadertoy ?? false } : {}),
  };
}

export type PreparedPreset =
  | {
      readonly ok: true;
      readonly entry: PresetEntry;
      readonly config: LayerConfig;
      readonly schema: Schema;
      readonly program: Program | null;
      readonly params: Map<string, Value>;
    }
  | { readonly ok: false; readonly problems: readonly RuntimeProblem[] };

export function preparePreset(entry: PresetEntry, options: BuildOptions): PreparedPreset {
  const { preset } = entry;
  if (!entry.bundled && presetUsesShaders(preset) && !options.importedShaders) {
    return {
      ok: false,
      problems: [{ where: "layers", message: "this preset has its own shaders, and imported shaders are turned off" }],
    };
  }
  const enabled = options.capabilities ?? ENGINE_CAPABILITIES;
  const missing = presetCapabilities(preset).filter((c) => !enabled.includes(c));
  if (missing.length > 0) {
    return {
      ok: false,
      problems: missing.map((c) => ({ where: c === "milkdrop" ? "milkdrop" : "layers.scene", message: `this preset needs ${c}, which is turned off on this display` })),
    };
  }
  let schema: Schema;
  try {
    schema = buildSchema(preset);
  } catch (error) {
    if (error instanceof SchemaError) return { ok: false, problems: [{ where: "layers", message: error.message }] };
    throw error;
  }
  let program: Program | null = null;
  if (preset.code && preset.code.trim()) {
    let result: ReturnType<typeof compile>;
    try {
      result = compile(preset.code, schema, {
        ...(options.seed === undefined ? {} : { seed: options.seed }),
        ...(options.budget ? { budget: options.budget } : {}),
        limits: { maxNodes: LIMITS.maxExpressionNodes, maxDepth: LIMITS.maxExpressionDepth },
      });
    } catch (error) {
      if (error instanceof SchemaError) return { ok: false, problems: [{ where: "code", message: error.message }] };
      throw error;
    }
    if (!result.ok) {
      return {
        ok: false,
        problems: result.errors.map((e) => ({ where: `code ${e.line}:${e.column}`, message: e.message })),
      };
    }
    program = result.program;
  }
  return { ok: true, entry, config: layerConfig(entry), schema, program, params: paramNumbers(preset, options.params) };
}

export function shaderProblems(error: unknown): RuntimeProblem[] {
  if (error instanceof ShaderError) {
    return error.diagnostics.map((d) => ({ where: `shader ${d.stage}${d.line ? `:${d.line}` : ""}`, message: d.message }));
  }
  return [{ where: "shader", message: error instanceof Error ? error.message : String(error) }];
}

export interface FrameContext extends FrameInputs {
  readonly waveform: Float32Array;
  readonly spectrum: Float32Array;
  readonly beatSourceName: BeatSource;
  readonly allowShake: boolean;
  readonly track?: TrackText;
}

export type FrameOutcome =
  | { readonly ok: true; readonly input: FrameInput }
  | { readonly ok: false; readonly problem: RuntimeProblem };

export class PresetState {
  readonly shapes = new ShapeBatch();
  readonly sim: SceneSim;
  private readonly wrap: boolean;

  constructor(
    readonly prepared: Extract<PreparedPreset, { ok: true }>,
    options: { readonly lowPower?: boolean } = {},
  ) {
    this.wrap = prepared.entry.preset.layers.feedback?.wrap ?? false;
    const scene = prepared.entry.preset.layers.scene;
    const timing = options.lowPower ? { stepSec: LOW_POWER.simStepSec, maxSteps: LOW_POWER.simMaxSteps } : {};
    this.sim = new SceneSim(scene?.elements ?? [], prepared.program, 1, scene?.ground ?? null, timing);
  }

  get id(): string {
    return this.prepared.entry.id;
  }

  get name(): string {
    return this.prepared.entry.preset.meta.name;
  }

  setParams(values: ParamValues): void {
    const next = paramNumbers(this.prepared.entry.preset, values);
    this.prepared.params.clear();
    for (const [key, value] of next) this.prepared.params.set(key, value);
  }

  frame(context: FrameContext): FrameOutcome {
    const { program, schema, params, entry } = this.prepared;
    if (program) {
      writeInputs(program, context, params);
      this.sim.writeInputs(program);
      const result = program.runFrame();
      if (!result.ok) return { ok: false, problem: { where: `code (${result.pass})`, message: budgetMessage(result.reason) } };
      for (const element of entry.preset.layers.scene?.elements ?? []) {
        if (element.type !== "shapes" || !program.passes.each.includes(element.id)) continue;
        const each = program.runEach(element.id, element.count);
        if (!each.ok) return { ok: false, problem: { where: `code (each ${element.id})`, message: budgetMessage(each.reason) } };
      }
    }
    const outputs = readOutputs(program, schema);
    if (!this.sim.empty) {
      const failed = this.sim.step(context.dtSec, outputs);
      if (failed) return { ok: false, problem: { where: `code (each ${failed.pass})`, message: budgetMessage(failed.reason) } };
    }
    drawScene(this.shapes, entry.preset.layers.scene?.elements ?? [], outputs, program, context.waveform, context.spectrum, this.sim);
    const labels = this.sim.updateLabels(outputs, context.track ?? NO_TRACK);
    return {
      ok: true,
      input: {
        timeSec: context.timeSec,
        dtSec: context.dtSec,
        frame: context.frame,
        features: context.features,
        waveform: context.waveform,
        spectrum: context.spectrum,
        beatPulse: context.beatPulse,
        downbeat: context.downbeat,
        beatSource: context.beatSourceName,
        feedback: feedbackFrom(outputs, this.wrap),
        camera: cameraFrom(outputs),
        allowShake: context.allowShake,
        shapes: this.shapes,
        q: shaderQ(outputs),
        params,
        labels,
      },
    };
  }

  diagnostics(nowMs: number): RuntimeDiagnostic[] {
    return this.prepared.program?.drainDiagnostics(nowMs) ?? [];
  }
}

function budgetMessage(reason: "budget" | "disabled"): string {
  return reason === "budget" ? "the expressions took too much work this frame" : "the expressions were turned off";
}
