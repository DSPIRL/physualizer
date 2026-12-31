import { describe, expect, it } from "vitest";
import { DEFAULT_PALETTE } from "./bindings";
import { contrast, ensureContrast, paletteFromServer } from "./palette";

describe("palette", () => {
  it("falls back to defaults without artwork colours", () => {
    expect(paletteFromServer(null)).toEqual(DEFAULT_PALETTE);
  });

  it("maps server colours and keeps minimum contrast against the background", () => {
    const palette = paletteFromServer({ background_dark: [20, 20, 30], primary: [25, 25, 40], accent: [200, 60, 90], on_dark: [30, 30, 30] });
    expect(contrast(palette.primary, palette.background)).toBeGreaterThanOrEqual(3);
    expect(contrast(palette.secondary, palette.background)).toBeGreaterThanOrEqual(3);
    expect(contrast(palette.foreground, palette.background)).toBeGreaterThanOrEqual(4.5);
  });

  it("darkens colours on a light background and ignores broken values", () => {
    expect(contrast(ensureContrast([0.9, 0.9, 0.85], [1, 1, 1], 3), [1, 1, 1])).toBeGreaterThanOrEqual(3);
    expect(paletteFromServer({ primary: [Number.NaN, 0, 0] as unknown as [number, number, number] }).primary).toEqual(DEFAULT_PALETTE.primary);
  });
});
