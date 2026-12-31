import { afterEach, describe, expect, it, vi } from "vitest";
import { createTranslator } from "../i18n";
import type { ParamValues } from "../preset/bindings";
import type { Preset } from "../preset/format";
import { PresetLibrary } from "../preset/library";
import type { PresetEntry } from "../preset/runtime";
import { PresetBrowser } from "./browser";
import { CustomizerPanel } from "./customizer";
import { ParamModel, ParamSession } from "./customizerModel";

const t = createTranslator({ url: "en", storage: null, languages: [] });

const preset = (name: string): Preset => ({
  format: 1,
  meta: { name, intensity: "chill" },
  params: {
    size: { type: "number", default: 0.55, min: 0, max: 1, step: 0.1, label: "Size" },
    face: { type: "boolean", default: true, label: "Face" },
  },
  layers: { scene: { elements: [] } },
});

const entry = (id: string, name = id): PresetEntry => ({ id, bundled: true, preset: preset(name) }) as unknown as PresetEntry;

const key = (target: EventTarget, name: string) => {
  const event = new KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true });
  target.dispatchEvent(event);
  return event;
};

const flush = () => new Promise((resolve) => queueMicrotask(() => resolve(undefined)));

afterEach(() => {
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

class Harness {
  readonly session = new ParamSession();
  readonly applied: { id: string; params: ParamValues | undefined }[] = [];
  live: ParamValues = {};
  active: PresetEntry;
  drawer: CustomizerPanel | null = null;

  constructor(readonly entries: readonly PresetEntry[]) {
    this.active = entries[0] as PresetEntry;
  }

  select(id: string): void {
    this.closeDrawer();
    this.active = this.entries.find((e) => e.id === id) as PresetEntry;
    this.live = this.session.get(id) ?? {};
    this.applied.push({ id, params: this.session.get(id) });
  }

  openDrawer(): CustomizerPanel {
    const drawer: CustomizerPanel = new CustomizerPanel({
      t,
      entry: this.active,
      initial: this.session.get(this.active.id) ?? {},
      canSave: () => false,
      onChange: (values) => {
        this.live = values;
      },
      onSave: async () => undefined,
      onClose: () => this.closeDrawer(),
    });
    document.body.append(drawer.element);
    this.drawer = drawer;
    return drawer;
  }

  closeDrawer(): void {
    const drawer = this.drawer;
    if (!drawer) return;
    this.drawer = null;
    this.session.keep(drawer.entryId, drawer.values, drawer.changed);
    drawer.element.remove();
  }

  restoreContext(): ParamValues | undefined {
    return this.session.current(this.active.id, this.drawer);
  }
}

const slide = (drawer: CustomizerPanel, value: string) => {
  const range = drawer.element.querySelector<HTMLInputElement>("input[type=range]") as HTMLInputElement;
  range.value = value;
  range.dispatchEvent(new Event("input"));
};

const button = (root: HTMLElement, text: string) => [...root.querySelectorAll("button")].find((b) => b.textContent === text) as HTMLButtonElement;

describe("exact restore", () => {
  it("keeps off-grid values when loading and only snaps user edits", () => {
    const model = new ParamModel(preset("A"));
    model.load({ size: 0.55 });
    expect(model.get("size")).toBe(0.55);
    expect(model.changed).toBe(false);
    model.load({ size: 2 });
    expect(model.get("size")).toBe(1);
    expect(model.set("size", 0.33)).toBe(0.3);
  });

  it("cancels back to an off-grid default without marking a change", () => {
    const harness = new Harness([entry("a")]);
    const drawer = harness.openDrawer();
    slide(drawer, "0.9");
    button(drawer.element, "Cancel").click();
    expect(harness.live).toEqual({ size: 0.55, face: true });
    expect(drawer.changed).toBe(false);
    expect(harness.session.has("a")).toBe(false);
  });
});

describe("session values", () => {
  it("survive Done, preset switches and reopening, and Cancel keeps the stored values", () => {
    const harness = new Harness([entry("a"), entry("b")]);
    slide(harness.openDrawer(), "0.2");
    button(harness.drawer?.element as HTMLElement, "Done").click();
    expect(harness.session.get("a")).toEqual({ size: 0.2, face: true });
    harness.select("b");
    expect(harness.applied.at(-1)).toEqual({ id: "b", params: undefined });
    harness.select("a");
    expect(harness.applied.at(-1)).toEqual({ id: "a", params: { size: 0.2, face: true } });
    const drawer = harness.openDrawer();
    expect(drawer.values).toEqual({ size: 0.2, face: true });
    slide(drawer, "0.7");
    button(drawer.element, "Cancel").click();
    expect(harness.session.get("a")).toEqual({ size: 0.2, face: true });
    expect(harness.live).toEqual({ size: 0.2, face: true });
  });

  it("keeps changes when the preset switches with the drawer open and forgets deleted presets", () => {
    const harness = new Harness([entry("a"), entry("b")]);
    slide(harness.openDrawer(), "0.4");
    harness.select("b");
    expect(harness.session.get("a")).toEqual({ size: 0.4, face: true });
    harness.session.forget("a");
    expect(harness.session.has("a")).toBe(false);
  });

  it("reapplies the session after a context restore, preferring the open drawer", () => {
    const harness = new Harness([entry("a")]);
    harness.session.keep("a", { size: 0.2, face: true }, true);
    expect(harness.restoreContext()).toEqual({ size: 0.2, face: true });
    slide(harness.openDrawer(), "0.8");
    expect(harness.restoreContext()).toEqual({ size: 0.8, face: true });
    harness.session.keep("other", { size: 0.1 }, true);
    expect(harness.session.current("a", { entryId: "other", values: {} })).toEqual({ size: 0.2, face: true });
  });
});

describe("customizer focus", () => {
  it("moves focus off a reset button that hides itself and off a disabled Reset all", () => {
    const harness = new Harness([entry("a")]);
    const drawer = harness.openDrawer();
    slide(drawer, "0.9");
    const reset = drawer.element.querySelector<HTMLButtonElement>(".param-reset") as HTMLButtonElement;
    reset.focus();
    reset.click();
    expect(document.activeElement).toBe(drawer.element.querySelector("input[type=range]"));
    slide(drawer, "0.9");
    const all = button(drawer.element, "Reset all");
    all.focus();
    all.click();
    expect(all.disabled).toBe(true);
    expect(document.activeElement).toBe(drawer.element.querySelector("input[type=range]"));
  });

  it("focuses the panel instead of a field on coarse pointers", async () => {
    vi.stubGlobal("matchMedia", (query: string) => ({ matches: query.includes("coarse") }));
    const drawer = new Harness([entry("a")]).openDrawer();
    drawer.element.tabIndex = -1;
    await flush();
    expect(document.activeElement).toBe(drawer.element);
  });
});

describe("picker", () => {
  const library = (onChange: () => void) => new PresetLibrary([entry("orbit", "Orbit"), entry("plasma", "Plasma"), entry("pulse", "Pulse")], onChange);

  const open = (lib: PresetLibrary, active = { id: "orbit" }) => {
    const onSelect = vi.fn((id: string) => {
      active.id = id;
    });
    const browser = new PresetBrowser({ t, entries: () => lib.entries, favourites: () => lib.favourites, activeId: () => active.id, onSelect, onClose: () => undefined });
    browser.element.tabIndex = -1;
    document.body.append(browser.element);
    const search = browser.element.querySelector("input") as HTMLInputElement;
    return { browser, search, onSelect };
  };

  it("refreshes on library changes, keeping the query and the highlight", () => {
    let browser: PresetBrowser | null = null;
    const lib = library(() => browser?.refresh());
    const opened = open(lib);
    browser = opened.browser;
    opened.search.value = "p";
    opened.search.dispatchEvent(new Event("input"));
    key(opened.search, "ArrowDown");
    expect(opened.browser.highlighted).toBe("pulse");
    lib.setFavourites(["pulse"]);
    expect(opened.search.value).toBe("p");
    expect(opened.browser.highlighted).toBe("pulse");
    expect(opened.browser.element.querySelector("[aria-selected=true] [aria-label=Favourite]")).not.toBeNull();
  });

  it("keeps keyboard control after a click on an item", () => {
    const { browser, onSelect } = open(library(() => undefined));
    (browser.element.querySelectorAll("[role=option]")[0] as HTMLElement).click();
    browser.element.focus();
    key(browser.element, "ArrowDown");
    expect(browser.highlighted).toBe("plasma");
    key(browser.element, "PageDown");
    expect(browser.highlighted).toBe("pulse");
    key(browser.element, "Enter");
    expect(onSelect).toHaveBeenLastCalledWith("pulse");
    key(browser.element, "Home");
    expect(browser.highlighted).toBe("orbit");
  });

  it("leaves Home and End to a search field with text, and Enter to the Close button", () => {
    const { browser, search, onSelect } = open(library(() => undefined));
    expect(key(search, "End").defaultPrevented).toBe(true);
    expect(browser.highlighted).toBe("pulse");
    search.value = "o";
    search.dispatchEvent(new Event("input"));
    expect(key(search, "End").defaultPrevented).toBe(false);
    const close = browser.element.querySelector("button") as HTMLButtonElement;
    expect(key(close, "Enter").defaultPrevented).toBe(false);
    expect(onSelect).not.toHaveBeenCalled();
  });

  it("counts with plural forms", () => {
    expect(t.plural("browser.count", 1)).toBe("1 preset");
    expect(t.plural("browser.count", 3)).toBe("3 presets");
    const { browser, search } = open(library(() => undefined));
    search.value = "orbit";
    search.dispatchEvent(new Event("input"));
    expect(browser.element.querySelector(".browser-count")?.textContent).toBe("1 preset");
  });
});
