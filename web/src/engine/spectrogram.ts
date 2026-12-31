export const SPECTROGRAM_ROWS = 128;
export const SPECTROGRAM_RATE = 40;
export const SPECTROGRAM_SECONDS = SPECTROGRAM_ROWS / SPECTROGRAM_RATE;
export const SPECTROGRAM_PERIOD = SPECTROGRAM_ROWS * 840;

export class SpectrogramClock {
  private start: number | null = null;
  private last = 0;
  private written = 0;
  private row = 0;

  advance(timeSec: number): number {
    if (this.start === null || timeSec < this.last || timeSec - this.last > SPECTROGRAM_SECONDS) {
      this.start = timeSec;
      this.last = timeSec;
      this.written = 0;
      return 1;
    }
    this.last = timeSec;
    const due = Math.floor((timeSec - this.start) * SPECTROGRAM_RATE + 1e-6);
    const rows = due - this.written;
    this.written = due;
    return rows;
  }

  next(): number {
    const row = this.row % SPECTROGRAM_ROWS;
    this.row = (this.row + 1) % SPECTROGRAM_PERIOD;
    return row;
  }

  head(timeSec: number): number {
    if (this.start === null) return this.row;
    const phase = (timeSec - this.start) * SPECTROGRAM_RATE - this.written;
    return this.row + Math.min(1, Math.max(0, phase));
  }
}
