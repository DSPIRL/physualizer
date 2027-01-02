import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fixtures from "../../../tests/fixtures/protocol_v2.json";
import { AUTH_FAILED_CODE } from "./client";
import { clearsStream, idleStreamState, PhysualizerFeed, type PhysualizerFeedState, RequestFailure } from "./physualizer";
import { HANDSHAKE_TIMEOUT_CODE, PROTOCOL_MISMATCH_CODE } from "./protocol";
import { physualizerFeedUrl } from "./url";
import { FakeSocket } from "./socketTesting";

const server = Object.fromEntries(fixtures.server.map((entry) => [entry.name, entry.message]));
const binary = Object.fromEntries(fixtures.binary.map((entry) => [entry.name, entry.hex]));

function setup(token: string | null = "secret", player: string | null = null) {
  const sockets: FakeSocket[] = [];
  const states: [PhysualizerFeedState, string | undefined][] = [];
  const waveforms: number[] = [];
  const features: string[] = [];
  const beats: boolean[] = [];
  const resets: (number | null)[] = [];
  const flags: Readonly<Record<string, boolean>>[] = [];
  const artwork: (string | null)[] = [];
  const feed = new PhysualizerFeed({
    url: "ws://ma/physualizer/ws",
    token,
    player,
    createSocket: (url) => {
      const socket = new FakeSocket(url);
      sockets.push(socket);
      return socket;
    },
    nowUs: () => 1_000,
    random: () => 0.5,
    handlers: {
      onState: (state, detail) => states.push([state, detail]),
      onWaveform: (frame) => waveforms.push(frame.endUs),
      onFeature: (frame) => features.push(frame.kind),
      onBeat: (frame) => beats.push(frame.downbeat),
      onStreamReset: (generation) => resets.push(generation),
      onFlags: (value) => flags.push(value),
      onArtwork: (frame) => artwork.push(frame.format),
    },
  });
  return { feed, sockets, states, waveforms, features, beats, resets, flags, artwork };
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("PhysualizerFeed", () => {
  it("authenticates, says hello and syncs the clock", () => {
    const { feed, sockets } = setup("secret", "kitchen");
    feed.start();
    sockets[0]!.open();
    expect(sockets[0]!.binaryType).toBe("arraybuffer");
    expect(sockets[0]!.sent.slice(0, 3)).toEqual([
      { type: "auth", token: "secret", player: "kitchen" },
      { type: "client/hello", protocol: [2], types: ["waveform", "beat"], player: "kitchen" },
      { type: "client/time", client_us: 1_000 },
    ]);
    sockets[0]!.text({ type: "server/time", client_us: 1_000, received_us: 6_000, sent_us: 6_000 });
    expect(feed.clock.offsetUs).toBe(5_000);
  });

  it("skips auth on an authenticated page", () => {
    const { feed, sockets } = setup(null);
    feed.start();
    sockets[0]!.open();
    expect(sockets[0]!.sent[0]).toEqual({ type: "client/hello", protocol: [2], types: ["waveform", "beat"] });
  });

  it("passes the server defaults of the hello on", () => {
    const seen: unknown[] = [];
    const sockets: FakeSocket[] = [];
    const feed = new PhysualizerFeed({
      url: "ws://ma/physualizer/ws",
      token: null,
      player: null,
      createSocket: (url) => {
        const socket = new FakeSocket(url);
        sockets.push(socket);
        return socket;
      },
      handlers: { onDefaults: (value) => seen.push(value) },
    });
    feed.start();
    sockets[0]!.open();
    sockets[0]!.text(server["hello with defaults"]);
    sockets[0]!.text(server["hello"]);
    expect(seen).toEqual([(server["hello with defaults"] as { defaults: unknown }).defaults, null]);
  });

  it("passes the flags of the server's hello on", () => {
    const { feed, sockets, flags } = setup();
    feed.start();
    sockets[0]!.open();
    sockets[0]!.text(server["hello with flags"]);
    expect(flags).toEqual([{ imported_shaders: true, debug_hud: false }]);
  });

  it("only passes frames of the current generation on", () => {
    const { feed, sockets, waveforms, features, beats, resets, states } = setup();
    feed.start();
    sockets[0]!.open();
    sockets[0]!.text(server["hello"]);
    expect(states.at(-1)?.[0]).toBe("waiting");
    sockets[0]!.binary(binary["mono u8 waveform"]!);
    expect(waveforms).toEqual([]);

    sockets[0]!.text(server["stream start"]);
    sockets[0]!.binary(binary["mono u8 waveform"]!);
    sockets[0]!.binary(binary["downbeat"]!);
    sockets[0]!.binary(binary["beat"]!);
    sockets[0]!.binary(binary["spectrum"]!);
    sockets[0]!.binary(binary["peak"]!);
    expect(waveforms).toEqual([1_234_567_890_123]);
    expect(features).toEqual(["spectrum", "peak"]);
    expect(beats).toEqual([true]);
    expect(states.at(-1)?.[0]).toBe("streaming");

    sockets[0]!.text(server["stream clear"]);
    sockets[0]!.binary(binary["mono u8 waveform"]!);
    expect(waveforms).toEqual([1_234_567_890_123]);
    expect(resets).toEqual([7, 8]);

    sockets[0]!.text({ type: "stream/end", generation: 7 });
    expect(feed.generation).toBe(8);
    sockets[0]!.text(server["stream end"]);
    expect(feed.generation).toBeNull();
    expect(resets).toEqual([7, 8, null]);
    expect(states.at(-1)).toEqual(["waiting", "Playback stopped"]);
    expect(feed.stats.stale).toBe(3);
  });

  it("waits through a stall in a running stream and resumes it with its beats", () => {
    const { feed, sockets, waveforms, beats, resets, states } = setup();
    feed.start();
    sockets[0]!.open();
    sockets[0]!.text(server["hello"]);
    sockets[0]!.text(server["stream start"]);
    sockets[0]!.binary(binary["mono u8 waveform"]!);
    sockets[0]!.binary(binary["downbeat"]!);
    expect(states.at(-1)?.[0]).toBe("streaming");

    sockets[0]!.text(server["waiting for data"]);
    expect(states.at(-1)).toEqual(["waiting", "Waiting for visualizer audio"]);
    expect(feed.stalled).toBe(true);
    expect(clearsStream("waiting", feed.stalled)).toBe(false);
    expect(feed.generation).toBe(7);
    sockets[0]!.binary(binary["downbeat"]!);
    sockets[0]!.text({ type: "status", state: "playing" });
    expect(states.at(-1)?.[0]).toBe("streaming");
    expect(feed.stalled).toBe(false);

    sockets[0]!.text(server["waiting for data"]);
    sockets[0]!.binary(binary["mono u8 waveform"]!);
    expect(states.at(-1)?.[0]).toBe("streaming");
    expect(feed.stalled).toBe(false);
    expect(resets).toEqual([7]);
    expect(beats).toEqual([true, true]);
    expect(waveforms).toHaveLength(2);
  });

  it("clears the stream when it really ends or is replaced, stalled or not", () => {
    const { feed, sockets, resets, states } = setup();
    feed.start();
    sockets[0]!.open();
    sockets[0]!.text(server["hello"]);
    expect(clearsStream(states.at(-1)![0], feed.stalled)).toBe(true);
    sockets[0]!.text(server["waiting for data"]);
    expect(feed.stalled).toBe(false);
    expect(clearsStream(states.at(-1)![0], feed.stalled)).toBe(true);
    sockets[0]!.text(server["stream start"]);
    sockets[0]!.text(server["waiting for data"]);
    sockets[0]!.text(server["stream clear"]);
    expect(feed.stalled).toBe(false);
    expect(resets).toEqual([7, 8]);
    expect(states.at(-1)?.[0]).toBe("streaming");
    sockets[0]!.text(server["waiting for data"]);
    sockets[0]!.text(server["stream end"]);
    expect(feed.stalled).toBe(false);
    expect(resets).toEqual([7, 8, null]);
    expect(states.at(-1)).toEqual(["waiting", "Playback stopped"]);
    expect(clearsStream(states.at(-1)![0], feed.stalled)).toBe(true);
  });

  it("passes artwork on whatever the stream generation", () => {
    const { feed, sockets, artwork } = setup();
    feed.start();
    sockets[0]!.open();
    sockets[0]!.text(server["hello"]);
    sockets[0]!.binary(binary["artwork jpeg"]!);
    sockets[0]!.text(server["stream start"]);
    sockets[0]!.binary(binary["artwork cleared"]!);
    expect(artwork).toEqual(["jpeg", null]);
    expect(feed.stats.malformed).toBe(0);
  });

  it("counts gaps between windows and malformed frames", () => {
    const { feed, sockets } = setup();
    feed.start();
    sockets[0]!.open();
    sockets[0]!.text(server["hello"]);
    sockets[0]!.text(server["stream start"]);
    const at = (endUs: number) => {
      const hex = binary["mono u8 waveform"]!;
      const end = new DataView(new ArrayBuffer(8));
      end.setBigInt64(0, BigInt(endUs), true);
      const field = [...new Uint8Array(end.buffer)].map((b) => b.toString(16).padStart(2, "0")).join("");
      return hex.slice(0, 32) + field + hex.slice(48);
    };
    const window = Math.round((8 * 1_000_000) / 44_100);
    sockets[0]!.binary(at(1_000_000));
    sockets[0]!.binary(at(1_000_000 + window));
    sockets[0]!.binary(at(1_000_000 + 4 * window));
    sockets[0]!.binary(fixtures.malformed[2]!.hex);
    expect(feed.stats).toMatchObject({ received: 3, gaps: 1, malformed: 1 });
  });

  it("explains why there is no audio", () => {
    const { feed, sockets, states } = setup();
    feed.start();
    sockets[0]!.open();
    sockets[0]!.text(server["hello"]);
    sockets[0]!.text(server["status"]);
    expect(states.at(-1)).toEqual(["waiting", "This source doesn't provide visualizer audio"]);
    sockets[0]!.text(server["waiting for data"]);
    expect(states.at(-1)).toEqual(["waiting", "Waiting for visualizer audio"]);
  });

  it("refuses a server without a common protocol and does not reconnect", () => {
    const { feed, sockets, states } = setup();
    feed.start();
    sockets[0]!.open();
    sockets[0]!.text(fixtures.future_hello);
    expect(states.at(-1)?.[0]).toBe("incompatible");
    expect(states.at(-1)?.[1]).toContain("protocol 3, 4");
    expect(states.at(-1)?.[1]).toContain("3.0.0");
    expect(sockets[0]!.closed).toBe(true);
    sockets[0]!.remoteClose(1000);
    vi.advanceTimersByTime(60_000);
    expect(sockets).toHaveLength(1);
  });

  it("refuses a protocol 1 server, as after a rollback of the plugin, and does not reconnect", () => {
    const { feed, sockets, states, waveforms } = setup();
    feed.start();
    sockets[0]!.open();
    sockets[0]!.text(fixtures.old_hello);
    expect(states.at(-1)?.[0]).toBe("incompatible");
    expect(states.at(-1)?.[1]).toContain("protocol 1 (Music Assistant 2.11.0)");
    expect(sockets[0]!.closed).toBe(true);
    sockets[0]!.remoteClose(1000);
    vi.advanceTimersByTime(60_000);
    expect(sockets).toHaveLength(1);
    expect(waveforms).toEqual([]);
  });

  it("stops when the server refuses its protocol", () => {
    const { feed, sockets, states } = setup();
    feed.start();
    sockets[0]!.open();
    sockets[0]!.text(server["protocol error"]);
    sockets[0]!.remoteClose(PROTOCOL_MISMATCH_CODE, "Unsupported protocol");
    expect(states.at(-1)?.[0]).toBe("incompatible");
    expect(states.at(-1)?.[1]).toContain("protocol 2");
    vi.advanceTimersByTime(60_000);
    expect(sockets).toHaveLength(1);
  });

  it("reconnects after a hello that came too late, without calling it incompatible", () => {
    const { feed, sockets, states } = setup();
    feed.start();
    sockets[0]!.open();
    sockets[0]!.remoteClose(HANDSHAKE_TIMEOUT_CODE, "No client/hello");
    expect(states.map(([state]) => state)).not.toContain("incompatible");
    vi.advanceTimersByTime(60_000);
    expect(sockets.length).toBeGreaterThan(1);
  });

  it("reports auth failure without reconnecting", () => {
    const { feed, sockets, states } = setup();
    feed.start();
    sockets[0]!.open();
    sockets[0]!.remoteClose(AUTH_FAILED_CODE, "Invalid or expired token");
    expect(states.at(-1)).toEqual(["auth_failed", "Invalid or expired token"]);
    vi.advanceTimersByTime(60_000);
    expect(sockets).toHaveLength(1);
  });

  it("reconnects after a drop and ends the stream it had", () => {
    const { feed, sockets, resets } = setup();
    feed.start();
    sockets[0]!.open();
    sockets[0]!.text(server["hello"]);
    sockets[0]!.text(server["stream start"]);
    sockets[0]!.remoteClose(1006);
    expect(resets).toEqual([7, null]);
    vi.advanceTimersByTime(1_000);
    expect(sockets).toHaveLength(2);
  });

  it("holds reports until the server has said hello", () => {
    const { feed, sockets } = setup(null);
    feed.report({ kind: "capability", webgl2: true });
    feed.start();
    sockets[0]!.open();
    expect(sockets[0]!.sent.some((m) => m["type"] === "client/report")).toBe(false);
    sockets[0]!.text(server["hello"]);
    feed.report({ kind: "error", error: "shader" });
    const reports = sockets[0]!.sent.filter((m) => m["type"] === "client/report");
    expect(reports).toEqual([
      { type: "client/report", report: { kind: "capability", webgl2: true } },
      { type: "client/report", report: { kind: "error", error: "shader" } },
    ]);
  });

  it("never puts the token in the address", () => {
    const { feed, sockets } = setup("secret", "kitchen");
    feed.start();
    expect(sockets[0]!.url).not.toContain("secret");
  });
});

function requestSetup(timeoutMs = 1_000) {
  const sockets: FakeSocket[] = [];
  const changes: [string, string][] = [];
  const favourites: (readonly string[])[] = [];
  const feed = new PhysualizerFeed({
    url: "ws://ma/physualizer/ws",
    token: null,
    player: null,
    requestTimeoutMs: timeoutMs,
    createSocket: (url) => {
      const socket = new FakeSocket(url);
      sockets.push(socket);
      return socket;
    },
    nowUs: () => 1_000,
    random: () => 0.5,
    handlers: {
      onPresetsChanged: (change, id) => changes.push([change, id]),
      onFavouritesChanged: (ids) => favourites.push(ids),
    },
  });
  const requests = (socket: FakeSocket) => socket.sent.filter((m) => typeof m["id"] === "string");
  return { feed, sockets, changes, favourites, requests };
}

async function failure(promise: Promise<unknown>): Promise<RequestFailure> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(RequestFailure);
    return error as RequestFailure;
  }
  throw new Error("expected the request to fail");
}

describe("PhysualizerFeed requests", () => {
  it("holds requests until hello and resolves them by id", async () => {
    const { feed, sockets, requests } = requestSetup();
    feed.start();
    const listed = feed.request("presets/list");
    const got = feed.request("presets/get", { preset_id: "bundled:demo" });
    sockets[0]!.open();
    expect(requests(sockets[0]!)).toEqual([]);
    sockets[0]!.text(server["hello"]);
    expect(feed.supportsPresets).toBe(true);
    expect(requests(sockets[0]!)).toEqual([
      { type: "presets/list", id: "r1" },
      { type: "presets/get", id: "r2", preset_id: "bundled:demo" },
    ]);
    sockets[0]!.text(server["result get"]);
    sockets[0]!.text(server["result list"]);
    expect(await listed).toEqual((server["result list"] as { data: unknown }).data);
    expect(await got).toMatchObject({ id: "bundled:demo", preset: { format: 1 } });
  });

  it("rejects with the server's error", async () => {
    const { feed, sockets } = requestSetup();
    feed.start();
    sockets[0]!.open();
    sockets[0]!.text(server["hello"]);
    for (let i = 0; i < 3; i++) void feed.request("presets/list").catch(() => undefined);
    const saving = feed.request("presets/save", { preset_id: "user:x", preset: {} });
    sockets[0]!.text(server["result error"]);
    const error = await failure(saving);
    expect(error.code).toBe("forbidden");
    expect(error.message).toContain("administrator");
  });

  it("times out without an answer and ignores a late one", async () => {
    const { feed, sockets } = requestSetup(500);
    feed.start();
    sockets[0]!.open();
    sockets[0]!.text(server["hello"]);
    const pending = feed.request("presets/list");
    vi.advanceTimersByTime(500);
    expect((await failure(pending)).code).toBe("timeout");
    sockets[0]!.text(server["result list"]);
  });

  it("fails sent requests when the connection drops and resends held ones after reconnecting", async () => {
    const { feed, sockets, requests } = requestSetup(60_000);
    feed.start();
    sockets[0]!.open();
    sockets[0]!.text(server["hello"]);
    const sent = feed.request("presets/list");
    sockets[0]!.remoteClose(1006);
    expect((await failure(sent)).code).toBe("disconnected");
    const held = feed.request("display/get", { display_id: "wall-1" });
    vi.advanceTimersByTime(1_000);
    sockets[1]!.open();
    sockets[1]!.text(server["hello"]);
    expect(requests(sockets[1]!)).toEqual([{ type: "display/get", id: "r2", display_id: "wall-1" }]);
    sockets[1]!.text({ ...server["result display"], id: "r2" });
    expect(await held).toMatchObject({ display_id: "wall-1" });
  });

  it("refuses requests to a server without the preset store", async () => {
    const { feed, sockets } = requestSetup();
    feed.start();
    const held = feed.request("presets/list");
    sockets[0]!.open();
    const { extensions: _, ...older } = server["hello"] as Record<string, unknown>;
    sockets[0]!.text(older);
    expect(feed.supportsPresets).toBe(false);
    expect((await failure(held)).code).toBe("unsupported");
    expect((await failure(feed.request("presets/list"))).code).toBe("unsupported");
  });

  it("offers a display reset only when the server advertises it", async () => {
    const { feed, sockets, requests } = requestSetup();
    feed.start();
    sockets[0]!.open();
    sockets[0]!.text(server["hello"]);
    expect(feed.supportsDisplayReset).toBe(false);
    const refused = await failure(feed.request("display/reset", { display_id: "wall-1", settings: ["mode"] }));
    expect(refused.code).toBe("unsupported");
    expect(refused.message).toContain("reset");
    expect(requests(sockets[0]!)).toEqual([]);
    const later = requestSetup();
    later.feed.start();
    later.sockets[0]!.open();
    later.sockets[0]!.text({ ...(server["hello"] as object), extensions: ["presets", "artwork", "display_reset"] });
    expect(later.feed.supportsDisplayReset).toBe(true);
    void later.feed.request("display/reset", { display_id: "wall-1", settings: ["mode"] });
    expect(later.requests(later.sockets[0]!)).toEqual([{ type: "display/reset", id: "r1", display_id: "wall-1", settings: ["mode"] }]);
  });

  it("fails everything when stopped", async () => {
    const { feed } = requestSetup();
    expect((await failure(feed.request("presets/list"))).code).toBe("stopped");
    feed.start();
    const held = feed.request("presets/list");
    feed.stop();
    expect((await failure(held)).code).toBe("stopped");
  });

  it("passes preset and favourite changes on", () => {
    const { feed, sockets, changes, favourites } = requestSetup();
    feed.start();
    sockets[0]!.open();
    sockets[0]!.text(server["hello"]);
    sockets[0]!.text(server["presets changed"]);
    sockets[0]!.text(server["presets deleted"]);
    sockets[0]!.text(server["favourites changed"]);
    expect(changes.map(([change]) => change)).toEqual(["saved", "deleted"]);
    expect(favourites).toEqual([["bundled:demo"]]);
  });
});

describe("PhysualizerFeed players", () => {
  function playerSetup(player: string | null = null) {
    const sockets: FakeSocket[] = [];
    let gone = 0;
    const goneFor: (string | null)[] = [];
    const playing: number[] = [];
    const connections: boolean[] = [];
    const feed = new PhysualizerFeed({
      url: "ws://ma/physualizer/ws",
      token: "secret",
      player,
      createSocket: (url) => {
        const socket = new FakeSocket(url);
        sockets.push(socket);
        return socket;
      },
      nowUs: () => 1_000,
      random: () => 0.5,
      handlers: {
        onPlayerGone: (player) => {
          gone++;
          goneFor.push(player);
        }, onPlaying: (count) => playing.push(count), onConnection: (connected) => connections.push(connected) },
    });
    const requests = (socket: FakeSocket) => socket.sent.filter((m) => typeof m["id"] === "string");
    return { feed, sockets, requests, gone: () => gone, goneFor, playing, connections };
  }

  it("says when the controls connect and when they are lost", () => {
    const { feed, sockets, connections } = playerSetup();
    feed.start();
    sockets[0]!.open();
    expect(connections).toEqual([]);
    sockets[0]!.text(server["hello with players"]);
    sockets[0]!.remoteClose(1006);
    vi.advanceTimersByTime(1_000);
    sockets[1]!.open();
    sockets[1]!.remoteClose(1006);
    vi.advanceTimersByTime(2_000);
    sockets[2]!.open();
    sockets[2]!.text(server["hello with players"]);
    expect(connections).toEqual([true, false, true]);
  });

  it("passes on how many players play", () => {
    const { feed, sockets, playing } = playerSetup();
    feed.start();
    sockets[0]!.open();
    sockets[0]!.text(server["hello with players"]);
    sockets[0]!.text(server["playing"]);
    sockets[0]!.text({ type: "playing", count: -1 });
    expect(playing).toEqual([2]);
  });

  it("lists players and keeps the chosen one for reconnects", async () => {
    const { feed, sockets, requests } = playerSetup();
    feed.start();
    sockets[0]!.open();
    sockets[0]!.text(server["hello with players"]);
    expect(feed.supportsPlayers).toBe(true);
    const listed = feed.listPlayers();
    expect(requests(sockets[0]!)).toEqual([{ type: "players/list", id: "r1" }]);
    sockets[0]!.text({ ...server["result players"], id: "r1" });
    expect(await listed).toEqual([
      { playerId: "kitchen", name: "Kitchen", playing: true },
      { playerId: "office", name: "Office", playing: false },
    ]);
    const chosen = feed.selectPlayer("kitchen");
    expect(requests(sockets[0]!)[1]).toEqual({ type: "player/select", id: "r2", player_id: "kitchen" });
    sockets[0]!.text({ ...server["result player select"], id: "r2" });
    await chosen;
    expect(feed.chosenPlayer).toBe("kitchen");
    sockets[0]!.remoteClose(1006);
    vi.advanceTimersByTime(1_000);
    sockets[1]!.open();
    expect(sockets[1]!.sent.slice(0, 2)).toEqual([
      { type: "auth", token: "secret", player: "kitchen" },
      { type: "client/hello", protocol: [2], types: ["waveform", "beat"], player: "kitchen" },
    ]);
    sockets[1]!.text(server["hello with players"]);
    const followed = feed.selectPlayer(null);
    expect(requests(sockets[1]!)).toEqual([{ type: "player/select", id: "r3", player_id: null }]);
    sockets[1]!.text({ ...server["result player follow"], id: "r3" });
    await followed;
    expect(feed.chosenPlayer).toBeNull();
  });

  it.each([
    ["a chosen player", "attic"],
    ["following", null],
  ])("tells at once that the player just chosen from %s is gone, when its attach, answer and loss come in one batch", async (_from, start) => {
    const { feed, sockets, goneFor } = playerSetup(start);
    feed.start();
    sockets[0]!.open();
    sockets[0]!.text(server["hello with players"]);
    const chosen = feed.selectPlayer("kitchen");
    const id = sockets[0]!.sent.at(-1)!["id"];
    sockets[0]!.text({ type: "player", player_id: "kitchen", name: "Kitchen" });
    sockets[0]!.text({ ...server["result player select"], id });
    expect(feed.chosenPlayer).toBe("kitchen");
    sockets[0]!.text(server["player gone"]);
    expect(goneFor).toEqual(["kitchen"]);
    await chosen;
  });

  it("ignores the loss of a player the controls already left", async () => {
    const { feed, sockets, goneFor } = playerSetup("attic");
    feed.start();
    sockets[0]!.open();
    sockets[0]!.text(server["hello with players"]);
    const chosen = feed.selectPlayer("kitchen");
    const id = sockets[0]!.sent.at(-1)!["id"];
    sockets[0]!.text({ ...server["result player select"], id });
    sockets[0]!.text({ ...server["player gone"], player_id: "attic" });
    await chosen;
    expect(goneFor).toEqual([]);
    sockets[0]!.text(server["player gone"]);
    expect(goneFor).toEqual(["kitchen"]);
  });

  it("reports the loss of the player the server last attached, whatever order overlapping choices were answered in", async () => {
    const { feed, sockets, goneFor } = playerSetup("attic");
    feed.start();
    sockets[0]!.open();
    sockets[0]!.text(server["hello with players"]);
    sockets[0]!.text({ type: "player", player_id: "attic", name: "attic" });
    const kitchen = feed.selectPlayer("kitchen");
    const office = feed.selectPlayer("office");
    const [first, second] = sockets[0]!.sent.slice(-2).map((message) => message["id"]);
    sockets[0]!.text({ type: "result", id: second, ok: false, error: { code: "no_player", message: "No such player" } });
    sockets[0]!.text({ type: "player", player_id: "kitchen", name: "Kitchen" });
    sockets[0]!.text({ ...server["result player select"], id: first });
    await kitchen;
    await office.catch(() => undefined);
    expect(feed.chosenPlayer).toBe("kitchen");
    expect(feed.attachedPlayer).toBe("kitchen");
    sockets[0]!.text(server["player gone"]);
    expect(goneFor).toEqual(["kitchen"]);
    expect(feed.attachedPlayer).toBeNull();
  });

  it("reports a follower's player the server let go, apart from a chosen one", () => {
    const gone: [string | null, boolean][] = [];
    const sockets: FakeSocket[] = [];
    const feed = new PhysualizerFeed({
      url: "ws://ma/physualizer/ws",
      token: "secret",
      player: null,
      createSocket: (url) => {
        const socket = new FakeSocket(url);
        sockets.push(socket);
        return socket;
      },
      nowUs: () => 1_000,
      random: () => 0.5,
      handlers: { onPlayerGone: (player, chosen) => gone.push([player, chosen]) },
    });
    feed.start();
    sockets[0]!.open();
    sockets[0]!.text(server["hello with players"]);
    sockets[0]!.text({ type: "status", state: "no_player" });
    expect(gone).toEqual([]);
    sockets[0]!.text({ type: "player", player_id: "kitchen", name: "Kitchen" });
    sockets[0]!.text({ type: "status", state: "no_player" });
    expect(gone).toEqual([["kitchen", false]]);
    expect(feed.attachedPlayer).toBeNull();
  });

  it("takes a loss without a player from an older server as the chosen player's", () => {
    const { feed, sockets, goneFor } = playerSetup("attic");
    feed.start();
    sockets[0]!.open();
    sockets[0]!.text(server["hello with players"]);
    sockets[0]!.text(server["no player"]);
    expect(goneFor).toEqual(["attic"]);
  });

  it("keeps the choice the server took last, not one it says was overtaken", async () => {
    const { feed, sockets } = playerSetup();
    feed.start();
    sockets[0]!.open();
    sockets[0]!.text(server["hello with players"]);
    const first = feed.selectPlayer("attic");
    const second = feed.selectPlayer("kitchen");
    sockets[0]!.text({ ...server["result player select"], id: "r2" });
    await second;
    sockets[0]!.text({ type: "result", id: "r1", ok: false, error: { code: "superseded", message: "Another player was chosen since" } });
    await first.catch(() => undefined);
    expect(feed.chosenPlayer).toBe("kitchen");
  });

  it("asks for the chosen player again on reconnect after following it for now, until another choice is taken", async () => {
    const { feed, sockets } = playerSetup("kitchen");
    feed.start();
    sockets[0]!.open();
    sockets[0]!.text(server["hello with players"]);
    expect(feed.acceptedPlayer).toBe("kitchen");
    const followed = feed.followForNow();
    sockets[0]!.text({ ...server["result player follow"], id: sockets[0]!.sent.at(-1)!["id"] });
    await followed;
    expect(feed.chosenPlayer).toBe("kitchen");
    expect(feed.acceptedPlayer).toBeNull();
    sockets[0]!.remoteClose(1006);
    vi.advanceTimersByTime(1_000);
    sockets[1]!.open();
    expect(sockets[1]!.sent[1]).toMatchObject({ type: "client/hello", player: "kitchen" });
    sockets[1]!.text(server["hello with players"]);
    expect(feed.acceptedPlayer).toBe("kitchen");
    const chosen = feed.selectPlayer(null);
    sockets[1]!.text({ ...server["result player follow"], id: sockets[1]!.sent.at(-1)!["id"] });
    await chosen;
    expect(feed.chosenPlayer).toBeNull();
    expect(feed.acceptedPlayer).toBeNull();
  });

  it("keeps the player when the server refuses it", async () => {
    const { feed, sockets } = playerSetup();
    feed.start();
    sockets[0]!.open();
    sockets[0]!.text(server["hello with players"]);
    const chosen = feed.selectPlayer("attic");
    sockets[0]!.text({ type: "result", id: "r1", ok: false, error: { code: "no_player", message: "No such player" } });
    expect((await failure(chosen)).code).toBe("no_player");
    expect(feed.chosenPlayer).toBeNull();
  });

  it("refuses player requests to an older server but still serves presets", async () => {
    const { feed, sockets, requests } = playerSetup();
    feed.start();
    const held = feed.listPlayers();
    const presets = feed.request("presets/list");
    sockets[0]!.open();
    sockets[0]!.text(server["hello"]);
    expect(feed.supportsPlayers).toBe(false);
    expect((await failure(held)).code).toBe("unsupported");
    expect((await failure(feed.selectPlayer("kitchen"))).code).toBe("unsupported");
    expect(requests(sockets[0]!)).toEqual([{ type: "presets/list", id: "r2" }]);
    sockets[0]!.text({ ...server["result list"], id: "r2" });
    await presets;
  });

  it("tells when a chosen player is gone, also one named in the hello to a server that can not choose", async () => {
    const old = playerSetup("kitchen");
    old.feed.start();
    old.sockets[0]!.open();
    old.sockets[0]!.text(server["hello"]);
    old.sockets[0]!.text({ type: "error", code: "no_player", message: "No such player" });
    expect(old.gone()).toBe(1);
    const { feed, sockets, gone } = playerSetup("kitchen");
    feed.start();
    sockets[0]!.open();
    sockets[0]!.text(server["hello with players"]);
    sockets[0]!.text({ type: "error", code: "no_player", message: "No such player" });
    expect(gone()).toBe(1);
    const followed = feed.followForNow();
    const id = sockets[0]!.sent.at(-1)!["id"];
    expect(sockets[0]!.sent.at(-1)).toMatchObject({ type: "player/select", player_id: null });
    sockets[0]!.text({ ...server["result player follow"], id });
    await followed;
    expect(feed.chosenPlayer).toBe("kitchen");
    expect(feed.acceptedPlayer).toBeNull();
    sockets[0]!.text({ type: "error", code: "no_player", message: "No such player" });
    expect(gone()).toBe(1);
    sockets[0]!.remoteClose(1006);
    vi.advanceTimersByTime(1_000);
    sockets[1]!.open();
    expect(sockets[1]!.sent[0]).toMatchObject({ type: "auth", player: "kitchen" });
    sockets[1]!.text(server["hello with players"]);
    sockets[1]!.text({ type: "error", code: "no_player", message: "No such player" });
    expect(gone()).toBe(2);
    const following = playerSetup();
    following.feed.start();
    following.sockets[0]!.open();
    following.sockets[0]!.text(server["hello with players"]);
    following.sockets[0]!.text({ type: "error", code: "no_player", message: "No such player" });
    expect(following.gone()).toBe(0);
  });
});

describe("physualizerFeedUrl", () => {
  it("uses the provider route", () => {
    expect(physualizerFeedUrl({ protocol: "https:", host: "ma:8095", pathname: "/physualizer/" }, "route")).toBe(
      "wss://ma:8095/physualizer/ws",
    );
  });

  it("stays under the Home Assistant Ingress path", () => {
    const location = { protocol: "https:", host: "ha.example", pathname: "/api/hassio_ingress/AbC-123/physualizer/" };
    expect(physualizerFeedUrl(location, "ingress")).toBe("wss://ha.example/api/hassio_ingress/AbC-123/physualizer/ws");
  });

  it("stays under the provider page", () => {
    const location = { protocol: "http:", host: "ma:8095", pathname: "/provider_page/physualizer--abc/index.html" };
    expect(physualizerFeedUrl(location, "page")).toBe("ws://ma:8095/provider_page/physualizer--abc/ws");
    expect(physualizerFeedUrl({ ...location, pathname: "/provider_page/x/" }, "page")).toBe("ws://ma:8095/provider_page/x/ws");
  });
});

describe("idleStreamState", () => {
  it("tells pause, end and sources without visualizer audio apart from waiting", () => {
    expect(idleStreamState("paused")).toBe("paused");
    expect(idleStreamState("idle")).toBe("ended");
    expect(idleStreamState("no_visualizer")).toBe("no_audio");
    expect(idleStreamState("unsupported")).toBe("no_audio");
    expect(idleStreamState("waiting_data")).toBe("waiting");
    expect(idleStreamState("no_item")).toBe("waiting");
    expect(idleStreamState(null)).toBe("waiting");
  });
});
