import { LIMITS } from "../engine/limits";
import type { Rgba } from "../engine/shapes";
import { fontFamilyName } from "./font";
import { ELLIPSIS, graphemes, sanitizeText } from "./sanitize";

export type TextAlign = "left" | "center" | "right";
export type TextBaseline = "top" | "middle" | "bottom";

export interface TextLabelSpec {
  readonly text: unknown;
  readonly x?: number;
  readonly y?: number;
  readonly size?: number;
  readonly color?: Rgba;
  readonly font?: string;
  readonly align?: TextAlign;
  readonly baseline?: TextBaseline;
  readonly maxWidth?: number;
  readonly maxLines?: number;
  readonly rotation?: number;
}

export interface TextLabel {
  readonly text: string;
  readonly x: number;
  readonly y: number;
  readonly size: number;
  readonly color: Rgba;
  readonly font: string | null;
  readonly align: TextAlign;
  readonly baseline: TextBaseline;
  readonly maxWidth: number;
  readonly maxLines: number;
  readonly rotation: number;
}

export const MIN_TEXT_SIZE = 0.005;
export const MAX_TEXT_SIZE = 2;
export const MAX_TEXT_WIDTH = 10;
export const TEXT_EXTENT = 100;

const finite = (value: unknown, fallback: number): number =>
  typeof value === "number" && Number.isFinite(value) ? value : fallback;

const clamp = (value: unknown, min: number, max: number, fallback: number): number =>
  Math.max(min, Math.min(max, finite(value, fallback)));

const ALIGNS: readonly TextAlign[] = ["left", "center", "right"];
const BASELINES: readonly TextBaseline[] = ["top", "middle", "bottom"];

export function sanitizeLabel(spec: TextLabelSpec): TextLabel | null {
  const text = sanitizeText(spec.text);
  if (text.length === 0) return null;
  const color = spec.color;
  const rgba: Rgba = [
    clamp(color?.[0], 0, 1, 1),
    clamp(color?.[1], 0, 1, 1),
    clamp(color?.[2], 0, 1, 1),
    clamp(color?.[3], 0, 1, 1),
  ];
  if (rgba[3] <= 0) return null;
  const font = fontFamilyName(spec.font);
  return {
    text,
    x: clamp(spec.x, -TEXT_EXTENT, TEXT_EXTENT, 0),
    y: clamp(spec.y, -TEXT_EXTENT, TEXT_EXTENT, 0),
    size: clamp(spec.size, MIN_TEXT_SIZE, MAX_TEXT_SIZE, 0.08),
    color: rgba,
    font: font === null ? null : (spec.font ?? "").trim().replace(/\s+/g, " "),
    align: ALIGNS.includes(spec.align as TextAlign) ? (spec.align as TextAlign) : "center",
    baseline: BASELINES.includes(spec.baseline as TextBaseline) ? (spec.baseline as TextBaseline) : "middle",
    maxWidth: clamp(spec.maxWidth, 0, MAX_TEXT_WIDTH, 0),
    maxLines: Math.floor(clamp(spec.maxLines, 1, LIMITS.maxTextLines, 1)),
    rotation: finite(spec.rotation, 0) % (Math.PI * 2),
  };
}

export function sanitizeLabels(specs: readonly TextLabelSpec[]): TextLabel[] {
  const out: TextLabel[] = [];
  if (!Array.isArray(specs)) return out;
  for (const spec of specs) {
    if (out.length >= LIMITS.maxTextLabels) break;
    if (spec === null || typeof spec !== "object") continue;
    const label = sanitizeLabel(spec);
    if (label) out.push(label);
  }
  return out;
}

export type Measure = (text: string) => number;

export interface TextLayout {
  readonly lines: readonly string[];
  readonly widths: readonly number[];
  readonly width: number;
  readonly truncated: boolean;
}

function fitWithEllipsis(text: string, measure: Measure, maxWidth: number): string {
  const parts = graphemes(text);
  let n = parts.length;
  let candidate = text + ELLIPSIS;
  while (n > 0 && measure(candidate) > maxWidth) {
    n--;
    candidate = parts.slice(0, n).join("").trimEnd() + ELLIPSIS;
  }
  return n === 0 ? ELLIPSIS : candidate;
}

function breakWord(word: string, measure: Measure, maxWidth: number): string[] {
  const out: string[] = [];
  let current = "";
  for (const g of graphemes(word)) {
    if (current.length > 0 && measure(current + g) > maxWidth) {
      out.push(current);
      current = g;
    } else current += g;
  }
  if (current.length > 0) out.push(current);
  return out;
}

export function layoutText(text: string, measure: Measure, maxWidth: number, maxLines: number): TextLayout {
  const limit = Number.isFinite(maxWidth) && maxWidth > 0 ? maxWidth : Infinity;
  const lineLimit = Math.max(1, Math.min(LIMITS.maxTextLines, Math.floor(finite(maxLines, 1))));
  const lines: string[] = [];
  let truncated = false;
  if (limit === Infinity) lines.push(text);
  else {
    let current = "";
    for (const word of text.split(" ")) {
      if (word.length === 0) continue;
      const joined = current.length > 0 ? `${current} ${word}` : word;
      if (measure(joined) <= limit) {
        current = joined;
        continue;
      }
      if (current.length > 0) lines.push(current);
      if (measure(word) <= limit) current = word;
      else {
        const pieces = breakWord(word, measure, limit);
        current = pieces.pop() ?? "";
        lines.push(...pieces);
      }
    }
    if (current.length > 0) lines.push(current);
  }
  if (lines.length > lineLimit) {
    lines.length = lineLimit;
    truncated = true;
  }
  const lastIndex = lines.length - 1;
  const last = lines[lastIndex] ?? "";
  if (truncated) lines[lastIndex] = fitWithEllipsis(last, measure, limit);
  else if (measure(last) > limit) {
    lines[lastIndex] = fitWithEllipsis(last, measure, limit);
    truncated = true;
  }
  const widths = lines.map((line) => measure(line));
  return { lines, widths, width: Math.max(0, ...widths), truncated };
}

export function labelKey(label: TextLabel, pixels: number, epoch: number): string {
  const wrap = label.maxWidth > 0 ? Math.round((label.maxWidth / label.size) * 100) : 0;
  return [label.text, label.font ?? "", pixels, wrap, label.maxLines, label.align, epoch].join("\u0000");
}

export function pixelBucket(pixels: number): number {
  const p = clamp(pixels, 4, 256, 16);
  const step = Math.log(1.25);
  return Math.max(4, Math.min(256, Math.round(Math.exp(Math.round(Math.log(p) / step) * step))));
}
