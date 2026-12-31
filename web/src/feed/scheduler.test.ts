import { describe, expect, it } from "vitest";
import { FrameScheduler } from "./scheduler";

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
