import type { Translator } from "../i18n";
import { icon } from "./icons";

const SEEN_KEY = "physualizer.onboarded";
const FLASH_MS = 1_600;

let seenHere = false;

export function feedAccepted(state: string): boolean {
  return state === "waiting" || state === "streaming";
}

export function onboardingSeen(storage: Pick<Storage, "getItem"> | null): boolean {
  if (seenHere) return true;
  try {
    return storage?.getItem(SEEN_KEY) === "1";
  } catch {
    return false;
  }
}

export function markOnboardingSeen(storage: Pick<Storage, "setItem"> | null): void {
  seenHere = true;
  try {
    storage?.setItem(SEEN_KEY, "1");
  } catch {
    return;
  }
}

export function resetOnboardingMemory(): void {
  seenHere = false;
}

export class OnboardingCard {
  readonly element: HTMLElement;
  private open = true;

  constructor(
    t: Translator,
    private readonly onDismiss: () => void,
  ) {
    const card = document.createElement("aside");
    card.className = "onboarding";
    card.setAttribute("aria-labelledby", "onboarding-title");
    const heading = document.createElement("h2");
    heading.id = "onboarding-title";
    heading.textContent = t.t("onboarding.title");
    const tips = document.createElement("ul");
    for (const key of ["onboarding.follow", "onboarding.browse", "onboarding.help"] as const) {
      const tip = document.createElement("li");
      tip.textContent = t.t(key);
      tips.append(tip);
    }
    const done = document.createElement("button");
    done.type = "button";
    done.className = "onboarding-dismiss";
    done.textContent = t.t("onboarding.dismiss");
    done.addEventListener("click", () => this.dismiss());
    card.addEventListener("pointerdown", (event) => event.stopPropagation());
    card.append(icon("sparkles", { className: "onboarding-icon" }), heading, tips, done);
    this.element = card;
  }

  get shown(): boolean {
    return this.open && this.element.isConnected;
  }

  get dismissed(): boolean {
    return !this.open;
  }

  dismiss(): void {
    if (!this.shown) return;
    this.open = false;
    this.element.remove();
    this.onDismiss();
  }
}

export class PresetFlash {
  readonly element: HTMLElement;
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor() {
    this.element = document.createElement("div");
    this.element.className = "preset-flash";
    this.element.setAttribute("role", "status");
    this.element.hidden = true;
  }

  show(name: string): void {
    if (!name) return;
    this.element.textContent = name;
    this.element.hidden = false;
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      this.element.hidden = true;
    }, FLASH_MS);
  }
}

export function appFallbackCard(t: Translator): HTMLElement {
  const card = document.createElement("aside");
  card.className = "onboarding app-card";
  card.setAttribute("aria-labelledby", "app-card-title");
  const heading = document.createElement("h2");
  heading.id = "app-card-title";
  heading.textContent = t.t("app.title");
  const hint = document.createElement("p");
  hint.textContent = t.t("app.hint");
  const open = document.createElement("a");
  open.className = "onboarding-dismiss";
  open.href = "./";
  open.target = "_blank";
  open.rel = "noopener";
  open.textContent = t.t("app.open");
  const close = document.createElement("button");
  close.type = "button";
  close.className = "icon-button";
  close.title = t.t("app.close");
  close.setAttribute("aria-label", t.t("app.close"));
  close.append(icon("close"));
  close.addEventListener("click", () => card.remove());
  card.addEventListener("pointerdown", (event) => event.stopPropagation());
  card.append(icon("sparkles", { className: "onboarding-icon" }), heading, close, hint, open);
  return card;
}
