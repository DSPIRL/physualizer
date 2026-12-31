import { MAX_PRESET_BYTES } from "../presets/api";
import type { Preset } from "../preset/format";
import { type CheckOptions, checkDraft } from "./diagnostics";

export type ImportResult =
  | { readonly ok: true; readonly preset: Preset }
  | { readonly ok: false; readonly error: "too_large" | "invalid_json" | "invalid"; readonly detail: string };

export async function readImport(file: Blob, options: CheckOptions = {}): Promise<ImportResult> {
  if (file.size > MAX_PRESET_BYTES) return { ok: false, error: "too_large", detail: String(Math.round(MAX_PRESET_BYTES / 1024)) };
  const text = await file.text();
  try {
    JSON.parse(text);
  } catch (error) {
    return { ok: false, error: "invalid_json", detail: error instanceof Error ? error.message : String(error) };
  }
  const result = checkDraft(text, options);
  if (!result.ok || !result.preset) {
    const first = result.diagnostics[0];
    return { ok: false, error: "invalid", detail: first ? `${first.where}: ${first.message}` : "" };
  }
  return { ok: true, preset: result.preset };
}

const hasFiles = (event: DragEvent) => [...(event.dataTransfer?.types ?? [])].includes("Files");

export function bindFileDrop(target: HTMLElement, onFile: (file: File) => void, enabled: () => boolean = () => true): () => void {
  let depth = 0;
  const reset = () => {
    depth = 0;
    target.classList.remove("dropping");
  };
  const enter = (event: DragEvent) => {
    if (!hasFiles(event) || !enabled()) return;
    event.preventDefault();
    depth++;
    target.classList.add("dropping");
  };
  const over = (event: DragEvent) => {
    if (!hasFiles(event) || !enabled()) return;
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = "copy";
  };
  const leave = (event: DragEvent) => {
    if (!hasFiles(event)) return;
    depth = Math.max(0, depth - 1);
    if (depth === 0) target.classList.remove("dropping");
  };
  const drop = (event: DragEvent) => {
    if (!hasFiles(event)) return;
    event.preventDefault();
    reset();
    if (!enabled()) return;
    const file = event.dataTransfer?.files[0];
    if (file) onFile(file);
  };
  target.addEventListener("dragenter", enter);
  target.addEventListener("dragover", over);
  target.addEventListener("dragleave", leave);
  target.addEventListener("drop", drop);
  return () => {
    target.removeEventListener("dragenter", enter);
    target.removeEventListener("dragover", over);
    target.removeEventListener("dragleave", leave);
    target.removeEventListener("drop", drop);
    reset();
  };
}
