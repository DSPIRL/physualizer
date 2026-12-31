import { describe, expect, it } from "vitest";
import { sanitizeSwitch, step, SwitchPolicy } from "./policy";

const quiet = { downbeat: false, trackChanged: false };

describe("SwitchPolicy", () => {
  it("never switches by itself in manual mode", () => {
    const policy = new SwitchPolicy(sanitizeSwitch({ mode: "manual" }));
    expect(policy.update(1_000, { downbeat: true, trackChanged: true })).toBe(false);
  });

  it("switches on a timer", () => {
    const policy = new SwitchPolicy(sanitizeSwitch({ mode: "timer", intervalSec: 10 }));
    expect(policy.update(9, quiet)).toBe(false);
    expect(policy.update(1, quiet)).toBe(true);
    policy.switched();
    expect(policy.update(5, quiet)).toBe(false);
  });

  it("switches on track change after a short minimum", () => {
    const policy = new SwitchPolicy(sanitizeSwitch({ mode: "track" }));
    expect(policy.update(1, { downbeat: false, trackChanged: true })).toBe(false);
    expect(policy.update(5, { downbeat: false, trackChanged: true })).toBe(true);
  });

  it("switches on a downbeat only after the minimum interval", () => {
    const policy = new SwitchPolicy(sanitizeSwitch({ mode: "downbeat", intervalSec: 8 }));
    expect(policy.update(4, { downbeat: true, trackChanged: false })).toBe(false);
    expect(policy.update(4, quiet)).toBe(false);
    expect(policy.update(0.1, { downbeat: true, trackChanged: false })).toBe(true);
  });

  it("sanitizes settings", () => {
    expect(sanitizeSwitch({ mode: "chaos", intervalSec: 0.1 })).toMatchObject({ mode: "manual", intervalSec: 5 });
    expect(sanitizeSwitch({ intervalSec: Number.NaN }).intervalSec).toBe(60);
  });

  it("picks a different preset, preferring favourites when asked", () => {
    const ids = ["a", "b", "c", "d"];
    const random = new SwitchPolicy(sanitizeSwitch({ mode: "timer", random: true }));
    for (let i = 0; i < 20; i++) expect(random.pick(ids, "b", new Set(), () => i / 20)).not.toBe("b");
    const favourites = new SwitchPolicy(sanitizeSwitch({ mode: "timer", favouritesOnly: true, random: false }));
    expect(favourites.pick(ids, "c", new Set(["c", "a"]))).toBe("a");
    expect(favourites.pick(ids, "a", new Set())).toBe("b");
    expect(random.pick([], null, new Set())).toBeNull();
    expect(random.pick(["only"], "only", new Set())).toBe("only");
  });

  it("names the preset that follows a removed one in the rotation", () => {
    const ids = ["a", "b", "c", "d"];
    const all = new SwitchPolicy(sanitizeSwitch({ mode: "timer" }));
    expect(all.successor(ids, "b", new Set())).toBe("c");
    expect(all.successor(ids, "d", new Set())).toBe("a");
    expect(all.successor(ids, "gone", new Set())).toBe("a");
    expect(all.successor(["only"], "only", new Set())).toBeNull();
    expect(all.successor([], "x", new Set())).toBeNull();
    const favourites = new SwitchPolicy(sanitizeSwitch({ mode: "timer", favouritesOnly: true }));
    expect(favourites.successor(ids, "b", new Set(["a", "b", "d"]))).toBe("d");
    expect(favourites.successor(ids, "b", new Set(["b"]))).toBe("c");
  });

  it("steps forwards and backwards with wrap-around", () => {
    expect(step(["a", "b", "c"], "c", 1)).toBe("a");
    expect(step(["a", "b", "c"], "a", -1)).toBe("c");
    expect(step(["a"], "missing", -1)).toBe("a");
    expect(step([], null, 1)).toBeNull();
  });
});
