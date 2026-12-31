import { describe, expect, it, vi } from "vitest";
import { REFERENCES } from "../../bench/references";
import { cpuWorkloads, fixture, summarize } from "../../bench/workloads";
import { SPECTRUM_BINS, WAVEFORM_POINTS } from "../analysis/features";
import { checkButterchurn } from "../legacy/preset";
import { BUNDLED } from "../preset/bundled";

describe("benchmark workloads", () => {
  it("computes the median and nearest-rank p95 without mutating samples", () => {
    const samples = [4, 1, 3, 2];
    expect(summarize(samples)).toEqual({ samples: 4, medianMs: 2.5, p95Ms: 4, p99Ms: 4 });
    expect(samples).toEqual([4, 1, 3, 2]);
    expect(summarize([1, 2, 3])?.medianMs).toBe(2);
    expect(summarize(Array.from({ length: 100 }, (_, i) => i + 1))?.p95Ms).toBe(95);
    expect(summarize(Array.from({ length: 200 }, (_, i) => i + 1))?.p99Ms).toBe(198);
    expect(summarize([])).toBeNull();
    expect(() => summarize([NaN])).toThrow();
    expect(() => summarize([-1])).toThrow();
  });

  it("covers every bundled preset and runs reproducibly with dynamic code generation blocked", () => {
    vi.stubGlobal("Function", () => { throw new Error("unsafe-eval blocked"); });
    try {
      const a = cpuWorkloads();
      const b = cpuWorkloads();
      const context = fixture();
      expect(context.waveform.length).toBe(WAVEFORM_POINTS * 2);
      expect(context.spectrum.length).toBe(SPECTRUM_BINS);
      for (const entry of BUNDLED.entries) expect(a.some((work) => work.name === `preset/${entry.preset.meta.name}`)).toBe(true);
      for (let frame = 0; frame < 60; frame++) {
        for (const workload of a) workload.step(frame);
        for (const workload of b) workload.step(frame);
      }
      expect(a.map((work) => work.checksum())).toEqual(b.map((work) => work.checksum()));
      expect(a.every((work) => Number.isFinite(work.checksum()))).toBe(true);
      expect(a.find((work) => work.name === "packing/512 vec2 inputs + state + outputs")?.checksum()).toBe(0.5);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("validates every original Butterchurn reference fixture", () => {
    for (const reference of REFERENCES) {
      const problems: string[] = [];
      checkButterchurn(reference.preset, reference.name, (path, message) => problems.push(`${path}: ${message}`));
      expect(problems).toEqual([]);
    }
  });
});
