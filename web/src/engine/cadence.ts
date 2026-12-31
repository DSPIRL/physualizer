import { LOW_POWER } from "./limits";

export interface CadenceState {
  readonly lowPower: boolean;
  readonly paused: boolean;
  readonly hidden: boolean;
  readonly quiet: boolean;
  readonly engaged: boolean;
}

export function frameRate(state: CadenceState): number {
  if (state.paused) return 0;
  if (!state.lowPower) return Infinity;
  if (state.hidden) return 0;
  if (state.quiet && !state.engaged) return LOW_POWER.idleFps;
  return LOW_POWER.fps;
}

export class QuietTimer {
  private since: number | null = null;

  constructor(readonly holdMs: number = LOW_POWER.idleAfterSec * 1000) {}

  observe(quiet: boolean, nowMs: number): boolean {
    if (!quiet) {
      this.since = null;
      return false;
    }
    this.since ??= nowMs;
    return nowMs - this.since >= this.holdMs;
  }

  reset(): void {
    this.since = null;
  }
}

export interface CapTick {
  readonly draw: boolean;
  readonly intervalMs: number;
  readonly loadMs: number | null;
}

const SKIP: CapTick = Object.freeze({ draw: false, intervalMs: 0, loadMs: null });
const REFERENCE_MS = 1000 / 60;
const IGNORE_TICK_MS = 250;

export class FrameCap {
  displayMs = REFERENCE_MS;
  private lastTick: number | null = null;
  private lastDraw: number | null = null;
  private lastFps = 0;
  private skipped = false;

  tick(nowMs: number, fps: number): CapTick {
    const active = fps > 0;
    if (this.skipped && active && this.lastTick !== null) {
      const delta = nowMs - this.lastTick;
      if (delta > 0 && delta < IGNORE_TICK_MS) this.displayMs += (delta - this.displayMs) * 0.2;
    }
    this.lastTick = nowMs;
    this.skipped = false;
    if (!active) {
      this.lastDraw = null;
      this.lastFps = 0;
      return SKIP;
    }
    const budget = 1000 / fps;
    if (this.lastDraw !== null && nowMs - this.lastDraw < budget - this.displayMs / 2) {
      this.skipped = true;
      return SKIP;
    }
    const expected = this.expectedMs(fps);
    const steady = this.lastDraw !== null && this.lastFps === fps;
    const intervalMs = this.lastDraw === null ? expected : nowMs - this.lastDraw;
    this.lastDraw = nowMs;
    this.lastFps = fps;
    return { draw: true, intervalMs, loadMs: steady ? (intervalMs * REFERENCE_MS) / expected : null };
  }

  expectedMs(fps: number): number {
    if (!Number.isFinite(fps)) return this.displayMs;
    const budget = 1000 / fps;
    return Math.max(1, Math.ceil((budget - this.displayMs / 2) / this.displayMs)) * this.displayMs;
  }

  reset(): void {
    this.skipped = false;
    this.lastTick = null;
    this.lastDraw = null;
    this.lastFps = 0;
  }
}
