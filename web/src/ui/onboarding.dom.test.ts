import { afterEach, describe, expect, it, vi } from "vitest";
import { createTranslator } from "../i18n";
import { attachSwipe } from "./input";
import { appFallbackCard, feedAccepted, markOnboardingSeen, OnboardingCard, onboardingSeen, PresetFlash, resetOnboardingMemory } from "./onboarding";

const t = createTranslator({ url: "en", storage: null, languages: [] });

afterEach(() => {
  resetOnboardingMemory();
  vi.useRealTimers();
  document.body.replaceChildren();
});

describe("first-run hints", () => {
  it("are remembered per device and in memory when storage is blocked", () => {
    const items = new Map<string, string>();
    const storage = { getItem: (key: string) => items.get(key) ?? null, setItem: (key: string, value: string) => void items.set(key, value) };
    expect(onboardingSeen(storage)).toBe(false);
    markOnboardingSeen(storage);
    resetOnboardingMemory();
    expect(onboardingSeen(storage)).toBe(true);
    resetOnboardingMemory();
    const blocked = {
      getItem: (): string | null => {
        throw new Error("denied");
      },
      setItem: () => {
        throw new Error("denied");
      },
    };
    expect(onboardingSeen(blocked)).toBe(false);
    markOnboardingSeen(blocked);
    expect(onboardingSeen(blocked)).toBe(true);
    expect(onboardingSeen(null)).toBe(true);
  });

  it("show three tips and dismiss once", () => {
    let dismissed = 0;
    const card = new OnboardingCard(t, () => dismissed++);
    document.body.append(card.element);
    expect(card.element.querySelectorAll("li")).toHaveLength(3);
    expect(card.element.textContent).toContain(t.t("onboarding.browse"));
    expect(card.element.getAttribute("role")).toBeNull();
    (card.element.querySelector("button") as HTMLButtonElement).click();
    card.dismiss();
    expect(dismissed).toBe(1);
    expect(card.shown).toBe(false);
    expect(document.body.contains(card.element)).toBe(false);
  });

  it("wait until the feed accepts the token", () => {
    expect(["connecting", "auth_failed", "incompatible", "stopped"].map(feedAccepted)).toEqual([false, false, false, false]);
    expect(feedAccepted("waiting")).toBe(true);
    expect(feedAccepted("streaming")).toBe(true);
  });

  it("ignore dismissal until the card is on screen", () => {
    let dismissed = 0;
    const card = new OnboardingCard(t, () => dismissed++);
    card.dismiss();
    expect(dismissed).toBe(0);
    expect(card.dismissed).toBe(false);
    document.body.append(card.element);
    expect(card.shown).toBe(true);
  });
});

describe("preset name pill", () => {
  it("shows the name briefly", () => {
    vi.useFakeTimers();
    const flash = new PresetFlash();
    flash.show("Orbit");
    expect(flash.element.hidden).toBe(false);
    expect(flash.element.textContent).toBe("Orbit");
    vi.advanceTimersByTime(1_000);
    flash.show("Plasma");
    vi.advanceTimersByTime(1_000);
    expect(flash.element.hidden).toBe(false);
    vi.advanceTimersByTime(1_000);
    expect(flash.element.hidden).toBe(true);
  });
});

describe("stage gestures", () => {
  it("report a swipe or a tap on release", () => {
    const stage = document.createElement("canvas");
    const seen: string[] = [];
    attachSwipe(stage, (action) => seen.push(action), () => seen.push("tap"));
    const pointer = (type: string, x: number, t: number) => {
      const event = new Event(type);
      for (const [key, value] of Object.entries({ pointerType: "touch", pointerId: 1, clientX: x, clientY: 0, timeStamp: t })) {
        Object.defineProperty(event, key, { value });
      }
      stage.dispatchEvent(event);
    };
    pointer("pointerdown", 200, 0);
    pointer("pointerup", 50, 200);
    pointer("pointerdown", 200, 300);
    pointer("pointerup", 205, 400);
    expect(seen).toEqual(["next", "tap"]);
  });
});

describe("the app without live audio", () => {
  it("offers to open the page in a browser through a link the app's bridge can route", () => {
    const card = appFallbackCard(t);
    const link = card.querySelector("a") as HTMLAnchorElement;
    expect(card.querySelector("h2")?.textContent).toBe("Live audio needs a browser");
    expect(link.getAttribute("href")).toBe("./");
    expect(link.target).toBe("_blank");
    expect(link.textContent).toBe("Open in browser");
  });

  it("closes", () => {
    const card = appFallbackCard(t);
    document.body.append(card);
    (card.querySelector("button[aria-label='Close']") as HTMLButtonElement).click();
    expect(card.isConnected).toBe(false);
  });
});
