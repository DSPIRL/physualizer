import { describe, expect, it } from "vitest";
import { BeatPulse } from "./beat";

describe("BeatPulse", () => {
  it("jumps to 1 on a beat and decays over time", () => {
    const beat = new BeatPulse(6, 2.5);
    beat.hit(false);
    expect(beat.pulse).toBe(1);
    expect(beat.downbeat).toBe(0);
    beat.advance(0.5);
    expect(beat.pulse).toBeCloseTo(Math.exp(-3));
  });

  it("tracks downbeats separately and resets", () => {
    const beat = new BeatPulse();
    beat.hit(true);
    expect(beat.downbeat).toBe(1);
    beat.reset();
    expect(beat.pulse).toBe(0);
    expect(beat.downbeat).toBe(0);
  });
});
