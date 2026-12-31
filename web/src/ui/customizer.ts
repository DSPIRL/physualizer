import type { Translator } from "../i18n";
import type { ParamValues } from "../preset/bindings";
import type { Preset, Rgb } from "../preset/format";
import type { PresetEntry } from "../preset/runtime";
import { copyName, type ParamControl, ParamModel, rgbToHex, savedCopy } from "./customizerModel";
import { coarsePointer } from "./dialog";
import { icon } from "./icons";

export interface CustomizerOptions {
  readonly t: Translator;
  readonly entry: PresetEntry;
  readonly initial?: ParamValues;
  readonly canSave: () => boolean;
  readonly onChange: (values: ParamValues) => void;
  readonly onSave: (preset: Preset) => Promise<void>;
  readonly onClose: () => void;
}

interface Row {
  readonly element: HTMLElement;
  readonly show: (value: ParamValues[string]) => void;
  readonly input: HTMLElement;
  readonly reset: HTMLButtonElement;
  readonly changed: HTMLElement;
}

let nextId = 0;

export class CustomizerPanel {
  readonly element: HTMLElement;
  readonly entryId: string;
  private readonly model: ParamModel;
  private readonly opening: ParamValues;
  private readonly rows = new Map<string, Row>();
  private readonly message: HTMLElement;
  private readonly resetAll: HTMLButtonElement;
  private readonly done: HTMLButtonElement;

  constructor(private readonly options: CustomizerOptions) {
    const { t, entry } = options;
    this.entryId = entry.id;
    this.model = new ParamModel(entry.preset);
    this.model.load(options.initial ?? {});
    this.opening = this.model.values;
    const panel = document.createElement("section");
    panel.className = "drawer drawer-right customizer-panel";
    panel.setAttribute("role", "dialog");
    panel.setAttribute("aria-label", t.t("customizer.title", entry.preset.meta.name));
    panel.addEventListener("pointerdown", (event) => event.stopPropagation());
    const header = document.createElement("header");
    header.className = "drawer-header";
    const heading = document.createElement("h2");
    heading.textContent = t.t("customizer.title", entry.preset.meta.name);
    header.append(heading);
    const body = document.createElement("div");
    body.className = "drawer-body";
    if (this.model.controls.length === 0) {
      const empty = document.createElement("p");
      empty.textContent = t.t("customizer.no_params");
      body.append(empty);
    } else {
      const list = document.createElement("div");
      list.className = "params";
      for (const control of this.model.controls) list.append(this.row(control));
      body.append(list);
    }
    const copy = document.createElement("div");
    copy.className = "customizer-copy";
    const nameId = `customizer-name-${++nextId}`;
    const nameLabel = document.createElement("label");
    nameLabel.htmlFor = nameId;
    nameLabel.textContent = t.t("customizer.name");
    const name = document.createElement("input");
    name.type = "text";
    name.id = nameId;
    name.maxLength = 120;
    name.value = copyName(entry.preset.meta.name, (n) => t.t("customizer.copy_name", n));
    this.message = document.createElement("p");
    this.message.className = "customizer-message";
    this.message.setAttribute("role", "status");
    const save = this.button(t.t("customizer.save_as"), () => {
      const chosen = name.value.trim();
      if (!chosen) {
        this.message.textContent = t.t("customizer.name_required");
        return;
      }
      save.disabled = true;
      this.message.textContent = t.t("customizer.saving");
      options
        .onSave(savedCopy(entry.preset, this.model.values, chosen))
        .then(() => {
          this.message.textContent = "";
        })
        .catch((error: unknown) => {
          this.message.textContent = t.t("customizer.save_failed", error instanceof Error ? error.message : String(error));
        })
        .finally(() => {
          save.disabled = !options.canSave();
        });
    });
    if (!options.canSave()) {
      save.disabled = true;
      this.message.textContent = t.t("customizer.no_store");
    }
    const saveRow = document.createElement("div");
    saveRow.className = "row";
    saveRow.append(name, save);
    copy.append(nameLabel, saveRow, this.message);
    body.append(copy);
    const footer = document.createElement("footer");
    footer.className = "drawer-footer";
    this.resetAll = this.button(t.t("customizer.reset"), () => this.reset());
    const cancel = this.button(t.t("customizer.cancel"), () => this.cancel());
    this.done = this.button(t.t("customizer.done"), () => options.onClose());
    this.done.classList.add("primary");
    footer.append(this.resetAll, cancel, this.done);
    panel.append(header, body, footer);
    this.element = panel;
    this.mark();
    queueMicrotask(() => (coarsePointer() ? panel : (panel.querySelector("input, select") as HTMLElement | null))?.focus());
  }

  get values(): ParamValues {
    return this.model.values;
  }

  get changed(): boolean {
    return this.model.changed;
  }

  cancel(): void {
    this.model.load(this.opening);
    this.options.onChange(this.opening);
    this.options.onClose();
  }

  private button(text: string, onClick: () => void): HTMLButtonElement {
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = text;
    button.addEventListener("click", (event) => {
      event.stopPropagation();
      onClick();
    });
    return button;
  }

  private mark(): void {
    for (const control of this.model.controls) {
      const row = this.rows.get(control.id);
      if (!row) continue;
      const modified = this.model.modified(control.id);
      row.element.classList.toggle("modified", modified);
      if (!modified && document.activeElement === row.reset) row.input.focus();
      row.reset.hidden = !modified;
      row.changed.hidden = !modified;
    }
    const stranded = document.activeElement === this.resetAll;
    this.resetAll.disabled = !this.model.changed;
    if (stranded && this.resetAll.disabled) (this.rows.values().next().value?.input ?? this.done).focus();
  }

  private reset(): void {
    this.model.reset();
    for (const control of this.model.controls) this.rows.get(control.id)?.show(control.default);
    this.options.onChange(this.model.values);
    this.mark();
  }

  private resetOne(id: string): void {
    const value = this.model.resetOne(id);
    if (value === null) return;
    this.rows.get(id)?.show(value);
    this.options.onChange(this.model.values);
    this.mark();
  }

  private update(id: string, value: unknown): void {
    const applied = this.model.set(id, value);
    if (applied === null) return;
    this.rows.get(id)?.show(applied);
    this.options.onChange(this.model.values);
    this.mark();
  }

  private row(control: ParamControl): HTMLElement {
    const { t } = this.options;
    const row = document.createElement("div");
    row.className = `param param-${control.type}`;
    const id = `param-${++nextId}`;
    const label = document.createElement("label");
    label.htmlFor = id;
    label.className = "param-label";
    label.textContent = control.label;
    const changed = document.createElement("span");
    changed.className = "visually-hidden";
    changed.textContent = t.t("customizer.changed");
    label.append(" ", changed);
    const reset = document.createElement("button");
    reset.type = "button";
    reset.className = "icon-button param-reset";
    reset.title = t.t("customizer.reset_one", control.label);
    reset.setAttribute("aria-label", t.t("customizer.reset_one", control.label));
    reset.append(icon("refresh", { size: 16 }));
    reset.addEventListener("click", (event) => {
      event.stopPropagation();
      this.resetOne(control.id);
    });
    let input: HTMLElement;
    let show: (value: ParamValues[string]) => void;
    let output: HTMLOutputElement | null = null;
    switch (control.type) {
      case "number": {
        const range = document.createElement("input");
        range.type = "range";
        range.min = String(control.min);
        range.max = String(control.max);
        range.step = String(control.step);
        const value = document.createElement("output");
        value.setAttribute("for", id);
        output = value;
        show = (v) => {
          range.value = String(v);
          value.textContent = String(v);
        };
        range.addEventListener("input", () => this.update(control.id, Number(range.value)));
        input = range;
        break;
      }
      case "colour": {
        const colour = document.createElement("input");
        colour.type = "color";
        show = (v) => {
          if (Array.isArray(v)) colour.value = rgbToHex(v as Rgb);
        };
        colour.addEventListener("input", () => this.update(control.id, colour.value));
        input = colour;
        break;
      }
      case "boolean": {
        const toggle = document.createElement("input");
        toggle.type = "checkbox";
        toggle.setAttribute("role", "switch");
        show = (v) => {
          toggle.checked = v === true;
        };
        toggle.addEventListener("change", () => this.update(control.id, toggle.checked));
        input = toggle;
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
        select.addEventListener("change", () => this.update(control.id, select.value));
        input = select;
        break;
      }
    }
    input.id = id;
    input.className = "param-input";
    show(this.model.get(control.id) ?? control.default);
    row.append(label, input);
    if (output) row.append(output);
    row.append(reset);
    this.rows.set(control.id, { element: row, show, input, reset, changed });
    return row;
  }
}
