import type { FeatureFrame, Rgb, WaveformFrame } from "./protocol";

export const APP_VISUALIZER_TYPES: readonly string[] = ["waveform", "beat", "color"];
export const APP_GAP_US = 100_000;
export const APP_LEAD_US = 100_000;
export const APP_LEVEL_SCALE = 65_535;

export interface AppWatchOptions {
  readonly types: string[];
  readonly player?: string;
}

export interface AppBridge {
  watchVisualizer(options: AppWatchOptions, onFrame: (frame: unknown) => void): () => void;
}

export function appBridge(scope: object = globalThis): AppBridge | null {
  const bridge: unknown = (scope as { musicAssistant?: unknown }).musicAssistant;
  if (typeof bridge !== "object" || bridge === null) return null;
  return typeof (bridge as { watchVisualizer?: unknown }).watchVisualizer === "function" ? (bridge as AppBridge) : null;
}

export interface AppBeat {
  readonly timestampUs: number;
  readonly downbeat: boolean;
}

export interface AppAudioHandlers {
  onWaveform(frame: WaveformFrame): void;
  onFeature?(frame: FeatureFrame): void;
  onBeat?(beat: AppBeat): void;
  onColors?(colors: Readonly<Record<string, Rgb | null>>): void;
  onStopped?(): void;
  onFrame?(frame: { readonly type: string }): void;
}

export interface AppAudioOptions {
  readonly types?: readonly string[];
  readonly nowUs?: () => number;
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

function colors(value: unknown): Record<string, Rgb | null> | null {
  if (!isRecord(value)) return null;
  const out: Record<string, Rgb | null> = {};
  for (const [name, rgb] of Object.entries(value)) {
    out[name] = Array.isArray(rgb) && rgb.length === 3 && rgb.every((c) => typeof c === "number" && Number.isFinite(c)) ? (rgb as unknown as Rgb) : null;
  }
  return out;
}

export class AppAudio {
  private stopWatch: (() => void) | null = null;
  private cursorUs: number | null = null;
  private frameUs = 0;
  private spectrumUs = -Infinity;
  private generation = 0;
  private sampleRate = 0;
  private readonly types: readonly string[];
  private readonly nowUs: () => number;

  constructor(
    private readonly bridge: AppBridge,
    private readonly handlers: AppAudioHandlers,
    options: AppAudioOptions = {},
  ) {
    this.types = options.types ?? APP_VISUALIZER_TYPES;
    this.nowUs = options.nowUs ?? (() => Math.round(performance.now() * 1000));
  }

  get watching(): boolean {
    return this.stopWatch !== null;
  }

  watch(player: string | null): void {
    this.stopWatch = null;
    this.cursorUs = null;
    const options: AppWatchOptions = player ? { types: [...this.types], player } : { types: [...this.types] };
    let stop: (() => void) | null = null;
    stop = this.bridge.watchVisualizer(options, (frame) => {
      if (this.stopWatch === stop) this.receive(frame);
    });
    this.stopWatch = stop;
  }

  stop(): void {
    const stop = this.stopWatch;
    this.stopWatch = null;
    this.cursorUs = null;
    stop?.();
  }

  private receive(frame: unknown): void {
    if (!isRecord(frame) || typeof frame["type"] !== "string") return;
    switch (frame["type"]) {
      case "waveform":
        this.waveform(frame["samples"], frame["sampleRate"]);
        return;
      case "spectrum":
        this.spectrum(frame["levels"]);
        return;
      case "beat":
        this.handlers.onBeat?.({ timestampUs: this.nowUs(), downbeat: frame["downbeat"] === true });
        return;
      case "color": {
        const palette = colors(frame["colors"]);
        if (palette) this.handlers.onColors?.(palette);
        return;
      }
      case "stopped":
        this.cursorUs = null;
        this.handlers.onStopped?.();
        return;
      default:
        this.handlers.onFrame?.(frame as { readonly type: string });
    }
  }

  private waveform(samples: unknown, sampleRate: unknown): void {
    if (!(samples instanceof Uint8Array) || !samples.length || typeof sampleRate !== "number" || !Number.isFinite(sampleRate) || sampleRate <= 0) return;
    if (sampleRate !== this.sampleRate) {
      this.sampleRate = sampleRate;
      this.cursorUs = null;
    }
    const now = this.nowUs();
    this.frameUs = (samples.length * 1_000_000) / sampleRate;
    const next = this.cursorUs === null ? null : this.cursorUs + this.frameUs;
    const anchored = next === null || next < now - APP_GAP_US;
    if (anchored) {
      this.generation++;
      this.spectrumUs = -Infinity;
    }
    const endUs = anchored ? now : Math.min(next, now + APP_LEAD_US);
    this.cursorUs = endUs;
    this.handlers.onWaveform({
      kind: "waveform",
      generation: this.generation,
      sampleFormat: "u8",
      channels: 1,
      frames: samples.length,
      sampleRate,
      endUs: Math.round(endUs),
      samples,
    });
  }

  private spectrum(levels: unknown): void {
    if (!(levels instanceof Float32Array) || !levels.length || this.cursorUs === null || this.cursorUs < this.nowUs() - APP_GAP_US) return;
    const values = Uint16Array.from(levels, (level) => Math.round(Math.min(1, Math.max(0, Number.isFinite(level) ? level : 0)) * APP_LEVEL_SCALE));
    this.spectrumUs = Math.max(this.cursorUs + this.frameUs / 2, this.spectrumUs + 1);
    this.handlers.onFeature?.({ kind: "spectrum", generation: this.generation, timestampUs: Math.round(this.spectrumUs), values });
  }
}
