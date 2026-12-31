import { describe, expect, it } from "vitest";
import { Fft } from "./fft";

const tone = (frequency: number, sampleRate: number, size: number, amplitude = 1) =>
  Float32Array.from({ length: size }, (_, i) => amplitude * Math.sin((2 * Math.PI * frequency * i) / sampleRate));

describe("Fft", () => {
  it("rejects sizes that are not powers of two", () => {
    expect(() => new Fft(1000)).toThrow();
  });

  it("puts a tone's energy in its bin with roughly its amplitude", () => {
    const fft = new Fft(1024);
    const bin = 40;
    const magnitudes = fft.magnitudes(tone((bin * 48_000) / 1024, 48_000, 1024, 0.5));
    let peak = 0;
    magnitudes.forEach((m, i) => {
      if (m > (magnitudes[peak] ?? 0)) peak = i;
    });
    expect(peak).toBe(bin);
    expect(magnitudes[bin]).toBeCloseTo(0.5, 1);
  });

  it("returns zeros for silence", () => {
    const magnitudes = new Fft(256).magnitudes(new Float32Array(256));
    expect(Math.max(...magnitudes)).toBe(0);
  });
});
