import { LIMITS } from "./limits";

export interface StepResult {
  readonly steps: number;
  readonly alpha: number;
  readonly droppedSec: number;
}

export class FixedStepLoop {
  private accumulator = 0;
  totalSteps = 0;

  constructor(
    readonly stepSec: number = LIMITS.fixedStepSec,
    readonly maxSteps: number = LIMITS.maxCatchUpSteps,
  ) {}

  advance(dtSec: number): StepResult {
    const dt = Number.isFinite(dtSec) && dtSec > 0 ? dtSec : 0;
    this.accumulator += dt;
    let steps = Math.floor(this.accumulator / this.stepSec);
    let droppedSec = 0;
    if (steps > this.maxSteps) {
      droppedSec = (steps - this.maxSteps) * this.stepSec;
      this.accumulator -= steps * this.stepSec;
      steps = this.maxSteps;
    } else {
      this.accumulator -= steps * this.stepSec;
    }
    if (this.accumulator < 1e-9) this.accumulator = 0;
    this.totalSteps += steps;
    return { steps, alpha: Math.min(1, Math.max(0, this.accumulator / this.stepSec)), droppedSec };
  }

  reset(): void {
    this.accumulator = 0;
  }
}
