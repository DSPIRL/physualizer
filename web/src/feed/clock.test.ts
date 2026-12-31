import { describe, expect, it } from "vitest";
import { ServerClock, clockSample } from "./clock";

describe("clockSample", () => {
  it("computes offset and one-way delay from the four timestamps", () => {
    expect(clockSample(1_000, 6_000, 6_000, 3_000)).toEqual({ offsetUs: 4_000, delayUs: 1_000 });
  });
});

describe("ServerClock", () => {
  it("has no offset before the first sample", () => {
    const clock = new ServerClock();
    expect(clock.offsetUs).toBeNull();
    expect(clock.toServer(5)).toBeNull();
  });

  it("prefers the lowest-delay sample in its window", () => {
    const clock = new ServerClock({ jumpThresholdUs: 0 });
    clock.add({ offsetUs: 100, delayUs: 50 });
    clock.add({ offsetUs: 900, delayUs: 5 });
    clock.add({ offsetUs: 300, delayUs: 40 });
    expect(clock.offsetUs).toBe(900);
    expect(clock.toServer(1_000)).toBe(1_900);
  });

  it("slews small changes and jumps on large ones", () => {
    const clock = new ServerClock({ window: 1, jumpThresholdUs: 1_000, slewFraction: 0.5 });
    clock.add({ offsetUs: 0, delayUs: 1 });
    clock.add({ offsetUs: 100, delayUs: 1 });
    expect(clock.offsetUs).toBe(50);
    clock.add({ offsetUs: 50_000, delayUs: 1 });
    expect(clock.offsetUs).toBe(50_000);
  });

  it("forgets old samples on restart but keeps its offset until a new one arrives", () => {
    const clock = new ServerClock({ jumpThresholdUs: 1_000 });
    clock.add({ offsetUs: 0, delayUs: 1 });
    clock.restart();
    expect(clock.offsetUs).toBe(0);
    clock.add({ offsetUs: 80_000, delayUs: 30 });
    expect(clock.offsetUs).toBe(80_000);
  });

  it("ignores invalid samples and can be reset", () => {
    const clock = new ServerClock();
    clock.add({ offsetUs: Number.NaN, delayUs: 1 });
    clock.add({ offsetUs: 1, delayUs: -5 });
    expect(clock.offsetUs).toBeNull();
    clock.add({ offsetUs: 7, delayUs: 1 });
    clock.reset();
    expect(clock.offsetUs).toBeNull();
  });
});
