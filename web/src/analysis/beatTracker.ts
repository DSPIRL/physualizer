export interface EstimatedBeat {
  readonly timeSec: number;
  readonly downbeat: boolean;
  readonly confidence: number;
}

export interface BeatTrackerOptions {
  readonly minPeriodSec?: number;
  readonly maxPeriodSec?: number;
  readonly historySec?: number;
  readonly thresholdSec?: number;
  readonly sensitivity?: number;
  readonly minConfidence?: number;
  readonly beatsPerBar?: number;
}

interface Onset {
  readonly timeSec: number;
  readonly strength: number;
}

const CANDIDATES = 120;
const MULTIPLES = 4;
const TOLERANCE = 0.035;
const PREFERRED_PERIOD_SEC = 0.5;
const PRIOR_OCTAVES = 1;
const ONSET_FLOOR = 0.3;
const ONSET_REFRACTORY_SEC = 0.09;
const PHASE_WINDOW = 0.25;
const PHASE_GAIN = 0.35;
const PERIOD_GAIN = 0.15;
const ACCENT_DECAY = 0.85;
const SILENCE_PERIODS = 2.5;

export class BeatTracker {
  readonly minPeriodSec: number;
  readonly maxPeriodSec: number;
  private readonly historySec: number;
  private readonly thresholdSec: number;
  private readonly sensitivity: number;
  private readonly minConfidence: number;
  private readonly beatsPerBar: number;
  private readonly odf: { timeSec: number; value: number }[] = [];
  private readonly onsets: Onset[] = [];
  private lastOnsetSec = -Infinity;
  private nextBeatSec: number | null = null;
  private beatIndex = 0;
  private readonly accents: number[];
  private bassSinceBeat = 0;
  periodSec: number | null = null;
  confidence = 0;

  constructor(options: BeatTrackerOptions = {}) {
    this.minPeriodSec = options.minPeriodSec ?? 60 / 180;
    this.maxPeriodSec = options.maxPeriodSec ?? 60 / 80;
    this.historySec = options.historySec ?? 8;
    this.thresholdSec = options.thresholdSec ?? 1.5;
    this.sensitivity = options.sensitivity ?? 1.4;
    this.minConfidence = options.minConfidence ?? 0.25;
    this.beatsPerBar = options.beatsPerBar ?? 4;
    this.accents = new Array<number>(this.beatsPerBar).fill(0);
  }

  process(timeSec: number, onsetStrength: number, bass = 0): EstimatedBeat[] {
    const value = Number.isFinite(onsetStrength) ? Math.max(0, onsetStrength) : 0;
    this.bassSinceBeat = Math.max(this.bassSinceBeat, Number.isFinite(bass) ? bass : 0);
    this.odf.push({ timeSec, value });
    while (this.odf.length > 0 && (this.odf[0]?.timeSec ?? timeSec) < timeSec - this.thresholdSec) this.odf.shift();
    const onset = this.detectOnset();
    if (onset) this.addOnset(onset);
    return this.emit(timeSec);
  }

  reset(): void {
    this.odf.length = 0;
    this.onsets.length = 0;
    this.lastOnsetSec = -Infinity;
    this.nextBeatSec = null;
    this.periodSec = null;
    this.confidence = 0;
    this.beatIndex = 0;
    this.accents.fill(0);
    this.bassSinceBeat = 0;
  }

  private detectOnset(): Onset | null {
    const n = this.odf.length;
    if (n < 4) return null;
    const previous = this.odf[n - 3];
    const candidate = this.odf[n - 2];
    const current = this.odf[n - 1];
    if (!previous || !candidate || !current) return null;
    if (candidate.value < previous.value || candidate.value < current.value) return null;
    let sum = 0;
    let squares = 0;
    for (const sample of this.odf) {
      sum += sample.value;
      squares += sample.value * sample.value;
    }
    const mean = sum / n;
    const deviation = Math.sqrt(Math.max(0, squares / n - mean * mean));
    const threshold = Math.max(ONSET_FLOOR, mean + this.sensitivity * deviation);
    if (candidate.value < threshold) return null;
    if (candidate.timeSec - this.lastOnsetSec < ONSET_REFRACTORY_SEC) return null;
    this.lastOnsetSec = candidate.timeSec;
    return { timeSec: candidate.timeSec, strength: candidate.value };
  }

  private addOnset(onset: Onset): void {
    this.onsets.push(onset);
    while (this.onsets.length > 0 && (this.onsets[0]?.timeSec ?? 0) < onset.timeSec - this.historySec) {
      this.onsets.shift();
    }
    const estimate = this.estimatePeriod();
    if (estimate) {
      this.confidence = estimate.confidence;
      if (this.periodSec === null || Math.abs(estimate.periodSec - this.periodSec) > this.periodSec * 0.08) {
        this.periodSec = estimate.periodSec;
      } else {
        this.periodSec += (estimate.periodSec - this.periodSec) * PERIOD_GAIN;
      }
    }
    const period = this.periodSec;
    if (period === null) return;
    if (this.nextBeatSec === null) {
      this.nextBeatSec = onset.timeSec;
      return;
    }
    const previousBeat = this.nextBeatSec - period;
    const candidates = [previousBeat, this.nextBeatSec];
    for (const beat of candidates) {
      const error = onset.timeSec - beat;
      if (Math.abs(error) <= period * PHASE_WINDOW) {
        this.nextBeatSec += error * PHASE_GAIN;
        break;
      }
    }
  }

  private estimatePeriod(): { periodSec: number; confidence: number } | null {
    if (this.onsets.length < 4) return null;
    const intervals: { seconds: number; weight: number }[] = [];
    for (let i = 0; i < this.onsets.length; i++) {
      const a = this.onsets[i];
      if (!a) continue;
      for (let j = i + 1; j < this.onsets.length && j <= i + MULTIPLES; j++) {
        const b = this.onsets[j];
        if (!b) continue;
        const seconds = b.timeSec - a.timeSec;
        if (seconds <= this.maxPeriodSec * MULTIPLES) {
          intervals.push({ seconds, weight: Math.sqrt(a.strength * b.strength) });
        }
      }
    }
    if (intervals.length === 0) return null;
    const ratio = this.maxPeriodSec / this.minPeriodSec;
    const scores = new Float64Array(CANDIDATES);
    for (let c = 0; c < CANDIDATES; c++) {
      const period = this.minPeriodSec * Math.pow(ratio, c / (CANDIDATES - 1));
      const prior = Math.log2(period / PREFERRED_PERIOD_SEC);
      let score = 0;
      for (let k = 1; k <= MULTIPLES; k++) {
        const target = k * period;
        const sigma = TOLERANCE * target;
        for (const interval of intervals) {
          const distance = (interval.seconds - target) / sigma;
          if (Math.abs(distance) < 4) score += interval.weight * Math.exp(-(distance * distance) / 2);
        }
      }
      scores[c] = score * Math.exp(-(prior * prior) / (2 * PRIOR_OCTAVES * PRIOR_OCTAVES));
    }
    let best = 0;
    let sum = 0;
    for (let c = 0; c < CANDIDATES; c++) {
      sum += scores[c] ?? 0;
      if ((scores[c] ?? 0) > (scores[best] ?? 0)) best = c;
    }
    const peak = scores[best] ?? 0;
    if (peak <= 0) return null;
    const left = scores[best - 1] ?? peak;
    const right = scores[best + 1] ?? peak;
    const curvature = left - 2 * peak + right;
    const offset = curvature < 0 ? Math.max(-0.5, Math.min(0.5, (0.5 * (left - right)) / curvature)) : 0;
    const periodSec = this.minPeriodSec * Math.pow(ratio, (best + offset) / (CANDIDATES - 1));
    const mean = sum / CANDIDATES;
    return { periodSec, confidence: Math.max(0, Math.min(1, (peak / mean - 1) / 3)) };
  }

  private emit(timeSec: number): EstimatedBeat[] {
    const period = this.periodSec;
    if (period === null || this.nextBeatSec === null) return [];
    if (timeSec - this.lastOnsetSec > period * SILENCE_PERIODS) {
      this.nextBeatSec = null;
      return [];
    }
    const beats: EstimatedBeat[] = [];
    while (this.nextBeatSec !== null && this.nextBeatSec <= timeSec) {
      const position = this.beatIndex % this.beatsPerBar;
      this.accents[position] = (this.accents[position] ?? 0) * ACCENT_DECAY + this.bassSinceBeat;
      this.bassSinceBeat = 0;
      let strongest = 0;
      for (let p = 1; p < this.beatsPerBar; p++) {
        if ((this.accents[p] ?? 0) > (this.accents[strongest] ?? 0)) strongest = p;
      }
      if (this.confidence >= this.minConfidence) {
        beats.push({ timeSec: this.nextBeatSec, downbeat: position === strongest, confidence: this.confidence });
      }
      this.beatIndex++;
      this.nextBeatSec += period;
      if (beats.length > 4) break;
    }
    return beats;
  }
}
