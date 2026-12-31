const KNOWN_RATES = [22_050, 32_000, 44_100, 48_000, 88_200, 96_000, 176_400, 192_000];

export class SampleRateEstimator {
  private previousUs: number | null = null;
  private steps: number[] = [];
  rate = 48_000;

  constructor(private readonly blockSize = 1024) {}

  observe(timestampUs: number): number {
    if (this.previousUs !== null) {
      const step = timestampUs - this.previousUs;
      if (step > 0 && step < 200_000) {
        this.steps.push(step);
        if (this.steps.length > 32) this.steps.shift();
        const sorted = [...this.steps].sort((a, b) => a - b);
        const median = sorted[Math.floor(sorted.length / 2)] ?? step;
        const measured = (this.blockSize * 1_000_000) / median;
        this.rate = KNOWN_RATES.reduce((best, r) =>
          Math.abs(r - measured) < Math.abs(best - measured) ? r : best,
        );
      }
    }
    this.previousUs = timestampUs;
    return this.rate;
  }

  reset(): void {
    this.previousUs = null;
    this.steps = [];
  }
}
