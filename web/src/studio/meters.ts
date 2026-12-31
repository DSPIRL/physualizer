import type { MessageKey, Translator } from "../i18n";

export const METER_KEYS = ["bass", "mid", "treb", "rms"] as const;
export type MeterKey = (typeof METER_KEYS)[number];
export type MeterLevels = Readonly<Record<MeterKey, number>>;

const LABELS: Readonly<Record<MeterKey, MessageKey>> = {
  bass: "studio.meter_bass",
  mid: "studio.meter_mid",
  treb: "studio.meter_treb",
  rms: "studio.meter_volume",
};

export const BEAT_RECENT_MS = 1200;
const LEVEL_STEP = 0.01;
const PULSE_STEP = 0.05;

export function meterFill(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(1, Math.max(0, value / 2));
}

export class AudioMeters {
  readonly element: HTMLElement;
  private readonly fills = new Map<MeterKey, HTMLElement>();
  private readonly shown = new Map<MeterKey, number>();
  private readonly beat: HTMLElement;
  private shownPulse = -1;
  private lastCount = -1;
  private lastBeatMs = Number.NEGATIVE_INFINITY;
  private recent: boolean | null = null;
  private reduced: boolean | null = null;

  constructor(
    t: Translator,
    private readonly reducedMotion: () => boolean,
  ) {
    this.element = document.createElement("div");
    this.element.className = "meters";
    this.element.setAttribute("role", "group");
    this.element.setAttribute("aria-label", t.t("studio.meters"));
    for (const key of METER_KEYS) {
      const meter = document.createElement("div");
      meter.className = "meter";
      meter.dataset["meter"] = key;
      const label = document.createElement("span");
      label.className = "meter-label";
      label.textContent = t.t(LABELS[key]);
      const track = document.createElement("span");
      track.className = "meter-track";
      track.setAttribute("aria-hidden", "true");
      const fill = document.createElement("span");
      fill.className = "meter-fill";
      fill.style.transform = "scaleX(0)";
      track.append(fill);
      meter.append(label, track);
      this.fills.set(key, fill);
      this.element.append(meter);
    }
    const beat = document.createElement("div");
    beat.className = "meter meter-beat";
    const label = document.createElement("span");
    label.className = "meter-label";
    label.textContent = t.t("studio.meter_beat");
    this.beat = document.createElement("span");
    this.beat.className = "beat-dot";
    this.beat.setAttribute("aria-hidden", "true");
    beat.append(this.beat, label);
    this.element.append(beat);
  }

  update(levels: MeterLevels, pulse: number, beatCount: number, nowMs: number): void {
    for (const key of METER_KEYS) {
      const value = meterFill(levels[key]);
      const previous = this.shown.get(key);
      if (previous !== undefined && Math.abs(previous - value) < LEVEL_STEP) continue;
      this.shown.set(key, value);
      const fill = this.fills.get(key);
      if (fill) fill.style.transform = `scaleX(${value.toFixed(3)})`;
    }
    if (beatCount !== this.lastCount) {
      if (this.lastCount >= 0) this.lastBeatMs = nowMs;
      this.lastCount = beatCount;
    }
    const reduced = this.reducedMotion();
    if (reduced !== this.reduced) {
      this.reduced = reduced;
      this.beat.classList.toggle("static", reduced);
      this.shownPulse = -1;
      this.recent = null;
      this.beat.style.opacity = "";
    }
    if (reduced) {
      const recent = nowMs - this.lastBeatMs < BEAT_RECENT_MS;
      if (recent !== this.recent) {
        this.recent = recent;
        this.beat.dataset["beat"] = recent ? "on" : "off";
      }
      return;
    }
    const opacity = Math.round(Math.min(1, Math.max(0, pulse)) / PULSE_STEP) * PULSE_STEP;
    if (opacity === this.shownPulse) return;
    this.shownPulse = opacity;
    this.beat.style.opacity = (0.15 + 0.85 * opacity).toFixed(2);
  }
}
