import { describe, expect, it } from "vitest";
import { SampleRateEstimator } from "./sampleRate";

describe("SampleRateEstimator", () => {
  it("derives the rate from the timestamp step of consecutive blocks", () => {
    const at48 = new SampleRateEstimator();
    [0, 21_333, 42_667, 64_000].forEach((t) => at48.observe(t));
    expect(at48.rate).toBe(48_000);
    const at44 = new SampleRateEstimator();
    [0, 23_220, 46_440, 69_660].forEach((t) => at44.observe(t));
    expect(at44.rate).toBe(44_100);
  });

  it("ignores gaps such as seeks and track changes", () => {
    const estimator = new SampleRateEstimator();
    [0, 21_333, 5_000_000, 5_021_333].forEach((t) => estimator.observe(t));
    expect(estimator.rate).toBe(48_000);
  });
});
