import type { Translator } from "../i18n";

export const MIN_TAPS = 4;
export const MAX_TAPS = 16;
export const MAX_OFFSET_MS = 5_000;
export const MAX_PAIR_US = 400_000;
export const MAX_SPREAD_MS = 80;

export type TapResult = { readonly ok: true; readonly offsetMs: number; readonly taps: number } | { readonly ok: false; readonly reason: "few_taps" | "no_beats" | "uncertain" };

export function clampOffset(ms: number): number {
  return Number.isFinite(ms) ? Math.max(-MAX_OFFSET_MS, Math.min(MAX_OFFSET_MS, Math.round(ms))) : 0;
}

function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? (sorted[middle] ?? 0) : ((sorted[middle - 1] ?? 0) + (sorted[middle] ?? 0)) / 2;
}

export function tapOffset(tapsUs: readonly number[], beatsUs: readonly number[]): TapResult {
  if (tapsUs.length < MIN_TAPS) return { ok: false, reason: "few_taps" };
  if (beatsUs.length < 2) return { ok: false, reason: "no_beats" };
  const beats = [...beatsUs].sort((a, b) => a - b);
  const deltas: number[] = [];
  for (const tap of tapsUs) {
    let best = Infinity;
    for (const beat of beats) if (Math.abs(tap - beat) < Math.abs(best)) best = tap - beat;
    if (Math.abs(best) <= MAX_PAIR_US) deltas.push(best);
  }
  if (deltas.length < MIN_TAPS) return { ok: false, reason: "uncertain" };
  const centre = median(deltas);
  const spreadMs = median(deltas.map((d) => Math.abs(d - centre))) / 1000;
  if (spreadMs > MAX_SPREAD_MS) return { ok: false, reason: "uncertain" };
  return { ok: true, offsetMs: clampOffset(centre / 1000), taps: deltas.length };
}

export class BeatHistory {
  private times: number[] = [];

  constructor(private readonly capacity = 64) {}

  add(timestampUs: number): void {
    if (!Number.isFinite(timestampUs)) return;
    this.times.push(timestampUs);
    if (this.times.length > this.capacity) this.times.shift();
  }

  get values(): readonly number[] {
    return this.times;
  }

  clear(): void {
    this.times = [];
  }
}

export interface TapPanelOptions {
  readonly t: Translator;
  readonly currentOffsetMs: () => number;
  readonly serverNowUs: () => number | null;
  readonly beats: () => readonly number[];
  readonly onPreview: (offsetMs: number) => void;
  readonly onSave: (offsetMs: number) => Promise<void>;
  readonly onClose: () => void;
}

export class TapPanel {
  readonly element: HTMLElement;
  private taps: number[] = [];
  private pending: number;
  private readonly original: number;
  private readonly message: HTMLElement;
  private readonly value: HTMLElement;

  constructor(private readonly options: TapPanelOptions) {
    const { t } = options;
    this.original = options.currentOffsetMs();
    this.pending = this.original;
    const panel = document.createElement("section");
    panel.className = "panel sync-panel";
    panel.setAttribute("role", "dialog");
    panel.setAttribute("aria-label", t.t("sync.title"));
    panel.tabIndex = -1;
    const heading = document.createElement("h2");
    heading.textContent = t.t("sync.title");
    const hint = document.createElement("p");
    hint.textContent = t.t("sync.hint", MIN_TAPS);
    const tap = this.button(t.t("sync.tap"), () => this.tap(), "tap");
    this.message = document.createElement("p");
    this.message.setAttribute("aria-live", "polite");
    this.value = document.createElement("p");
    this.value.className = "sync-value";
    const nudge = document.createElement("div");
    nudge.className = "row";
    nudge.append(
      this.button(t.t("sync.earlier"), () => this.preview(this.pending - 10)),
      this.button(t.t("sync.reset"), () => this.preview(0)),
      this.button(t.t("sync.later"), () => this.preview(this.pending + 10)),
    );
    const actions = document.createElement("div");
    actions.className = "row";
    actions.append(this.button(t.t("sync.save"), () => void this.save(), "primary"), this.button(t.t("sync.cancel"), () => this.cancel()));
    panel.append(heading, hint, tap, this.message, this.value, nudge, actions);
    this.element = panel;
    this.render();
    queueMicrotask(() => panel.focus());
  }

  tap(): void {
    const now = this.options.serverNowUs();
    if (now === null) return;
    this.taps = [...this.taps.slice(-(MAX_TAPS - 1)), now];
    const result = tapOffset(this.taps, this.options.beats());
    const { t } = this.options;
    if (result.ok) {
      this.preview(result.offsetMs);
      this.message.textContent = t.t("sync.result", result.offsetMs);
    } else if (result.reason === "no_beats") this.message.textContent = t.t("sync.no_beats");
    else if (result.reason === "uncertain" && this.taps.length >= MIN_TAPS * 2) {
      this.message.textContent = t.t("sync.uncertain");
      this.taps = [];
    } else this.message.textContent = t.t("sync.taps", this.taps.length);
  }

  cancel(): void {
    this.options.onPreview(this.original);
    this.close();
  }

  private preview(offsetMs: number): void {
    this.pending = clampOffset(offsetMs);
    this.options.onPreview(this.pending);
    this.render();
  }

  private async save(): Promise<void> {
    try {
      await this.options.onSave(this.pending);
      this.close();
    } catch (error) {
      this.message.textContent = error instanceof Error ? error.message : String(error);
    }
  }

  private close(): void {
    this.element.remove();
    this.options.onClose();
  }

  private render(): void {
    this.value.textContent = this.options.t.t("sync.current", this.pending);
  }

  private button(label: string, onClick: () => void, className?: string): HTMLButtonElement {
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = label;
    if (className) button.className = className;
    button.addEventListener("click", (event) => {
      event.stopPropagation();
      onClick();
    });
    return button;
  }
}
