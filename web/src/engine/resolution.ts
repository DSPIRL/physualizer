import { LIMITS } from "./limits";

export interface AdaptiveResolutionOptions {
  readonly targetFrameMs?: number;
  readonly minScale?: number;
  readonly step?: number;
  readonly overloadFrames?: number;
  readonly recoverFrames?: number;
  readonly smoothing?: number;
}

const IGNORE_ABOVE_MS = 250;

export class AdaptiveResolution {
  scale = 1;
  averageMs: number;
  private readonly targetMs: number;
  private readonly minScale: number;
  private readonly step: number;
  private readonly overloadFrames: number;
  private readonly baseRecoverFrames: number;
  private readonly smoothing: number;
  private recoverFrames: number;
  private overloadCount = 0;
  private headroomCount = 0;
  private lastChange: "down" | "up" | null = null;

  constructor(options: AdaptiveResolutionOptions = {}) {
    this.targetMs = options.targetFrameMs ?? 1000 / 60;
    this.minScale = options.minScale ?? LIMITS.minResolutionScale;
    this.step = options.step ?? 0.1;
    this.overloadFrames = options.overloadFrames ?? 45;
    this.baseRecoverFrames = options.recoverFrames ?? 300;
    this.recoverFrames = this.baseRecoverFrames;
    this.smoothing = options.smoothing ?? 0.1;
    this.averageMs = this.targetMs;
  }

  observe(frameMs: number): number {
    if (!Number.isFinite(frameMs) || frameMs <= 0 || frameMs > IGNORE_ABOVE_MS) return this.scale;
    this.averageMs += (frameMs - this.averageMs) * this.smoothing;
    if (this.averageMs > this.targetMs * 1.2) {
      this.overloadCount++;
      this.headroomCount = 0;
    } else if (this.averageMs < this.targetMs * 1.08) {
      this.headroomCount++;
      this.overloadCount = 0;
    } else {
      this.overloadCount = 0;
      this.headroomCount = 0;
    }
    if (this.overloadCount >= this.overloadFrames && this.scale > this.minScale) {
      if (this.lastChange === "up") this.recoverFrames = Math.min(this.recoverFrames * 2, this.baseRecoverFrames * 16);
      this.setScale(this.scale - this.step, "down");
    } else if (this.headroomCount >= this.recoverFrames && this.scale < 1) {
      this.setScale(this.scale + this.step, "up");
    }
    return this.scale;
  }

  reset(): void {
    this.averageMs = this.targetMs;
    this.overloadCount = 0;
    this.headroomCount = 0;
  }

  private setScale(value: number, change: "down" | "up"): void {
    this.scale = Math.round(Math.max(this.minScale, Math.min(1, value)) * 100) / 100;
    this.lastChange = change;
    this.overloadCount = 0;
    this.headroomCount = 0;
    this.averageMs = this.targetMs;
  }
}
