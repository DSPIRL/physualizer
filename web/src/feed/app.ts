import { MAX_SPEED, MIN_SPEED, SPEED_MARGIN } from "../analysis/resample";
import type { FeatureFrame, Rgb, WaveformFrame } from "./protocol";

export const APP_VISUALIZER_TYPES: readonly string[] = ["waveform", "beat", "color"];
export const APP_DRIFT_US = 500_000;
export const APP_BATCH_US = 4_000;
export const APP_FRESH_US = 1_000_000;
export const APP_SMOOTHING = 0.25;
export const APP_CORRECTION = 0.1;
export const APP_STEP_CHANGE = 0.15;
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

export interface AppTrackState {
  readonly following: boolean;
  readonly connected: boolean;
  readonly playing: number | null;
  readonly lastFrameUs: number | null;
  readonly nowUs: number;
  readonly watched?: string | null | undefined;
  readonly shown?: string | null;
}

export function appFollowing(appAudio: boolean, requestedPlayer: string | null): boolean {
  return appAudio && requestedPlayer === null;
}

export function appTrackShown({ following, connected, playing, lastFrameUs, nowUs, watched, shown }: AppTrackState): boolean {
  if (!following) return true;
  if (!connected) return false;
  if (watched !== undefined) return watched !== null && shown === watched;
  return playing === 1 && lastFrameUs !== null && nowUs - lastFrameUs <= APP_FRESH_US;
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
  onWatchedPlayer?(player: string | null): void;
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
  private arrivedUs: number | null = null;
  private previousBatchUs: number | null = null;
  private batchStartUs = 0;
  private batchSamples = 0;
  private pending: (Uint8Array | Uint16Array)[] = [];
  private spacingUs = 0;
  private stepUs = 0;
  private settled = false;
  private frameUs = 0;
  private spectrumUs = -Infinity;
  private generation = 0;
  private sampleRate = 0;
  private watchedPlayer: string | null | undefined = undefined;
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

  get lastFrameUs(): number | null {
    return this.arrivedUs;
  }

  get watched(): string | null | undefined {
    return this.watchedPlayer;
  }

  watch(player: string | null): void {
    this.stopWatch = null;
    this.watchedPlayer = undefined;
    this.restart();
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
    this.watchedPlayer = undefined;
    this.restart();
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
        this.restart();
        this.handlers.onStopped?.();
        return;
      case "player": {
        const player = frame["player"];
        if (player !== null && (typeof player !== "string" || !player)) return;
        this.watchedPlayer = player;
        this.handlers.onWatchedPlayer?.(player);
        return;
      }
      default:
        this.handlers.onFrame?.(frame as { readonly type: string });
    }
  }

  private restart(): void {
    this.cursorUs = null;
    this.arrivedUs = null;
    this.previousBatchUs = null;
    this.batchSamples = 0;
    this.pending = [];
    this.settled = false;
  }

  private waveform(samples: unknown, sampleRate: unknown): void {
    if (!(samples instanceof Uint8Array) || !samples.length || typeof sampleRate !== "number" || !Number.isFinite(sampleRate) || sampleRate <= 0) return;
    if (sampleRate !== this.sampleRate) {
      this.sampleRate = sampleRate;
      this.restart();
    }
    const now = this.nowUs();
    if (this.arrivedUs === null || now - this.arrivedUs > APP_BATCH_US) this.startBatch(now, samples.length);
    this.arrivedUs = now;
    this.batchSamples += samples.length;
    if (this.settled) this.emit(samples);
    else this.pending.push(samples);
  }

  private startBatch(now: number, firstSamples: number): void {
    const nominalUs = 1_000_000 / this.sampleRate;
    const slowestUs = (nominalUs / MIN_SPEED) * (1 + SPEED_MARGIN / 2);
    const fastestUs = (nominalUs / MAX_SPEED) * (1 - SPEED_MARGIN / 2);
    const endedUs = this.batchStartUs;
    const spanUs = this.previousBatchUs === null ? null : endedUs - this.previousBatchUs;
    const covered = this.batchSamples;
    const first = this.arrivedUs === null;
    this.previousBatchUs = first ? null : endedUs;
    this.batchStartUs = now;
    this.batchSamples = 0;
    if (first || spanUs === null || covered === 0) return;
    const cadenceUs = spanUs / covered;
    const plausible = cadenceUs >= fastestUs / 2 && cadenceUs <= slowestUs * 2;
    if (!this.settled) {
      this.spacingUs = plausible ? Math.min(slowestUs, Math.max(fastestUs, cadenceUs)) : nominalUs;
      this.stepUs = this.spacingUs;
      const held = this.pending.reduce((total, entry) => total + (entry instanceof Uint8Array ? entry.length : 0), 0);
      this.anchor(endedUs - held * this.stepUs);
      for (const entry of this.pending.splice(0)) {
        if (entry instanceof Uint8Array) this.emit(entry);
        else this.stampSpectrum(entry);
      }
      this.settled = plausible;
      if (Math.abs(now - (this.cursorUs ?? now)) > APP_DRIFT_US) this.anchor(now - firstSamples * this.stepUs);
      return;
    }
    const cursorUs = this.cursorUs ?? now;
    if (Math.abs(endedUs - cursorUs) > APP_DRIFT_US || Math.abs(now - cursorUs) > APP_DRIFT_US) {
      this.anchor(now - firstSamples * this.stepUs);
      return;
    }
    if (plausible) this.spacingUs += (cadenceUs - this.spacingUs) * APP_SMOOTHING;
    const wantUs = this.spacingUs + (APP_CORRECTION * (endedUs - cursorUs)) / covered;
    const stepUs = Math.min(this.stepUs * (1 + APP_STEP_CHANGE), Math.max(this.stepUs * (1 - APP_STEP_CHANGE), wantUs));
    this.stepUs = Math.min(slowestUs, Math.max(fastestUs, stepUs));
  }

  private anchor(cursorUs: number): void {
    this.generation++;
    this.spectrumUs = -Infinity;
    this.cursorUs = cursorUs;
  }

  private emit(samples: Uint8Array): void {
    const endUs = (this.cursorUs ?? 0) + this.stepUs * samples.length;
    this.frameUs = this.stepUs * samples.length;
    this.cursorUs = endUs;
    this.handlers.onWaveform({
      kind: "waveform",
      generation: this.generation,
      sampleFormat: "u8",
      channels: 1,
      frames: samples.length,
      sampleRate: this.sampleRate,
      endUs: Math.round(endUs),
      samples,
    });
  }

  private spectrum(levels: unknown): void {
    if (!(levels instanceof Float32Array) || !levels.length || this.arrivedUs === null) return;
    const values = Uint16Array.from(levels, (level) => Math.round(Math.min(1, Math.max(0, Number.isFinite(level) ? level : 0)) * APP_LEVEL_SCALE));
    if (!this.settled) this.pending.push(values);
    else this.stampSpectrum(values);
  }

  private stampSpectrum(values: Uint16Array): void {
    if (this.cursorUs === null) return;
    this.spectrumUs = Math.max(this.cursorUs + this.frameUs / 2, this.spectrumUs + 1);
    this.handlers.onFeature?.({ kind: "spectrum", generation: this.generation, timestampUs: Math.round(this.spectrumUs), values });
  }
}
