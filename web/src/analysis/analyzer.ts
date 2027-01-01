import { BeatTracker } from "./beatTracker";
import { FeatureExtractor } from "./features";
import type { AnalysisRequest, AnalysisResult } from "./protocol";
import { ServerSpectrumTimeline } from "./serverFeatures";

export interface AnalysisOutput {
  readonly result: AnalysisResult;
  readonly transfer: Transferable[];
}

export class Analyzer {
  private sampleRate = 48_000;
  private extractor = new FeatureExtractor(this.sampleRate);
  private readonly tracker = new BeatTracker();
  private readonly server = new ServerSpectrumTimeline();
  private previousUs: number | null = null;

  handle(request: AnalysisRequest): AnalysisOutput | null {
    switch (request.type) {
      case "configure":
        if (request.sampleRate !== this.sampleRate && request.sampleRate > 0) {
          this.sampleRate = request.sampleRate;
          this.extractor = new FeatureExtractor(this.sampleRate);
          this.tracker.reset();
          this.previousUs = null;
        }
        return null;
      case "feature":
        this.server.add(request.frame);
        return null;
      case "reset":
        this.extractor = new FeatureExtractor(this.sampleRate);
        this.tracker.reset();
        this.previousUs = null;
        return null;
      case "block": {
        const nominalUs = (request.samples.length / this.sampleRate) * 1_000_000;
        const spacingUs = this.previousUs === null ? nominalUs : request.timestampUs - this.previousUs;
        const spanUs = spacingUs > 0 && spacingUs < 2 * nominalUs ? spacingUs : nominalUs;
        this.previousUs = request.timestampUs;
        const bands = this.server.at(request.timestampUs - spanUs / 2);
        const frame = this.extractor.process(request.samples, request.right ?? null, bands);
        const timeSec = request.timestampUs / 1_000_000;
        const beats = this.tracker.process(timeSec, frame.onset, frame.features.levels.bass.value);
        const result: AnalysisResult = {
          type: "features",
          generation: request.generation ?? 0,
          timestampUs: request.timestampUs,
          features: frame.features,
          spectrum: frame.spectrum,
          waveform: frame.waveform,
          beats: beats.map((beat) => ({
            timestampUs: Math.round(beat.timeSec * 1_000_000),
            downbeat: beat.downbeat,
            confidence: beat.confidence,
          })),
          tempoBpm: this.tracker.periodSec ? 60 / this.tracker.periodSec : null,
          beatConfidence: this.tracker.confidence,
        };
        return {
          result,
          transfer: [
            frame.spectrum.buffer,
            frame.waveform.buffer,
            frame.features.bands.value.buffer,
            frame.features.bands.fast.buffer,
            frame.features.bands.slow.buffer,
          ],
        };
      }
    }
  }
}
