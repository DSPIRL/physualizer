import type { ShaderDiagnostic } from "../engine/gl";
import { compile, SchemaError } from "../expr";
import { buildSchema } from "../preset/bindings";
import { ENGINE_CAPABILITIES, PRESET_LIMITS, type Preset, type ValidationError, validatePreset } from "../preset/format";
import { migrate } from "../preset/migrate";
import { layerConfig, type PresetEntry, preparePreset, type RuntimeProblem } from "../preset/runtime";

export const EDITOR_TABS = ["code", "background", "feedback", "post", "json"] as const;
export type EditorTab = (typeof EDITOR_TABS)[number];
export const WORKSPACE_TABS = ["code", "params", "background", "feedback", "post", "json"] as const;
export type WorkspaceTab = (typeof WORKSPACE_TABS)[number];
export const isParamPath = (path: string): boolean => path === "params" || path.startsWith("params.") || path.startsWith("params[");
export const SHADER_TABS = ["background", "feedback", "post"] as const;
export type ShaderTab = (typeof SHADER_TABS)[number];

export interface StudioDiagnostic {
  readonly tab: EditorTab;
  readonly line: number | null;
  readonly column: number | null;
  readonly length: number;
  readonly where: string;
  readonly message: string;
}

export function lineColumnAt(text: string, offset: number): { line: number; column: number } {
  const end = Math.min(Math.max(0, offset), text.length);
  let line = 1;
  let start = 0;
  for (let i = 0; i < end; i++) {
    if (text.charCodeAt(i) === 10) {
      line++;
      start = i + 1;
    }
  }
  return { line, column: end - start + 1 };
}

export function offsetAt(text: string, line: number, column: number): number {
  let offset = 0;
  for (let current = 1; current < line; current++) {
    const next = text.indexOf("\n", offset);
    if (next < 0) return text.length;
    offset = next + 1;
  }
  return Math.min(text.length, offset + Math.max(0, column - 1));
}

export function jsonErrorOffset(text: string, message: string): number | null {
  const position = /position (\d+)/i.exec(message);
  if (position?.[1]) return Math.min(text.length, Number(position[1]));
  const lineColumn = /line (\d+) column (\d+)/i.exec(message);
  if (lineColumn?.[1] && lineColumn[2]) return offsetAt(text, Number(lineColumn[1]), Number(lineColumn[2]));
  if (/unexpected end/i.test(message)) return text.length;
  return null;
}

export function tabForPath(path: string): EditorTab {
  if (path === "code" || path.startsWith("code ") || path.startsWith("code(") || path.startsWith("code (")) return "code";
  for (const tab of SHADER_TABS) {
    if (path === `layers.${tab}.shader`) return tab;
  }
  return "json";
}

function pathSegments(path: string): string[] {
  return path
    .split(/\.|\[(\d+)\]/)
    .filter((s): s is string => s !== undefined && s !== "")
    .filter((s, i) => !(i === 0 && s === "preset"));
}

export function locatePath(text: string, path: string): { offset: number; length: number } | null {
  let offset = 0;
  let found: { offset: number; length: number } | null = null;
  for (const segment of pathSegments(path)) {
    if (/^\d+$/.test(segment)) continue;
    const key = `"${segment}"`;
    const at = text.indexOf(key, offset);
    if (at < 0) break;
    found = { offset: at, length: key.length };
    offset = at + key.length;
  }
  return found;
}

function at(tab: EditorTab, text: string, offset: number | null, length: number, where: string, message: string): StudioDiagnostic {
  if (offset === null) return { tab, line: null, column: null, length: 0, where, message };
  const { line, column } = lineColumnAt(text, offset);
  return { tab, line, column, length: Math.max(1, length), where, message };
}

export function validationDiagnostics(jsonText: string, errors: readonly ValidationError[]): StudioDiagnostic[] {
  return errors.map((error) => {
    const tab = tabForPath(error.path);
    if (tab !== "json") return { tab, line: null, column: null, length: 0, where: error.path, message: error.message };
    const location = locatePath(jsonText, error.path);
    return at("json", jsonText, location?.offset ?? null, location?.length ?? 0, error.path, error.message);
  });
}

export function problemDiagnostic(problem: RuntimeProblem): StudioDiagnostic {
  const code = /^code (\d+):(\d+)$/.exec(problem.where);
  if (code?.[1] && code[2]) {
    return { tab: "code", line: Number(code[1]), column: Number(code[2]), length: 1, where: "code", message: problem.message };
  }
  return { tab: tabForPath(problem.where), line: null, column: null, length: 0, where: problem.where, message: problem.message };
}

export function shaderDiagnostics(tab: ShaderTab, diagnostics: readonly ShaderDiagnostic[]): StudioDiagnostic[] {
  return diagnostics.filter((d) => d.message.replace(/\0/g, "").trim()).map((d) => ({
    tab,
    line: d.line !== null && d.line > 0 ? d.line : null,
    column: d.line !== null && d.line > 0 ? 1 : null,
    length: 0,
    where: `${tab} ${d.stage}${d.line ? `:${d.line}` : ""}`,
    message: d.message,
  }));
}

export type DraftCheck =
  | { readonly ok: true; readonly preset: Preset; readonly diagnostics: readonly StudioDiagnostic[] }
  | { readonly ok: false; readonly preset: Preset | null; readonly diagnostics: readonly StudioDiagnostic[] };

export interface CheckOptions {
  readonly capabilities?: readonly string[];
  readonly id?: string;
}

export function checkDraft(jsonText: string, options: CheckOptions = {}): DraftCheck {
  if (new TextEncoder().encode(jsonText).length > PRESET_LIMITS.maxBytes) {
    return { ok: false, preset: null, diagnostics: [at("json", jsonText, null, 0, "preset", `is larger than ${PRESET_LIMITS.maxBytes / 1024} KiB`)] };
  }
  let value: unknown;
  try {
    value = JSON.parse(jsonText);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { ok: false, preset: null, diagnostics: [at("json", jsonText, jsonErrorOffset(jsonText, message), 1, "JSON", message)] };
  }
  const migrated = migrate(value);
  if (!migrated.ok) return { ok: false, preset: null, diagnostics: [at("json", jsonText, null, 0, "format", migrated.message)] };
  const capabilities = options.capabilities ?? ENGINE_CAPABILITIES;
  const validated = validatePreset(migrated.value, capabilities);
  if (!validated.ok) return { ok: false, preset: null, diagnostics: validationDiagnostics(jsonText, validated.errors) };
  const preset = validated.preset;
  if (preset.code?.trim()) {
    try {
      const result = compile(preset.code, buildSchema(preset));
      if (!result.ok) {
        return {
          ok: false,
          preset,
          diagnostics: result.errors.map((e) => ({ tab: "code", line: e.line, column: e.column, length: e.length, where: `code ${e.line}:${e.column}`, message: e.message })),
        };
      }
    } catch (error) {
      if (!(error instanceof SchemaError)) throw error;
      return { ok: false, preset, diagnostics: [{ tab: "json", line: null, column: null, length: 0, where: "layers", message: error.message }] };
    }
  }
  const entry: PresetEntry = { id: options.id ?? "studio:draft", bundled: false, preset };
  const prepared = preparePreset(entry, { importedShaders: true, capabilities });
  if (!prepared.ok) return { ok: false, preset, diagnostics: prepared.problems.map(problemDiagnostic) };
  return { ok: true, preset, diagnostics: [] };
}

export class ShaderCheck {
  private key: string | null = null;
  private last: readonly StudioDiagnostic[] = [];

  constructor(private readonly compile: (entry: PresetEntry) => readonly StudioDiagnostic[]) {}

  run(entry: PresetEntry): readonly StudioDiagnostic[] {
    const key = JSON.stringify(layerConfig(entry));
    if (key === this.key) return this.last;
    const found = this.compile(entry);
    this.key = key;
    this.last = found;
    return found;
  }
}

export function workspaceCounts(diagnostics: readonly StudioDiagnostic[], withParams: boolean): Record<WorkspaceTab, number> {
  const counts = countByTab(diagnostics);
  const params = withParams ? diagnostics.filter((d) => d.tab === "json" && isParamPath(d.where)).length : 0;
  return { ...counts, json: counts.json - params, params };
}

export function countByTab(diagnostics: readonly StudioDiagnostic[]): Record<EditorTab, number> {
  const counts = Object.fromEntries(EDITOR_TABS.map((tab) => [tab, 0])) as Record<EditorTab, number>;
  for (const d of diagnostics) counts[d.tab]++;
  return counts;
}
