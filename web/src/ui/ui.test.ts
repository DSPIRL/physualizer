import { describe, expect, it } from "vitest";
import { createTranslator, viewerBundle } from "../i18n";
import source from "../../../providers/physualizer/strings.json";
import type { PresetEntry } from "../preset/runtime";
import { Activity, helpRows } from "./hud";
import { actionForKey, SHORTCUTS, swipeAction } from "./input";
import { choosePlayer, playerFromDisplay } from "./player";
import { eligibleEntries, initialSafeMode, safeEligible } from "./safety";
import { STATUS_DETAIL } from "../feed/physualizer";
import { feedStatus, isAmbient, STATUS, StatusBoard, statusAction, statusText, SUSTAINED_MS } from "./status";
import { BeatHistory, clampOffset, tapOffset } from "./tapsync";

const t = createTranslator({ url: "en", storage: null, languages: [] });

const entry = (id: string, bundled: boolean, intensity: string): PresetEntry =>
  ({ id, bundled, preset: { meta: { name: id, intensity } } }) as unknown as PresetEntry;

describe("status table", () => {
  it("has an English text for every status", () => {
    const bundle = viewerBundle(source);
    for (const { key } of Object.values(STATUS)) expect(bundle.has(key), key).toBe(true);
  });

  it("maps every feed state", () => {
    expect(feedStatus("streaming", undefined, false)).toBeNull();
    expect(feedStatus("connecting", undefined, false)?.id).toBe("connecting");
    expect(feedStatus("connecting", undefined, true)?.id).toBe("reconnecting");
    expect(feedStatus("waiting", "This source doesn't provide visualizer audio", true)?.id).toBe("no_audio");
    expect(feedStatus("waiting", STATUS_DETAIL["unsupported"], true)).toEqual({ id: "unsupported" });
    expect(STATUS.unsupported).toMatchObject({ level: "error", kiosk: "always" });
    expect(isAmbient({ id: "unsupported" })).toBe(false);
    expect(feedStatus("waiting", "Waiting for visualizer audio", true)).toEqual({ id: "waiting", detail: "Waiting for visualizer audio" });
    expect(feedStatus("waiting", "Waiting for playback", true)).toEqual({ id: "waiting" });
    expect(feedStatus("auth_failed", "bad", false)).toEqual({ id: "auth_failed", detail: "bad" });
    expect(feedStatus("incompatible", undefined, false)).toEqual({ id: "incompatible" });
    expect(feedStatus("stopped", undefined, false)?.id).toBe("stopped");
  });

  it("translates known feed details and keeps server text as it is", () => {
    expect(statusText(t, { id: "waiting", detail: "Paused" })).toBe("Waiting for playback\nPaused");
    expect(statusText(t, { id: "waiting", detail: "Custom server text" })).toBe("Waiting for playback\nCustom server text");
    expect(statusText(t, { id: "preset_failed", args: ["Orbit"] })).toBe("“Orbit” could not run");
  });

  it("shows errors over notices and notices over information", () => {
    const board = new StatusBoard();
    board.set("feed", { id: "connecting" });
    expect(board.current(0)?.id).toBe("connecting");
    board.notice({ id: "preset_failed", args: ["x"] }, 0, 1000);
    expect(board.current(500)?.id).toBe("preset_failed");
    expect(board.current(1500)?.id).toBe("connecting");
    board.set("feed", { id: "auth_failed" });
    board.notice({ id: "preset_failed", args: ["x"] }, 2000, 1000);
    expect(board.current(2100)?.id).toBe("auth_failed");
    board.set("feed", null);
    expect(board.current(5000)).toBeNull();
    board.set("app", { id: "no_presets" });
    expect(board.fatal?.id).toBe("no_presets");
  });
});

describe("ambient status", () => {
  it("keeps playback states out of toasts and names the toast action", () => {
    const board = new StatusBoard();
    board.set("feed", { id: "waiting", detail: "Paused" });
    expect(board.current(0)).toBeNull();
    expect(board.ambient()).toEqual({ id: "waiting", detail: "Paused" });
    board.set("feed", { id: "no_audio" });
    expect(board.ambient()?.id).toBe("no_audio");
    board.set("feed", { id: "auth_failed" });
    expect(board.ambient()).toBeNull();
    expect(statusAction({ id: "auth_failed" })).toBe("token");
    expect(statusAction({ id: "incompatible" })).toBe("reload");
    expect(statusAction({ id: "default_failed" })).toBe("reload");
    expect(statusAction({ id: "stopped" })).toBe("retry");
    expect(statusAction({ id: "preset_saved", args: ["x"] })).toBeUndefined();
  });
});

describe("kiosk status", () => {
  it("shows only messages that need action, and an unreachable server once it lasts", () => {
    const board = new StatusBoard();
    board.set("feed", { id: "connecting" }, 0);
    board.notice({ id: "preset_failed", args: ["x"] }, 0);
    board.notice({ id: "preset_saved", args: ["x"] }, 0);
    board.set("app", { id: "store_unavailable" }, 0);
    expect(board.kiosk(1_000)).toBeNull();
    expect(board.kiosk(SUSTAINED_MS)?.id).toBe("unreachable");
    board.set("feed", null, SUSTAINED_MS + 1);
    board.set("feed", { id: "reconnecting" }, SUSTAINED_MS + 2);
    expect(board.kiosk(SUSTAINED_MS + 5_000)).toBeNull();
    board.set("feed", { id: "connecting" }, SUSTAINED_MS + 10_000);
    expect(board.kiosk(2 * SUSTAINED_MS + 2)?.id).toBe("unreachable");
    board.set("feed", { id: "waiting" }, 3 * SUSTAINED_MS);
    expect(board.kiosk(10 * SUSTAINED_MS)).toBeNull();
    board.set("feed", { id: "auth_failed" }, 10 * SUSTAINED_MS);
    expect(board.kiosk(10 * SUSTAINED_MS)?.id).toBe("auth_failed");
    board.set("feed", null);
    board.set("app", { id: "default_failed" });
    expect(board.kiosk(0)?.id).toBe("default_failed");
  });
});

describe("keys and gestures", () => {
  it("maps the documented shortcuts", () => {
    expect(actionForKey({ key: "ArrowRight" })).toBe("next");
    expect(actionForKey({ key: "ArrowLeft" })).toBe("previous");
    expect(actionForKey({ key: "F" })).toBe("fullscreen");
    expect(actionForKey({ key: "s" })).toBe("safe");
    expect(actionForKey({ key: "?" })).toBe("help");
    expect(actionForKey({ key: " " })).toBe("pause");
    expect(actionForKey({ key: "f", ctrlKey: true })).toBeNull();
    expect(actionForKey({ key: "x" })).toBeNull();
  });

  it("lists every shortcut in the help with a text", () => {
    const rows = helpRows(t, () => true);
    expect(rows).toHaveLength(SHORTCUTS.length);
    for (const row of rows) expect(row.text).not.toMatch(/^help\./);
    expect(helpRows(t, (a) => a !== "sync").some((r) => r.keys === "T")).toBe(false);
  });

  it("recognises horizontal swipes only", () => {
    expect(swipeAction(-120, 10, 200)).toBe("next");
    expect(swipeAction(120, -20, 200)).toBe("previous");
    expect(swipeAction(30, 0, 200)).toBeNull();
    expect(swipeAction(100, 90, 200)).toBeNull();
    expect(swipeAction(200, 0, 2000)).toBeNull();
  });
});

describe("Activity", () => {
  it("hides after a quiet period and can be pinned or hidden", () => {
    const activity = new Activity(1000);
    expect(activity.visible(0)).toBe(false);
    activity.wake(0);
    expect(activity.visible(500)).toBe(true);
    expect(activity.visible(1500)).toBe(false);
    activity.toggle(1500);
    expect(activity.visible(99_999)).toBe(true);
    activity.toggle(99_999);
    expect(activity.visible(100_000)).toBe(false);
    activity.wake(100_000);
    expect(activity.visible(100_100)).toBe(true);
  });
});

describe("player selection", () => {
  it("prefers the URL, then the display's player, then whichever plays", () => {
    expect(choosePlayer("kitchen", "lounge")).toEqual({ player: "kitchen", source: "url" });
    expect(choosePlayer(null, "lounge")).toEqual({ player: "lounge", source: "display" });
    expect(playerFromDisplay("kitchen", "lounge")).toEqual({ pinned: "kitchen", adopt: false });
    expect(playerFromDisplay("kitchen", null)).toEqual({ pinned: "kitchen", adopt: false });
    expect(playerFromDisplay(null, "lounge")).toEqual({ pinned: "lounge", adopt: true });
    expect(playerFromDisplay(null, null)).toEqual({ pinned: null, adopt: true });
    expect(choosePlayer(null, null)).toEqual({ player: null, source: "auto" });
  });
});

describe("Safe Mode", () => {
  it("follows the URL, then the stored choice, then reduced motion", () => {
    expect(initialSafeMode({ available: true, url: null, stored: null, reducedMotion: true })).toBe(true);
    expect(initialSafeMode({ available: true, url: null, stored: false, reducedMotion: true })).toBe(false);
    expect(initialSafeMode({ available: true, url: true, stored: false, reducedMotion: false })).toBe(true);
    expect(initialSafeMode({ available: false, url: true, stored: true, reducedMotion: true })).toBe(false);
  });

  it("keeps only bundled presets that are not high-flash", () => {
    const entries = [entry("a", true, "chill"), entry("b", true, "high-flash"), entry("c", false, "chill")];
    expect(eligibleEntries(entries, true).map((e) => e.id)).toEqual(["a"]);
    expect(eligibleEntries(entries, false)).toHaveLength(3);
    expect(safeEligible(entries[0]!)).toBe(true);
  });
});

describe("tap to sync", () => {
  const beats = Array.from({ length: 20 }, (_, i) => 1_000_000 + i * 500_000);

  it("measures how late the taps fall after the beats", () => {
    const taps = beats.slice(2, 10).map((b, i) => b + 120_000 + (i % 2 ? 8_000 : -8_000));
    expect(tapOffset(taps, beats)).toEqual({ ok: true, offsetMs: 120, taps: 8 });
    const early = beats.slice(2, 8).map((b) => b - 60_000);
    expect(tapOffset(early, beats)).toMatchObject({ ok: true, offsetMs: -60 });
  });

  it("refuses too few taps, missing beats and scattered taps", () => {
    expect(tapOffset([1, 2, 3], beats)).toEqual({ ok: false, reason: "few_taps" });
    expect(tapOffset([1, 2, 3, 4], [])).toEqual({ ok: false, reason: "no_beats" });
    const scattered = beats.slice(0, 8).map((b, i) => b + (i % 2 ? 230_000 : -230_000));
    expect(tapOffset(scattered, beats)).toEqual({ ok: false, reason: "uncertain" });
  });

  it("clamps the offset to what the server stores", () => {
    expect(clampOffset(9_000)).toBe(5_000);
    expect(clampOffset(-9_000)).toBe(-5_000);
    expect(clampOffset(Number.NaN)).toBe(0);
    expect(clampOffset(12.6)).toBe(13);
  });

  it("keeps a bounded beat history", () => {
    const history = new BeatHistory(3);
    for (const v of [1, 2, 3, 4, Number.NaN]) history.add(v);
    expect(history.values).toEqual([2, 3, 4]);
  });
});
