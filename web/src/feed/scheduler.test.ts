import { describe, expect, it } from "vitest";
import { Freshness, FrameScheduler } from "./scheduler";

const at = (timestampUs: number) => ({ timestampUs });

describe("FrameScheduler", () => {
  it("releases every due frame in timestamp order", () => {
    const scheduler = new FrameScheduler();
    scheduler.push(at(10));
    scheduler.push(at(30));
    scheduler.push(at(20));
    scheduler.push(at(40));
    expect(scheduler.drainDue(30).map((f) => f.timestampUs)).toEqual([10, 20, 30]);
    expect(scheduler.size).toBe(1);
    expect(scheduler.drainDue(35)).toEqual([]);
  });

  it("drops frames that are too late to show", () => {
    const scheduler = new FrameScheduler({ maxLateUs: 100 });
    scheduler.push(at(0));
    scheduler.push(at(950));
    expect(scheduler.drainDue(1_000).map((f) => f.timestampUs)).toEqual([950]);
    expect(scheduler.size).toBe(0);
  });

  it("keeps only the newest frames beyond its capacity", () => {
    const scheduler = new FrameScheduler({ capacity: 2 });
    [1, 2, 3].forEach((t) => scheduler.push(at(t)));
    expect(scheduler.drainDue(10).map((f) => f.timestampUs)).toEqual([2, 3]);
  });

  it("can be cleared", () => {
    const scheduler = new FrameScheduler();
    scheduler.push(at(1));
    scheduler.clear();
    expect(scheduler.size).toBe(0);
  });
});

describe("Freshness", () => {
  it("expires once when the newest block is older than the limit, and recovers", () => {
    const fresh = new Freshness(1_000_000);
    expect(fresh.expired(5_000_000)).toBe(false);
    fresh.note(2_000_000);
    fresh.note(1_500_000);
    expect(fresh.expired(3_000_000)).toBe(false);
    expect(fresh.expired(3_000_001)).toBe(true);
    expect(fresh.expired(9_000_000)).toBe(false);
    fresh.note(9_000_000);
    expect(fresh.expired(9_500_000)).toBe(false);
  });
});
