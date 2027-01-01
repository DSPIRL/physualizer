import type { FeatureFrame } from "../feed/protocol";
import type { AudioFeatures } from "./features";

export type AnalysisRequest =
  | { readonly type: "configure"; readonly sampleRate: number }
  | {
      readonly type: "block";
      readonly generation?: number;
      readonly timestampUs: number;
      readonly samples: Float32Array;
      readonly right?: Float32Array;
    }
  | { readonly type: "feature"; readonly frame: FeatureFrame }
  | { readonly type: "reset" };

export interface EstimatedBeatEvent {
  readonly timestampUs: number;
  readonly downbeat: boolean;
  readonly confidence: number;
}

export interface AnalysisResult {
  readonly type: "features";
  readonly generation: number;
  readonly timestampUs: number;
  readonly features: AudioFeatures;
  readonly spectrum: Float32Array;
  readonly waveform: Float32Array;
  readonly beats: readonly EstimatedBeatEvent[];
  readonly tempoBpm: number | null;
  readonly beatConfidence: number;
  readonly serverShare: number;
}
