import { describe, expect, it } from "vitest";
import { BeatTracker, type EstimatedBeat } from "./beatTracker";

const BLOCK_SEC = 1024 / 48_000;

interface Track {
  readonly bpm: number;
  readonly seconds: number;
  readonly accentEvery?: number;
  readonly jitterSec?: number;
  readonly startSec?: number;
}

function feed(tracker: BeatTracker, track: Track, from = 0): EstimatedBeat[] {
  const period = 60 / track.bpm;
  const beats: EstimatedBeat[] = [];
  const blocks = Math.round(track.seconds / BLOCK_SEC);
  let seed = 7;
  const random = () => {
    seed = (seed * 16807) % 2147483647;
    return seed / 2147483647;
  };
  const hits: number[] = [];
  for (let t = track.startSec ?? 0.3; t < track.seconds; t += period) {
    hits.push(t + (random() - 0.5) * 2 * (track.jitterSec ?? 0));
  }
  for (let b = 0; b < blocks; b++) {
    const time = from + b * BLOCK_SEC;
    const local = b * BLOCK_SEC;
    const index = hits.findIndex((h) => h >= local && h < local + BLOCK_SEC);
    const accent = index >= 0 && track.accentEvery && index % track.accentEvery === 0;
    const onset = index >= 0 ? (accent ? 4 : 2.5) : 0.05 + random() * 0.05;
    const bass = index >= 0 ? (accent ? 3 : 1) : 0.2;
    beats.push(...tracker.process(time, onset, bass));
  }
  return beats;
}

const median = (values: number[]) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)] ?? 0;

describe("BeatTracker", () => {
  it("locks onto a steady 120 BPM pulse", () => {
    const tracker = new BeatTracker();
    const beats = feed(tracker, { bpm: 120, seconds: 12 });
    expect(tracker.periodSec).toBeCloseTo(0.5, 1);
    const late = beats.filter((b) => b.timeSec > 6);
    const intervals = late.slice(1).map((b, i) => b.timeSec - (late[i]?.timeSec ?? 0));
    expect(late.length).toBeGreaterThan(9);
    expect(median(intervals)).toBeCloseTo(0.5, 1);
  });

  it("stays aligned with the hits", () => {
    const tracker = new BeatTracker();
    const beats = feed(tracker, { bpm: 100, seconds: 15 });
    const period = 0.6;
    const late = beats.filter((b) => b.timeSec > 8);
    for (const beat of late) {
      const phase = ((beat.timeSec - 0.3) % period + period) % period;
      expect(Math.min(phase, period - phase)).toBeLessThan(0.06);
    }
  });

  it("handles timing jitter and tempos across the range", () => {
    for (const bpm of [85, 128, 170]) {
      const tracker = new BeatTracker();
      feed(tracker, { bpm, seconds: 14, jitterSec: 0.01 });
      expect(60 / (tracker.periodSec ?? 1), `${bpm} BPM`).toBeGreaterThan(bpm * 0.95);
      expect(60 / (tracker.periodSec ?? 1), `${bpm} BPM`).toBeLessThan(bpm * 1.05);
    }
  });

  it("finds the accented beat as the downbeat", () => {
    const tracker = new BeatTracker();
    const beats = feed(tracker, { bpm: 120, seconds: 20, accentEvery: 4 });
    const downbeats = beats.filter((b) => b.downbeat && b.timeSec > 10);
    expect(downbeats.length).toBeGreaterThan(3);
    for (const beat of downbeats) {
      const bar = (((beat.timeSec - 0.3) % 2) + 2) % 2;
      expect(Math.min(bar, 2 - bar)).toBeLessThan(0.08);
    }
  });

  it("has lower confidence for irregular onsets than for a steady pulse", () => {
    const steady = new BeatTracker();
    feed(steady, { bpm: 120, seconds: 12 });
    const irregular = new BeatTracker();
    let seed = 3;
    let next = 0.2;
    for (let t = 0; t < 12; t += BLOCK_SEC) {
      seed = (seed * 16807) % 2147483647;
      const hit = t >= next;
      if (hit) next = t + 0.15 + (seed / 2147483647) * 0.9;
      irregular.process(t, hit ? 2.5 : 0.05, hit ? 1 : 0.2);
    }
    expect(irregular.confidence).toBeLessThan(steady.confidence * 0.7);
  });

  it("manufactures no beats in silence", () => {
    const tracker = new BeatTracker();
    feed(tracker, { bpm: 120, seconds: 8 });
    const quiet: EstimatedBeat[] = [];
    for (let t = 8; t < 14; t += BLOCK_SEC) quiet.push(...tracker.process(t, 0, 0));
    expect(quiet.filter((b) => b.timeSec > 9.5)).toHaveLength(0);
  });

  it("ignores non-finite input and resets cleanly", () => {
    const tracker = new BeatTracker();
    for (let t = 0; t < 2; t += BLOCK_SEC) tracker.process(t, Number.NaN, Infinity);
    feed(tracker, { bpm: 120, seconds: 10 }, 2);
    expect(tracker.periodSec).not.toBeNull();
    tracker.reset();
    expect(tracker.periodSec).toBeNull();
    expect(tracker.process(20, 0)).toEqual([]);
  });
});
