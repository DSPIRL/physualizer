import type { Translator } from "../i18n";
import type { ParamValues } from "../preset/bindings";
import type { Preset, Rgb } from "../preset/format";
import type { PresetEntry } from "../preset/runtime";
import { copyName, type ParamControl, ParamModel, rgbToHex, savedCopy } from "./customizerModel";

export interface CustomizerOptions {
  readonly t: Translator;
  readonly entry: PresetEntry;
  readonly canSave: () => boolean;
  readonly onChange: (values: ParamValues) => void;
  readonly onSave: (preset: Preset) => Promise<void>;
  readonly onClose: () => void;
}

let nextId = 0;

export class CustomizerPanel {
  readonly element: HTMLElement;
  readonly entryId: string;
  private readonly model: ParamModel;
  private readonly inputs = new Map<string, (value: ParamValues[string]) => void>();
  private readonly message: HTMLElement;

  constructor(private readonly options: CustomizerOptions) {
    const { t, entry } = options;
    this.entryId = entry.id;
    this.model = new ParamModel(entry.preset);
    const panel = document.createElement("section");
    panel.className = "panel customizer-panel";
    panel.setAttribute("role", "dialog");
    panel.setAttribute("aria-label", t.t("customizer.title", entry.preset.meta.name));
    panel.addEventListener("pointerdown", (event) => event.stopPropagation());
    const heading = document.createElement("h2");
    heading.textContent = t.t("customizer.title", entry.preset.meta.name);
    panel.append(heading);
    if (this.model.controls.length === 0) {
      const empty = document.createElement("p");
      empty.textContent = t.t("customizer.no_params");
      panel.append(empty);
    } else {
      const list = document.createElement("div");
      list.className = "params";
      for (const control of this.model.controls) list.append(this.row(control));
      panel.append(list);
    }
    const nameLabel = document.createElement("label");
    nameLabel.className = "param";
    const nameText = document.createElement("span");
    nameText.textContent = t.t("customizer.name");
    const name = document.createElement("input");
    name.type = "text";
    name.maxLength = 120;
    name.value = copyName(entry.preset.meta.name, (n) => t.t("customizer.copy_name", n));
    nameLabel.append(nameText, name);
    this.message = document.createElement("p");
    this.message.className = "customizer-message";
    this.message.setAttribute("role", "status");
    const buttons = document.createElement("div");
    buttons.className = "row";
    const reset = this.button(t.t("customizer.reset"), () => this.reset());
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
    save.classList.add("primary");
    const close = this.button(t.t("customizer.close"), () => options.onClose());
    buttons.append(reset, save, close);
    if (!options.canSave()) {
      save.disabled = true;
      this.message.textContent = t.t("customizer.no_store");
    }
    panel.append(nameLabel, buttons, this.message);
    this.element = panel;
    queueMicrotask(() => (panel.querySelector("input, select") as HTMLElement | null)?.focus());
  }

  get values(): ParamValues {
    return this.model.values;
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

  private reset(): void {
    this.model.reset();
    for (const control of this.model.controls) this.inputs.get(control.id)?.(control.default);
    this.options.onChange(this.model.values);
  }

  private update(id: string, value: unknown): void {
    const applied = this.model.set(id, value);
    if (applied === null) return;
    this.inputs.get(id)?.(applied);
    this.options.onChange(this.model.values);
  }

  private row(control: ParamControl): HTMLElement {
    const row = document.createElement("label");
    row.className = `param param-${control.type}`;
    const id = `param-${++nextId}`;
    row.htmlFor = id;
    const label = document.createElement("span");
    label.textContent = control.label;
    row.append(label);
    switch (control.type) {
      case "number": {
        const input = document.createElement("input");
        input.type = "range";
        input.id = id;
        input.min = String(control.min);
        input.max = String(control.max);
        input.step = String(control.step);
        const output = document.createElement("output");
        output.htmlFor.add(id);
        const show = (value: ParamValues[string]) => {
          input.value = String(value);
          output.textContent = String(value);
        };
        show(control.default);
        input.addEventListener("input", () => this.update(control.id, Number(input.value)));
        this.inputs.set(control.id, show);
        row.append(input, output);
        break;
      }
      case "colour": {
        const input = document.createElement("input");
        input.type = "color";
        input.id = id;
        const show = (value: ParamValues[string]) => {
          if (Array.isArray(value)) input.value = rgbToHex(value as Rgb);
        };
        show(control.default);
        input.addEventListener("input", () => this.update(control.id, input.value));
        this.inputs.set(control.id, show);
        row.append(input);
        break;
      }
      case "boolean": {
        const input = document.createElement("input");
        input.type = "checkbox";
        input.id = id;
        input.setAttribute("role", "switch");
        const show = (value: ParamValues[string]) => {
          input.checked = value === true;
        };
        show(control.default);
        input.addEventListener("change", () => this.update(control.id, input.checked));
        this.inputs.set(control.id, show);
        row.append(input);
        break;
      }
      case "choice": {
        const select = document.createElement("select");
        select.id = id;
        for (const option of control.options) {
          const element = document.createElement("option");
          element.value = option;
          element.textContent = option;
          select.append(element);
        }
        const show = (value: ParamValues[string]) => {
          if (typeof value === "string") select.value = value;
        };
        show(control.default);
        select.addEventListener("change", () => this.update(control.id, select.value));
        this.inputs.set(control.id, show);
        row.append(select);
        break;
      }
    }
    return row;
  }
}
