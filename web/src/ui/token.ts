import type { Translator } from "../i18n";
import { openDialog } from "./dialog";

const STORAGE_KEY = "physualizer.token";

export function rememberedToken(storage: Storage | null): string | null {
  try {
    return storage?.getItem(STORAGE_KEY) ?? null;
  } catch {
    return null;
  }
}

export function forgetToken(storage: Storage | null): void {
  try {
    storage?.removeItem(STORAGE_KEY);
  } catch {
    return;
  }
}

export function askForToken(root: HTMLElement, storage: Storage | null, t: Translator, error?: string): Promise<string> {
  return new Promise((resolve) => {
    const form = document.createElement("form");
    form.className = "token-form";
    const heading = document.createElement("h1");
    heading.textContent = t.t("token.heading");
    const hint = document.createElement("p");
    hint.textContent = t.t("token.hint");
    const input = document.createElement("input");
    input.type = "password";
    input.autocomplete = "off";
    input.required = true;
    input.placeholder = t.t("token.placeholder");
    input.setAttribute("aria-label", t.t("token.label"));
    const remember = document.createElement("label");
    const checkbox = document.createElement("input");
    checkbox.type = "checkbox";
    remember.append(checkbox, " ", t.t("token.remember"));
    const submit = document.createElement("button");
    submit.type = "submit";
    submit.textContent = t.t("token.connect");
    form.append(heading, hint);
    if (error) {
      const message = document.createElement("p");
      message.className = "token-error";
      message.textContent = error;
      form.append(message);
    }
    form.append(input, remember, submit);
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      const token = input.value.trim();
      if (!token) return;
      if (checkbox.checked) {
        try {
          storage?.setItem(STORAGE_KEY, token);
        } catch {
          checkbox.checked = false;
        }
      }
      dialog.close();
      resolve(token);
    });
    form.setAttribute("aria-label", t.t("token.heading"));
    const dialog = openDialog(root, form);
    input.focus();
  });
}
