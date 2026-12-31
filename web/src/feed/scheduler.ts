export interface Timestamped {
  readonly timestampUs: number;
}

export interface SchedulerOptions {
  readonly capacity?: number;
  readonly maxLateUs?: number;
}

export class FrameScheduler<T extends Timestamped> {
  private frames: T[] = [];
  private readonly capacity: number;
  private readonly maxLateUs: number;

  constructor(options: SchedulerOptions = {}) {
    this.capacity = options.capacity ?? 6000;
    this.maxLateUs = options.maxLateUs ?? 500_000;
  }

  get size(): number {
    return this.frames.length;
  }

  push(frame: T): void {
    const last = this.frames.at(-1);
    if (!last || frame.timestampUs >= last.timestampUs) {
      this.frames.push(frame);
    } else {
      const index = this.frames.findIndex((f) => f.timestampUs > frame.timestampUs);
      this.frames.splice(index, 0, frame);
    }
    if (this.frames.length > this.capacity) {
      this.frames.splice(0, this.frames.length - this.capacity);
    }
  }

  drainDue(serverNowUs: number): T[] {
    let due = 0;
    while (due < this.frames.length && (this.frames[due]?.timestampUs ?? Infinity) <= serverNowUs) {
      due++;
    }
    const taken = this.frames.splice(0, due);
    return taken.filter((frame) => serverNowUs - frame.timestampUs <= this.maxLateUs);
  }

  clear(): void {
    this.frames = [];
  }
}
