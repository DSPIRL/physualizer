import { afterEach, describe, expect, it, vi } from "vitest";
import { createTranslator } from "../i18n";
import type { PresetEntry } from "../preset/runtime";
import { filterPresets, matchesQuery, PresetBrowser, queryWords, stepIndex } from "./browser";
import { Hud } from "./hud";
import { actionForKey, SHORTCUTS } from "./input";

const t = createTranslator({ url: "en", storage: null, languages: [] });

const entry = (id: string, name: string, extra: Record<string, unknown> = {}): PresetEntry =>
  ({ id, bundled: true, preset: { meta: { name, intensity: "chill", ...extra } } }) as unknown as PresetEntry;

const entries = [
  entry("orbit", "Orbit", { description: "A glowing ring that breathes with the bass", tags: ["rings"] }),
  entry("plasma", "Plasma Drift", { description: "Soft colour clouds", intensity: "energetic" }),
  entry("fire", "Fireflies", { author: "Zoë", intensity: "high-flash" }),
];

const key = (target: EventTarget, name: string) => {
  const event = new KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true });
  target.dispatchEvent(event);
  return event;
};

const open = (onSelect: (id: string) => void = () => undefined) => {
  let active = "orbit";
  const browser = new PresetBrowser({
    t,
    entries: () => entries,
    favourites: () => new Set(["plasma"]),
    activeId: () => active,
    onSelect: (id) => {
      active = id;
      onSelect(id);
    },
    onClose: () => undefined,
  });
  document.body.append(browser.element);
  const search = browser.element.querySelector("input") as HTMLInputElement;
  const type = (text: string) => {
    search.value = text;
    search.dispatchEvent(new Event("input"));
  };
  const names = () => [...browser.element.querySelectorAll(".browser-name")].map((n) => n.textContent);
  return { browser, search, type, names };
};

afterEach(() => {
  document.body.replaceChildren();
});

describe("preset search", () => {
  it("matches every word against name, description, author and tags, ignoring case and accents", () => {
    expect(matchesQuery(entries[0] as PresetEntry, queryWords("RING bass"))).toBe(true);
    expect(matchesQuery(entries[0] as PresetEntry, queryWords("ring clouds"))).toBe(false);
    expect(matchesQuery(entries[2] as PresetEntry, queryWords("zoe"))).toBe(true);
    expect(filterPresets(entries, "  ").map((e) => e.id)).toEqual(["orbit", "plasma", "fire"]);
    expect(filterPresets(entries, "colour").map((e) => e.id)).toEqual(["plasma"]);
  });

  it("steps without wrapping", () => {
    expect(stepIndex(3, 0, "ArrowDown")).toBe(1);
    expect(stepIndex(3, 2, "ArrowDown")).toBe(2);
    expect(stepIndex(3, 0, "ArrowUp")).toBe(0);
    expect(stepIndex(3, -1, "ArrowDown")).toBe(0);
    expect(stepIndex(3, 1, "End")).toBe(2);
    expect(stepIndex(20, 0, "PageDown")).toBe(8);
    expect(stepIndex(3, 1, "Enter")).toBeNull();
    expect(stepIndex(0, 0, "ArrowDown")).toBeNull();
  });
});

describe("preset browser", () => {
  it("lists names, descriptions, intensity, favourites and the current preset", () => {
    const { browser, names } = open();
    expect(names()).toEqual(["Orbit", "Plasma Drift", "Fireflies"]);
    const items = browser.element.querySelectorAll("[role=option]");
    expect(items[0]?.querySelector(".browser-description")?.textContent).toBe("A glowing ring that breathes with the bass");
    expect(items[0]?.classList.contains("current")).toBe(true);
    expect(items[0]?.getAttribute("aria-selected")).toBe("true");
    expect(items[1]?.querySelector(".badge")?.textContent).toBe("Energetic");
    expect(items[1]?.querySelector("[aria-label=Favourite]")).not.toBeNull();
    expect(items[2]?.querySelector(".badge")?.textContent).toBe("High flash");
    expect(browser.element.querySelector(".browser-count")?.textContent).toBe("3 presets");
  });

  it("filters as you type and selects with the arrow keys and Enter", () => {
    const onSelect = vi.fn();
    const { browser, search, type, names } = open(onSelect);
    type("f");
    expect(names()).toEqual(["Plasma Drift", "Fireflies"]);
    key(search, "ArrowDown");
    expect(browser.highlighted).toBe("fire");
    expect(search.getAttribute("aria-activedescendant")).toBe(browser.element.querySelectorAll("[role=option]")[1]?.id);
    expect(key(search, "Enter").defaultPrevented).toBe(true);
    expect(onSelect).toHaveBeenCalledWith("fire");
    expect(browser.element.querySelector(".current .browser-name")?.textContent).toBe("Fireflies");
    type("nothing like this");
    expect(names()).toEqual([]);
    expect(browser.element.querySelector(".browser-count")?.textContent).toBe("No presets match.");
    expect(browser.highlighted).toBeNull();
  });

  it("selects on click", () => {
    const onSelect = vi.fn();
    const { browser } = open(onSelect);
    (browser.element.querySelectorAll("[role=option]")[1] as HTMLElement).click();
    expect(onSelect).toHaveBeenCalledWith("plasma");
  });

  it("opens from the preset chip and the B key", () => {
    const onAction = vi.fn();
    const hud = new Hud(t, () => true, onAction);
    const chip = hud.element.querySelector(".controls-chip") as HTMLButtonElement;
    expect(chip.tagName).toBe("BUTTON");
    chip.click();
    expect(onAction).toHaveBeenCalledWith("browser");
    expect(new Hud(t, (a) => a !== "browser", () => undefined).element.querySelector(".controls-chip")?.tagName).toBe("DIV");
    expect(actionForKey({ key: "b" })).toBe("browser");
    expect(SHORTCUTS.some((s) => s.action === "browser")).toBe(true);
  });
});
