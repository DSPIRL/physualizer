export const BUTTERCHURN_RATE = 44_100;
export const BUTTERCHURN_SAMPLES = 1024;

export interface ButterchurnAudio {
  readonly timeByteArray: Uint8Array;
  readonly timeByteArrayL: Uint8Array;
  readonly timeByteArrayR: Uint8Array;
}

const CAPACITY = 4096;

function toByte(sample: number): number {
  const value = Number.isFinite(sample) ? sample : 0;
  return Math.max(0, Math.min(255, Math.round(value * 128 + 128)));
}

export class LegacyAudio {
  private readonly left = new Float32Array(CAPACITY);
  private readonly right = new Float32Array(CAPACITY);
  private write = 0;
  private filled = 0;
  private rate = 22_050;

  push(left: Float32Array, right: Float32Array | undefined, sampleRate: number): void {
    if (Number.isFinite(sampleRate) && sampleRate >= 4_000 && sampleRate <= 192_000) this.rate = sampleRate;
    const other = right ?? left;
    const start = Math.max(0, left.length - CAPACITY);
    for (let i = start; i < left.length; i++) {
      this.left[this.write] = left[i] ?? 0;
      this.right[this.write] = other[i] ?? left[i] ?? 0;
      this.write = (this.write + 1) % CAPACITY;
    }
    this.filled = Math.min(CAPACITY, this.filled + left.length - start);
  }

  clear(): void {
    this.left.fill(0);
    this.right.fill(0);
    this.filled = 0;
  }

  levels(): ButterchurnAudio {
    const mono = new Uint8Array(BUTTERCHURN_SAMPLES);
    const l = new Uint8Array(BUTTERCHURN_SAMPLES);
    const r = new Uint8Array(BUTTERCHURN_SAMPLES);
    const step = this.rate / BUTTERCHURN_RATE;
    const span = (BUTTERCHURN_SAMPLES - 1) * step;
    for (let i = 0; i < BUTTERCHURN_SAMPLES; i++) {
      const back = span - i * step;
      const a = this.sample(this.left, back);
      const b = this.sample(this.right, back);
      l[i] = toByte(a);
      r[i] = toByte(b);
      mono[i] = toByte((a + b) / 2);
    }
    return { timeByteArray: mono, timeByteArrayL: l, timeByteArrayR: r };
  }

  private sample(buffer: Float32Array, back: number): number {
    if (back >= this.filled - 1) return 0;
    const whole = Math.floor(back);
    const frac = back - whole;
    const newer = buffer[(this.write - 1 - whole + CAPACITY * 2) % CAPACITY] ?? 0;
    const older = buffer[(this.write - 2 - whole + CAPACITY * 2) % CAPACITY] ?? 0;
    return newer + (older - newer) * frac;
  }
}
