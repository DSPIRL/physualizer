export type BeatSource = "ma" | "estimated" | "none";

export const BEAT_SOURCE_CODE: Readonly<Record<BeatSource, number>> = Object.freeze({ none: 0, ma: 1, estimated: 2 });

export class BeatPulse {
  pulse = 0;
  downbeat = 0;
  count = 0;

  constructor(
    private readonly decayPerSecond = 6,
    private readonly downbeatDecayPerSecond = 2.5,
  ) {}

  hit(isDownbeat: boolean): void {
    this.pulse = 1;
    this.count++;
    if (isDownbeat) this.downbeat = 1;
  }

  advance(dtSec: number): void {
    const dt = Math.max(0, dtSec);
    this.pulse *= Math.exp(-this.decayPerSecond * dt);
    this.downbeat *= Math.exp(-this.downbeatDecayPerSecond * dt);
  }

  reset(): void {
    this.pulse = 0;
    this.downbeat = 0;
  }
}

export class BeatSourceSelector {
  private serverBeats = false;

  constructor(private readonly estimationEnabled: boolean) {}

  noteServerBeat(): void {
    this.serverBeats = true;
  }

  reset(): void {
    this.serverBeats = false;
  }

  get source(): BeatSource {
    if (this.serverBeats) return "ma";
    return this.estimationEnabled ? "estimated" : "none";
  }

  accepts(origin: "ma" | "estimated"): boolean {
    return this.source === origin;
  }
}
