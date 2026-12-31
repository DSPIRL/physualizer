export interface ClockSample {
  readonly offsetUs: number;
  readonly delayUs: number;
}

export function clockSample(t1: number, t2: number, t3: number, t4: number): ClockSample {
  return {
    offsetUs: (t2 - t1 + (t3 - t4)) / 2,
    delayUs: (t4 - t1 - (t3 - t2)) / 2,
  };
}

export interface ClockOptions {
  readonly window?: number;
  readonly jumpThresholdUs?: number;
  readonly slewFraction?: number;
}

export class ServerClock {
  private samples: ClockSample[] = [];
  private current: number | null = null;
  private readonly window: number;
  private readonly jumpThresholdUs: number;
  private readonly slewFraction: number;

  constructor(options: ClockOptions = {}) {
    this.window = options.window ?? 40;
    this.jumpThresholdUs = options.jumpThresholdUs ?? 20_000;
    this.slewFraction = options.slewFraction ?? 0.2;
  }

  get offsetUs(): number | null {
    return this.current;
  }

  add(sample: ClockSample): void {
    if (!Number.isFinite(sample.offsetUs) || !Number.isFinite(sample.delayUs) || sample.delayUs < 0) {
      return;
    }
    this.samples.push(sample);
    if (this.samples.length > this.window) this.samples.shift();
    const best = this.samples.reduce((a, b) => (b.delayUs < a.delayUs ? b : a)).offsetUs;
    if (this.current === null || Math.abs(best - this.current) > this.jumpThresholdUs) {
      this.current = best;
    } else {
      this.current += (best - this.current) * this.slewFraction;
    }
  }

  toServer(clientUs: number): number | null {
    return this.current === null ? null : clientUs + this.current;
  }

  restart(): void {
    this.samples = [];
  }

  reset(): void {
    this.samples = [];
    this.current = null;
  }
}
