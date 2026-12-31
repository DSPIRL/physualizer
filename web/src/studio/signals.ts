export const TEST_SIGNALS = ["kick", "sweep", "noise", "silence"] as const;
export type TestSignal = (typeof TEST_SIGNALS)[number];

export const TEST_RATE = 22_050;
export const TEST_BPM = 120;
export const SWEEP_SECONDS = 8;
export const SWEEP_LOW_HZ = 40;
export const SWEEP_HIGH_HZ = 8_000;
export const BURST_PERIOD_SECONDS = 2;
export const BURST_SECONDS = 0.4;
const BEATS_PER_BAR = 4;

export interface StereoBlock {
  readonly left: Float32Array;
  readonly right: Float32Array;
}

export interface TestBeat {
  readonly sample: number;
  readonly downbeat: boolean;
}

export function noise(index: number, seed = 0): number {
  let h = (Math.imul(index | 0, 0x9e3779b1) ^ Math.imul(seed + 1, 0x85ebca77)) >>> 0;
  h = Math.imul(h ^ (h >>> 16), 0x7feb352d) >>> 0;
  h = Math.imul(h ^ (h >>> 15), 0x846ca68b) >>> 0;
  h = (h ^ (h >>> 16)) >>> 0;
  return (h / 0xffffffff) * 2 - 1;
}

export function beatPeriod(rate = TEST_RATE, bpm = TEST_BPM): number {
  return Math.round((rate * 60) / bpm);
}

function kickSample(n: number, rate: number): [number, number] {
  const period = beatPeriod(rate);
  const t = (n % period) / rate;
  const phase = 2 * Math.PI * (50 * t + (110 / 35) * (1 - Math.exp(-35 * t)));
  const kick = 0.75 * Math.exp(-9 * t) * Math.sin(phase);
  const eighth = Math.round(period / 2);
  const th = (n % eighth) / rate;
  const hat = 0.18 * Math.exp(-70 * th) * (noise(n, 1) - noise(n - 1, 1)) * 0.5;
  return [kick + hat * 0.8, kick + hat * 1.2];
}

function sweepSample(n: number, rate: number): number {
  const length = Math.round(SWEEP_SECONDS * rate);
  const t = (n % length) / rate;
  const k = Math.log(SWEEP_HIGH_HZ / SWEEP_LOW_HZ);
  const phase = ((2 * Math.PI * SWEEP_LOW_HZ * SWEEP_SECONDS) / k) * (Math.exp((k * t) / SWEEP_SECONDS) - 1);
  return 0.5 * Math.sin(phase);
}

export function sweepFrequency(seconds: number): number {
  const t = ((seconds % SWEEP_SECONDS) + SWEEP_SECONDS) % SWEEP_SECONDS;
  return SWEEP_LOW_HZ * (SWEEP_HIGH_HZ / SWEEP_LOW_HZ) ** (t / SWEEP_SECONDS);
}

function burstEnvelope(n: number, rate: number): number {
  const period = Math.round(BURST_PERIOD_SECONDS * rate);
  const t = (n % period) / rate;
  if (t >= BURST_SECONDS) return 0;
  const fade = 0.01;
  return Math.min(1, t / fade, (BURST_SECONDS - t) / fade);
}

export function renderSignal(kind: TestSignal, start: number, count: number, rate = TEST_RATE): StereoBlock {
  const left = new Float32Array(Math.max(0, count));
  const right = new Float32Array(Math.max(0, count));
  for (let i = 0; i < left.length; i++) {
    const n = start + i;
    switch (kind) {
      case "kick": {
        const [l, r] = kickSample(n, rate);
        left[i] = l;
        right[i] = r;
        break;
      }
      case "sweep": {
        const v = sweepSample(n, rate);
        left[i] = v;
        right[i] = v;
        break;
      }
      case "noise": {
        const envelope = 0.6 * burstEnvelope(n, rate);
        left[i] = envelope * noise(n, 2);
        right[i] = envelope * noise(n, 3);
        break;
      }
      case "silence":
        break;
    }
  }
  return { left, right };
}

export function beatsIn(kind: TestSignal, start: number, end: number, rate = TEST_RATE): TestBeat[] {
  if (kind !== "kick" || end <= start) return [];
  const period = beatPeriod(rate);
  const beats: TestBeat[] = [];
  for (let index = Math.ceil(start / period); index * period < end; index++) {
    beats.push({ sample: index * period, downbeat: index % BEATS_PER_BAR === 0 });
  }
  return beats;
}

export class TestSignalSource {
  private cursor = 0;
  private pending = 0;

  constructor(
    public kind: TestSignal,
    private readonly rate = TEST_RATE,
    private readonly blockSize = 1024,
  ) {}

  get position(): number {
    return this.cursor;
  }

  reset(kind: TestSignal = this.kind): void {
    this.kind = kind;
    this.cursor = 0;
    this.pending = 0;
  }

  advance(dtSec: number): { readonly blocks: StereoBlock[]; readonly beats: TestBeat[]; readonly start: number } {
    this.pending += Math.min(0.25, Math.max(0, Number.isFinite(dtSec) ? dtSec : 0)) * this.rate;
    const start = this.cursor;
    const blocks: StereoBlock[] = [];
    while (this.pending >= this.blockSize) {
      blocks.push(renderSignal(this.kind, this.cursor, this.blockSize, this.rate));
      this.cursor += this.blockSize;
      this.pending -= this.blockSize;
    }
    return { blocks, beats: beatsIn(this.kind, start, this.cursor, this.rate), start };
  }
}
