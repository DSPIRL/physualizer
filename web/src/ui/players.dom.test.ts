import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PlayerEntry } from "../feed/protocol";
import { createTranslator } from "../i18n";
import { openDialog } from "./dialog";
import { PlayerChooser, playerRows } from "./players";

const t = createTranslator({ url: "en", storage: null, languages: [] });

const KITCHEN: PlayerEntry = { playerId: "kitchen", name: "Kitchen", playing: true };
const OFFICE: PlayerEntry = { playerId: "office", name: "Office", playing: false };

function chooser(options: { players?: PlayerEntry[]; current?: string | null; locked?: boolean; fail?: boolean; failCode?: string; forget?: boolean; followApp?: boolean; missing?: () => boolean } = {}) {
  let current = options.current ?? null;
  let players = options.players ?? [KITCHEN, OFFICE];
  const chosen: (string | null)[] = [];
  let closed = 0;
  let lists = 0;
  const panel = new PlayerChooser({
    t,
    locked: options.locked ?? false,
    ...(options.followApp ? { followApp: true } : {}),
    ...(options.missing ? { missing: options.missing } : {}),
    current: () => current,
    list: async () => {
      lists++;
      return players;
    },
    onChoose: async (id) => {
      chosen.push(id);
      if (options.fail) throw Object.assign(new Error("nope"), options.failCode ? { code: options.failCode } : {});
      current = id;
      return !options.forget;
    },
    onClose: () => closed++,
    pollMs: 1_000,
  });
  const root = document.createElement("div");
  document.body.append(root);
  openDialog(root, panel.element);
  return {
    panel,
    chosen,
    closed: () => closed,
    lists: () => lists,
    setPlayers: (next: PlayerEntry[]) => (players = next),
    radios: () => [...panel.element.querySelectorAll<HTMLInputElement>("input[type=radio]")],
    rows: () => [...panel.element.querySelectorAll<HTMLElement>(".players-row")].map((row) => row.textContent),
  };
}

const settle = async () => {
  for (let i = 0; i < 5; i++) await Promise.resolve();
};

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  document.body.replaceChildren();
});

describe("playerRows", () => {
  it("puts Follow playback first and keeps a chosen player that is not listed", () => {
    expect(playerRows([KITCHEN], "attic", "Follow").map((row) => [row.playerId, row.missing])).toEqual([
      [null, false],
      ["kitchen", false],
      ["attic", true],
    ]);
    expect(playerRows([KITCHEN], "kitchen", "Follow")).toHaveLength(2);
  });
});

describe("PlayerChooser", () => {
  it("lists Follow playback as the default, then the players with a playing indicator", async () => {
    const { panel, radios, rows } = chooser();
    await settle();
    expect(panel.element.getAttribute("role")).toBe("dialog");
    expect(panel.element.querySelector("[role=radiogroup]")).not.toBeNull();
    expect(rows()).toEqual([
      `${t.t("players.follow")}${t.t("players.follow_detail")}`,
      `Kitchen${t.t("players.playing")}`,
      "Office",
    ]);
    expect(radios()[0]!.checked).toBe(true);
    const kitchen = radios()[1]!;
    const description = document.getElementById(kitchen.getAttribute("aria-describedby") ?? "");
    expect(description?.textContent).toBe(t.t("players.playing"));
    expect(document.getElementById(kitchen.getAttribute("aria-labelledby") ?? "")?.textContent).toBe("Kitchen");
    expect(radios()[2]!.hasAttribute("aria-describedby")).toBe(false);
    expect(panel.element.querySelector(".players-row.playing .players-dot")?.getAttribute("aria-hidden")).toBe("true");
  });

  it("names the default after the app's player in the app's frame, and says what follows it", async () => {
    const { rows } = chooser({ followApp: true });
    await settle();
    expect(rows()[0]).toContain("Follow app player");
    expect(rows()[0]).toContain("track info shows only while one player is playing");
  });

  it("switches live when a player is chosen and back to following", async () => {
    const { chosen, radios } = chooser();
    await settle();
    radios()[2]!.click();
    await settle();
    expect(chosen).toEqual(["office"]);
    expect(radios()[2]!.checked).toBe(true);
    radios()[0]!.click();
    await settle();
    expect(chosen).toEqual(["office", null]);
    expect(radios()[0]!.checked).toBe(true);
  });

  it("puts the choice back and says why when switching fails", async () => {
    const { panel, chosen, radios } = chooser({ fail: true });
    await settle();
    radios()[1]!.click();
    await settle();
    expect(chosen).toEqual(["kitchen"]);
    expect(radios()[0]!.checked).toBe(true);
    expect(panel.element.querySelector("[role=status]")?.textContent).toBe(t.t("players.choose_failed", "nope"));
  });

  it("checks no row while the chosen player is missing, so choosing it again picks it", async () => {
    let missing = true;
    const { chosen, radios } = chooser({ current: "kitchen", missing: () => missing });
    await settle();
    expect(radios().map((radio) => radio.checked)).toEqual([false, false, false]);
    radios()[1]!.click();
    await settle();
    expect(chosen).toEqual(["kitchen"]);
    missing = false;
  });

  it("says nothing when a later choice overtook the switch", async () => {
    const { panel, radios } = chooser({ fail: true, failCode: "superseded" });
    await settle();
    radios()[1]!.click();
    await settle();
    expect(panel.element.querySelector("[role=status]")?.textContent).toBe("");
  });

  it("updates the list while open and stops when closed", async () => {
    const { panel, rows, lists, setPlayers, closed } = chooser();
    await settle();
    setPlayers([{ ...OFFICE, playing: true }]);
    vi.advanceTimersByTime(1_000);
    await settle();
    expect(rows()).toEqual([`${t.t("players.follow")}${t.t("players.follow_detail")}`, `Office${t.t("players.playing")}`]);
    panel.close();
    expect(closed()).toBe(1);
    const before = lists();
    vi.advanceTimersByTime(5_000);
    await settle();
    expect(lists()).toBe(before);
  });

  it("leaves rows alone when a refresh changes nothing and patches them in place otherwise", async () => {
    const { panel, radios, setPlayers } = chooser();
    await settle();
    const before = radios();
    before[2]!.focus();
    const focus = vi.spyOn(HTMLElement.prototype, "focus");
    vi.advanceTimersByTime(1_000);
    await settle();
    expect(radios()).toEqual(before);
    setPlayers([{ ...KITCHEN, playing: false }, { ...OFFICE, playing: true }]);
    vi.advanceTimersByTime(1_000);
    await settle();
    expect(radios()).toEqual(before);
    expect(document.activeElement).toBe(before[2]);
    expect(focus).not.toHaveBeenCalled();
    expect(panel.element.querySelector(".players-row:nth-child(3) .players-detail")?.textContent).toBe(t.t("players.playing"));
    expect((panel.element.querySelector(".players-row:nth-child(2) .players-dot") as HTMLElement).hidden).toBe(true);
    focus.mockRestore();
  });

  it("moves focus to the checked choice when the focused player goes away", async () => {
    const { radios, setPlayers } = chooser();
    await settle();
    radios()[2]!.focus();
    setPlayers([KITCHEN]);
    vi.advanceTimersByTime(1_000);
    await settle();
    expect(radios()).toHaveLength(2);
    expect(document.activeElement).toBe(radios()[0]);
  });

  it("keeps ids apart for a player called follow", async () => {
    const { panel } = chooser({ players: [{ playerId: "follow", name: "Follow", playing: true }] });
    await settle();
    const ids = [...panel.element.querySelectorAll("[id]")].map((el) => el.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("says when a switch worked but could not be remembered", async () => {
    const { panel, radios } = chooser({ forget: true });
    await settle();
    radios()[1]!.click();
    await settle();
    expect(radios()[1]!.checked).toBe(true);
    expect(panel.element.querySelector("[role=status]")?.textContent).toBe(t.t("players.not_remembered"));
    vi.advanceTimersByTime(1_000);
    await settle();
    expect(panel.element.querySelector("[role=status]")?.textContent).toBe(t.t("players.not_remembered"));
  });

  it("marks a chosen player that is gone and notes an address override", async () => {
    const { panel, radios, rows } = chooser({ current: "attic", locked: true });
    await settle();
    expect(rows().at(-1)).toBe(`attic${t.t("players.missing")}`);
    expect(radios().at(-1)!.checked).toBe(true);
    expect(panel.element.querySelector(".players-note")?.textContent).toBe(t.t("players.locked"));
  });

  it("closes from its button", async () => {
    const { panel, closed } = chooser();
    await settle();
    [...panel.element.querySelectorAll("button")].at(-1)!.click();
    expect(closed()).toBe(1);
  });
});
