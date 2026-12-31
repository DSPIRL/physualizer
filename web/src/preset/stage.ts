import { Compositor } from "../engine/compositor";
import { AreaFlashLimiter, clearSafe } from "../engine/areaFlash";
import { PresetGuard } from "../engine/recovery";
import { type FrameInput, Renderer, type RendererStats } from "../engine/renderer";
import { cappedPixelRatio, type RenderTarget, SAFE_MAX_PIXELS } from "../engine/targets";
import type { ParamValues } from "./bindings";
import {
  type BuildOptions,
  type FrameContext,
  type PresetEntry,
  PresetState,
  preparePreset,
  type RuntimeProblem,
  shaderProblems,
} from "./runtime";

export interface StageRenderer {
  readonly canvasSize: readonly [number, number];
  readonly stats: RendererStats;
  readonly problem?: RuntimeProblem | null;
  setScale(scale: number): void;
  resize(cssWidth: number, cssHeight: number, devicePixelRatio: number): void;
  render(input: FrameInput, destination: RenderTarget | null): void;
  setArtwork?(image: TexImageSource | null): void;
  setFlashLimited?(enabled: boolean): void;
  dispose(): void;
}

export type LegacyFactory = (gl: WebGL2RenderingContext, entry: PresetEntry, settings: { readonly lowPower: boolean }) => StageRenderer;

interface Slot {
  readonly state: PresetState;
  readonly renderer: StageRenderer;
  frames: number;
}

export interface StageOptions {
  readonly fallback: PresetEntry;
  readonly crossfadeSec?: number;
  readonly importedShaders: boolean;
  readonly trustShaders?: (entry: PresetEntry) => boolean;
  readonly capabilities?: readonly string[];
  readonly legacy?: LegacyFactory;
  readonly onProblem: (entry: PresetEntry, problems: readonly RuntimeProblem[]) => void;
  readonly onActive?: (entry: PresetEntry) => void;
  readonly lowPower?: boolean;
  readonly flashRiskReadout?: boolean;
}

const STABLE_FRAMES = 60;

export class Stage {
  private current: Slot | null = null;
  private incoming: Slot | null = null;
  private mix = 0;
  private compositor: Compositor;
  private lastWorking: PresetEntry;
  private readonly guard: PresetGuard;
  private size: [number, number, number] = [1, 1, 1];
  private scale = 1;
  private readonly crossfadeSec: number;
  private limiter: AreaFlashLimiter | null = null;
  private limitFlashes = false;
  private limiterFailed = false;
  private artwork: TexImageSource | null = null;
  private snapshot: RenderTarget | null = null;

  constructor(
    private gl: WebGL2RenderingContext,
    private readonly options: StageOptions,
  ) {
    this.compositor = new Compositor(gl);
    this.lastWorking = options.fallback;
    this.guard = new PresetGuard({ id: options.fallback.id, bundled: true });
    this.crossfadeSec = Math.max(0.1, Math.min(5, options.crossfadeSec ?? 1.5));
  }

  private get lowPower(): boolean {
    return this.options.lowPower ?? false;
  }

  get activeEntry(): PresetEntry | null {
    return (this.incoming ?? this.current)?.state.prepared.entry ?? null;
  }

  get flashRisk(): number | null {
    return this.limiter?.risk ?? null;
  }

  get flashLimited(): boolean {
    return this.limitFlashes;
  }

  setFlashLimit(enabled: boolean): void {
    if (enabled === this.limitFlashes) return;
    this.limitFlashes = enabled;
    this.current?.renderer.resize(...this.presented);
    this.incoming?.renderer.resize(...this.presented);
    this.current?.renderer.setFlashLimited?.(enabled);
    this.incoming?.renderer.setFlashLimited?.(enabled);
    if (!enabled) {
      this.limiter?.dispose();
      this.limiter = null;
      this.limiterFailed = false;
    }
  }

  get transitioning(): boolean {
    return this.incoming !== null;
  }

  get stats() {
    return this.current?.renderer.stats ?? null;
  }

  get shapesDropped(): number {
    return this.current?.state.shapes.dropped ?? 0;
  }

  activate(entry: PresetEntry, params?: ParamValues, crossfade = true): boolean {
    if (this.guard.isQuarantined({ id: entry.id, bundled: entry.bundled })) {
      this.options.onProblem(entry, [{ where: "quarantine", message: "this preset was set aside after the graphics context was lost" }]);
      return false;
    }
    const buildOptions: BuildOptions = {
      importedShaders: this.options.importedShaders || (this.options.trustShaders?.(entry) ?? false),
      ...(this.options.capabilities ? { capabilities: this.options.capabilities } : {}),
      ...(params ? { params } : {}),
    };
    const prepared = preparePreset(entry, buildOptions);
    if (!prepared.ok) {
      this.options.onProblem(entry, prepared.problems);
      return false;
    }
    const legacy = entry.preset.milkdrop ? this.options.legacy : undefined;
    if (entry.preset.milkdrop && !legacy) {
      this.options.onProblem(entry, [{ where: "milkdrop", message: "MilkDrop presets are turned off on this display" }]);
      return false;
    }
    let renderer: StageRenderer;
    try {
      renderer = legacy ? legacy(this.gl, entry, { lowPower: this.lowPower }) : new Renderer(this.gl, prepared.config, { lowPower: this.lowPower });
    } catch (error) {
      this.options.onProblem(entry, shaderProblems(error));
      return false;
    }
    if (renderer.problem) {
      this.options.onProblem(entry, [renderer.problem]);
      renderer.dispose();
      return false;
    }
    renderer.setFlashLimited?.(this.limitFlashes);
    renderer.setScale(this.scale);
    renderer.resize(...this.presented);
    if (this.artwork) renderer.setArtwork?.(this.artwork);
    const slot: Slot = { state: new PresetState(prepared), renderer, frames: 0 };
    if (!this.current || !crossfade) {
      this.dispose(this.current);
      this.dispose(this.incoming);
      this.incoming = null;
      this.current = slot;
    } else {
      this.dispose(this.incoming);
      this.incoming = slot;
      this.mix = 0;
      this.snapshot = null;
    }
    this.options.onActive?.(entry);
    return true;
  }

  setArtwork(image: TexImageSource | null): void {
    this.artwork = image;
    this.current?.renderer.setArtwork?.(image);
    this.incoming?.renderer.setArtwork?.(image);
  }

  get hasArtwork(): boolean {
    return this.artwork !== null;
  }

  setParams(values: ParamValues): void {
    (this.incoming ?? this.current)?.state.setParams(values);
  }

  private get presented(): [number, number, number] {
    const [cssWidth, cssHeight, devicePixelRatio] = this.size;
    if (!this.limitFlashes) return this.size;
    return [cssWidth, cssHeight, cappedPixelRatio(cssWidth, cssHeight, devicePixelRatio, SAFE_MAX_PIXELS)];
  }

  resize(cssWidth: number, cssHeight: number, devicePixelRatio: number): void {
    this.size = [cssWidth, cssHeight, devicePixelRatio];
    this.current?.renderer.resize(...this.presented);
    this.incoming?.renderer.resize(...this.presented);
  }

  setScale(scale: number): void {
    this.scale = scale;
    this.current?.renderer.setScale(scale);
    this.incoming?.renderer.setScale(scale);
  }

  render(context: FrameContext): void {
    const current = this.current;
    if (!current) return;
    const [width, height] = current.renderer.canvasSize;
    const output = this.limitFlashes ? this.limitedTarget(width, height) : null;
    if (this.limitFlashes && !output) {
      this.limiterFailed = true;
      this.presentLimited(context.dtSec);
      return;
    }
    if (!this.incoming) {
      if (this.draw(current, context, output) && output) this.presentLimited(context.dtSec);
      return;
    }
    const incoming = this.incoming;
    const [from, to] = this.compositor.layers(width, height);
    const frozen = this.lowPower && this.snapshot === from;
    const okFrom = frozen || this.draw(current, context, from);
    if (this.current !== current) return;
    if (this.lowPower && okFrom) this.snapshot = from;
    const okTo = this.draw(incoming, context, to);
    if (!okFrom || !okTo || this.incoming !== incoming) return;
    this.mix += context.dtSec / this.crossfadeSec;
    this.compositor.blend(this.mix, output);
    if (output) this.presentLimited(context.dtSec);
    if (this.mix >= 1) {
      this.dispose(current);
      this.current = incoming;
      this.incoming = null;
      this.snapshot = null;
      this.compositor.release();
    }
  }

  get flashDimmed(): boolean {
    return this.limitFlashes && (this.limiterFailed || this.limiter?.degraded === true);
  }

  private limitedTarget(width: number, height: number): RenderTarget | null {
    try {
      this.limiter ??= new AreaFlashLimiter(this.gl, { readout: this.options.flashRiskReadout ?? false });
      this.limiterFailed = false;
      return this.limiter.target(width, height);
    } catch {
      this.limiterFailed = true;
      return null;
    }
  }

  private presentLimited(dtSec: number): void {
    try {
      if (this.limiter) this.limiter.present(dtSec);
      else clearSafe(this.gl);
    } catch {
      this.limiterFailed = true;
      try {
        clearSafe(this.gl);
      } catch {
        return;
      }
    }
  }

  contextLost(): void {
    this.snapshot = null;
    this.dispose(this.current);
    this.dispose(this.incoming);
    this.current = null;
    this.incoming = null;
    this.limiter = null;
    this.limiterFailed = false;
  }

  contextRestored(gl: WebGL2RenderingContext): void {
    this.gl = gl;
    this.compositor = new Compositor(gl);
    const active = this.lastActive;
    const next = active ? this.guard.afterContextLoss({ id: active.id, bundled: active.bundled }) : null;
    const entry = active && next && next.id === active.id ? active : this.options.fallback;
    if (!this.activate(entry, undefined, false)) this.activate(this.options.fallback, undefined, false);
  }

  private lastActive: PresetEntry | null = null;

  private draw(slot: Slot, context: FrameContext, destination: RenderTarget | null): boolean {
    const outcome = slot.state.frame(context);
    const entry = slot.state.prepared.entry;
    this.lastActive = (this.incoming ?? this.current)?.state.prepared.entry ?? entry;
    if (!outcome.ok) {
      this.options.onProblem(entry, [outcome.problem]);
      this.fail(slot);
      return false;
    }
    slot.renderer.render(outcome.input, destination);
    const problem = slot.renderer.problem;
    if (problem) {
      this.options.onProblem(entry, [problem]);
      this.fail(slot);
      return false;
    }
    slot.frames++;
    if (slot.frames === STABLE_FRAMES && slot === this.current && !this.incoming) this.lastWorking = entry;
    return true;
  }

  private fail(slot: Slot): void {
    this.snapshot = null;
    const failedId = slot.state.id;
    if (slot === this.incoming) {
      this.dispose(slot);
      this.incoming = null;
      this.compositor.release();
      if (this.current) this.options.onActive?.(this.current.state.prepared.entry);
      return;
    }
    const fallback = this.lastWorking.id === failedId ? this.options.fallback : this.lastWorking;
    if (fallback.id === failedId) {
      this.dispose(slot);
      this.dispose(this.incoming);
      this.current = null;
      this.incoming = null;
      this.compositor.release();
      return;
    }
    this.dispose(this.incoming);
    this.incoming = null;
    if (!this.activate(fallback, undefined, false) && fallback !== this.options.fallback) {
      this.activate(this.options.fallback, undefined, false);
    }
  }

  private dispose(slot: Slot | null): void {
    if (!slot) return;
    try {
      slot.renderer.dispose();
    } catch {
      return;
    }
  }
}
