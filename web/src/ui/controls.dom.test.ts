import { afterEach, describe, expect, it, vi } from "vitest";
import { createTranslator } from "../i18n";
import { focusableIn, modalOpen, openDialog, trapIndex } from "./dialog";
import { controlsVisible, Hud, type HudState, moveIndex, sameHudState } from "./hud";
import type { Action } from "./input";
import { isStageTarget } from "./input";

const t = createTranslator({ url: "en", storage: null, languages: [] });

const state: HudState = {
  preset: "Orbit",
  favourite: false,
  safe: false,
  safeLocked: false,
  paused: false,
  player: "Kitchen",
  pinned: false,
  chooser: false,
  playerMissing: false,
  offsetMs: 0,
  fullscreen: false,
  customized: false,
};

const key = (target: EventTarget, name: string, shiftKey = false) => {
  const event = new KeyboardEvent("keydown", { key: name, shiftKey, bubbles: true, cancelable: true });
  target.dispatchEvent(event);
  return event;
};

const hud = (onAction: (action: Action) => void = () => undefined, onEngage: () => void = () => undefined) => {
  const controls = new Hud(t, () => true, onAction, onEngage);
  document.body.append(controls.element);
  controls.setShown(true);
  return controls;
};

const button = (controls: Hud, label: string) =>
  [...controls.element.querySelectorAll("button")].find((b) => b.querySelector(".label")?.textContent === label) as HTMLButtonElement;

afterEach(() => {
  document.body.replaceChildren();
});

describe("control movement", () => {
  it("wraps arrows and jumps with Home and End", () => {
    expect(moveIndex(4, 0, "ArrowRight")).toBe(1);
    expect(moveIndex(4, 3, "ArrowRight")).toBe(0);
    expect(moveIndex(4, 0, "ArrowLeft")).toBe(3);
    expect(moveIndex(4, -1, "ArrowLeft")).toBe(3);
    expect(moveIndex(4, 2, "Home")).toBe(0);
    expect(moveIndex(4, 1, "End")).toBe(3);
    expect(moveIndex(4, 1, "Enter")).toBeNull();
    expect(moveIndex(0, 0, "ArrowRight")).toBeNull();
  });

  it("moves focus between bar buttons and keeps arrows from reaching the window", () => {
    const controls = hud();
    const onWindow = vi.fn();
    window.addEventListener("keydown", onWindow);
    const previous = button(controls, "Previous preset");
    previous.focus();
    const event = key(previous, "ArrowRight");
    expect(document.activeElement).toBe(button(controls, "Pause"));
    expect(event.defaultPrevented).toBe(true);
    expect(onWindow).not.toHaveBeenCalled();
    key(document.activeElement as Element, "ArrowLeft");
    expect(document.activeElement).toBe(previous);
    window.removeEventListener("keydown", onWindow);
  });

  it("keeps arrows, Home and End inside the open More menu", () => {
    const controls = hud();
    const more = controls.element.querySelector<HTMLButtonElement>(".controls-more") as HTMLButtonElement;
    more.click();
    expect(more.getAttribute("aria-expanded")).toBe("true");
    const first = button(controls, "Add to favourites");
    const last = button(controls, "Keyboard shortcuts");
    expect(document.activeElement).toBe(first);
    key(first, "End");
    expect(document.activeElement).toBe(last);
    key(last, "ArrowDown");
    expect(document.activeElement).toBe(first);
    key(first, "ArrowUp");
    expect(document.activeElement).toBe(last);
    key(last, "Home");
    expect(document.activeElement).toBe(first);
    key(first, "Escape");
    expect(more.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(more);
  });

  it("stays engaged when arrows move focus after a mouse click", () => {
    const matches = Element.prototype.matches;
    const spy = vi.spyOn(Element.prototype, "matches").mockImplementation(function (this: Element, selector: string) {
      return selector === ":focus-visible" ? false : matches.call(this, selector);
    });
    const controls = hud();
    const previous = button(controls, "Previous preset");
    previous.focus();
    expect(controls.engaged).toBe(false);
    key(previous, "ArrowRight");
    expect(controls.engaged).toBe(true);
    spy.mockRestore();
  });

  it("names the zones and hides More when it would be empty", () => {
    const controls = hud();
    expect([...controls.element.querySelectorAll("[role=group]")].map((g) => g.getAttribute("aria-label"))).toEqual(["Transport", "Tools", "Display"]);
    expect(controls.element.querySelector<HTMLButtonElement>(".controls-more")?.hidden).toBe(false);
    const bare = new Hud(t, (action) => action === "next" || action === "previous" || action === "pause", () => undefined);
    const more = bare.element.querySelector<HTMLButtonElement>(".controls-more") as HTMLButtonElement;
    expect(more.hidden).toBe(true);
    bare.addButton("upload", "hud.import_milkdrop", () => undefined);
    expect(more.hidden).toBe(false);
  });

  it("stops listening to the document after dispose", () => {
    const controls = hud();
    const more = controls.element.querySelector<HTMLButtonElement>(".controls-more") as HTMLButtonElement;
    more.click();
    const remove = vi.spyOn(document, "removeEventListener");
    controls.dispose();
    expect(remove).toHaveBeenCalledWith("pointerdown", expect.any(Function));
    expect(controls.element.isConnected).toBe(false);
    remove.mockRestore();
  });

  it("only steps presets with arrows from the stage", () => {
    const canvas = document.createElement("canvas");
    const stage = [document.body, document.documentElement, canvas];
    expect(isStageTarget(document.body, stage)).toBe(true);
    expect(isStageTarget(canvas, stage)).toBe(true);
    expect(isStageTarget(null, stage)).toBe(true);
    expect(isStageTarget(document.createElement("button"), stage)).toBe(false);
  });
});

describe("controls visibility", () => {
  const base = { chrome: true, active: false, hiddenByUser: false, dialog: false, engaged: false };

  it("stays visible while engaged and hides for dialogs, the user and chromeless modes", () => {
    expect(controlsVisible(base)).toBe(false);
    expect(controlsVisible({ ...base, active: true })).toBe(true);
    expect(controlsVisible({ ...base, engaged: true })).toBe(true);
    expect(controlsVisible({ ...base, active: true, dialog: true })).toBe(false);
    expect(controlsVisible({ ...base, engaged: true, hiddenByUser: true })).toBe(false);
    expect(controlsVisible({ ...base, active: true, chrome: false })).toBe(false);
  });

  it("makes hidden controls inert and hidden from assistive technology", () => {
    expect(new Hud(t, () => true, () => undefined).element.inert).toBe(true);
    const controls = hud();
    const pause = button(controls, "Pause");
    pause.focus();
    controls.setShown(false);
    expect(controls.element.inert).toBe(true);
    expect(controls.element.getAttribute("aria-hidden")).toBe("true");
    expect(document.activeElement).not.toBe(pause);
    controls.setShown(true);
    expect(controls.element.inert).toBe(false);
    expect(controls.element.hasAttribute("aria-hidden")).toBe(false);
  });

  it("reports engagement while hovered", () => {
    const onEngage = vi.fn();
    const controls = hud(undefined, onEngage);
    controls.element.dispatchEvent(new PointerEvent("pointerenter", { pointerType: "mouse" }));
    expect(controls.engaged).toBe(true);
    controls.element.dispatchEvent(new PointerEvent("pointerleave", { pointerType: "mouse" }));
    expect(controls.engaged).toBe(false);
    expect(onEngage).toHaveBeenCalledTimes(2);
  });

  it("blurs the bar on Escape so it can fade", () => {
    const controls = hud();
    const pause = button(controls, "Pause");
    pause.focus();
    key(pause, "Escape");
    expect(document.activeElement).not.toBe(pause);
  });
});

describe("hud state", () => {
  it("compares fields instead of serialising", () => {
    expect(sameHudState(null, state)).toBe(false);
    expect(sameHudState({ ...state }, state)).toBe(true);
    expect(sameHudState({ ...state, paused: true }, state)).toBe(false);
    expect(sameHudState({ ...state, offsetMs: null }, state)).toBe(false);
  });

  it("updates labels and icons immediately and explains unavailable actions", () => {
    const controls = hud();
    controls.update(state);
    const pause = button(controls, "Pause");
    const before = pause.querySelector("svg");
    controls.update({ ...state, paused: true });
    expect(pause.querySelector(".label")?.textContent).toBe("Resume");
    expect(pause.querySelector("svg")).not.toBe(before);
    controls.update({ ...state, favourite: null });
    const favourite = button(controls, "Add to favourites");
    expect(favourite.getAttribute("aria-disabled")).toBe("true");
    expect(favourite.getAttribute("aria-description")).toBe("Available once connected to Music Assistant");
    expect(favourite.title).toContain("Available once connected");
  });

  it("ignores clicks on unavailable actions", () => {
    const onAction = vi.fn();
    const controls = hud(onAction);
    controls.update({ ...state, favourite: null });
    button(controls, "Add to favourites").click();
    expect(onAction).not.toHaveBeenCalled();
    button(controls, "Next preset").click();
    expect(onAction).toHaveBeenCalledWith("next");
  });

  it("offers the Studio as a real link that opens in its own tab", () => {
    let preset = "a";
    const actions: Action[] = [];
    const controls = new Hud(t, () => true, (action) => actions.push(action), () => undefined, { studio: () => `studio.html?preset=${preset}` });
    document.body.append(controls.element);
    const link = controls.studioLink() as HTMLAnchorElement;
    expect(link.tagName).toBe("A");
    expect(link.target).toBe("_blank");
    expect(link.getAttribute("href")).toBe("studio.html?preset=a");
    expect(link.querySelector(".label")?.textContent).toBe("Open in the Studio");
    preset = "b";
    let seen: string | null = null;
    window.addEventListener("click", (event) => {
      seen = (event.target as Element).closest("a")?.getAttribute("href") ?? null;
      event.preventDefault();
    }, { once: true });
    link.click();
    expect(seen).toBe("studio.html?preset=b");
    expect(actions).toEqual([]);
    expect(new Hud(t, () => true, () => undefined).studioLink()).toBeNull();
  });

  it("leaves out actions that are not available, and shows them once they are", () => {
    let studio = false;
    const controls = new Hud(t, (action) => action !== "player" && (action !== "studio" || studio), () => undefined, undefined, { studio: () => "studio.html" });
    const shown = () => [...controls.element.querySelectorAll(".label")].filter((l) => !l.closest("[hidden]")).map((l) => l.textContent);
    expect(shown()).not.toContain("Stay on this player");
    expect(controls.studioLink()?.hidden).toBe(true);
    studio = true;
    controls.refreshAvailable();
    expect(controls.studioLink()?.hidden).toBe(false);
    expect(shown()).not.toContain("Stay on this player");
  });
});

describe("dialogs", () => {
  it("wraps focus at both ends", () => {
    expect(trapIndex(3, 2, false)).toBe(0);
    expect(trapIndex(3, 0, true)).toBe(2);
    expect(trapIndex(3, 1, false)).toBeNull();
    expect(trapIndex(3, -1, false)).toBe(0);
    expect(trapIndex(3, -1, true)).toBe(2);
    expect(trapIndex(0, 0, false)).toBeNull();
  });

  const dialog = () => {
    const element = document.createElement("section");
    const first = document.createElement("button");
    const last = document.createElement("button");
    element.append(first, last);
    return { element, first, last };
  };

  it("traps Tab, closes on Escape and the scrim, and restores focus to the trigger", () => {
    const overlay = document.createElement("div");
    const trigger = document.createElement("button");
    document.body.append(trigger, overlay);
    trigger.focus();
    const onDismiss = vi.fn();
    const { element, first, last } = dialog();
    const handle = openDialog(overlay, element, { onDismiss });
    expect(modalOpen(overlay)).toBe(true);
    expect(overlay.classList.contains("modal")).toBe(true);
    expect(element.getAttribute("aria-modal")).toBe("true");
    expect(element.getAttribute("role")).toBe("dialog");
    last.focus();
    expect(key(last, "Tab").defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(first);
    key(first, "Tab", true);
    expect(document.activeElement).toBe(last);
    const onWindow = vi.fn();
    window.addEventListener("keydown", onWindow);
    key(last, "Escape");
    expect(onDismiss).toHaveBeenCalledTimes(1);
    expect(onWindow).not.toHaveBeenCalled();
    window.removeEventListener("keydown", onWindow);
    overlay.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    expect(onDismiss).toHaveBeenCalledTimes(2);
    first.click();
    expect(onDismiss).toHaveBeenCalledTimes(2);
    const upper = dialog().element;
    const onClosed = vi.fn(() => expect(upper.isConnected).toBe(false));
    openDialog(overlay, upper, { onClosed }).close();
    expect(onClosed).toHaveBeenCalled();
    handle.close();
    handle.close();
    expect(element.isConnected).toBe(false);
    expect(modalOpen(overlay)).toBe(false);
    expect(overlay.classList.contains("modal")).toBe(false);
    expect(document.activeElement).toBe(trigger);
  });

  it("dims only dialogs that ask for a scrim and still closes clear ones from outside", () => {
    const overlay = document.createElement("div");
    document.body.append(overlay);
    const onDismiss = vi.fn();
    const clear = openDialog(overlay, dialog().element, { scrim: false, onDismiss });
    expect(overlay.classList.contains("modal")).toBe(true);
    expect(overlay.classList.contains("scrim")).toBe(false);
    overlay.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    expect(onDismiss).toHaveBeenCalledTimes(1);
    const dim = openDialog(overlay, dialog().element);
    expect(overlay.classList.contains("scrim")).toBe(true);
    dim.close();
    expect(overlay.classList.contains("scrim")).toBe(false);
    clear.close();
    expect(overlay.classList.contains("modal")).toBe(false);
  });

  it("restores focus to a trigger that onClosed brings back from inert", () => {
    const overlay = document.createElement("div");
    const bar = document.createElement("nav");
    const trigger = document.createElement("button");
    bar.append(trigger);
    document.body.append(bar, overlay);
    trigger.focus();
    const handle = openDialog(overlay, dialog().element, {
      onClosed: () => {
        bar.inert = false;
      },
    });
    bar.inert = true;
    handle.close();
    expect(document.activeElement).toBe(trigger);
  });

  it("returns focus to the dialog underneath when a stacked one closes", () => {
    const overlay = document.createElement("div");
    document.body.append(overlay);
    const lower = dialog();
    openDialog(overlay, lower.element);
    const upper = openDialog(overlay, dialog().element);
    upper.close();
    expect(document.activeElement).toBe(lower.element);
    expect(modalOpen(overlay)).toBe(true);
  });

  it("keeps Escape inside a dialog that cannot be dismissed", () => {
    const overlay = document.createElement("div");
    document.body.append(overlay);
    const { element, first } = dialog();
    openDialog(overlay, element);
    first.focus();
    expect(key(first, "Escape").defaultPrevented).toBe(true);
    expect(element.isConnected).toBe(true);
  });

  it("lists only focusable, enabled, visible controls", () => {
    const root = document.createElement("div");
    const enabled = document.createElement("button");
    const disabled = document.createElement("button");
    disabled.disabled = true;
    const skipped = document.createElement("div");
    skipped.tabIndex = -1;
    const hidden = document.createElement("div");
    hidden.hidden = true;
    hidden.append(document.createElement("button"));
    root.append(enabled, disabled, skipped, hidden);
    document.body.append(root);
    expect(focusableIn(root).filter((el) => el === enabled || el === disabled || el === skipped)).toEqual([enabled]);
    expect(focusableIn(root)).toHaveLength(1);
  });
});

describe("player controls", () => {
  it("hides the pin once the player chooser is offered and says when the saved player is missing", () => {
    const controls = hud();
    controls.update(state);
    const pin = button(controls, t.t("hud.pin_player"));
    expect(pin.hidden).toBe(false);
    controls.update({ ...state, chooser: true, pinned: true, playerMissing: true });
    expect(pin.hidden).toBe(true);
    const subtitle = controls.element.querySelector(".controls-subtitle")?.textContent ?? "";
    expect(subtitle).toContain(t.t("hud.player_missing"));
    expect(subtitle).not.toContain(t.t("hud.player_pinned"));
  });
});

describe("safe mode control", () => {
  it("shows Safe Mode on and locked when the server requires it", () => {
    const controls = hud();
    controls.update({ ...state, safe: true, safeLocked: true });
    const safe = button(controls, t.t("hud.safe_on"));
    expect(safe.getAttribute("aria-disabled")).toBe("true");
    expect(safe.getAttribute("aria-pressed")).toBe("true");
    expect(safe.getAttribute("aria-description")).toBe(t.t("hud.safe_required"));
    expect(safe.title).toContain(t.t("hud.safe_required"));
    controls.update({ ...state, safe: true, safeLocked: false });
    expect(safe.hasAttribute("aria-disabled")).toBe(false);
  });
});
