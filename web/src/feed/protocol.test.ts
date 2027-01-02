import { describe, expect, it } from "vitest";
import fixtures from "../../../tests/fixtures/protocol_v2.json";
import {
  PLAYERS_EXTENSION,
  PROTOCOL_VERSION,
  type ReportValue,
  agreedVersion,
  authMessage,
  clientHello,
  clientReport,
  clientRequest,
  clientTime,
  parseFrame,
  parseMessage,
  parsePlayers,
  requestExtension,
  type WaveformFrame,
  waveformChannels,
  windowUs,
} from "./protocol";

function bufferOf(hex: string): ArrayBuffer {
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i++) bytes[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return bytes.buffer;
}

const server = Object.fromEntries(fixtures.server.map((entry) => [entry.name, entry.message]));
const client = Object.fromEntries(fixtures.client.map((entry) => [entry.name, entry.message]));

describe("binary frames", () => {
  it("speaks the fixtures' protocol version", () => {
    expect(fixtures.protocol).toBe(PROTOCOL_VERSION);
  });

  for (const entry of fixtures.binary) {
    it(`decodes ${entry.name}`, () => {
      const frame = parseFrame(bufferOf(entry.hex));
      const expected = entry.decoded;
      if (expected.kind === "waveform") {
        expect(frame).toMatchObject({
          kind: "waveform",
          generation: expected.generation,
          sampleFormat: expected.sample_format,
          sampleRate: expected.sample_rate,
          channels: expected.channels,
          frames: expected.frames,
          endUs: expected.end_us,
        });
        expect(frame?.kind === "waveform" && Array.from(frame.samples)).toEqual(expected.samples);
      } else if (expected.kind === "spectrum" || expected.kind === "loudness" || expected.kind === "peak") {
        expect(frame).toMatchObject({ kind: expected.kind, generation: expected.generation, timestampUs: expected.timestamp_us });
        expect(frame && "values" in frame && Array.from(frame.values)).toEqual(expected.values);
      } else if (expected.kind === "artwork") {
        expect(frame).toEqual({
          kind: "artwork",
          artworkId: expected.artwork_id,
          format: expected.format,
          data: new Uint8Array(bufferOf(expected.data ?? "")),
        });
      } else {
        expect(frame).toEqual({
          kind: "beat",
          generation: expected.generation,
          timestampUs: expected.timestamp_us,
          downbeat: expected.downbeat,
        });
      }
    });
  }

  for (const entry of fixtures.malformed) {
    it(`drops ${entry.name}`, () => {
      expect(parseFrame(bufferOf(entry.hex))).toBeNull();
    });
  }

  it("reads u8 around 128 and knows how long a window is", () => {
    const frame = parseFrame(bufferOf(fixtures.binary[0]!.hex));
    if (frame?.kind !== "waveform") throw new Error("expected a waveform");
    const { samples, right } = waveformChannels(frame);
    expect(Array.from(samples)).toEqual([0, 127 / 128, -1, -127 / 128, -1 / 128, 1 / 128, 72 / 128, -68 / 128]);
    expect(right).toBeUndefined();
    expect(windowUs(frame)).toBe(Math.round((8 * 1_000_000) / 44_100));
  });
});

describe("text messages", () => {
  for (const entry of fixtures.server) {
    it(`parses ${entry.name}`, () => {
      const message = parseMessage(JSON.stringify(entry.message));
      expect(message?.type).toBe(entry.message.type);
    });
  }

  it("reads the hello", () => {
    expect(parseMessage(JSON.stringify(server["hello"]))).toEqual({
      type: "hello",
      protocol: 2,
      supported: [2],
      serverUs: 1_000_000,
      user: "admin",
      serverVersion: "2.12.0",
      extensions: ["presets", "artwork", "waveform"],
      audio: { source: "visualizer", frameSamples: 1024 },
      flags: {},
      defaults: null,
    });
    expect(parseMessage(JSON.stringify(server["hello with defaults"]))).toMatchObject({
      defaults: (server["hello with defaults"] as { defaults: unknown }).defaults,
    });
  });

  it("reads the players a server offers", () => {
    expect(parseMessage(JSON.stringify(server["hello with players"]))).toMatchObject({
      extensions: ["presets", "artwork", "waveform", PLAYERS_EXTENSION],
    });
    expect(parsePlayers((server["result players"] as { data: unknown }).data)).toEqual([
      { playerId: "kitchen", name: "Kitchen", playing: true },
      { playerId: "office", name: "Office", playing: false },
    ]);
    expect(parsePlayers({ players: [{ player_id: "den" }, { player_id: "" }, null, { name: "x" }] })).toEqual([
      { playerId: "den", name: "den", playing: false },
    ]);
    expect(parsePlayers(null)).toEqual([]);
    expect(requestExtension("player/select")).toBe(PLAYERS_EXTENSION);
    expect(requestExtension("display/get")).toBe("presets");
  });

  it("reads the flags the plugin settings set", () => {
    expect(parseMessage(JSON.stringify(server["hello with flags"]))).toMatchObject({
      flags: { imported_shaders: true, debug_hud: false },
    });
    const odd = { ...server["hello"], flags: { particles: "on", "Bad Name": true, hud: false } };
    expect(parseMessage(JSON.stringify(odd))).toMatchObject({ flags: { hud: false } });
    expect(parseMessage(JSON.stringify({ ...server["hello"], flags: [true] }))).toMatchObject({ flags: {} });
  });

  it("reads lifecycle generations", () => {
    expect(parseMessage(JSON.stringify(server["stream start"]))).toMatchObject({
      generation: 7,
      sampleRate: 44_100,
      channels: 1,
      sampleFormat: "u8",
      frameSamples: 1024,
    });
    expect(parseMessage(JSON.stringify(server["stream clear"]))).toEqual({
      type: "stream/clear",
      generation: 8,
      previous: 7,
      sampleRate: 48_000,
    });
    expect(parseMessage(JSON.stringify(server["stream end"]))).toEqual({ type: "stream/end", generation: 8 });
  });

  it("reads track metadata and palettes", () => {
    expect(parseMessage(JSON.stringify(server["track"]))).toEqual({
      type: "track",
      track: {
        title: "Song",
        artist: "Artist",
        album: "Album",
        albumArtist: "Artist",
        duration: 215.5,
        mediaType: "track",
        queueItemId: "q1",
      },
    });
    expect(parseMessage(JSON.stringify(server["no track"]))).toEqual({ type: "track", track: null });
    const palette = parseMessage(JSON.stringify(server["palette"]));
    expect(palette?.type === "palette" && palette.colors["background_dark"]).toEqual([10, 20, 30]);
    expect(palette?.type === "palette" && palette.colors["accent"]).toBeNull();
  });

  it("reads clock replies", () => {
    expect(parseMessage(JSON.stringify(server["server time"]))).toEqual({
      type: "server/time",
      clientUs: 5000,
      receivedUs: 1_000_100,
      sentUs: 1_000_120,
    });
  });

  it("reads request results and preset events", () => {
    expect(parseMessage(JSON.stringify(server["result favourites"]))).toEqual({
      type: "result",
      id: "r6",
      ok: true,
      data: { favourites: ["bundled:demo"] },
    });
    expect(parseMessage(JSON.stringify(server["result error"]))).toEqual({
      type: "result",
      id: "r4",
      ok: false,
      error: { code: "forbidden", message: "Only its author or an administrator may change it" },
    });
    expect(parseMessage(JSON.stringify(server["presets deleted"]))).toMatchObject({ change: "deleted" });
    expect(parseMessage(JSON.stringify(server["favourites changed"]))).toEqual({
      type: "favourites/changed",
      favourites: ["bundled:demo"],
    });
    expect(parseMessage(JSON.stringify({ type: "result", id: "r1", ok: false }))).toBeNull();
    expect(parseMessage(JSON.stringify({ type: "presets/changed", change: "renamed", id: "x" }))).toBeNull();
    expect(parseMessage(JSON.stringify({ type: "result", id: { x: 1 }, ok: true }))).toMatchObject({ id: null, data: null });
  });

  it("rejects messages with bad fields", () => {
    expect(parseMessage("not json")).toBeNull();
    expect(parseMessage("[]")).toBeNull();
    expect(parseMessage(JSON.stringify({ type: "stream/start", generation: -1 }))).toBeNull();
    expect(parseMessage(JSON.stringify({ type: "server/time", client_us: "1" }))).toBeNull();
    expect(parseMessage(JSON.stringify({ type: "unknown" }))).toBeNull();
  });
});

describe("handshake", () => {
  for (const entry of fixtures.handshake) {
    it(`agrees on ${JSON.stringify(entry.offered)}`, () => {
      const offered = Array.isArray(entry.offered)
        ? entry.offered
        : typeof entry.offered === "number"
          ? [entry.offered]
          : [];
      expect(agreedVersion(offered)).toBe(entry.agreed);
    });
  }

  it("does not agree with a future server", () => {
    expect(agreedVersion(fixtures.future_hello.supported)).toBeNull();
  });
});

describe("client messages", () => {
  it("builds them as the fixtures hold them", () => {
    expect(authMessage("TOKEN", "kitchen")).toEqual(client["auth"]);
    expect(clientHello("kitchen")).toEqual(client["hello"]);
    expect(clientHello(null)).toEqual(client["hello without player"]);
    expect(clientHello(null, ["spectrum", "loudness", "peak"])).toEqual(client["hello with features"]);
    expect(clientTime(5000)).toEqual(client["time"]);
    for (const entry of fixtures.client.filter((e) => e.message.type.includes("/") && !e.message.type.startsWith("client/"))) {
      const { type, id, ...fields } = entry.message as { type: Parameters<typeof clientRequest>[0]; id: string };
      expect(clientRequest(type, id, fields)).toEqual(entry.message);
    }
    expect(clientReport(client["report"]!["report"] as Record<string, ReportValue>)).toEqual(client["report"]);
  });
});

describe("waveformChannels", () => {
  const frame = (channels: number, samples: number[]): WaveformFrame => ({
    kind: "waveform",
    generation: 1,
    sampleFormat: "s16",
    sampleRate: 48_000,
    channels,
    frames: samples.length / channels,
    endUs: 0,
    samples: Int16Array.from(samples),
  });

  it("splits interleaved stereo into left and right", () => {
    const { samples, right } = waveformChannels(frame(2, [16384, -16384, 0, 32767]));
    expect([...samples]).toEqual([0.5, 0]);
    expect([...(right ?? [])].map((v) => Number(v.toFixed(3)))).toEqual([-0.5, 1]);
  });

  it("returns mono without a right channel", () => {
    const result = waveformChannels(frame(1, [16384, 0]));
    expect([...result.samples]).toEqual([0.5, 0]);
    expect(result.right).toBeUndefined();
  });

  it("folds more channels to mono", () => {
    const result = waveformChannels(frame(3, [16384, 16384, 16384]));
    expect([...result.samples]).toEqual([0.5]);
    expect(result.right).toBeUndefined();
  });
});

describe("no_player errors", () => {
  it("name the player they are about, and none from an older server", () => {
    expect(parseMessage(JSON.stringify(server["player gone"]))).toMatchObject({ type: "error", code: "no_player", playerId: "kitchen" });
    expect(parseMessage(JSON.stringify(server["no player"]))).toMatchObject({ type: "error", code: "no_player", playerId: null });
  });
});
