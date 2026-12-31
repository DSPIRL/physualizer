import type { MessageKey, Translator } from "../i18n";
import { INTENSITIES, type Intensity } from "../preset/format";
import { DEFAULT_IMPORT_INTENSITY, type ImportProblem, type ImportResult, parseImport } from "./import";
import { nameFromFile } from "./preset";

export interface ImportPanelOptions {
  readonly t: Translator;
  readonly save: (preset: Record<string, unknown>) => Promise<{ readonly id: string }>;
  readonly onSaved: (id: string, name: string) => void;
  readonly onClose: () => void;
}

const PROBLEM_KEYS: Readonly<Record<ImportProblem, MessageKey>> = {
  too_large: "legacy.too_large",
  milk_text: "legacy.milk_text",
  invalid_json: "legacy.invalid_json",
  not_butterchurn: "legacy.not_butterchurn",
  invalid: "legacy.invalid",
};

const INTENSITY_KEYS: Readonly<Record<Intensity, MessageKey>> = {
  chill: "legacy.intensity_chill",
  energetic: "legacy.intensity_energetic",
  "high-flash": "legacy.intensity_high_flash",
};

export function problemText(t: Translator, result: Extract<ImportResult, { ok: false }>): string {
  const head = t.t(PROBLEM_KEYS[result.problem]);
  return result.problem === "invalid" ? [head, ...result.details].join("\n") : head;
}

export function importPanel(options: ImportPanelOptions): HTMLElement {
  const { t } = options;
  const panel = document.createElement("section");
  panel.className = "panel legacy-import";
  panel.setAttribute("role", "dialog");
  panel.setAttribute("aria-label", t.t("legacy.title"));
  const heading = document.createElement("h2");
  heading.textContent = t.t("legacy.title");
  const hint = document.createElement("p");
  hint.textContent = t.t("legacy.hint");

  const field = (label: MessageKey, control: HTMLElement): HTMLLabelElement => {
    const wrapper = document.createElement("label");
    wrapper.style.display = "grid";
    wrapper.style.gap = "0.25rem";
    const caption = document.createElement("span");
    caption.textContent = t.t(label);
    wrapper.append(caption, control);
    return wrapper;
  };

  const file = document.createElement("input");
  file.type = "file";
  file.accept = ".json,application/json";
  const drop = document.createElement("p");
  drop.textContent = t.t("legacy.drop");
  drop.style.border = "1px dashed #555";
  drop.style.borderRadius = "6px";
  drop.style.padding = "0.75rem";
  drop.style.textAlign = "center";
  const paste = document.createElement("textarea");
  paste.rows = 4;
  paste.spellcheck = false;
  paste.style.font = "12px ui-monospace, monospace";
  paste.style.background = "#111";
  paste.style.color = "inherit";
  const name = document.createElement("input");
  name.type = "text";
  name.maxLength = 120;
  const intensity = document.createElement("select");
  for (const value of INTENSITIES) {
    const option = document.createElement("option");
    option.value = value;
    option.textContent = t.t(INTENSITY_KEYS[value]);
    option.selected = value === DEFAULT_IMPORT_INTENSITY;
    intensity.append(option);
  }
  const message = document.createElement("p");
  message.setAttribute("role", "status");
  message.style.whiteSpace = "pre-line";
  const row = document.createElement("div");
  row.className = "row";
  const cancel = document.createElement("button");
  cancel.type = "button";
  cancel.textContent = t.t("legacy.cancel");
  const submit = document.createElement("button");
  submit.type = "button";
  submit.className = "primary";
  submit.textContent = t.t("legacy.import");
  row.append(cancel, submit);

  let loaded: { readonly text: string; readonly filename: string } | null = null;
  const take = async (picked: File | undefined) => {
    if (!picked) return;
    if (picked.size > 1024 * 1024) {
      loaded = null;
      message.textContent = t.t("legacy.too_large");
      return;
    }
    loaded = { text: await picked.text(), filename: picked.name };
    paste.value = "";
    if (!name.value.trim()) name.value = nameFromFile(picked.name);
    drop.textContent = picked.name;
    message.textContent = "";
  };
  file.addEventListener("change", () => void take(file.files?.[0]));
  panel.addEventListener("dragover", (event) => {
    event.preventDefault();
    drop.style.borderColor = "#8ab4ff";
  });
  panel.addEventListener("dragleave", () => {
    drop.style.borderColor = "#555";
  });
  panel.addEventListener("drop", (event) => {
    event.preventDefault();
    drop.style.borderColor = "#555";
    void take(event.dataTransfer?.files[0]);
  });
  paste.addEventListener("input", () => {
    if (paste.value.trim()) loaded = null;
  });
  for (const element of [panel, file, paste, name, intensity]) {
    element.addEventListener("keydown", (event) => {
      if (event.key !== "Escape") event.stopPropagation();
    });
  }
  cancel.addEventListener("click", (event) => {
    event.stopPropagation();
    options.onClose();
  });
  submit.addEventListener("click", (event) => {
    event.stopPropagation();
    const text = paste.value.trim() ? paste.value : (loaded?.text ?? "");
    if (!text.trim()) {
      message.textContent = t.t("legacy.empty");
      return;
    }
    const result = parseImport(text, paste.value.trim() ? null : (loaded?.filename ?? null), {
      ...(name.value.trim() ? { name: name.value } : {}),
      intensity: intensity.value as Intensity,
    });
    if (!result.ok) {
      message.textContent = problemText(t, result);
      return;
    }
    submit.disabled = true;
    message.textContent = t.t("legacy.saving");
    const presetName = String((result.preset["meta"] as { name?: unknown } | undefined)?.name ?? "");
    options.save(result.preset).then(
      (saved) => {
        options.onSaved(saved.id, presetName);
        options.onClose();
      },
      (error: unknown) => {
        submit.disabled = false;
        message.textContent = t.t("legacy.save_failed", error instanceof Error ? error.message : String(error));
      },
    );
  });

  panel.append(heading, hint, field("legacy.file", file), drop, field("legacy.paste", paste), field("legacy.name", name), field("legacy.intensity", intensity), message, row);
  queueMicrotask(() => file.focus());
  return panel;
}
