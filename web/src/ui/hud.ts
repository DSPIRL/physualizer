import type { MessageKey, Translator } from "../i18n";
import { focusableIn } from "./dialog";
import { icon, type IconName } from "./icons";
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
  readonly safeLocked: boolean;
  readonly paused: boolean;
  readonly player: string | null;
  readonly pinned: boolean | null;
  readonly chooser: boolean;
  readonly playerMissing: boolean;
  readonly offsetMs: number | null;
  readonly fullscreen: boolean;
  readonly customized: boolean;
}

export function sameHudState(a: HudState | null, b: HudState): boolean {
  if (!a) return false;
  for (const key in b) if (a[key as keyof HudState] !== b[key as keyof HudState]) return false;
  return true;
}

export interface ControlsInputs {
  readonly chrome: boolean;
  readonly active: boolean;
  readonly hiddenByUser: boolean;
  readonly dialog: boolean;
  readonly engaged: boolean;
}

export function controlsVisible(inputs: ControlsInputs): boolean {
  if (!inputs.chrome || inputs.dialog || inputs.hiddenByUser) return false;
  return inputs.active || inputs.engaged;
}

export function moveIndex(count: number, index: number, key: string): number | null {
  if (count === 0) return null;
  switch (key) {
    case "ArrowRight":
    case "ArrowDown":
      return index < 0 ? 0 : (index + 1) % count;
    case "ArrowLeft":
    case "ArrowUp":
      return index < 0 ? count - 1 : (index - 1 + count) % count;
    case "Home":
      return 0;
    case "End":
      return count - 1;
    default:
      return null;
  }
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
  browser: "help.browser",
  help: "help.help",
};

export function helpRows(t: Translator, available: (action: Action) => boolean): { keys: string; text: string }[] {
  return SHORTCUTS.filter((s) => available(s.action)).map((s) => ({ keys: s.keys.join(" "), text: t.t(HELP_KEYS[s.action]) }));
}

type Zone = "transport" | "tools" | "display";

const BUTTONS: readonly { readonly action: Action; readonly icon: IconName; readonly label: MessageKey; readonly zone: Zone }[] = [
  { action: "previous", icon: "previous", label: "hud.previous", zone: "transport" },
  { action: "pause", icon: "pause", label: "hud.pause", zone: "transport" },
  { action: "next", icon: "next", label: "hud.next", zone: "transport" },
  { action: "favourite", icon: "star", label: "hud.favourite", zone: "tools" },
  { action: "safe", icon: "shield", label: "hud.safe_mode", zone: "tools" },
  { action: "sync", icon: "clock", label: "hud.sync", zone: "tools" },
  { action: "player", icon: "pin", label: "hud.pin_player", zone: "tools" },
  { action: "customize", icon: "sliders", label: "hud.customize", zone: "tools" },
  { action: "studio", icon: "code", label: "hud.studio", zone: "tools" },
  { action: "fullscreen", icon: "fullscreen", label: "hud.fullscreen", zone: "display" },
  { action: "help", icon: "help", label: "hud.help", zone: "display" },
];

function focusVisible(element: Element): boolean {
  try {
    return element.matches(":focus-visible");
  } catch {
    return true;
  }
}

let nextMenuId = 0;

export class Hud {
  readonly element: HTMLElement;
  private readonly title: HTMLElement;
  private readonly subtitle: HTMLElement;
  private readonly buttons = new Map<Action, HTMLElement>();
  private readonly icons = new Map<HTMLElement, IconName>();
  private readonly zones: Record<Zone, HTMLElement>;
  private readonly more: HTMLButtonElement;
  private last: HudState | null = null;
  private hovered = false;
  private focused = false;
  private menuOpen = false;

  constructor(
    private readonly t: Translator,
    private readonly available: (action: Action) => boolean,
    onAction: (action: Action) => void,
    private readonly onEngage: () => void = () => undefined,
    links: Partial<Record<Action, () => string>> = {},
  ) {
    const root = document.createElement("nav");
    root.className = "controls";
    root.setAttribute("aria-label", t.t("title"));
    const browse = available("browser");
    const chip = document.createElement(browse ? "button" : "div");
    chip.className = "controls-chip";
    if (chip instanceof HTMLButtonElement) {
      chip.type = "button";
      chip.title = t.t("hud.browse");
      chip.setAttribute("aria-haspopup", "dialog");
      chip.setAttribute("aria-description", t.t("hud.browse"));
      chip.addEventListener("click", (event) => {
        event.stopPropagation();
        onAction("browser");
      });
    }
    this.title = document.createElement("span");
    this.title.className = "controls-title";
    this.subtitle = document.createElement("span");
    this.subtitle.className = "controls-subtitle";
    chip.append(this.title, this.subtitle);
    const group = (zone: Zone) => {
      const element = document.createElement("div");
      element.className = `controls-group controls-${zone}`;
      element.setAttribute("role", "group");
      element.setAttribute("aria-label", t.t(`hud.${zone}`));
      return element;
    };
    this.zones = { transport: group("transport"), tools: group("tools"), display: group("display") };
    const menu = document.createElement("div");
    menu.className = "controls-menu";
    menu.id = `controls-menu-${nextMenuId++}`;
    menu.append(this.zones.tools, this.zones.display);
    this.more = this.button("more", "hud.more", () => this.toggleMenu());
    this.more.classList.add("controls-more");
    this.more.setAttribute("aria-expanded", "false");
    this.more.setAttribute("aria-controls", menu.id);
    const bar = document.createElement("div");
    bar.className = "controls-bar";
    bar.setAttribute("role", "toolbar");
    bar.setAttribute("aria-label", t.t("hud.controls"));
    bar.append(this.zones.transport, menu, this.more);
    for (const spec of BUTTONS) {
      const href = links[spec.action];
      const button = href
        ? this.link(spec.icon, spec.label, href)
        : this.button(spec.icon, spec.label, () => {
            if (spec.zone !== "transport") this.closeMenu(true);
            onAction(spec.action);
          });
      this.buttons.set(spec.action, button);
      this.zones[spec.zone].append(button);
    }
    this.refreshAvailable();
    root.append(chip, bar);
    root.addEventListener("keydown", (event) => this.onKey(event));
    root.addEventListener("pointerenter", (event) => {
      if (event.pointerType === "mouse") this.engage({ hovered: true });
    });
    root.addEventListener("pointerleave", () => this.engage({ hovered: false }));
    root.addEventListener("focusin", (event) => this.engage({ focused: event.target instanceof Element && focusVisible(event.target) }));
    root.addEventListener("focusout", (event) => {
      if (!(event.relatedTarget instanceof Node && root.contains(event.relatedTarget))) this.engage({ focused: false });
    });
    document.addEventListener("pointerdown", this.onOutside);
    this.element = root;
    this.setShown(false);
  }

  dispose(): void {
    document.removeEventListener("pointerdown", this.onOutside);
    this.element.remove();
  }

  private readonly onOutside = (event: PointerEvent) => {
    if (this.menuOpen && !(event.target instanceof Node && this.element.contains(event.target))) this.closeMenu(false);
  };

  refreshAvailable(): void {
    for (const [action, button] of this.buttons) button.hidden = !this.available(action);
    this.syncMore();
  }

  private syncMore(): void {
    const shown = (zone: HTMLElement) => [...zone.children].some((child) => !(child as HTMLElement).hidden);
    this.more.hidden = !shown(this.zones.tools) && !shown(this.zones.display);
  }

  get engaged(): boolean {
    return this.hovered || this.focused || this.menuOpen;
  }

  addButton(name: IconName, label: MessageKey, onClick: () => void): HTMLButtonElement {
    const button = this.button(name, label, () => {
      this.closeMenu(true);
      onClick();
    });
    this.zones.tools.append(button);
    this.syncMore();
    return button;
  }

  setShown(shown: boolean): void {
    if (!shown) {
      this.closeMenu(false);
      const active = document.activeElement;
      if (active instanceof HTMLElement && this.element.contains(active)) active.blur();
      this.hovered = false;
      this.focused = false;
    }
    this.element.inert = !shown;
    if (shown) this.element.removeAttribute("aria-hidden");
    else this.element.setAttribute("aria-hidden", "true");
  }

  update(state: HudState): void {
    if (sameHudState(this.last, state)) return;
    this.last = { ...state };
    const { t } = this;
    this.title.textContent = state.preset;
    const parts = [state.player ? t.t("hud.player", state.player) : t.t("hud.no_player")];
    if (state.playerMissing) parts.push(t.t("hud.player_missing"));
    else if (state.pinned !== null) parts.push(state.pinned ? t.t("hud.player_pinned") : t.t("hud.player_auto"));
    if (state.safe) parts.push(t.t("hud.safe_on"));
    if (state.offsetMs) parts.push(t.t("hud.offset", state.offsetMs));
    if (state.paused) parts.push(t.t("hud.paused"));
    this.subtitle.textContent = parts.join(" · ");
    this.set("pause", state.paused ? "play" : "pause", state.paused ? "hud.resume" : "hud.pause");
    this.set("favourite", state.favourite ? "starFilled" : "star", state.favourite ? "hud.unfavourite" : "hud.favourite", state.favourite === null);
    this.set("safe", "shield", state.safe ? "hud.safe_on" : "hud.safe_off", state.safe === null || state.safeLocked, state.safe ?? false, state.safeLocked ? "hud.safe_required" : undefined);
    this.set("player", "pin", state.pinned ? "hud.follow_player" : "hud.pin_player", state.pinned === null, state.pinned ?? false);
    const pin = this.buttons.get("player");
    if (pin) pin.hidden = state.chooser;
    this.set("sync", "clock", "hud.sync", state.offsetMs === null);
    this.set("fullscreen", state.fullscreen ? "exitFullscreen" : "fullscreen", state.fullscreen ? "hud.exit_fullscreen" : "hud.fullscreen");
    const customize = this.buttons.get("customize");
    if (customize) {
      customize.classList.toggle("has-changes", state.customized);
      if (state.customized) customize.setAttribute("aria-description", t.t("hud.customized"));
      else customize.removeAttribute("aria-description");
    }
  }

  private engage(change: { hovered?: boolean; focused?: boolean }): void {
    const before = this.engaged;
    if (change.hovered !== undefined) this.hovered = change.hovered;
    if (change.focused !== undefined) this.focused = change.focused;
    if (this.engaged !== before) this.onEngage();
  }

  private toggleMenu(): void {
    if (this.menuOpen) return this.closeMenu(true);
    this.menuOpen = true;
    this.element.classList.add("menu-open");
    this.more.setAttribute("aria-expanded", "true");
    this.onEngage();
    const menu = this.element.querySelector<HTMLElement>(".controls-menu");
    if (menu) focusableIn(menu)[0]?.focus();
  }

  private closeMenu(refocus: boolean): void {
    if (!this.menuOpen) return;
    this.menuOpen = false;
    this.element.classList.remove("menu-open");
    this.more.setAttribute("aria-expanded", "false");
    if (refocus && this.more.getClientRects().length > 0) this.more.focus();
    this.onEngage();
  }

  private onKey(event: KeyboardEvent): void {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      if (this.menuOpen) return this.closeMenu(true);
      const active = document.activeElement;
      if (active instanceof HTMLElement && this.element.contains(active)) active.blur();
      this.engage({ focused: false });
      return;
    }
    if (!this.menuOpen && (event.key === "ArrowUp" || event.key === "ArrowDown")) return;
    const menu = this.element.querySelector<HTMLElement>(".controls-menu");
    const items = focusableIn(this.menuOpen && menu ? menu : this.element);
    const index = moveIndex(items.length, items.indexOf(document.activeElement as HTMLElement), event.key);
    if (index === null) return;
    event.preventDefault();
    event.stopPropagation();
    items[index]?.focus();
    this.engage({ focused: true });
  }

  private button(name: IconName, label: MessageKey, onClick: () => void): HTMLButtonElement {
    const button = document.createElement("button");
    button.type = "button";
    const text = document.createElement("span");
    text.className = "label";
    button.append(icon(name), text);
    this.icons.set(button, name);
    this.label(button, label);
    button.addEventListener("click", (event) => {
      event.stopPropagation();
      if (button.getAttribute("aria-disabled") === "true") return;
      onClick();
    });
    return button;
  }

  private link(name: IconName, label: MessageKey, href: () => string): HTMLAnchorElement {
    const link = document.createElement("a");
    link.target = "_blank";
    link.rel = "noopener";
    const text = document.createElement("span");
    text.className = "label";
    link.append(icon(name), text);
    this.icons.set(link, name);
    this.label(link, label);
    const refresh = () => link.setAttribute("href", href());
    refresh();
    for (const event of ["pointerenter", "focus"]) link.addEventListener(event, refresh);
    link.addEventListener("click", () => {
      refresh();
      this.closeMenu(true);
    });
    return link;
  }

  studioLink(): HTMLAnchorElement | null {
    const link = this.buttons.get("studio");
    return link instanceof HTMLAnchorElement ? link : null;
  }

  private label(button: HTMLElement, label: MessageKey, reason?: MessageKey): void {
    const text = this.t.t(label);
    const span = button.querySelector(".label");
    if (span) span.textContent = text;
    const why = reason ? this.t.t(reason) : null;
    button.title = why ? `${text} — ${why}` : text;
    if (why) button.setAttribute("aria-description", why);
    else button.removeAttribute("aria-description");
  }

  private set(action: Action, name: IconName, label: MessageKey, disabled = false, pressed?: boolean, reason?: MessageKey): void {
    const button = this.buttons.get(action);
    if (!button) return;
    if (this.icons.get(button) !== name) {
      button.querySelector("svg")?.replaceWith(icon(name));
      this.icons.set(button, name);
    }
    this.label(button, label, disabled ? (reason ?? "hud.needs_connection") : undefined);
    if (disabled) button.setAttribute("aria-disabled", "true");
    else button.removeAttribute("aria-disabled");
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
