import { afterEach, describe, expect, it } from "vitest";
import { createTranslator } from "../i18n";
import { checkDraft } from "./diagnostics";
import { chooseTemplate, confirmDialog } from "./dialogs";
import { draftText } from "./draft";
import { AudioMeters, BEAT_RECENT_MS, meterFill } from "./meters";
import { BUILTINS, CONSTANTS } from "../expr/builtins";
import { BUNDLED } from "../preset/bundled";
import type { Preset } from "../preset/format";
import { CodeEditor } from "./editor";
import { FUNCTION_ARGS, ReferencePanel, referenceEntries } from "./reference";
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

describe("audio meters", () => {
  const levels = (v: number) => ({ bass: v, mid: v / 2, treb: 0, rms: 5 });

  it("drives bars with transforms only and skips tiny changes", () => {
    const meters = new AudioMeters(t, () => false);
    const fill = (key: string) => meters.element.querySelector(`[data-meter='${key}'] .meter-fill`) as HTMLElement;
    meters.update(levels(1), 0, 0, 0);
    expect(fill("bass").style.transform).toBe("scaleX(0.500)");
    expect(fill("mid").style.transform).toBe("scaleX(0.250)");
    expect(fill("rms").style.transform).toBe("scaleX(1.000)");
    expect(fill("bass").style.width).toBe("");
    meters.update(levels(1.005), 0, 0, 16);
    expect(fill("bass").style.transform).toBe("scaleX(0.500)");
    meters.update(levels(Number.NaN), 0, 0, 32);
    expect(fill("bass").style.transform).toBe("scaleX(0.000)");
    expect(meterFill(-1)).toBe(0);
    expect(meters.element.textContent).toContain("Treble");
  });

  it("flashes the beat with opacity", () => {
    const meters = new AudioMeters(t, () => false);
    const dot = meters.element.querySelector(".beat-dot") as HTMLElement;
    meters.update(levels(0), 1, 1, 0);
    expect(dot.style.opacity).toBe("1.00");
    meters.update(levels(0), 0, 1, 16);
    expect(dot.style.opacity).toBe("0.15");
  });

  it("shows a static beat indicator when motion is reduced", () => {
    const meters = new AudioMeters(t, () => true);
    const dot = meters.element.querySelector(".beat-dot") as HTMLElement;
    meters.update(levels(0), 1, 0, 0);
    expect(dot.classList.contains("static")).toBe(true);
    expect(dot.style.opacity).toBe("");
    expect(dot.dataset["beat"]).toBe("off");
    meters.update(levels(0), 1, 1, 100);
    expect(dot.dataset["beat"]).toBe("on");
    meters.update(levels(0), 0.2, 1, 200);
    expect(dot.style.opacity).toBe("");
    meters.update(levels(0), 0, 1, 100 + BEAT_RECENT_MS + 1);
    expect(dot.dataset["beat"]).toBe("off");
  });
});

describe("quick reference", () => {
  it("lists every builtin and constant with a signature and description", () => {
    const entries = referenceEntries(t, null);
    for (const name of BUILTINS.keys()) {
      const entry = entries.find((e) => e.section === "functions" && e.name === name);
      expect(entry, name).toBeDefined();
      expect(FUNCTION_ARGS[name], name).toBeDefined();
      expect(entry?.signature).toBe(`${name}(${FUNCTION_ARGS[name]})`);
      expect(entry?.description).not.toContain("studio.");
    }
    for (const name of CONSTANTS.keys()) expect(entries.some((e) => e.section === "constants" && e.name === name)).toBe(true);
    expect(Object.keys(FUNCTION_ARGS).sort()).toEqual([...BUILTINS.keys()].sort());
    for (const word of ["state", "let", "init", "frame", "each", "if"]) expect(entries.some((e) => e.section === "syntax" && e.name === word)).toBe(true);
  });

  it("describes every input, output and element field of the bundled presets and templates", () => {
    const presets = [...BUNDLED.entries.map((e) => e.preset), ...TEMPLATES.map((tpl) => tpl.build("x", "y") as unknown as Preset)];
    for (const preset of presets) {
      for (const entry of referenceEntries(t, preset)) {
        expect(entry.description, `${preset.meta.name} ${entry.name}`).not.toMatch(/studio\.|^Field of/);
      }
    }
    const bars = referenceEntries(t, (TEMPLATES[0]?.build("x", "y") ?? null) as Preset | null);
    expect(bars.some((e) => e.section === "elements" && e.name === "bars.height")).toBe(true);
    expect(bars.some((e) => e.section === "inputs" && e.name === "params.hue")).toBe(true);
    expect(bars.find((e) => e.name === "audio.bands")?.type).toMatch(/^float\[\d+\]$/);
  });

  it("filters, stays non-modal and inserts only when editable", () => {
    let editable = true;
    const inserted: [string, number][] = [];
    const panel = new ReferencePanel(t, { editable: () => editable, insert: (text, caret) => inserted.push([text, caret]) });
    document.body.append(panel.element);
    const summary = panel.element.querySelector("summary") as HTMLElement;
    expect(panel.element.open).toBe(false);
    panel.element.open = true;
    panel.refresh();
    const search = panel.element.querySelector(".reference-search") as HTMLInputElement;
    const visible = () => [...panel.element.querySelectorAll("li")].filter((li) => !li.hidden).map((li) => li.querySelector("button")?.textContent);
    search.value = "smoothstep";
    search.dispatchEvent(new Event("input"));
    expect(visible()).toEqual(["smoothstep(edge0, edge1, x)"]);
    expect(panel.element.querySelector(".reference-status")?.textContent).toBe("1 shown");
    search.value = "zzzz-nothing";
    search.dispatchEvent(new Event("input"));
    expect(visible()).toEqual([]);
    expect(panel.element.querySelector(".reference-status")?.textContent).toBe(t.t("studio.reference_empty"));
    search.value = "clamp";
    search.dispatchEvent(new Event("input"));
    const button = [...panel.element.querySelectorAll<HTMLButtonElement>(".reference-name")].find((b) => b.textContent?.startsWith("clamp("));
    button?.click();
    expect(inserted).toEqual([["clamp()", 6]]);
    editable = false;
    panel.syncEditable();
    expect(button?.disabled).toBe(true);
    expect((panel.element.querySelector(".reference-hint") as HTMLElement).hidden).toBe(false);
    button?.click();
    expect(inserted).toHaveLength(1);
    const tab = press(search, "Tab");
    expect(tab.defaultPrevented).toBe(false);
    expect(summary.tagName).toBe("SUMMARY");
  });

  it("inserts at the cursor of an editable editor", () => {
    const seen: string[] = [];
    const editor = new CodeEditor("Code", (text) => seen.push(text));
    document.body.append(editor.element);
    editor.value = "frame {\n  x = \n}";
    editor.textarea.setSelectionRange(14, 14);
    editor.insert("sin()", 4);
    expect(editor.value).toBe("frame {\n  x = sin()\n}");
    expect(editor.textarea.selectionStart).toBe(18);
    expect(seen).toEqual([editor.value]);
    editor.readOnly = true;
    editor.insert("cos()", 4);
    expect(editor.value).toBe("frame {\n  x = sin()\n}");
    expect(seen).toHaveLength(1);
  });
});
