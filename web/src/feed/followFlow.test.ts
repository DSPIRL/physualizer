import { describe, expect, it, vi } from "vitest";
import fixtures from "../../../tests/fixtures/protocol_v2.json";
import { AppFollow, controlEvents } from "./appFollow";
import { PhysualizerFeed } from "./physualizer";
import { PlayerPick } from "./playerPick";
import { FakeSocket } from "./socketTesting";

const server = Object.fromEntries(fixtures.server.map((entry) => [entry.name, entry.message])) as Record<string, Record<string, unknown>>;
const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

function world(options: { following?: boolean; player?: string | null } = {}) {
  const sockets: FakeSocket[] = [];
  const log: string[] = [];
  let following = options.following ?? true;
  const state = { requested: options.player ?? null, missing: false };
  const follow = new AppFollow({ following: () => following, onChange: () => undefined, setTimer: () => null, clearTimer: () => undefined });
  let feed: PhysualizerFeed | null = null;
  const pick = new PlayerPick({
    chosen: () => feed?.chosenPlayer ?? null,
    select: (player) => feed!.selectPlayer(player),
    apply: (player) => log.push(`apply ${player}`),
    remember: () => Promise.resolve(true),
    found: () => undefined,
    rewatch: () => undefined,
    onGone: (player) => {
      if (following) return;
      log.push(`fallback ${player}`);
      state.missing = true;
      void feed?.followForNow().catch(() => undefined);
    },
  });
  const events = controlEvents({
    follow,
    pick,
    onAttached: (id, _name, moved) => {
      log.push(`attached ${id}${moved ? " moved" : ""}`);
      if (id === state.requested) state.missing = false;
    },
    onDetached: () => log.push("detached"),
  });
  feed = new PhysualizerFeed({
    url: "ws://ma/physualizer/ws",
    token: "secret",
    player: options.player ?? null,
    createSocket: (url) => {
      const socket = new FakeSocket(url);
      sockets.push(socket);
      return socket;
    },
    nowUs: () => 1_000,
    random: () => 0.5,
    handlers: { onPlayer: events.onPlayer, onPlayerGone: events.onPlayerGone, onConnection: events.onConnection },
  });
  follow.attach(feed);
  feed.start();
  sockets[0]!.open();
  sockets[0]!.text(server["hello with players"]);
  const socket = sockets[0]!;
  const selects = () => socket.sent.filter((message) => message["type"] === "player/select");
  const lastId = () => selects().at(-1)!["id"];
  const attach = (player: string) => socket.text({ type: "player", player_id: player, name: player });
  const answer = (id: unknown, player: string) => socket.text({ type: "result", id, ok: true, data: { player_id: player, name: player } });
  const refuse = (id: unknown) => socket.text({ type: "result", id, ok: false, error: { code: "no_player", message: "No such player" } });
  const lose = (player: string) => socket.text({ ...server["player gone"], player_id: player });
  return { sockets, state, feed: feed, follow, pick, log, socket, selects, lastId, attach, answer, refuse, lose, follows: (value: boolean) => void (following = value) };
}

describe("following the app's player over the controls", () => {
  it("selects the watched player again after it is attached, answered and lost in one batch, and on its next announcement", async () => {
    const { follow, selects, lastId, attach, answer, refuse, lose } = world();
    follow.announce("kitchen");
    const first = lastId();
    attach("kitchen");
    answer(first, "kitchen");
    lose("kitchen");
    await settle();
    expect(selects().map((message) => message["player_id"])).toEqual(["kitchen", "kitchen"]);
    expect(follow.view).toBe("hidden");
    refuse(lastId());
    await settle();
    follow.announce(null);
    follow.announce("kitchen");
    expect(selects().map((message) => message["player_id"])).toEqual(["kitchen", "kitchen", "kitchen"]);
  });

  it("falls back from a picked player attached, answered and lost in one batch", async () => {
    const { pick, log, lastId, attach, answer, lose } = world({ following: false, player: "attic" });
    attach("attic");
    const picked = pick.pick("kitchen");
    const id = lastId();
    attach("kitchen");
    answer(id, "kitchen");
    lose("kitchen");
    await picked;
    expect(log).toEqual(["attached attic moved", "attached kitchen moved", "detached", "apply kitchen", "fallback kitchen"]);
  });

  it("falls back from the player the server took when an overlapping pick was refused", async () => {
    const { pick, feed, log, selects, attach, answer, refuse, lose } = world({ following: false, player: "attic" });
    attach("attic");
    const kitchen = pick.pick("kitchen");
    const office = pick.pick("office");
    const [first, second] = selects().map((message) => message["id"]);
    refuse(second);
    await expect(office).rejects.toThrow();
    attach("kitchen");
    answer(first, "kitchen");
    await kitchen;
    expect(feed.chosenPlayer).toBe("kitchen");
    lose("kitchen");
    expect(log.slice(-2)).toEqual(["detached", "fallback kitchen"]);
  });

  it("forgets a chosen player the server let go, so following the app never shows it", () => {
    const { follow, log, attach, lose, follows, selects } = world({ following: false, player: "attic" });
    attach("attic");
    expect(follow.confirmed).toBe("attic");
    lose("attic");
    expect(follow.confirmed).toBeNull();
    expect(log).toEqual(["attached attic moved", "detached", "fallback attic"]);
    follows(true);
    follow.announce("attic");
    expect(follow.view).toBe("hidden");
    expect(selects().at(-1)).toMatchObject({ player_id: "attic" });
  });

  it("forgets the player at once when it is lost during a pick, before the pick settles", () => {
    const { follow, pick, log, attach, lose } = world({ following: false, player: "attic" });
    attach("attic");
    void pick.pick("kitchen").catch(() => undefined);
    lose("attic");
    expect(follow.confirmed).toBeNull();
    expect(log).toEqual(["attached attic moved", "detached"]);
  });

  it("forgets a followed player the server let go on its own, without a fallback", () => {
    const { follow, log, socket, attach, follows } = world({ following: false });
    attach("kitchen");
    socket.text({ type: "status", state: "no_player" });
    expect(follow.confirmed).toBeNull();
    expect(log).toEqual(["attached kitchen moved", "detached"]);
    follows(true);
    follow.announce("kitchen");
    expect(follow.view).toBe("hidden");
  });

  it("pins the watched player once when the server only happened to follow it", async () => {
    const { follow, selects, lastId, attach, answer } = world();
    attach("kitchen");
    follow.announce("kitchen");
    expect(follow.view).toBe("shown");
    expect(selects().map((message) => message["player_id"])).toEqual(["kitchen"]);
    answer(lastId(), "kitchen");
    await settle();
    attach("kitchen");
    follow.announce("kitchen");
    expect(selects()).toHaveLength(1);
  });

  it("lets a followed stand-in go while a chosen player is missing, without falling back again", async () => {
    const { feed, log, socket, attach, lose, selects } = world({ following: false, player: "attic" });
    attach("attic");
    lose("attic");
    socket.text({ ...server["result player follow"], id: selects().at(-1)!["id"] });
    await Promise.resolve();
    attach("kitchen");
    const sent = selects().length;
    socket.text({ type: "status", state: "no_player" });
    await settle();
    expect(log.filter((entry) => entry.startsWith("fallback"))).toEqual(["fallback attic"]);
    expect(log.at(-1)).toBe("detached");
    expect(selects()).toHaveLength(sent);
    expect(feed.chosenPlayer).toBe("attic");
  });

  it("asks for a missing chosen player again on reconnect and stops missing it once the server attaches it", async () => {
    vi.useFakeTimers();
    try {
      const { sockets, state, feed, socket, attach, lose, selects } = world({ following: false, player: "attic" });
      attach("attic");
      lose("attic");
      expect(state.missing).toBe(true);
      socket.text({ ...server["result player follow"], id: selects().at(-1)!["id"] });
      await Promise.resolve();
      attach("kitchen");
      expect(feed.chosenPlayer).toBe("attic");
      socket.remoteClose(1006);
      vi.advanceTimersByTime(1_000);
      sockets[1]!.open();
      expect(sockets[1]!.sent.slice(0, 2)).toMatchObject([{ type: "auth", player: "attic" }, { type: "client/hello", player: "attic" }]);
      sockets[1]!.text(server["hello with players"]);
      sockets[1]!.text({ type: "player", player_id: "attic", name: "attic" });
      expect(state.missing).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });
});
