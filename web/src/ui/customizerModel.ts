import type { ParamValues } from "../preset/bindings";
import type { ParamDecl, Preset, Rgb } from "../preset/format";
import type { PresetEntry } from "../preset/runtime";

export type ParamValue = number | Rgb | boolean | string;

export type ParamControl =
  | { readonly id: string; readonly label: string; readonly type: "number"; readonly min: number; readonly max: number; readonly step: number; readonly default: number }
  | { readonly id: string; readonly label: string; readonly type: "colour"; readonly default: Rgb }
  | { readonly id: string; readonly label: string; readonly type: "boolean"; readonly default: boolean }
  | { readonly id: string; readonly label: string; readonly type: "choice"; readonly options: readonly string[]; readonly default: string };

const clamp = (value: number, min: number, max: number): number => Math.min(max, Math.max(min, value));

export function defaultStep(min: number, max: number): number {
  const span = Math.abs(max - min);
  if (!(span > 0) || !Number.isFinite(span)) return 1;
  return 10 ** Math.floor(Math.log10(span / 100));
}

function control(id: string, decl: ParamDecl): ParamControl {
  const label = decl.label?.trim() || id;
  switch (decl.type) {
    case "number":
      return { id, label, type: "number", min: decl.min, max: decl.max, step: decl.step && decl.step > 0 ? decl.step : defaultStep(decl.min, decl.max), default: decl.default };
    case "colour":
      return { id, label, type: "colour", default: decl.default };
    case "boolean":
      return { id, label, type: "boolean", default: decl.default };
    case "choice":
      return { id, label, type: "choice", options: decl.options, default: decl.default };
  }
}

export function paramControls(preset: Preset): ParamControl[] {
  return Object.entries(preset.params ?? {}).map(([id, decl]) => control(id, decl));
}

export function defaultValues(controls: readonly ParamControl[]): Record<string, ParamValue> {
  return Object.fromEntries(controls.map((c) => [c.id, c.default]));
}

export function sanitizeValue(control: ParamControl, value: unknown, snap = true): ParamValue {
  switch (control.type) {
    case "number": {
      const n = typeof value === "number" ? value : typeof value === "string" ? Number(value) : NaN;
      if (!Number.isFinite(n)) return control.default;
      if (!snap) return clamp(n, control.min, control.max);
      const stepped = control.min + Math.round((clamp(n, control.min, control.max) - control.min) / control.step) * control.step;
      return Number(clamp(stepped, control.min, control.max).toPrecision(12));
    }
    case "colour": {
      if (typeof value === "string") return hexToRgb(value) ?? control.default;
      if (Array.isArray(value) && value.length === 3 && value.every((x) => typeof x === "number" && Number.isFinite(x))) {
        return value.map((x: number) => clamp(x, 0, 1)) as unknown as Rgb;
      }
      return control.default;
    }
    case "boolean":
      return typeof value === "boolean" ? value : control.default;
    case "choice":
      return typeof value === "string" && control.options.includes(value) ? value : control.default;
  }
}

const hexByte = (x: number): string =>
  Math.round(clamp(x, 0, 1) * 255)
    .toString(16)
    .padStart(2, "0");

export function rgbToHex(rgb: Rgb): string {
  return `#${hexByte(rgb[0])}${hexByte(rgb[1])}${hexByte(rgb[2])}`;
}

export function hexToRgb(hex: string): Rgb | null {
  const match = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
  if (!match?.[1]) return null;
  const n = parseInt(match[1], 16);
  const round = (x: number) => Number((x / 255).toFixed(4));
  return [round((n >> 16) & 255), round((n >> 8) & 255), round(n & 255)];
}

export class ParamModel {
  readonly controls: readonly ParamControl[];
  private current: Record<string, ParamValue>;

  constructor(preset: Preset) {
    this.controls = paramControls(preset);
    this.current = defaultValues(this.controls);
  }

  get values(): ParamValues {
    return { ...this.current };
  }

  get changed(): boolean {
    return this.controls.some((c) => !sameValue(this.current[c.id], c.default));
  }

  get(id: string): ParamValue | undefined {
    return this.current[id];
  }

  set(id: string, value: unknown): ParamValue | null {
    const found = this.controls.find((c) => c.id === id);
    if (!found) return null;
    const next = sanitizeValue(found, value);
    this.current = { ...this.current, [id]: next };
    return next;
  }

  modified(id: string): boolean {
    const found = this.controls.find((c) => c.id === id);
    return !!found && !sameValue(this.current[id], found.default);
  }

  load(values: ParamValues): void {
    this.current = Object.fromEntries(this.controls.map((c) => [c.id, c.id in values ? sanitizeValue(c, values[c.id], false) : c.default]));
  }

  resetOne(id: string): ParamValue | null {
    const found = this.controls.find((c) => c.id === id);
    if (!found) return null;
    this.current = { ...this.current, [id]: found.default };
    return found.default;
  }

  reset(): void {
    this.current = defaultValues(this.controls);
  }
}

export interface OpenDrawer {
  readonly entryId: string;
  readonly values: ParamValues;
}

export class ParamSession {
  private readonly saved = new Map<string, ParamValues>();

  get(id: string): ParamValues | undefined {
    return this.saved.get(id);
  }

  has(id: string): boolean {
    return this.saved.has(id);
  }

  keep(id: string, values: ParamValues, changed: boolean): void {
    if (changed) this.saved.set(id, values);
    else this.saved.delete(id);
  }

  forget(id: string): void {
    this.saved.delete(id);
  }

  current(id: string, drawer: OpenDrawer | null | undefined): ParamValues | undefined {
    return drawer && drawer.entryId === id ? drawer.values : this.saved.get(id);
  }
}

export function sameValue(a: ParamValue | undefined, b: ParamValue | undefined): boolean {
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((x, i) => x === b[i]);
  return a === b;
}

function withDefault(decl: ParamDecl, value: ParamValue | undefined): ParamDecl {
  if (value === undefined) return decl;
  switch (decl.type) {
    case "number":
      return typeof value === "number" ? { ...decl, default: clamp(value, decl.min, decl.max) } : decl;
    case "colour":
      return Array.isArray(value) ? { ...decl, default: [...value] as unknown as Rgb } : decl;
    case "boolean":
      return typeof value === "boolean" ? { ...decl, default: value } : decl;
    case "choice":
      return typeof value === "string" && decl.options.includes(value) ? { ...decl, default: value } : decl;
  }
}

export function savedCopy(preset: Preset, values: ParamValues, name: string): Preset {
  const params = preset.params
    ? Object.fromEntries(Object.entries(preset.params).map(([id, decl]) => [id, withDefault(decl, values[id])]))
    : undefined;
  const copy: Preset = {
    ...structuredClone(preset),
    meta: { ...structuredClone(preset.meta), name: name.trim() },
  };
  return params ? { ...copy, params } : copy;
}

export function copyName(name: string, template: (name: string) => string, limit = 120): string {
  return template(name).slice(0, limit);
}

function shaderSources(preset: Preset): string[] {
  const { background, feedback, post } = preset.layers;
  return [background?.shader, feedback?.shader, post?.shader].filter((s): s is string => typeof s === "string" && s.length > 0);
}

export function bundledShaderSet(entries: readonly PresetEntry[]): ReadonlySet<string> {
  return new Set(entries.filter((e) => e.bundled).flatMap((e) => shaderSources(e.preset)));
}

export function usesOnlyBundledShaders(entry: PresetEntry, bundled: ReadonlySet<string>): boolean {
  const sources = shaderSources(entry.preset);
  return sources.length > 0 && sources.every((s) => bundled.has(s));
}
