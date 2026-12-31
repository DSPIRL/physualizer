import { afterEach, describe, expect, it } from "vitest";
import { createTranslator } from "../i18n";
import { checkDraft, isParamPath, type StudioDiagnostic, WORKSPACE_TABS, workspaceCounts, type WorkspaceTab } from "./diagnostics";
import { chooseTemplate, confirmDialog } from "./dialogs";
import { Draft, draftText } from "./draft";
import { bindFileDrop, readImport } from "./importer";
import { TabStrip, tabState } from "./layout";
import { MAX_PRESET_BYTES } from "../presets/api";
import { AudioMeters, BEAT_RECENT_MS, meterFill } from "./meters";
import { BUILTINS, CONSTANTS } from "../expr/builtins";
import { BUNDLED } from "../preset/bundled";
import type { Preset } from "../preset/format";
import { CodeEditor } from "./editor";
import { decimals, draftControls, draftValues, paramDefaults, ParamsView, sameExceptDefaults } from "./params";
import { canInsert, FUNCTION_ARGS, ReferencePanel, referenceEntries } from "./reference";
import { leaveIsSafe, StudioDocument } from "./session";
import { TEMPLATES } from "./templates";
import { presetAddress, UnloadGuard, untitledAtRisk } from "./untitled";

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
      const preset = template.build(name, t.t(template.description), (key) => t.t(key));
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
    const presets = [...BUNDLED.entries.map((e) => e.preset), ...TEMPLATES.map((tpl) => tpl.build("x", "y", (key) => t.t(key)) as unknown as Preset)];
    for (const preset of presets) {
      for (const entry of referenceEntries(t, preset)) {
        expect(entry.description, `${preset.meta.name} ${entry.name}`).not.toMatch(/studio\.|^Field of/);
      }
    }
    const bars = referenceEntries(t, (TEMPLATES[0]?.build("x", "y", (key) => t.t(key)) ?? null) as Preset | null);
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

describe("params view", () => {
  const preset = () => TEMPLATES.find((tpl) => tpl.id === "feedback_trails")?.build("x", "y", (key) => t.t(key)) as unknown as Preset & Record<string, unknown>;

  it("sets a param default through the draft", () => {
    const draft = new Draft(preset());
    expect(draft.setParamDefault("spin", 0.5)).toBe(true);
    expect((JSON.parse(draft.json) as { params: { spin: { default: number } } }).params.spin.default).toBe(0.5);
    expect(draft.setParamDefault("missing", 1)).toBe(false);
    const broken = new Draft(preset());
    broken.setText("json", "{");
    expect(broken.setParamDefault("spin", 1)).toBe(false);
  });

  it("builds controls only for params the draft still declares with the same type", () => {
    const valid = preset();
    const value = structuredClone(valid) as Record<string, unknown>;
    expect(draftControls(valid, value).map((c) => c.id)).toEqual(["spin", "trails"]);
    (value["params"] as Record<string, unknown>)["trails"] = { type: "number", min: 0, max: 1, default: 0 };
    expect(draftControls(valid, value).map((c) => c.id)).toEqual(["spin"]);
    expect(draftControls(null, value)).toEqual([]);
  });

  it("renders controls, reports edits and keeps the focused control", () => {
    const changes: [string, unknown][] = [];
    const view = new ParamsView(t, (id, value) => changes.push([id, value]));
    document.body.append(view.element);
    const valid = preset();
    const values = structuredClone(valid.params) as Record<string, unknown>;
    view.render({ kind: "controls", controls: draftControls(valid, valid as unknown as Record<string, unknown>), values, disabled: false });
    const range = view.element.querySelector("input[type='range']") as HTMLInputElement;
    const toggle = view.element.querySelector("input[type='checkbox']") as HTMLInputElement;
    expect(view.element.querySelectorAll(".param-row")).toHaveLength(2);
    expect(view.element.textContent).toContain("params.spin");
    range.value = "0.7";
    range.dispatchEvent(new Event("input"));
    toggle.checked = !toggle.checked;
    toggle.dispatchEvent(new Event("change"));
    expect(changes).toEqual([["spin", 0.7], ["trails", toggle.checked]]);
    range.focus();
    (values["spin"] as Record<string, unknown>)["default"] = 0.2;
    view.render({ kind: "controls", controls: draftControls(valid, valid as unknown as Record<string, unknown>), values, disabled: true });
    expect(view.element.querySelector("input[type='range']")).toBe(range);
    expect(range.value).toBe("0.7");
    expect(range.disabled).toBe(true);
    expect(toggle.disabled).toBe(true);
    view.render({ kind: "message", message: "studio.params_unavailable" });
    expect(view.element.querySelectorAll(".param-row")).toHaveLength(0);
    expect(view.element.textContent).toBe(t.t("studio.params_unavailable"));
    view.render({ kind: "controls", controls: [], values: {}, disabled: false });
    expect(view.element.textContent).toBe(t.t("studio.params_empty"));
  });

  it("adds a Params tab with its own error count", () => {
    expect(tabState("params", () => true, { params: 2 })).toEqual({ layer: null, errors: 2 });
    expect(isParamPath("params.spin.default")).toBe(true);
    expect(isParamPath("paramsx")).toBe(false);
    const strip = new TabStrip<WorkspaceTab>(WORKSPACE_TABS, "t", () => undefined);
    expect([...strip.element.querySelectorAll("[role='tab']")].map((b) => b.id)).toContain("t-params");
  });
});

describe("import", () => {
  const file = (text: string, name = "x.physualizer.json") => new File([text], name, { type: "application/json" });
  const valid = () => draftText(TEMPLATES[0]?.build("Imported", "A test", (key) => t.t(key)));

  it("accepts a valid preset", async () => {
    const result = await readImport(file(valid()));
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.preset.meta.name).toBe("Imported");
  });

  it("rejects invalid JSON, the wrong schema and files over the viewer limit", async () => {
    expect(await readImport(file("{ nope"))).toMatchObject({ ok: false, error: "invalid_json" });
    const wrong = await readImport(file(JSON.stringify({ format: 1, meta: { name: "x" }, layers: { scene: { elements: [{ type: "nope", id: "a" }] } } })));
    expect(wrong).toMatchObject({ ok: false, error: "invalid" });
    if (!wrong.ok) expect(wrong.detail).not.toBe("");
    expect(await readImport(file(JSON.stringify([1, 2])))).toMatchObject({ ok: false, error: "invalid" });
    const big = await readImport(file(" ".repeat(MAX_PRESET_BYTES + 1)));
    expect(big).toEqual({ ok: false, error: "too_large", detail: "256" });
  });

  it("takes the first dropped file only when enabled", () => {
    const target = document.createElement("div");
    document.body.append(target);
    const seen: string[] = [];
    let enabled = true;
    const stop = bindFileDrop(target, (f) => seen.push(f.name), () => enabled);
    const drag = (type: string, files: File[] = []) => {
      const event = new Event(type, { bubbles: true, cancelable: true }) as DragEvent;
      Object.defineProperty(event, "dataTransfer", { value: { types: ["Files"], files, dropEffect: "none" } });
      target.dispatchEvent(event);
      return event;
    };
    expect(drag("dragenter").defaultPrevented).toBe(true);
    expect(target.classList.contains("dropping")).toBe(true);
    expect(drag("dragover").defaultPrevented).toBe(true);
    drag("drop", [file("{}", "a.json"), file("{}", "b.json")]);
    expect(seen).toEqual(["a.json"]);
    expect(target.classList.contains("dropping")).toBe(false);
    enabled = false;
    expect(drag("dragover").defaultPrevented).toBe(false);
    drag("drop", [file("{}", "c.json")]);
    expect(seen).toEqual(["a.json"]);
    stop();
    enabled = true;
    drag("drop", [file("{}", "d.json")]);
    expect(seen).toEqual(["a.json"]);
  });
});

describe("leaving an untitled preset", () => {
  it("asks before dropping edits that were never stored", () => {
    expect(leaveIsSafe("skipped", { dirty: true, baseId: null })).toBe(false);
    expect(leaveIsSafe("skipped", { dirty: false, baseId: null })).toBe(true);
    expect(leaveIsSafe("skipped", { dirty: false, baseId: "bundled:orbit" })).toBe(true);
    expect(leaveIsSafe("ok", { dirty: true, baseId: "bundled:orbit" })).toBe(true);
    expect(leaveIsSafe("conflict", { dirty: true, baseId: "bundled:orbit" })).toBe(false);
    expect(leaveIsSafe("failed", { dirty: true, baseId: "bundled:orbit" })).toBe(false);
  });
});

describe("untitled presets", () => {
  it("drops only the preset param from the address", () => {
    const base = "http://x/studio.html?flags=-particles&preset=bundled%3Aorbit&lang=de#top";
    const cleared = presetAddress(base, null);
    expect(cleared.searchParams.has("preset")).toBe(false);
    expect(cleared.searchParams.get("flags")).toBe("-particles");
    expect(cleared.searchParams.get("lang")).toBe("de");
    expect(cleared.hash).toBe("#top");
    expect(presetAddress(base, "user:1").searchParams.get("preset")).toBe("user:1");
  });

  it("warns on unload only while an untitled preset has unsaved edits", () => {
    expect(untitledAtRisk({ dirty: true, baseId: null })).toBe(true);
    expect(untitledAtRisk({ dirty: false, baseId: null })).toBe(false);
    expect(untitledAtRisk({ dirty: true, baseId: "user:1" })).toBe(false);
    const target = new EventTarget();
    const guard = new UnloadGuard(target);
    const unload = () => {
      const event = new Event("beforeunload", { cancelable: true });
      target.dispatchEvent(event);
      return event.defaultPrevented;
    };
    expect(unload()).toBe(false);
    guard.sync(true);
    guard.sync(true);
    expect(guard.armed).toBe(true);
    expect(unload()).toBe(true);
    guard.sync(false);
    expect(guard.armed).toBe(false);
    expect(unload()).toBe(false);
  });
});

describe("review fixes", () => {
  const trails = () => TEMPLATES.find((tpl) => tpl.id === "feedback_trails")?.build("x", "y", (key) => t.t(key)) as unknown as Preset;

  it("inserts from the reference only on an editable Code tab", () => {
    expect(canInsert("code", false)).toBe(true);
    expect(canInsert("code", true)).toBe(false);
    for (const view of ["params", "json", "background", "feedback", "post"]) expect(canInsert(view, false)).toBe(false);
  });

  it("marks an imported untitled document as needing a warning, but not an untouched template", () => {
    const imported = new StudioDocument(trails());
    imported.open(null, trails());
    imported.touch();
    expect(untitledAtRisk(imported)).toBe(true);
    expect(leaveIsSafe("skipped", imported)).toBe(false);
    const template = new StudioDocument(trails());
    template.open(null, trails());
    expect(untitledAtRisk(template)).toBe(false);
    expect(leaveIsSafe("skipped", template)).toBe(true);
  });

  it("drives live params and skips a rebuild when only defaults changed", () => {
    const before = trails();
    const after = structuredClone(before) as Preset & { params: Record<string, { default: unknown }> };
    after.params["spin"] = { ...after.params["spin"], default: 0.8 } as never;
    expect(sameExceptDefaults(before, after)).toBe(true);
    expect(paramDefaults(after)).toEqual({ spin: 0.8, trails: true });
    const moved = structuredClone(after) as Preset & { code: string };
    moved.code += "\n";
    expect(sameExceptDefaults(before, moved)).toBe(false);
    const ranged = structuredClone(before) as Preset & { params: Record<string, Record<string, unknown>> };
    (ranged.params["spin"] as Record<string, unknown>)["max"] = 2;
    expect(sameExceptDefaults(before, ranged)).toBe(false);
    const controls = draftControls(before, before as unknown as Record<string, unknown>);
    expect(draftValues(controls, { spin: { type: "number", default: 5 }, trails: { type: "boolean", default: false } })).toEqual({ spin: 1, trails: false });
  });

  it("counts params problems on the Params tab only", () => {
    const d = (where: string): StudioDiagnostic => ({ tab: "json", line: 3, column: 1, length: 1, where, message: "x" });
    const list = [d("params.spin.default"), d("meta.name"), { ...d("code"), tab: "code" as const }];
    const counts = workspaceCounts(list, true);
    expect(counts.params).toBe(1);
    expect(counts.json).toBe(1);
    expect(counts.code).toBe(1);
    expect(Object.values(counts).reduce((a, b) => a + b, 0)).toBe(list.length);
    expect(workspaceCounts(list, false)).toMatchObject({ params: 0, json: 2 });
  });

  it("counts decimals of plain and scientific steps", () => {
    expect(decimals(1)).toBe(0);
    expect(decimals(0.05)).toBe(2);
    expect(decimals(1e-5)).toBe(5);
    expect(decimals(2.5e-7)).toBe(8);
    expect(decimals(1e21)).toBe(0);
  });

  it("translates template param labels", () => {
    const labels = TEMPLATES.flatMap((tpl) => Object.values((tpl.build("x", "y", (key) => t.t(key)) as { params: Record<string, { label: string }> }).params).map((p) => p.label));
    expect(labels).toEqual(["Hue", "Colour", "Size", "Spin", "Long trails"]);
    const keys = TEMPLATES.flatMap((tpl) => Object.values((tpl.build("x", "y", (key) => key) as { params: Record<string, { label: string }> }).params).map((p) => p.label));
    expect(keys.every((k) => k.startsWith("studio.template_label_"))).toBe(true);
  });
});
