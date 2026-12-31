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
  paused: false,
  player: "Kitchen",
  pinned: false,
  offsetMs: 0,
  fullscreen: false,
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

  it("leaves out actions that are not available", () => {
    const controls = new Hud(t, (action) => action !== "player", () => undefined);
    expect([...controls.element.querySelectorAll(".label")].map((l) => l.textContent)).not.toContain("Stay on this player");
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
