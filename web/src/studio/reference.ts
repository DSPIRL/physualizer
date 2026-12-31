import { SCALAR_FEATURES } from "../analysis/features";
import type { InputDecl, OutputDecl, Schema } from "../expr";
import { BUILTINS, CONSTANTS } from "../expr/builtins";
import type { MessageKey, Translator } from "../i18n";
import { buildSchema } from "../preset/bindings";
import type { Preset } from "../preset/format";

export const REFERENCE_SECTIONS = ["syntax", "functions", "constants", "inputs", "outputs", "elements"] as const;
export type ReferenceSection = (typeof REFERENCE_SECTIONS)[number];

export interface ReferenceEntry {
  readonly section: ReferenceSection;
  readonly name: string;
  readonly signature: string;
  readonly insert: string;
  readonly caret: number;
  readonly type: string;
  readonly description: string;
}

export const FUNCTION_ARGS: Readonly<Record<string, string>> = {
  abs: "x",
  sign: "x",
  floor: "x",
  ceil: "x",
  round: "x",
  fract: "x",
  sqrt: "x",
  exp: "x",
  log: "x",
  log2: "x",
  sin: "angle",
  cos: "angle",
  tan: "angle",
  asin: "x",
  acos: "x",
  atan: "x",
  atan2: "y, x",
  saturate: "x",
  min: "a, b",
  max: "a, b",
  pow: "x, y",
  mod: "x, y",
  step: "edge, x",
  clamp: "x, lo, hi",
  mix: "a, b, t",
  lerp: "a, b, t",
  smoothstep: "edge0, edge1, x",
  length: "v",
  normalize: "v",
  distance: "a, b",
  dot: "a, b",
  cross: "a, b",
  rotate: "v, angle",
  vec2: "x, y",
  vec3: "x, y, z",
  rgb: "r, g, b",
  colour: "r, g, b",
  hsv: "h, s, v",
  rand: "seed?",
  noise: "p",
  easeIn: "t",
  easeOut: "t",
  easeInOut: "t",
  easeInCubic: "t",
  easeOutCubic: "t",
  easeInOutCubic: "t",
  easeInSine: "t",
  easeOutSine: "t",
  easeInOutSine: "t",
};

const SYNTAX: readonly (readonly [string, string, string])[] = [
  ["state", "state name = value", "state "],
  ["let", "let name = value", "let "],
  ["init", "init { … }", "init {\n  \n}"],
  ["frame", "frame { … }", "frame {\n  \n}"],
  ["each", "each id { … }", "each  {\n  \n}"],
  ["if", "if(condition, a, b)", "if()"],
  ["assign", "name = value", " = "],
];

const SYNTAX_CARET: Readonly<Record<string, number>> = { init: 9, frame: 10, each: 5, if: 3, assign: 0 };

const key = (text: string) => text as MessageKey;
const slug = (name: string) => name.replace(/\./g, "_");

function typeLabel(decl: InputDecl | OutputDecl | "float" | "colour" | string): string {
  if (typeof decl === "string") return decl;
  const length = "length" in decl ? decl.length : undefined;
  return length !== undefined && length > 0 ? `${decl.type}[${length}]` : decl.type;
}

function inputDescription(t: Translator, name: string): string {
  if (name.startsWith("params.")) return t.t("studio.ref.input.param", name.slice("params.".length));
  for (const feature of ["bands", ...SCALAR_FEATURES]) {
    const base = `audio.${feature}`;
    if (name === `${base}_fast`) return t.t("studio.ref.input.fast", t.t(key(`studio.ref.input.${slug(base)}`)));
    if (name === `${base}_slow`) return t.t("studio.ref.input.slow", t.t(key(`studio.ref.input.${slug(base)}`)));
  }
  return t.t(key(`studio.ref.input.${slug(name)}`));
}

function outputDescription(t: Translator, name: string): string {
  const q = /^shader\.q(\d+)$/.exec(name);
  if (q) return t.t("studio.ref.output.shader_q", q[1] ?? "");
  return t.t(key(`studio.ref.output.${slug(name)}`));
}

export function hasFieldDescription(t: Translator, field: string): boolean {
  const message = key(`studio.ref.field.${field}`);
  return t.t(message) !== message;
}

function fieldDescription(t: Translator, owner: string, field: string): string {
  return hasFieldDescription(t, field) ? t.t(key(`studio.ref.field.${field}`)) : t.t("studio.ref.field.other", owner);
}

const plain = (section: ReferenceSection, name: string, type: string, description: string): ReferenceEntry => ({
  section,
  name,
  signature: name,
  insert: name,
  caret: name.length,
  type,
  description,
});

const EMPTY = { format: 1, layers: {} } as unknown as Preset;

function elementOwner(name: string, elements: ReadonlySet<string>): string | null {
  const dot = name.indexOf(".");
  if (dot < 0) return null;
  const owner = name.slice(0, dot);
  return elements.has(owner) ? owner : null;
}

export function referenceEntries(t: Translator, preset: Preset | null): ReferenceEntry[] {
  const out: ReferenceEntry[] = [];
  for (const [name, signature, insert] of SYNTAX) {
    out.push({
      section: "syntax",
      name,
      signature,
      insert,
      caret: SYNTAX_CARET[name] ?? insert.length,
      type: "",
      description: t.t(key(`studio.ref.syntax.${name}`)),
    });
  }
  for (const name of BUILTINS.keys()) {
    const insert = `${name}()`;
    out.push({
      section: "functions",
      name,
      signature: `${name}(${FUNCTION_ARGS[name] ?? ""})`,
      insert,
      caret: name.length + 1,
      type: "",
      description: t.t(key(`studio.ref.fn.${name}`)),
    });
  }
  for (const name of CONSTANTS.keys()) out.push(plain("constants", name, "float", t.t(key(`studio.ref.constant.${name}`))));
  const schema = buildSchema(preset ?? EMPTY);
  const elementIds = new Set((preset?.layers?.scene?.elements ?? []).map((e) => e.id));
  for (const [name, decl] of Object.entries(schema.inputs ?? {})) {
    const owner = elementOwner(name, elementIds);
    if (owner) out.push(plain("elements", name, typeLabel(decl), fieldDescription(t, owner, name.slice(owner.length + 1))));
    else out.push(plain("inputs", name, typeLabel(decl), inputDescription(t, name)));
  }
  for (const [name, decl] of Object.entries(schema.outputs ?? {})) {
    const owner = elementOwner(name, elementIds);
    if (owner) out.push(plain("elements", name, typeLabel(decl), fieldDescription(t, owner, name.slice(owner.length + 1))));
    else out.push(plain("outputs", name, typeLabel(decl), outputDescription(t, name)));
  }
  for (const [kind, decl] of Object.entries(schema.elements ?? {})) {
    const fields: [string, string][] = [
      ...Object.entries(decl.inputs ?? {}).map(([name, d]) => [name, typeLabel(d)] as [string, string]),
      [`${kind}.index`, "float"],
      [`${kind}.count`, "float"],
      ...Object.entries(decl.outputs ?? {}).map(([name, d]) => [name, typeLabel(d)] as [string, string]),
    ];
    for (const [name, type] of fields) {
      out.push(plain("elements", name, type, fieldDescription(t, kind, name.slice(kind.length + 1))));
    }
  }
  return out;
}

export function matches(entry: ReferenceEntry, query: string): boolean {
  const q = query.trim().toLowerCase();
  if (q === "") return true;
  return entry.name.toLowerCase().includes(q) || entry.signature.toLowerCase().includes(q) || entry.description.toLowerCase().includes(q);
}

const SECTION_KEYS: Readonly<Record<ReferenceSection, MessageKey>> = {
  syntax: "studio.ref.section.syntax",
  functions: "studio.ref.section.functions",
  constants: "studio.ref.section.constants",
  inputs: "studio.ref.section.inputs",
  outputs: "studio.ref.section.outputs",
  elements: "studio.ref.section.elements",
};

export const canInsert = (view: string, readOnly: boolean): boolean => view === "code" && !readOnly;

export interface ReferenceTarget {
  readonly editable: () => boolean;
  readonly insert: (text: string, caret: number) => void;
}

export class ReferencePanel {
  readonly element: HTMLDetailsElement;
  private readonly search: HTMLInputElement;
  private readonly list: HTMLElement;
  private readonly status: HTMLElement;
  private readonly hint: HTMLElement;
  private preset: Preset | null = null;
  private built: Preset | null | undefined = undefined;
  private buttons: { entry: ReferenceEntry; item: HTMLElement; button: HTMLButtonElement }[] = [];
  private groups = new Map<ReferenceSection, HTMLElement>();

  constructor(
    private readonly t: Translator,
    private readonly target: ReferenceTarget,
  ) {
    this.element = document.createElement("details");
    this.element.className = "reference";
    const summary = document.createElement("summary");
    summary.textContent = t.t("studio.reference");
    const body = document.createElement("div");
    body.className = "reference-body";
    this.search = document.createElement("input");
    this.search.type = "search";
    this.search.className = "reference-search";
    this.search.placeholder = t.t("studio.reference_search");
    this.search.setAttribute("aria-label", t.t("studio.reference_search"));
    this.search.spellcheck = false;
    this.search.addEventListener("input", () => this.filter());
    this.hint = document.createElement("p");
    this.hint.className = "reference-hint";
    this.hint.textContent = t.t("studio.reference_readonly");
    this.hint.hidden = true;
    this.status = document.createElement("p");
    this.status.className = "reference-status";
    this.status.setAttribute("role", "status");
    this.list = document.createElement("div");
    this.list.className = "reference-list";
    body.append(this.search, this.hint, this.status, this.list);
    this.element.append(summary, body);
    this.element.addEventListener("toggle", () => {
      if (this.element.open) this.refresh();
    });
  }

  setPreset(preset: Preset | null): void {
    this.preset = preset;
    if (this.element.open) this.refresh();
  }

  syncEditable(): void {
    const editable = this.target.editable();
    this.hint.hidden = editable;
    for (const { button } of this.buttons) button.disabled = !editable;
  }

  refresh(): void {
    if (this.built !== this.preset) this.build();
    this.syncEditable();
    this.filter();
  }

  private build(): void {
    this.built = this.preset;
    const entries = referenceEntries(this.t, this.preset);
    this.buttons = [];
    this.groups = new Map();
    const sections: HTMLElement[] = [];
    for (const section of REFERENCE_SECTIONS) {
      const own = entries.filter((e) => e.section === section);
      if (own.length === 0) continue;
      const group = document.createElement("section");
      group.className = "reference-group";
      const heading = document.createElement("h3");
      heading.textContent = this.t.t(SECTION_KEYS[section]);
      const items = document.createElement("ul");
      for (const entry of own) {
        const item = document.createElement("li");
        const button = document.createElement("button");
        button.type = "button";
        button.className = "reference-name";
        button.textContent = entry.signature;
        button.title = this.t.t("studio.reference_insert", entry.name);
        button.addEventListener("click", () => {
          if (this.target.editable()) this.target.insert(entry.insert, entry.caret);
        });
        const meta = document.createElement("span");
        meta.className = "reference-description";
        meta.textContent = entry.description;
        item.append(button);
        if (entry.type !== "") {
          const type = document.createElement("span");
          type.className = "reference-type";
          type.textContent = entry.type;
          item.append(type);
        }
        item.append(meta);
        items.append(item);
        this.buttons.push({ entry, item, button });
      }
      group.append(heading, items);
      this.groups.set(section, group);
      sections.push(group);
    }
    this.list.replaceChildren(...sections);
  }

  private filter(): void {
    const query = this.search.value;
    const shown = new Map<ReferenceSection, number>();
    let total = 0;
    for (const { entry, item } of this.buttons) {
      const ok = matches(entry, query);
      item.hidden = !ok;
      if (ok) {
        total++;
        shown.set(entry.section, (shown.get(entry.section) ?? 0) + 1);
      }
    }
    for (const [section, group] of this.groups) group.hidden = (shown.get(section) ?? 0) === 0;
    this.status.textContent = total === 0 ? this.t.t("studio.reference_empty") : query.trim() === "" ? "" : this.t.t("studio.reference_count", total);
  }
}
