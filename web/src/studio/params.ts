import type { MessageKey, Translator } from "../i18n";
import type { ParamValues } from "../preset/bindings";
import type { Preset, Rgb } from "../preset/format";
import { type ParamControl, type ParamValue, paramControls, rgbToHex, sanitizeValue } from "../ui/customizerModel";

type Json = Record<string, unknown>;

const isObject = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);

export function draftParams(value: Json | null): Json | null {
  const params = value?.["params"];
  return isObject(params) ? params : null;
}

export function draftControls(valid: Preset | null, value: Json | null): ParamControl[] {
  const params = draftParams(value);
  if (!valid || !params) return [];
  return paramControls(valid).filter((control) => {
    const decl = params[control.id];
    return isObject(decl) && decl["type"] === control.type;
  });
}

export function draftValues(controls: readonly ParamControl[], params: Json | null): ParamValues {
  const out: Record<string, ParamValue> = {};
  for (const control of controls) {
    const decl = params?.[control.id];
    out[control.id] = sanitizeValue(control, isObject(decl) ? decl["default"] : undefined, false);
  }
  return out;
}

export function paramDefaults(preset: Preset): ParamValues {
  return Object.fromEntries(Object.entries(preset.params ?? {}).map(([id, decl]) => [id, decl.default]));
}

export function sameExceptDefaults(a: Preset, b: Preset): boolean {
  const strip = (preset: Preset) => ({
    ...preset,
    params: Object.fromEntries(Object.entries(preset.params ?? {}).map(([id, decl]) => [id, { ...decl, default: null }])),
  });
  return JSON.stringify(strip(a)) === JSON.stringify(strip(b));
}

export type ParamsState =
  | { readonly kind: "controls"; readonly controls: readonly ParamControl[]; readonly values: Json; readonly disabled: boolean }
  | { readonly kind: "message"; readonly message: MessageKey };

interface Row {
  readonly input: HTMLInputElement | HTMLSelectElement;
  readonly show: (value: ParamValue) => void;
}

export const decimals = (step: number): number => {
  if (!Number.isFinite(step) || step <= 0) return 0;
  const [mantissa = "", exponent = "0"] = String(step).toLowerCase().split("e");
  const dot = mantissa.indexOf(".");
  const places = (dot < 0 ? 0 : mantissa.length - dot - 1) - Number(exponent);
  return Math.max(0, Math.min(10, places));
};

export class ParamsView {
  readonly element: HTMLElement;
  private readonly intro: HTMLElement;
  private readonly list: HTMLElement;
  private signature = "";
  private rows = new Map<string, Row>();

  constructor(
    private readonly t: Translator,
    private readonly onChange: (id: string, value: ParamValue) => void,
  ) {
    this.element = document.createElement("div");
    this.element.className = "params-view";
    this.intro = document.createElement("p");
    this.intro.className = "params-intro";
    this.list = document.createElement("div");
    this.list.className = "params-list";
    this.element.append(this.intro, this.list);
  }

  render(state: ParamsState): void {
    if (state.kind === "message" || state.controls.length === 0) {
      const message = state.kind === "message" ? state.message : "studio.params_empty";
      this.signature = message;
      this.rows = new Map();
      this.intro.textContent = this.t.t(message);
      this.list.replaceChildren();
      return;
    }
    const signature = JSON.stringify(state.controls.map((c) => ({ ...c, default: null })));
    if (signature !== this.signature) {
      this.signature = signature;
      this.intro.textContent = this.t.t("studio.params_intro");
      this.rows = new Map();
      this.list.replaceChildren(...state.controls.map((control) => this.row(control)));
    }
    for (const control of state.controls) {
      const row = this.rows.get(control.id);
      if (!row) continue;
      row.input.disabled = state.disabled;
      if (row.input === document.activeElement) continue;
      const raw = state.values[control.id];
      row.show(sanitizeValue(control, isObject(raw) ? raw["default"] : undefined, false));
    }
  }

  private row(control: ParamControl): HTMLElement {
    const id = `studio-param-${control.id}`;
    const row = document.createElement("div");
    row.className = "param-row";
    row.dataset["param"] = control.id;
    const label = document.createElement("label");
    label.htmlFor = id;
    label.textContent = control.label;
    const name = document.createElement("code");
    name.className = "param-id";
    name.textContent = `params.${control.id}`;
    row.append(label);
    let input: HTMLInputElement | HTMLSelectElement;
    let show: (value: ParamValue) => void;
    switch (control.type) {
      case "number": {
        const range = document.createElement("input");
        range.type = "range";
        range.min = String(control.min);
        range.max = String(control.max);
        range.step = String(control.step);
        const output = document.createElement("output");
        output.setAttribute("for", id);
        const places = decimals(control.step);
        show = (v) => {
          range.value = String(v);
          output.textContent = typeof v === "number" ? v.toFixed(places) : "";
        };
        range.addEventListener("input", () => {
          const value = sanitizeValue(control, Number(range.value));
          output.textContent = typeof value === "number" ? value.toFixed(places) : "";
          this.onChange(control.id, value);
        });
        input = range;
        row.append(range, output);
        break;
      }
      case "colour": {
        const colour = document.createElement("input");
        colour.type = "color";
        show = (v) => {
          if (Array.isArray(v)) colour.value = rgbToHex(v as Rgb);
        };
        colour.addEventListener("input", () => this.onChange(control.id, sanitizeValue(control, colour.value)));
        input = colour;
        row.append(colour);
        break;
      }
      case "boolean": {
        const toggle = document.createElement("input");
        toggle.type = "checkbox";
        toggle.setAttribute("role", "switch");
        show = (v) => {
          toggle.checked = v === true;
        };
        toggle.addEventListener("change", () => this.onChange(control.id, toggle.checked));
        input = toggle;
        row.append(toggle);
        break;
      }
      case "choice": {
        const select = document.createElement("select");
        for (const option of control.options) {
          const element = document.createElement("option");
          element.value = option;
          element.textContent = option;
          select.append(element);
        }
        show = (v) => {
          if (typeof v === "string") select.value = v;
        };
        select.addEventListener("change", () => this.onChange(control.id, sanitizeValue(control, select.value)));
        input = select;
        row.append(select);
        break;
      }
    }
    input.id = id;
    input.className = "param-input";
    row.append(name);
    this.rows.set(control.id, { input, show });
    return row;
  }
}
