import type { ShapeBatch, ShapeStyle } from "./shapes";

export interface WaveLineOptions {
  readonly points?: number;
  readonly channel?: 0 | 1;
  readonly amplitude: number;
  readonly radius: number;
  readonly style: ShapeStyle;
}

export interface StraightWave extends WaveLineOptions {
  readonly mode: "line";
  readonly x0: number;
  readonly x1: number;
  readonly y: number;
}

export interface RingWave extends WaveLineOptions {
  readonly mode: "ring";
  readonly x: number;
  readonly y: number;
  readonly ringRadius: number;
  readonly rotation?: number;
}

export type WaveShape = StraightWave | RingWave;

function resample(source: Float32Array, offset: number, length: number, index: number, count: number): number {
  if (length <= 0) return 0;
  const position = (index / Math.max(1, count - 1)) * (length - 1);
  const i = Math.floor(position);
  const frac = position - i;
  const a = source[offset + i] ?? 0;
  const b = source[offset + Math.min(length - 1, i + 1)] ?? 0;
  const value = a + (b - a) * frac;
  return Number.isFinite(value) ? value : 0;
}

const MAX_WAVE_POINTS = 512;
const MAX_BARS = 256;
const wavePoints = new Float32Array(MAX_WAVE_POINTS * 2);
const barLevels = new Float32Array(MAX_BARS);

const waveCount = (shape: WaveShape): number => Math.max(2, Math.min(MAX_WAVE_POINTS, Math.floor(shape.points ?? 128)));

export function waveformPoints(waveform: Float32Array, shape: WaveShape, out: Float32Array = new Float32Array(waveCount(shape) * 2)): Float32Array {
  const perChannel = Math.floor(waveform.length / 2);
  const count = waveCount(shape);
  const offset = (shape.channel ?? 0) * perChannel;
  for (let i = 0; i < count; i++) {
    const sample = resample(waveform, offset, perChannel, i, count) * shape.amplitude;
    if (shape.mode === "line") {
      out[i * 2] = shape.x0 + ((shape.x1 - shape.x0) * i) / (count - 1);
      out[i * 2 + 1] = shape.y + sample;
    } else {
      const angle = (shape.rotation ?? 0) + (i / count) * Math.PI * 2;
      const radius = Math.max(0, shape.ringRadius + sample);
      out[i * 2] = shape.x + Math.cos(angle) * radius;
      out[i * 2 + 1] = shape.y + Math.sin(angle) * radius;
    }
  }
  return out;
}

export function drawWave(batch: ShapeBatch, waveform: Float32Array, shape: WaveShape): number {
  return batch.polyline(waveformPoints(waveform, shape, wavePoints), shape.radius, shape.style, shape.mode === "ring", waveCount(shape));
}

export interface SpectrumBars {
  readonly bars: number;
  readonly x0: number;
  readonly x1: number;
  readonly y: number;
  readonly height: number;
  readonly gap?: number;
  readonly corner?: number;
  readonly style: (index: number, level: number) => ShapeStyle;
}

const barCount = (bars: number): number => Math.max(1, Math.min(MAX_BARS, Math.floor(bars)));

export function spectrumLevels(spectrum: Float32Array, bars: number, out: Float32Array = new Float32Array(barCount(bars))): Float32Array {
  const count = barCount(bars);
  const per = spectrum.length / count;
  for (let i = 0; i < count; i++) {
    let peak = 0;
    const start = Math.floor(i * per);
    const end = Math.max(start + 1, Math.floor((i + 1) * per));
    for (let j = start; j < end; j++) {
      const value = spectrum[j] ?? 0;
      if (Number.isFinite(value)) peak = Math.max(peak, value);
    }
    out[i] = Math.min(1, peak);
  }
  return out;
}

export function drawSpectrumBars(batch: ShapeBatch, spectrum: Float32Array, options: SpectrumBars): number {
  const count = barCount(options.bars);
  const levels = spectrumLevels(spectrum, options.bars, barLevels);
  const width = (options.x1 - options.x0) / count;
  const halfWidth = Math.max(0, (width * (1 - (options.gap ?? 0.25))) / 2);
  let added = 0;
  for (let i = 0; i < count; i++) {
    const level = levels[i] as number;
    const halfHeight = Math.max(halfWidth * 0.5, (level * options.height) / 2);
    const x = options.x0 + width * (i + 0.5);
    if (batch.box(x, options.y + halfHeight, halfWidth, halfHeight, 0, options.corner ?? 0, options.style(i, level))) added++;
  }
  return added;
}
