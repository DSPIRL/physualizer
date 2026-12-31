import type { MessageKey, Translator } from "../i18n";
import { type Action, SHORTCUTS } from "./input";

export const HUD_TIMEOUT_MS = 3_000;

export type HudMode = "auto" | "shown" | "hidden";

export class Activity {
  private lastMs = -Infinity;
  mode: HudMode = "auto";

  constructor(private readonly timeoutMs = HUD_TIMEOUT_MS) {}

  poke(nowMs: number): void {
    this.lastMs = nowMs;
  }

  toggle(nowMs: number): void {
    this.mode = this.visible(nowMs) ? "hidden" : "shown";
    if (this.mode === "hidden") this.lastMs = -Infinity;
  }

  visible(nowMs: number): boolean {
    if (this.mode === "shown") return true;
    if (this.mode === "hidden") return false;
    return nowMs - this.lastMs < this.timeoutMs;
  }

  wake(nowMs: number): void {
    if (this.mode === "hidden") this.mode = "auto";
    this.poke(nowMs);
  }
}

export interface HudState {
  readonly preset: string;
  readonly favourite: boolean | null;
  readonly safe: boolean | null;
  readonly paused: boolean;
  readonly player: string | null;
  readonly pinned: boolean | null;
  readonly offsetMs: number | null;
}

const HELP_KEYS: Readonly<Record<Exclude<Action, "close">, MessageKey>> = {
  next: "help.next",
  previous: "help.previous",
  pause: "help.pause",
  fullscreen: "help.fullscreen",
  hud: "help.hud",
  safe: "help.safe",
  favourite: "help.favourite",
  sync: "help.sync",
  player: "help.player",
  customize: "help.customize",
  studio: "help.studio",
  help: "help.help",
};

export function helpRows(t: Translator, available: (action: Action) => boolean): { keys: string; text: string }[] {
  return SHORTCUTS.filter((s) => available(s.action)).map((s) => ({ keys: s.keys.join(" "), text: t.t(HELP_KEYS[s.action]) }));
}

export class Hud {
  readonly element: HTMLElement;
  private readonly title: HTMLElement;
  private readonly subtitle: HTMLElement;
  private readonly buttons = new Map<Action, HTMLButtonElement>();
  private readonly bar: HTMLElement;
  private last = "";

  constructor(
    private readonly t: Translator,
    private readonly available: (action: Action) => boolean,
    onAction: (action: Action) => void,
  ) {
    const root = document.createElement("nav");
    root.className = "controls";
    root.setAttribute("aria-label", t.t("title"));
    const info = document.createElement("div");
    info.className = "controls-info";
    this.title = document.createElement("div");
    this.title.className = "controls-title";
    this.subtitle = document.createElement("div");
    this.subtitle.className = "controls-subtitle";
    info.append(this.title, this.subtitle);
    const bar = document.createElement("div");
    bar.className = "controls-bar";
    this.bar = bar;
    const add = (action: Action, glyph: string, label: MessageKey) => {
      if (!available(action)) return;
      const button = document.createElement("button");
      button.type = "button";
      button.textContent = glyph;
      button.title = t.t(label);
      button.setAttribute("aria-label", t.t(label));
      button.addEventListener("click", (event) => {
        event.stopPropagation();
        onAction(action);
      });
      this.buttons.set(action, button);
      bar.append(button);
    };
    add("previous", "‹", "hud.previous");
    add("pause", "❚❚", "hud.pause");
    add("next", "›", "hud.next");
    add("favourite", "☆", "hud.favourite");
    add("safe", "◐", "hud.safe_mode");
    add("sync", "⏱", "hud.sync");
    add("player", "⌖", "hud.pin_player");
    add("customize", "⚙", "hud.customize");
    add("studio", "✎", "hud.studio");
    add("fullscreen", "⛶", "hud.fullscreen");
    add("help", "?", "hud.help");
    root.append(info, bar);
    this.element = root;
  }

  addButton(glyph: string, label: MessageKey, onClick: () => void): HTMLButtonElement {
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = glyph;
    button.title = this.t.t(label);
    button.setAttribute("aria-label", this.t.t(label));
    button.addEventListener("click", (event) => {
      event.stopPropagation();
      onClick();
    });
    this.bar.insertBefore(button, this.buttons.get("fullscreen") ?? null);
    return button;
  }

  update(state: HudState): void {
    const key = JSON.stringify(state);
    if (key === this.last) return;
    this.last = key;
    const { t } = this;
    this.title.textContent = state.preset;
    const parts = [state.player ? t.t("hud.player", state.player) : t.t("hud.no_player")];
    if (state.pinned !== null) parts.push(state.pinned ? t.t("hud.player_pinned") : t.t("hud.player_auto"));
    if (state.safe) parts.push(t.t("hud.safe_on"));
    if (state.offsetMs) parts.push(t.t("hud.offset", state.offsetMs));
    if (state.paused) parts.push(t.t("hud.paused"));
    this.subtitle.textContent = parts.join(" · ");
    this.set("pause", state.paused ? "▶" : "❚❚", state.paused ? "hud.resume" : "hud.pause");
    this.set("favourite", state.favourite ? "★" : "☆", state.favourite ? "hud.unfavourite" : "hud.favourite", state.favourite === null);
    this.set("safe", "◐", state.safe ? "hud.safe_on" : "hud.safe_off", state.safe === null, state.safe ?? false);
    this.set("player", "⌖", state.pinned ? "hud.follow_player" : "hud.pin_player", state.pinned === null, state.pinned ?? false);
    this.set("sync", "⏱", "hud.sync", state.offsetMs === null);
  }

  private set(action: Action, glyph: string, label: MessageKey, disabled = false, pressed?: boolean): void {
    const button = this.buttons.get(action);
    if (!button) return;
    button.textContent = glyph;
    button.title = this.t.t(label);
    button.setAttribute("aria-label", this.t.t(label));
    button.disabled = disabled;
    if (pressed !== undefined) button.setAttribute("aria-pressed", String(pressed));
  }
}

export function helpPanel(t: Translator, available: (action: Action) => boolean, onClose: () => void): HTMLElement {
  const panel = document.createElement("section");
  panel.className = "panel help-panel";
  panel.setAttribute("role", "dialog");
  panel.setAttribute("aria-label", t.t("help.title"));
  const heading = document.createElement("h2");
  heading.textContent = t.t("help.title");
  const list = document.createElement("dl");
  for (const row of helpRows(t, available)) {
    const keys = document.createElement("dt");
    for (const key of row.keys.split(" ")) {
      const kbd = document.createElement("kbd");
      kbd.textContent = key;
      keys.append(kbd);
    }
    const text = document.createElement("dd");
    text.textContent = row.text;
    list.append(keys, text);
  }
  const swipe = document.createElement("p");
  swipe.textContent = t.t("help.swipe");
  const close = document.createElement("button");
  close.type = "button";
  close.textContent = t.t("help.close");
  close.addEventListener("click", (event) => {
    event.stopPropagation();
    onClose();
  });
  panel.append(heading, list, swipe, close);
  queueMicrotask(() => close.focus());
  return panel;
}
