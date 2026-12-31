import type { Translator } from "../i18n";
import { openDialog } from "../ui/dialog";
import type { StudioTemplate } from "./templates";

let nextId = 0;

function panel(title: string): { element: HTMLElement; heading: HTMLElement } {
  const element = document.createElement("section");
  element.className = "panel studio-dialog";
  const heading = document.createElement("h2");
  heading.id = `studio-dialog-${++nextId}`;
  heading.textContent = title;
  element.setAttribute("aria-labelledby", heading.id);
  element.append(heading);
  return { element, heading };
}

function button(label: string, className = ""): HTMLButtonElement {
  const node = document.createElement("button");
  node.type = "button";
  node.textContent = label;
  if (className) node.className = className;
  return node;
}

export interface ConfirmText {
  readonly title: string;
  readonly message: string;
  readonly confirm: string;
  readonly cancel: string;
}

export function confirmDialog(root: HTMLElement, text: ConfirmText): Promise<boolean> {
  return new Promise((resolve) => {
    const { element } = panel(text.title);
    element.setAttribute("role", "alertdialog");
    const message = document.createElement("p");
    message.id = `studio-dialog-${++nextId}`;
    message.textContent = text.message;
    element.setAttribute("aria-describedby", message.id);
    const row = document.createElement("div");
    row.className = "row";
    const cancel = button(text.cancel);
    const confirm = button(text.confirm, "primary");
    row.append(cancel, confirm);
    element.append(message, row);
    const finish = (value: boolean) => {
      handle.close();
      resolve(value);
    };
    cancel.addEventListener("click", () => finish(false));
    confirm.addEventListener("click", () => finish(true));
    const handle = openDialog(root, element, { onDismiss: () => finish(false) });
    cancel.focus();
  });
}

export function chooseTemplate(root: HTMLElement, t: Translator, templates: readonly StudioTemplate[]): Promise<StudioTemplate | null> {
  return new Promise((resolve) => {
    const { element } = panel(t.t("studio.new_title"));
    element.classList.add("template-dialog");
    const intro = document.createElement("p");
    intro.textContent = t.t("studio.new_intro");
    const list = document.createElement("div");
    list.className = "template-list";
    const finish = (value: StudioTemplate | null) => {
      handle.close();
      resolve(value);
    };
    const options = templates.map((template) => {
      const option = button("", "template-option");
      const name = document.createElement("strong");
      name.textContent = t.t(template.name);
      const description = document.createElement("span");
      description.textContent = t.t(template.description);
      option.append(name, description);
      option.dataset["template"] = template.id;
      option.addEventListener("click", () => finish(template));
      list.append(option);
      return option;
    });
    const cancel = button(t.t("studio.cancel"));
    cancel.addEventListener("click", () => finish(null));
    element.append(intro, list, cancel);
    const handle = openDialog(root, element, { onDismiss: () => finish(null) });
    (options[0] ?? cancel).focus();
  });
}
