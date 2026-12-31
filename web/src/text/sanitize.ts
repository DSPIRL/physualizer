import { LIMITS } from "../engine/limits";

const LINE_BREAKS = /[\t\n\v\f\r\u0085\u2028\u2029]/g;
const CONTROLS = /[\u0000-\u001f\u007f-\u009f\u00ad\u061c\u180e\u200b\u200e\u200f\u202a-\u202e\u2060-\u2064\u2066-\u206f\ufeff\ufff9-\ufffb]/g;
const NONCHARACTERS = /[\ufdd0-\ufdef\ufffe\uffff]/g;
const SPACES = /[\s\u00a0\u1680\u2000-\u200a\u202f\u205f\u3000]+/g;
export const ELLIPSIS = "\u2026";

let segmenter: Intl.Segmenter | null | undefined;

export function graphemes(text: string): string[] {
  if (segmenter === undefined) {
    segmenter = typeof Intl !== "undefined" && "Segmenter" in Intl ? new Intl.Segmenter(undefined, { granularity: "grapheme" }) : null;
  }
  if (segmenter === null) return Array.from(text);
  return Array.from(segmenter.segment(text), (s) => s.segment);
}

export function truncate(text: string, maxLength: number): string {
  const parts = graphemes(text);
  if (parts.length <= maxLength) return text;
  if (maxLength <= 0) return "";
  return parts.slice(0, Math.max(0, maxLength - 1)).join("").trimEnd() + ELLIPSIS;
}

export function sanitizeText(input: unknown, maxLength: number = LIMITS.maxTextLength): string {
  if (typeof input !== "string" && typeof input !== "number") return "";
  const limit = Math.max(0, Math.min(LIMITS.maxTextLength, Number.isFinite(maxLength) ? Math.floor(maxLength) : LIMITS.maxTextLength));
  let text = typeof input === "number" ? (Number.isFinite(input) ? String(input) : "") : input;
  if (text.length > LIMITS.maxTextLength * 8) text = text.slice(0, LIMITS.maxTextLength * 8);
  text = text
    .toWellFormed()
    .normalize("NFC")
    .replace(LINE_BREAKS, " ")
    .replace(CONTROLS, "")
    .replace(NONCHARACTERS, "")
    .replace(SPACES, " ")
    .trim();
  return truncate(text, limit);
}
