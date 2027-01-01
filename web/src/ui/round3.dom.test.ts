import { afterEach, describe, expect, it } from "vitest";
import { createTranslator } from "../i18n";
import { DEFAULT_SWITCH, type SwitchSettings, switchingOverridden } from "../preset/policy";
import type { PresetEntry } from "../preset/runtime";
import { AutoSwitchControls, type ResetAvailability } from "./autoswitch";
import { filterByKind, PresetBrowser } from "./browser";
import { attachSwipe, attachWake } from "./input";
import { StatusBoard, StatusView } from "./status";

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
  editable = true;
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
      canDelete: () => this.editable,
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
      lowPowerLock: null,
      onLowPower: (on) => {
        power.push(on);
        return true;
      },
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

describe("reset to server defaults", () => {
  const make = (run: () => Promise<void>, state: () => ResetAvailability = () => "ready") => {
    let settings: SwitchSettings = { ...DEFAULT_SWITCH, mode: "timer" };
    const runs: SwitchSettings[] = [];
    const controls = new AutoSwitchControls({
      t,
      settings: () => settings,
      onChange: (next) => (settings = next),
      lowPower: false,
      lowPowerLock: null,
      onLowPower: () => true,
      reset: {
        state,
        run: async () => {
          runs.push(settings);
          await run();
          settings = DEFAULT_SWITCH;
        },
      },
    });
    document.body.append(controls.element);
    const row = controls.element.querySelector(".switch-reset") as HTMLElement;
    const buttons = () => [...row.querySelectorAll("button")];
    const text = () => row.querySelector(".switch-hint")?.textContent;
    return { controls, runs, buttons, text };
  };

  it("asks before resetting and can be cancelled", () => {
    const { runs, buttons, text } = make(() => Promise.resolve());
    expect(buttons().map((b) => b.textContent)).toEqual([t.t("browser.reset")]);
    expect(text()).toBe(t.t("browser.reset_hint"));
    buttons()[0]!.click();
    expect(text()).toBe(t.t("browser.reset_confirm"));
    expect(buttons().map((b) => b.textContent)).toEqual([t.t("browser.cancel"), t.t("browser.reset_action")]);
    expect(document.activeElement).toBe(buttons()[0]);
    buttons()[0]!.click();
    expect(runs).toEqual([]);
    expect(buttons().map((b) => b.textContent)).toEqual([t.t("browser.reset")]);
    expect(document.activeElement).toBe(buttons()[0]);
  });

  it("resets once confirmed and shows the server's values", async () => {
    const { controls, runs, buttons, text } = make(() => Promise.resolve());
    const select = controls.element.querySelector("select") as HTMLSelectElement;
    expect(select.value).toBe("timer");
    buttons()[0]!.click();
    buttons()[1]!.click();
    expect(buttons().every((b) => b.disabled)).toBe(true);
    buttons()[1]!.click();
    await flush();
    expect(runs).toHaveLength(1);
    expect(select.value).toBe("manual");
    expect(text()).toBe(t.t("browser.reset_done"));
  });

  it("says why a reset failed without doubling the full stop", async () => {
    const { buttons, text } = make(() => Promise.reject(new Error(t.t("browser.reset_offline"))));
    buttons()[0]!.click();
    buttons()[1]!.click();
    await flush();
    expect(text()).toBe(t.t("browser.reset_failed", t.t("browser.reset_offline").replace(/\.$/, "")));
    expect(text()).not.toContain("..");
    expect(buttons()[0]!.parentElement?.querySelector(".switch-hint")?.classList.contains("switch-error")).toBe(true);
  });

  it("waits for the server before offering a reset", () => {
    let state: ResetAvailability = "offline";
    const { controls, buttons, text } = make(() => Promise.resolve(), () => state);
    expect(buttons()[0]!.disabled).toBe(true);
    expect(text()).toBe(t.t("browser.reset_offline"));
    state = "ready";
    controls.refresh();
    expect(buttons()[0]!.disabled).toBe(false);
    expect(text()).toBe(t.t("browser.reset_hint"));
  });

  it("explains blocked browser storage instead of asking to connect", () => {
    const { buttons, text } = make(() => Promise.resolve(), () => "storage");
    expect(buttons()[0]!.disabled).toBe(true);
    expect(text()).toBe(t.t("browser.reset_storage_blocked"));
  });

  it("hides the action when the server cannot reset displays", () => {
    let state: ResetAvailability = "unsupported";
    const { controls } = make(() => Promise.resolve(), () => state);
    const row = controls.element.querySelector(".switch-reset") as HTMLElement;
    expect(row.hidden).toBe(true);
    state = "ready";
    controls.refresh();
    expect(row.hidden).toBe(false);
  });

  it("closes the question when the display disconnects", () => {
    let state: ResetAvailability = "ready";
    const { controls, runs, buttons, text } = make(() => Promise.resolve(), () => state);
    buttons()[0]!.click();
    expect(text()).toBe(t.t("browser.reset_confirm"));
    state = "offline";
    controls.refresh();
    expect(buttons().map((b) => b.textContent)).toEqual([t.t("browser.reset")]);
    expect(buttons()[0]!.disabled).toBe(true);
    state = "ready";
    controls.refresh();
    buttons()[0]!.click();
    expect(runs).toEqual([]);
  });

  it("clears the done note once a switching control changes", async () => {
    const { controls, buttons, text } = make(() => Promise.resolve());
    buttons()[0]!.click();
    buttons()[1]!.click();
    await flush();
    expect(text()).toBe(t.t("browser.reset_done"));
    const select = controls.element.querySelector("select") as HTMLSelectElement;
    select.value = "track";
    select.dispatchEvent(new Event("change"));
    expect(text()).toBe(t.t("browser.reset_hint"));
  });

  it("mentions the start preset and the reload in its copy", () => {
    expect(t.t("browser.reset_hint")).toContain("start preset");
    expect(t.t("browser.reset_confirm")).toContain("start preset");
    expect(t.t("browser.reset_confirm")).toContain("reloads");
    expect(t.t("browser.reset_confirm")).toContain("Favourites, presets and the chosen player stay.");
  });

  it("is not offered without a reset handler", () => {
    const controls = new AutoSwitchControls({ t, settings: () => DEFAULT_SWITCH, onChange: () => undefined, lowPower: false, lowPowerLock: null, onLowPower: () => true });
    expect(controls.element.querySelector(".switch-reset")).toBeNull();
  });
});

describe("review fixes", () => {
  it("keeps export but drops delete for presets this display cannot edit", () => {
    const picker = new Picker();
    picker.editable = false;
    picker.item("user:mine").click();
    expect(picker.actionButtons().map((b) => b.textContent)).toEqual([t.t("browser.export")]);
  });

  it("explains a locked low power toggle and reverts it when saving fails", () => {
    const make = (lowPowerLock: "url" | "storage" | null, saved: boolean) => {
      const controls = new AutoSwitchControls({ t, settings: () => DEFAULT_SWITCH, onChange: () => undefined, lowPower: false, lowPowerLock, onLowPower: () => saved });
      document.body.append(controls.element);
      const inputs = [...controls.element.querySelectorAll("input")];
      return { power: inputs.at(-1) as HTMLInputElement, hint: controls.element.querySelector(".switch-hint") as HTMLElement };
    };
    const url = make("url", true);
    expect(url.power.disabled).toBe(true);
    expect(url.hint.textContent).toBe(t.t("browser.low_power_url"));
    expect(make("storage", true).hint.textContent).toBe(t.t("browser.low_power_storage"));
    const failing = make(null, false);
    failing.power.click();
    expect(failing.power.checked).toBe(false);
    expect(failing.hint.textContent).toBe(t.t("browser.low_power_failed"));
  });

  it("treats either switching address parameter as an override that is not saved", () => {
    expect(switchingOverridden({})).toBe(false);
    expect(switchingOverridden({ mode: "timer" })).toBe(true);
    expect(switchingOverridden({ intervalSec: 30 })).toBe(true);
  });

  it("reloads from the fatal startup toasts without any feed wiring", () => {
    const toast = document.createElement("div");
    const ambient = document.createElement("div");
    document.body.append(toast, ambient);
    let reloads = 0;
    const view = new StatusView({ t, toast, ambient, reload: () => reloads++ });
    for (const id of ["no_presets", "default_failed"] as const) {
      const board = new StatusBoard();
      board.set("app", { id });
      view.render(board.current(0), null, true);
      const button = toast.querySelector("button") as HTMLButtonElement;
      expect(button.textContent).toBe(t.t("status.action_reload"));
      button.click();
    }
    expect(reloads).toBe(2);
    view.render({ id: "default_failed" }, null, false);
    expect(toast.querySelector("button")).toBeNull();
  });

  it("hands token and retry actions to the feed and shows the idle detail", () => {
    const toast = document.createElement("div");
    const ambient = document.createElement("div");
    const view = new StatusView({ t, toast, ambient, reload: () => undefined });
    const seen: string[] = [];
    view.onAction = (action, message) => seen.push(`${action}:${message.id}`);
    view.render({ id: "auth_failed" }, { id: "waiting", detail: "Paused" }, true);
    (toast.querySelector("button") as HTMLButtonElement).click();
    expect(seen).toEqual(["token:auth_failed"]);
    expect(ambient.hidden).toBe(false);
    expect(ambient.textContent).toBe(t.t("detail.paused"));
  });
});

describe("stage gestures", () => {
  const setup = () => {
    const root = document.createElement("div");
    const stage = document.createElement("canvas");
    const status = document.createElement("div");
    const button = document.createElement("button");
    status.append(button);
    const bar = document.createElement("button");
    root.append(stage, status, bar);
    document.body.append(root);
    const log: string[] = [];
    const wake = () => log.push("wake");
    attachWake(root, stage, status, wake);
    attachSwipe(stage, (action) => log.push(action), wake);
    const pointer = (target: EventTarget, type: string, pointerType: string, x = 0, time = 0) => {
      const event = new Event(type, { bubbles: true });
      for (const [key, value] of Object.entries({ pointerType, pointerId: 1, clientX: x, clientY: 0, timeStamp: time })) Object.defineProperty(event, key, { value });
      target.dispatchEvent(event);
    };
    return { stage, button, bar, log, pointer };
  };

  it("lets a touch swipe on the stage switch presets without waking the controls", () => {
    const { stage, log, pointer } = setup();
    pointer(stage, "pointerdown", "touch", 300, 0);
    pointer(stage, "pointermove", "touch", 200, 50);
    pointer(stage, "pointermove", "pen", 150, 80);
    pointer(stage, "pointerup", "touch", 100, 120);
    expect(log).toEqual(["next"]);
  });

  it("wakes the controls on a tap's release, a mouse move and touches off the stage", () => {
    const { stage, bar, button, log, pointer } = setup();
    pointer(stage, "pointerdown", "touch", 100, 0);
    expect(log).toEqual([]);
    pointer(stage, "pointerup", "touch", 104, 90);
    expect(log).toEqual(["wake"]);
    pointer(stage, "pointermove", "mouse", 120, 100);
    pointer(bar, "pointerdown", "touch");
    expect(log).toEqual(["wake", "wake", "wake"]);
    pointer(button, "pointerdown", "touch");
    pointer(button, "pointerdown", "mouse");
    expect(log).toEqual(["wake", "wake", "wake"]);
  });
});
