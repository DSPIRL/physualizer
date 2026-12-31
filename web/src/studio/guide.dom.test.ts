import { afterEach, describe, expect, it } from "vitest";
import { createTranslator } from "../i18n";
import { checkDraft } from "./diagnostics";
import { chooseTemplate, confirmDialog } from "./dialogs";
import { draftText } from "./draft";
import { TEMPLATES } from "./templates";

const t = createTranslator({ url: "en", storage: null, languages: [] });

const press = (target: EventTarget, key: string, init: KeyboardEventInit = {}) => {
  const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init });
  target.dispatchEvent(event);
  return event;
};

const overlay = () => {
  const root = document.createElement("div");
  document.body.append(root);
  return root;
};

afterEach(() => {
  document.body.replaceChildren();
});

describe("templates", () => {
  it("offers two or three starters that validate and compile", () => {
    expect(TEMPLATES.length).toBeGreaterThanOrEqual(2);
    expect(TEMPLATES.length).toBeLessThanOrEqual(3);
    for (const template of TEMPLATES) {
      const name = t.t(template.name);
      expect(name).not.toBe(template.name);
      expect(t.t(template.description)).not.toBe(template.description);
      const preset = template.build(name, t.t(template.description));
      const result = checkDraft(draftText(preset));
      expect(result.diagnostics).toEqual([]);
      expect(result.ok).toBe(true);
      expect(result.preset?.meta.name).toBe(name);
      expect(Object.keys(result.preset?.params ?? {}).length).toBeGreaterThan(0);
    }
  });
});

describe("studio dialogs", () => {
  const text = { title: "Leave?", message: "Changes are not stored.", confirm: "Leave anyway", cancel: "Cancel" };

  it("confirms, cancels and dismisses with Escape, then returns focus", async () => {
    const root = overlay();
    const opener = document.createElement("button");
    document.body.append(opener);
    opener.focus();
    const first = confirmDialog(root, text);
    const dialog = root.querySelector("[role='alertdialog']") as HTMLElement;
    expect(dialog.getAttribute("aria-modal")).toBe("true");
    expect(dialog.textContent).toContain("Changes are not stored.");
    expect(document.activeElement?.textContent).toBe("Cancel");
    (dialog.querySelector("button.primary") as HTMLButtonElement).click();
    await expect(first).resolves.toBe(true);
    expect(root.children).toHaveLength(0);
    expect(document.activeElement).toBe(opener);

    const second = confirmDialog(root, text);
    (root.querySelector("button:not(.primary)") as HTMLButtonElement).click();
    await expect(second).resolves.toBe(false);

    const third = confirmDialog(root, text);
    press(root.querySelector("[role='alertdialog']") as HTMLElement, "Escape");
    await expect(third).resolves.toBe(false);
  });

  it("keeps Tab inside the dialog", () => {
    const root = overlay();
    void confirmDialog(root, text);
    const buttons = [...root.querySelectorAll("button")];
    buttons[1]?.focus();
    const event = press(buttons[1] as HTMLElement, "Tab");
    expect(event.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(buttons[0]);
  });

  it("lets the user choose a template or cancel", async () => {
    const root = overlay();
    const picked = chooseTemplate(root, t, TEMPLATES);
    const options = [...root.querySelectorAll<HTMLButtonElement>(".template-option")];
    expect(options).toHaveLength(TEMPLATES.length);
    expect(document.activeElement).toBe(options[0]);
    expect(options[1]?.textContent).toContain(t.t(TEMPLATES[1]?.description ?? "studio.new"));
    options[1]?.click();
    await expect(picked).resolves.toBe(TEMPLATES[1]);
    const cancelled = chooseTemplate(root, t, TEMPLATES);
    press(root.querySelector(".template-dialog") as HTMLElement, "Escape");
    await expect(cancelled).resolves.toBeNull();
  });
});
