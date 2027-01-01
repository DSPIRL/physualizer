import { afterEach, describe, expect, it, vi } from "vitest";
import { createTranslator } from "../i18n";
import type { Preset } from "../preset/format";
import type { PresetEntry } from "../preset/runtime";
import { CustomizerPanel } from "./customizer";
import { Hud, type HudState } from "./hud";
import { NUDGES_MS, TapPanel, tapProgress } from "./tapsync";

const t = createTranslator({ url: "en", storage: null, languages: [] });

const preset: Preset = {
  format: 1,
  meta: { name: "Sample", intensity: "chill" },
  params: {
    size: { type: "number", default: 0.5, min: 0, max: 1, step: 0.1, label: "Size" },
    face: { type: "boolean", default: true, label: "Face" },
  },
  layers: { scene: { elements: [] } },
};

const entry = { id: "sample", bundled: true, preset } as unknown as PresetEntry;

const open = (initial = {}) => {
  const onChange = vi.fn();
  const onClose = vi.fn();
  const panel = new CustomizerPanel({ t, entry, initial, canSave: () => false, onChange, onSave: async () => undefined, onClose });
  document.body.append(panel.element);
  const range = panel.element.querySelector<HTMLInputElement>("input[type=range]") as HTMLInputElement;
  const row = range.closest(".param") as HTMLElement;
  const reset = row.querySelector<HTMLButtonElement>(".param-reset") as HTMLButtonElement;
  const button = (text: string) => [...panel.element.querySelectorAll("button")].find((b) => b.textContent === text) as HTMLButtonElement;
  const slide = (value: string) => {
    range.value = value;
    range.dispatchEvent(new Event("input"));
  };
  return { panel, onChange, onClose, range, row, reset, button, slide };
};

afterEach(() => {
  document.body.replaceChildren();
});

describe("customizer drawer", () => {
  it("opens with the session values and marks what differs from the preset", () => {
    const { panel, range, row, reset, button } = open({ size: 0.8 });
    expect(panel.element.classList.contains("drawer-right")).toBe(true);
    expect(range.value).toBe("0.8");
    expect(row.classList.contains("modified")).toBe(true);
    expect(reset.hidden).toBe(false);
    expect(reset.getAttribute("aria-label")).toBe("Reset Size");
    expect(row.querySelector(".param-label")?.textContent).toBe("Size (changed)");
    expect(button("Reset all").disabled).toBe(false);
    expect(panel.changed).toBe(true);
  });

  it("previews changes live and resets a single control", () => {
    const { panel, onChange, row, reset, slide } = open();
    expect(row.classList.contains("modified")).toBe(false);
    expect(reset.hidden).toBe(true);
    slide("0.2");
    expect(onChange).toHaveBeenLastCalledWith({ size: 0.2, face: true });
    expect(row.classList.contains("modified")).toBe(true);
    reset.click();
    expect(onChange).toHaveBeenLastCalledWith({ size: 0.5, face: true });
    expect(panel.changed).toBe(false);
  });

  it("keeps changes on Done and restores the opening values on Cancel", () => {
    const done = open({ size: 0.3 });
    done.slide("0.9");
    done.button("Done").click();
    expect(done.onClose).toHaveBeenCalled();
    expect(done.panel.values).toEqual({ size: 0.9, face: true });
    const cancelled = open({ size: 0.3 });
    cancelled.slide("0.9");
    cancelled.button("Cancel").click();
    expect(cancelled.onChange).toHaveBeenLastCalledWith({ size: 0.3, face: true });
    expect(cancelled.panel.values).toEqual({ size: 0.3, face: true });
    expect(cancelled.onClose).toHaveBeenCalled();
  });

  it("resets everything to the preset defaults", () => {
    const { panel, onChange, button } = open({ size: 0.3, face: false });
    button("Reset all").click();
    expect(onChange).toHaveBeenLastCalledWith({ size: 0.5, face: true });
    expect(panel.changed).toBe(false);
    expect(button("Reset all").disabled).toBe(true);
  });

  it("marks the Customize button while the preset has session changes", () => {
    const hud = new Hud(t, () => true, () => undefined);
    const state: HudState = { preset: "Sample", favourite: false, safe: false, safeLocked: false, paused: false, player: null, pinned: null, chooser: false, playerMissing: false, offsetMs: null, fullscreen: false, customized: true };
    hud.update(state);
    const customize = [...hud.element.querySelectorAll("button")].find((b) => b.querySelector(".label")?.textContent === "Customize this preset") as HTMLButtonElement;
    expect(customize.classList.contains("has-changes")).toBe(true);
    expect(customize.getAttribute("aria-description")).toBe("Changed for this session");
    hud.update({ ...state, customized: false });
    expect(customize.classList.contains("has-changes")).toBe(false);
  });
});

describe("tap sync card", () => {
  it("fills progress dots up to the taps needed", () => {
    expect(tapProgress(0)).toBe(0);
    expect(tapProgress(2)).toBe(2);
    expect(tapProgress(40)).toBe(4);
  });

  it("nudges the offset by the listed steps beside Save and Cancel", () => {
    let offset = 20;
    const onPreview = vi.fn((ms: number) => {
      offset = ms;
    });
    const panel = new TapPanel({ t, currentOffsetMs: () => offset, serverNowUs: () => null, beats: () => [], onPreview, onSave: async () => undefined, onClose: () => undefined });
    const nudges = [...panel.element.querySelectorAll<HTMLButtonElement>(".sync-nudges button")];
    expect(nudges.map((b) => b.textContent)).toEqual(["\u221250", "\u221210", "0", "+10", "+50"]);
    expect(nudges.map((b) => b.getAttribute("aria-label"))).toEqual(["50 ms earlier", "10 ms earlier", "Reset to 0", "10 ms later", "50 ms later"]);
    expect(NUDGES_MS).toHaveLength(5);
    nudges[4]?.click();
    expect(onPreview).toHaveBeenLastCalledWith(70);
    nudges[0]?.click();
    expect(onPreview).toHaveBeenLastCalledWith(20);
    nudges[2]?.click();
    expect(onPreview).toHaveBeenLastCalledWith(0);
    expect(panel.element.querySelectorAll(".tap-dots span")).toHaveLength(4);
    expect(panel.element.querySelector(".sync-actions .sync-buttons")).not.toBeNull();
  });
});
