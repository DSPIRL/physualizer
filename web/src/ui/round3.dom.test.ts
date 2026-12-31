import { afterEach, describe, expect, it } from "vitest";
import { createTranslator } from "../i18n";
import { DEFAULT_SWITCH, type SwitchSettings } from "../preset/policy";
import type { PresetEntry } from "../preset/runtime";
import { AutoSwitchControls } from "./autoswitch";
import { filterByKind, PresetBrowser } from "./browser";

const t = createTranslator({ url: "en", storage: null, languages: [] });

const entry = (id: string, name: string, bundled = true): PresetEntry => ({ id, bundled, preset: { meta: { name } } }) as unknown as PresetEntry;

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

afterEach(() => document.body.replaceChildren());

class Picker {
  entries: PresetEntry[] = [entry("orbit", "Orbit"), entry("plasma", "Plasma"), entry("user:mine", "Mine", false)];
  readonly deleted: string[] = [];
  readonly exported: string[] = [];
  readonly imported: File[] = [];
  manage = true;
  failDelete = false;
  readonly browser: PresetBrowser;

  constructor() {
    this.browser = new PresetBrowser({
      t,
      entries: () => this.entries,
      favourites: () => new Set(["plasma"]),
      activeId: () => "orbit",
      onSelect: () => undefined,
      onClose: () => undefined,
      canManage: () => this.manage,
      onImport: async (file) => {
        this.imported.push(file);
        this.entries = [...this.entries, entry("user:new", "New", false)];
        return "user:new";
      },
      onExport: async (id) => {
        this.exported.push(id);
      },
      onDelete: async (id) => {
        if (this.failDelete) throw new Error("refused");
        this.deleted.push(id);
        this.entries = this.entries.filter((e) => e.id !== id);
        this.browser.refresh();
      },
    });
    document.body.append(this.browser.element);
  }

  get element(): HTMLElement {
    return this.browser.element;
  }

  names(): (string | null)[] {
    return [...this.element.querySelectorAll(".browser-name")].map((n) => n.textContent);
  }

  chip(filter: string): HTMLButtonElement {
    return this.element.querySelector(`[data-filter="${filter}"]`) as HTMLButtonElement;
  }

  item(id: string): HTMLElement {
    return this.element.querySelector(`[data-id="${id}"]`) as HTMLElement;
  }

  actionButtons(): HTMLButtonElement[] {
    return [...this.element.querySelectorAll<HTMLButtonElement>(".browser-actions button")];
  }

  actionsHidden(): boolean {
    return (this.element.querySelector(".browser-actions") as HTMLElement).hidden === true;
  }
}

describe("picker filters", () => {
  it("narrow the list to favourites, bundled or custom presets", () => {
    const entries = [entry("a", "A"), entry("b", "B"), entry("user:c", "C", false)];
    expect(filterByKind(entries, "favourites", new Set(["b"])).map((e) => e.id)).toEqual(["b"]);
    expect(filterByKind(entries, "bundled", new Set()).map((e) => e.id)).toEqual(["a", "b"]);
    expect(filterByKind(entries, "custom", new Set()).map((e) => e.id)).toEqual(["user:c"]);
    const picker = new Picker();
    expect(picker.chip("all").getAttribute("aria-pressed")).toBe("true");
    picker.chip("favourites").click();
    expect(picker.names()).toEqual(["Plasma"]);
    expect(picker.chip("favourites").getAttribute("aria-pressed")).toBe("true");
    expect(picker.chip("all").getAttribute("aria-pressed")).toBe("false");
    picker.chip("custom").click();
    expect(picker.names()).toEqual(["Mine"]);
    picker.chip("bundled").click();
    expect(picker.names()).toEqual(["Orbit", "Plasma"]);
  });
});

describe("picker management", () => {
  it("offers export and delete only for custom presets and confirms deletion inline", async () => {
    const picker = new Picker();
    expect(picker.actionsHidden()).toBe(true);
    picker.item("user:mine").click();
    expect(picker.actionsHidden()).toBe(false);
    const [exportButton, deleteButton] = picker.actionButtons();
    exportButton?.click();
    await flush();
    expect(picker.exported).toEqual(["user:mine"]);
    deleteButton?.click();
    expect(picker.element.querySelector(".browser-actions-text")?.textContent).toBe(t.t("browser.delete_confirm", "Mine"));
    expect(document.activeElement?.textContent).toBe(t.t("browser.cancel"));
    picker.actionButtons()[0]?.click();
    expect(picker.deleted).toEqual([]);
    expect(document.activeElement?.textContent).toBe(t.t("browser.delete"));
    picker.actionButtons()[1]?.click();
    picker.actionButtons()[1]?.click();
    await flush();
    expect(picker.deleted).toEqual(["user:mine"]);
    expect(picker.names()).toEqual(["Orbit", "Plasma"]);
    expect(picker.actionsHidden()).toBe(true);
  });

  it("shows a failed deletion and hides management without a store", async () => {
    const picker = new Picker();
    picker.failDelete = true;
    picker.item("user:mine").click();
    picker.actionButtons()[1]?.click();
    picker.actionButtons()[1]?.click();
    await flush();
    const error = picker.element.querySelector(".browser-error") as HTMLElement;
    expect(error.hidden).toBe(false);
    expect(error.textContent).toBe("refused");
    picker.manage = false;
    picker.browser.refresh();
    expect(picker.actionsHidden()).toBe(true);
    expect((picker.element.querySelector(`[aria-label="${t.t("browser.import")}"]`) as HTMLElement).hidden).toBe(true);
  });

  it("imports a chosen file and highlights it", async () => {
    const picker = new Picker();
    picker.chip("bundled").click();
    const input = picker.element.querySelector("input[type=file]") as HTMLInputElement;
    const file = new File(["{}"], "x.physualizer.json", { type: "application/json" });
    Object.defineProperty(input, "files", { value: [file], configurable: true });
    input.dispatchEvent(new Event("change"));
    await flush();
    expect(picker.imported).toEqual([file]);
    expect(picker.browser.filterKind).toBe("all");
    expect(picker.browser.highlighted).toBe("user:new");
  });
});

describe("auto-switch controls", () => {
  it("edit the switch policy and keep the interval in range", () => {
    let settings: SwitchSettings = DEFAULT_SWITCH;
    const power: boolean[] = [];
    const controls = new AutoSwitchControls({
      t,
      settings: () => settings,
      onChange: (next) => (settings = next),
      lowPower: false,
      lowPowerLocked: false,
      onLowPower: (on) => power.push(on),
    });
    document.body.append(controls.element);
    const select = controls.element.querySelector("select") as HTMLSelectElement;
    const [interval, favourites, lowPower] = [...controls.element.querySelectorAll("input")] as HTMLInputElement[];
    const intervalField = interval?.closest("label") as HTMLElement;
    expect(intervalField.hidden).toBe(true);
    select.value = "timer";
    select.dispatchEvent(new Event("change"));
    expect(settings.mode).toBe("timer");
    expect(intervalField.hidden).toBe(false);
    if (interval) interval.value = "2";
    interval?.dispatchEvent(new Event("change"));
    expect(settings.intervalSec).toBe(5);
    expect(interval?.value).toBe("5");
    favourites?.click();
    expect(settings.favouritesOnly).toBe(true);
    expect(settings.random).toBe(DEFAULT_SWITCH.random);
    lowPower?.click();
    expect(power).toEqual([true]);
  });
});
