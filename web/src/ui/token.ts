import type { Translator } from "../i18n";
import { openDialog } from "./dialog";
import { icon } from "./icons";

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

export function askForToken(root: HTMLElement, storage: Storage | null, t: Translator, error?: string): Promise<string>;
export function askForToken(root: HTMLElement, storage: Storage | null, t: Translator, error: string | undefined, dismissible: true): Promise<string | null>;
export function askForToken(root: HTMLElement, storage: Storage | null, t: Translator, error?: string, dismissible = false): Promise<string | null> {
  return new Promise((resolve) => {
    const form = document.createElement("form");
    form.className = "token-form";
    const heading = document.createElement("h1");
    heading.textContent = t.t("token.heading");
    const intro = document.createElement("p");
    intro.textContent = t.t("token.intro");
    const hint = document.createElement("p");
    hint.textContent = t.t("token.hint");
    const input = document.createElement("input");
    input.type = "password";
    input.autocomplete = "off";
    input.required = true;
    input.placeholder = t.t("token.placeholder");
    input.setAttribute("aria-label", t.t("token.label"));
    const reveal = document.createElement("button");
    reveal.type = "button";
    reveal.className = "token-reveal";
    const showRevealed = (shown: boolean) => {
      input.type = shown ? "text" : "password";
      reveal.replaceChildren(icon(shown ? "eyeOff" : "eye"));
      reveal.setAttribute("aria-pressed", String(shown));
      reveal.setAttribute("aria-label", t.t(shown ? "token.hide" : "token.show"));
      reveal.title = t.t(shown ? "token.hide" : "token.show");
    };
    showRevealed(false);
    reveal.addEventListener("click", () => showRevealed(input.type === "password"));
    const field = document.createElement("div");
    field.className = "token-field";
    field.append(input, reveal);
    const remember = document.createElement("label");
    const checkbox = document.createElement("input");
    checkbox.type = "checkbox";
    remember.append(checkbox, " ", t.t("token.remember"));
    const submit = document.createElement("button");
    submit.type = "submit";
    submit.textContent = t.t("token.connect");
    form.append(heading, intro, hint);
    if (error) {
      const message = document.createElement("p");
      message.className = "token-error";
      message.textContent = error;
      form.append(message);
    }
    form.append(field, remember, submit);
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
    const dialog = openDialog(
      root,
      form,
      dismissible
        ? {
            onDismiss: () => {
              dialog.close();
              resolve(null);
            },
          }
        : {},
    );
    input.focus();
  });
}
