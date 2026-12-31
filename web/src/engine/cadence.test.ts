import { describe, expect, it } from "vitest";
import { FrameCap, frameRate, frameTimes, QuietTimer } from "./cadence";
import { LOW_POWER } from "./limits";
import { AdaptiveResolution } from "./resolution";

const base = { lowPower: true, paused: false, hidden: false, quiet: false, engaged: false };

function drive(cap: FrameCap, displayHz: number, seconds: number, fps: number | ((nowMs: number) => number), costMs = 0) {
  const frame = 1000 / displayHz;
  const draws: { nowMs: number; intervalMs: number; loadMs: number | null }[] = [];
  let now = 0;
  while (now < seconds * 1000) {
    const tick = cap.tick(now, typeof fps === "number" ? fps : fps(now));
    if (tick.draw) draws.push({ nowMs: now, intervalMs: tick.intervalMs, loadMs: tick.loadMs });
    now += tick.draw && costMs > frame ? Math.ceil(costMs / frame) * frame : frame;
  }
  return draws;
}

describe("frameRate", () => {
  it("keeps every frame without low power and none while paused", () => {
    expect(frameRate({ ...base, lowPower: false })).toBe(Infinity);
    expect(frameRate({ ...base, lowPower: false, hidden: true, quiet: true })).toBe(Infinity);
    expect(frameRate({ ...base, lowPower: false, paused: true })).toBe(0);
    expect(frameRate({ ...base, paused: true })).toBe(0);
    expect(frameRate({ ...base, paused: true, engaged: true })).toBe(0);
  });

  it("caps low power at 30 fps and stops drawing in a hidden tab", () => {
    expect(frameRate(base)).toBe(LOW_POWER.fps);
    expect(frameRate({ ...base, hidden: true })).toBe(0);
    expect(frameRate({ ...base, hidden: true, engaged: true })).toBe(0);
  });

  it("drops to the idle rate when quiet, unless a panel is open or the user is interacting", () => {
    expect(frameRate({ ...base, quiet: true })).toBe(LOW_POWER.idleFps);
    expect(frameRate({ ...base, quiet: true, engaged: true })).toBe(LOW_POWER.fps);
  });
});

describe("QuietTimer", () => {
  it("reports quiet only after the envelopes stayed decayed for the hold time", () => {
    const timer = new QuietTimer(3000);
    expect(timer.observe(true, 0)).toBe(false);
    expect(timer.observe(true, 2999)).toBe(false);
    expect(timer.observe(true, 3000)).toBe(true);
    expect(timer.observe(false, 3100)).toBe(false);
    expect(timer.observe(true, 3200)).toBe(false);
    expect(timer.observe(true, 6200)).toBe(true);
    timer.reset();
    expect(timer.observe(true, 6300)).toBe(false);
  });
});

describe("FrameCap", () => {
  it.each([
    [60, 30],
    [50, 25],
    [120, 30],
    [144, 144 / 5],
    [30, 30],
  ])("draws at the cap on a %d Hz display", (hz, expected) => {
    const draws = drive(new FrameCap(), hz, 10, LOW_POWER.fps);
    expect(draws.length / 10).toBeCloseTo(expected, 0);
    const steady = draws.slice(30);
    for (const draw of steady) expect(draw.loadMs).toBeCloseTo(1000 / 60, 0);
  });

  it("draws at the idle rate and recovers the cap at once", () => {
    const cap = new FrameCap();
    const draws = drive(cap, 60, 4, (now) => (now < 2000 ? LOW_POWER.idleFps : LOW_POWER.fps));
    const idle = draws.filter((d) => d.nowMs < 2000).length;
    const active = draws.filter((d) => d.nowMs >= 2000).length;
    expect(idle / 2).toBeGreaterThan(LOW_POWER.idleFps - 1);
    expect(idle / 2).toBeLessThan(LOW_POWER.idleFps + 1);
    expect(Math.abs(active / 2 - LOW_POWER.fps)).toBeLessThanOrEqual(1);
    const switched = draws.find((d) => d.nowMs >= 2000);
    expect(switched?.nowMs).toBeLessThan(2000 + 20);
    expect(switched?.loadMs).toBeNull();
  });

  it("draws nothing at rate zero and resumes with a single nominal interval", () => {
    const cap = new FrameCap();
    drive(cap, 60, 1, LOW_POWER.fps);
    expect(cap.tick(1100, 0).draw).toBe(false);
    expect(cap.tick(5000, 0).draw).toBe(false);
    const resumed = cap.tick(9000, LOW_POWER.fps);
    expect(resumed.draw).toBe(true);
    expect(resumed.intervalMs).toBeCloseTo(1000 / 30, 0);
    expect(resumed.loadMs).toBeNull();
    cap.reset();
    const after = cap.tick(20_000, LOW_POWER.fps);
    expect(after.intervalMs).toBeCloseTo(1000 / 30, 0);
  });
});

describe("FrameCap with AdaptiveResolution", () => {
  const settle = (hz: number, costMs: number, fps = LOW_POWER.fps) => {
    const controller = new AdaptiveResolution();
    for (const draw of drive(new FrameCap(), hz, 60, fps, costMs)) if (draw.loadMs !== null) controller.observe(draw.loadMs);
    return controller.scale;
  };

  it("treats the cap as intended rather than as overload", () => {
    expect(settle(60, 0)).toBe(1);
    expect(settle(50, 0)).toBe(1);
    expect(settle(144, 0)).toBe(1);
    expect(settle(60, 25)).toBe(1);
  });

  it("still steps down when frames miss the cap", () => {
    expect(settle(60, 40)).toBeLessThan(1);
  });

  it("would read the cap as overload without the normalised load", () => {
    const controller = new AdaptiveResolution();
    for (const draw of drive(new FrameCap(), 60, 60, LOW_POWER.fps)) controller.observe(draw.intervalMs);
    expect(controller.scale).toBeLessThan(1);
  });

  it("never feeds idle frames to the controller", () => {
    const controller = new AdaptiveResolution();
    const draws = drive(new FrameCap(), 60, 60, (now) => (Math.floor(now / 5000) % 2 ? LOW_POWER.idleFps : LOW_POWER.fps));
    for (const draw of draws) if (draw.loadMs !== null) controller.observe(draw.loadMs);
    expect(draws.some((d) => d.intervalMs > 100)).toBe(true);
    expect(controller.scale).toBe(1);
  });
});

describe("frameTimes", () => {
  it("keeps the old bounded step as both clocks without low power", () => {
    expect(frameTimes(16, false)).toEqual({ wallSec: 0.016, stepSec: 0.016 });
    expect(frameTimes(250, false)).toEqual({ wallSec: 0.1, stepSec: 0.1 });
    expect(frameTimes(-5, false)).toEqual({ wallSec: 0, stepSec: 0 });
  });

  it("advances the wall clock at real speed at the idle rate while the step stays bounded", () => {
    const draws = drive(new FrameCap(), 60, 10, LOW_POWER.idleFps);
    let wall = 0;
    let step = 0;
    let previous = 0;
    for (const draw of draws) {
      const times = frameTimes(draw.intervalMs, true);
      wall += times.wallSec;
      step += times.stepSec;
      expect(times.stepSec).toBeLessThanOrEqual(0.1);
      previous = draw.nowMs;
    }
    expect(wall).toBeCloseTo((previous + new FrameCap().expectedMs(LOW_POWER.idleFps)) / 1000, 3);
    expect(step).toBeLessThan(wall * 0.9);
  });

  it("caps a single wall-clock jump", () => {
    expect(frameTimes(5000, true).wallSec).toBe(1);
    expect(frameTimes(Number.NaN, true)).toEqual({ wallSec: 0, stepSec: 0 });
  });
});
