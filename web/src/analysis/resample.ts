export const ANALYSIS_RATE = 22_050;
export const ANALYSIS_BLOCK = 1024;
const FILTER_TAPS = 63;
const CUTOFF = 0.9;
const SPACING_TOLERANCE = 0.25;
export const MIN_SPEED = 0.25;
export const MAX_SPEED = 4;
export const SPEED_MARGIN = 0.02;

export interface AnalysisBlock {
  readonly timestampUs: number;
  readonly samples: Float32Array;
  readonly right?: Float32Array;
  readonly sampleRate: number;
}

export interface WaveformInput {
  readonly samples: Float32Array;
  readonly right?: Float32Array;
}

function lowPass(sourceRate: number, targetRate: number): Float32Array | null {
  if (sourceRate <= targetRate) return null;
  const cutoff = (CUTOFF * targetRate) / sourceRate / 2;
  const middle = (FILTER_TAPS - 1) / 2;
  const taps = new Float32Array(FILTER_TAPS);
  let sum = 0;
  for (let n = 0; n < FILTER_TAPS; n++) {
    const x = n - middle;
    const sinc = x === 0 ? 2 * cutoff : Math.sin(2 * Math.PI * cutoff * x) / (Math.PI * x);
    const window = 0.54 - 0.46 * Math.cos((2 * Math.PI * n) / (FILTER_TAPS - 1));
    taps[n] = sinc * window;
    sum += taps[n]!;
  }
  for (let n = 0; n < FILTER_TAPS; n++) taps[n]! /= sum;
  return taps;
}

class Channel {
  private history: Float32Array;
  private pending = new Float32Array(0);
  private block = new Float32Array(ANALYSIS_BLOCK);

  constructor(private readonly taps: Float32Array | null) {
    this.history = new Float32Array(taps ? taps.length - 1 : 0);
  }

  filter(input: Float32Array): void {
    const taps = this.taps;
    let filtered = input;
    if (taps) {
      const joined = new Float32Array(this.history.length + input.length);
      joined.set(this.history);
      joined.set(input, this.history.length);
      filtered = new Float32Array(input.length);
      for (let i = 0; i < input.length; i++) {
        let acc = 0;
        for (let k = 0; k < taps.length; k++) acc += (taps[k] ?? 0) * (joined[i + taps.length - 1 - k] ?? 0);
        filtered[i] = acc;
      }
      this.history = joined.slice(joined.length - this.history.length);
    }
    const next = new Float32Array(this.pending.length + filtered.length);
    next.set(this.pending);
    next.set(filtered, this.pending.length);
    this.pending = next;
  }

  sample(position: number): number {
    const base = Math.floor(position);
    const frac = position - base;
    return (this.pending[base] ?? 0) * (1 - frac) + (this.pending[base + 1] ?? 0) * frac;
  }

  get available(): number {
    return this.pending.length;
  }

  put(index: number, value: number): void {
    this.block[index] = value;
  }

  take(): Float32Array {
    const full = this.block;
    this.block = new Float32Array(ANALYSIS_BLOCK);
    return full;
  }

  drop(count: number): void {
    if (count > 0) this.pending = this.pending.slice(count);
  }
}

export class AnalysisResampler {
  private sourceRate = 0;
  private stereo = false;
  private channels: Channel[] = [];
  private position = 0;
  private filled = 0;
  private dropped = 0;
  private anchorIndex = 0;
  private anchorUs = 0;
  private usPerSample = 0;
  private previousEndUs: number | null = null;
  private slopeUs: number | null = null;
  private lastSlopeUs: number | null = null;

  constructor(readonly targetRate = ANALYSIS_RATE) {}

  reset(): void {
    this.sourceRate = 0;
    this.channels = [];
    this.previousEndUs = null;
    this.slopeUs = null;
    this.lastSlopeUs = null;
  }

  push(input: WaveformInput, sampleRate: number, endUs: number): AnalysisBlock[] {
    const count = input.samples.length;
    if (count === 0 || sampleRate <= 0) return [];
    const stereo = input.right !== undefined;
    if (sampleRate !== this.sourceRate || stereo !== this.stereo) this.reset();
    const slope = this.previousEndUs === null ? null : (endUs - this.previousEndUs) / count;
    const continuous = slope !== null && this.follows(slope, sampleRate);
    if (continuous) this.slopeUs = slope;
    else this.start(sampleRate, stereo);
    this.lastSlopeUs = slope;
    this.previousEndUs = endUs;
    this.usPerSample = this.slopeUs ?? 1_000_000 / sampleRate;
    this.channels[0]!.filter(input.samples);
    if (input.right) this.channels[1]!.filter(input.right);
    this.anchorIndex = this.dropped + this.channels[0]!.available;
    this.anchorUs = endUs;
    return this.drain();
  }

  private follows(slope: number, sampleRate: number): boolean {
    const nominal = 1_000_000 / sampleRate;
    if (slope < (nominal / MAX_SPEED) * (1 - SPEED_MARGIN) || slope > (nominal / MIN_SPEED) * (1 + SPEED_MARGIN)) return false;
    const near = (reference: number | null) =>
      reference !== null && Math.abs(slope - reference) <= reference * SPACING_TOLERANCE;
    return this.slopeUs === null || near(this.slopeUs) || near(this.lastSlopeUs);
  }

  private start(sampleRate: number, stereo: boolean): void {
    const taps = lowPass(sampleRate, this.targetRate);
    this.sourceRate = sampleRate;
    this.stereo = stereo;
    this.channels = stereo ? [new Channel(taps), new Channel(taps)] : [new Channel(taps)];
    this.position = 0;
    this.filled = 0;
    this.dropped = 0;
  }

  private drain(): AnalysisBlock[] {
    const blocks: AnalysisBlock[] = [];
    const step = this.sourceRate / this.targetRate;
    const delay = this.sourceRate > this.targetRate ? (FILTER_TAPS - 1) / 2 : 0;
    const [left, right] = this.channels;
    if (!left) return blocks;
    while (this.position + 1 < left.available) {
      left.put(this.filled, left.sample(this.position));
      right?.put(this.filled, right.sample(this.position));
      this.filled++;
      if (this.filled === ANALYSIS_BLOCK) {
        const last = this.dropped + this.position;
        const endUs = this.anchorUs + (last + 1 - delay - this.anchorIndex) * this.usPerSample;
        const samples = left.take();
        blocks.push(
          right
            ? { timestampUs: Math.round(endUs), samples, right: right.take(), sampleRate: this.targetRate }
            : { timestampUs: Math.round(endUs), samples, sampleRate: this.targetRate },
        );
        this.filled = 0;
      }
      this.position += step;
    }
    const keep = Math.floor(this.position);
    for (const channel of this.channels) channel.drop(keep);
    this.dropped += keep;
    this.position -= keep;
    return blocks;
  }
}
