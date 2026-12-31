import { describe, expect, it } from "vitest";
import { SPECTROGRAM_PERIOD, SPECTROGRAM_RATE, SPECTROGRAM_ROWS, SpectrogramClock } from "./spectrogram";

describe("SpectrogramClock", () => {
  it("writes one row on the first frame", () => {
    expect(new SpectrogramClock().advance(5)).toBe(1);
  });

  it("writes rows at a fixed rate whatever the frame rate", () => {
    const clock = new SpectrogramClock();
    clock.advance(0);
    let rows = 0;
    for (let frame = 1; frame <= 120; frame++) rows += clock.advance(frame / 120);
    expect(rows).toBe(SPECTROGRAM_RATE);
  });

  it("wraps the row index around the history", () => {
    const clock = new SpectrogramClock();
    const rows = Array.from({ length: SPECTROGRAM_ROWS + 2 }, () => clock.next());
    expect(rows.at(-2)).toBe(0);
    expect(rows.at(-1)).toBe(1);
  });

  it("moves the head smoothly between rows", () => {
    const clock = new SpectrogramClock();
    clock.advance(0);
    clock.next();
    expect(clock.head(0)).toBe(1);
    expect(clock.head(0.5 / SPECTROGRAM_RATE)).toBeCloseTo(1.5);
  });

  it("restarts after time jumps back or skips the whole history", () => {
    const clock = new SpectrogramClock();
    clock.advance(10);
    expect(clock.advance(2)).toBe(1);
    expect(clock.advance(100)).toBe(1);
  });
});

describe("SpectrogramClock head", () => {
  it("keeps counting past the history so travelling lines never jump", () => {
    const clock = new SpectrogramClock();
    clock.advance(0);
    for (let i = 0; i < SPECTROGRAM_ROWS * 3; i++) clock.next();
    expect(clock.head(0)).toBe(SPECTROGRAM_ROWS * 3);
  });

  it("wraps the head only after a period every line spacing divides", () => {
    for (let k = 1; k <= 8; k++) expect(SPECTROGRAM_PERIOD % k).toBe(0);
    expect(SPECTROGRAM_PERIOD % SPECTROGRAM_ROWS).toBe(0);
  });
});
