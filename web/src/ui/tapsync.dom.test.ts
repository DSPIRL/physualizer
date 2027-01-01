import { afterEach, describe, expect, it } from "vitest";
import { createTranslator } from "../i18n";
import { TapPanel } from "./tapsync";

const t = createTranslator({ url: "en", storage: null, languages: [] });

afterEach(() => {
  document.body.replaceChildren();
});

function panel(options: { delayOnly?: boolean; offsetMs?: number; beats?: number[] }) {
  const previews: number[] = [];
  let now = 0;
  const tap = new TapPanel({
    t,
    currentOffsetMs: () => options.offsetMs ?? 0,
    serverNowUs: () => now,
    beats: () => options.beats ?? [],
    onPreview: (ms) => previews.push(ms),
    onSave: async () => undefined,
    onClose: () => undefined,
    ...(options.delayOnly ? { delayOnly: true } : {}),
  });
  document.body.append(tap.element);
  const nudge = (label: string) => [...tap.element.querySelectorAll("button")].find((b) => b.getAttribute("aria-label") === label)!.click();
  return { tap, previews, nudge, at: (us: number) => void (now = us), text: () => tap.element.textContent ?? "" };
}

describe("Tap to sync", () => {
  it("only delays in the app's frame, and says so", () => {
    const { previews, nudge, text } = panel({ delayOnly: true, offsetMs: -40 });
    expect(text()).toContain("In the app, sync can only delay the visuals, not make them earlier.");
    expect(text()).toContain("Current offset: 0 ms");
    nudge("50 ms earlier");
    nudge("10 ms later");
    expect(previews).toEqual([0, 10]);
  });

  it("keeps the offset at zero when the taps ask for earlier visuals", () => {
    const beats = [1_000_000, 1_500_000, 2_000_000, 2_500_000, 3_000_000];
    const { tap, previews, at, text } = panel({ delayOnly: true, beats });
    for (const beat of beats.slice(0, 4)) {
      at(beat - 60_000);
      tap.tap();
    }
    expect(previews.at(-1)).toBe(0);
    expect(text()).toContain("which the app can not do, so the offset stays at 0 ms");
  });

  it("goes either way in a browser", () => {
    const { previews, nudge, text } = panel({ offsetMs: -40 });
    expect(text()).not.toContain("can only delay");
    nudge("50 ms earlier");
    expect(previews).toEqual([-90]);
  });
});
