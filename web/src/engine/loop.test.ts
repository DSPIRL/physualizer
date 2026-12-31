import { describe, expect, it } from "vitest";
import { BeatSourceSelector } from "./beat";
import { FixedStepLoop } from "./loop";
import { AdaptiveResolution } from "./resolution";

describe("FixedStepLoop", () => {
  it("runs whole steps and reports the interpolation remainder", () => {
    const loop = new FixedStepLoop(0.01, 4);
    expect(loop.advance(0.025)).toEqual({ steps: 2, alpha: expect.closeTo(0.5, 5), droppedSec: 0 });
    expect(loop.advance(0.005).steps).toBe(1);
  });

  it("caps catch-up and drops the backlog instead of fast-forwarding", () => {
    const loop = new FixedStepLoop(0.01, 4);
    const result = loop.advance(1);
    expect(result.steps).toBe(4);
    expect(result.droppedSec).toBeCloseTo(0.96);
    expect(loop.advance(0.001).steps).toBe(0);
  });

  it("ignores invalid time deltas and resets", () => {
    const loop = new FixedStepLoop(0.01, 4);
    expect(loop.advance(Number.NaN).steps).toBe(0);
    expect(loop.advance(-1).steps).toBe(0);
    loop.advance(0.009);
    loop.reset();
    expect(loop.advance(0.002).steps).toBe(0);
  });
});

describe("AdaptiveResolution", () => {
  const feed = (controller: AdaptiveResolution, ms: number, frames: number) => {
    for (let i = 0; i < frames; i++) controller.observe(ms);
    return controller.scale;
  };

  it("keeps full resolution while frames are on time", () => {
    expect(feed(new AdaptiveResolution(), 16.7, 2000)).toBe(1);
  });

  it("steps down under sustained load and stops at the minimum", () => {
    const controller = new AdaptiveResolution({ overloadFrames: 10 });
    expect(feed(controller, 33, 40)).toBeLessThan(1);
    expect(feed(controller, 33, 2000)).toBe(0.5);
  });

  it("recovers after sustained headroom", () => {
    const controller = new AdaptiveResolution({ overloadFrames: 10, recoverFrames: 50 });
    feed(controller, 33, 60);
    const low = controller.scale;
    expect(feed(controller, 16.7, 2000)).toBeGreaterThan(low);
    expect(controller.scale).toBe(1);
  });

  it("waits longer before retrying after an upscale overloaded again", () => {
    const controller = new AdaptiveResolution({ overloadFrames: 10, recoverFrames: 50 });
    feed(controller, 33, 14);
    expect(controller.scale).toBe(0.9);
    feed(controller, 16.7, 60);
    expect(controller.scale).toBe(1);
    feed(controller, 33, 14);
    const scale = controller.scale;
    feed(controller, 16.7, 60);
    expect(controller.scale).toBe(scale);
  });

  it("ignores hitches such as tab switches", () => {
    const controller = new AdaptiveResolution({ overloadFrames: 5 });
    feed(controller, 5_000, 20);
    expect(controller.scale).toBe(1);
  });
});

describe("BeatSourceSelector", () => {
  it("prefers server beats and falls back to estimation when enabled", () => {
    const selector = new BeatSourceSelector(true);
    expect(selector.source).toBe("estimated");
    selector.noteServerBeat();
    expect(selector.source).toBe("ma");
    expect(selector.accepts("estimated")).toBe(false);
    selector.reset();
    expect(selector.accepts("estimated")).toBe(true);
    expect(new BeatSourceSelector(false).source).toBe("none");
  });
});
