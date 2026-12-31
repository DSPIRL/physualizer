import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PlayerEntry } from "../feed/protocol";
import { createTranslator } from "../i18n";
import { openDialog } from "./dialog";
import { PlayerChooser, playerRows } from "./players";

const t = createTranslator({ url: "en", storage: null, languages: [] });

const KITCHEN: PlayerEntry = { playerId: "kitchen", name: "Kitchen", playing: true };
const OFFICE: PlayerEntry = { playerId: "office", name: "Office", playing: false };

function chooser(options: { players?: PlayerEntry[]; current?: string | null; locked?: boolean; fail?: boolean } = {}) {
  let current = options.current ?? null;
  let players = options.players ?? [KITCHEN, OFFICE];
  const chosen: (string | null)[] = [];
  let closed = 0;
  let lists = 0;
  const panel = new PlayerChooser({
    t,
    locked: options.locked ?? false,
    current: () => current,
    list: async () => {
      lists++;
      return players;
    },
    onChoose: async (id) => {
      chosen.push(id);
      if (options.fail) throw new Error("nope");
      current = id;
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
    expect(panel.element.querySelector(".players-row.playing .players-dot")?.getAttribute("aria-hidden")).toBe("true");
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

  it("keeps focus on the focused player when the list refreshes", async () => {
    const { radios } = chooser();
    await settle();
    radios()[2]!.focus();
    vi.advanceTimersByTime(1_000);
    await settle();
    expect(document.activeElement).toBe(radios()[2]);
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
