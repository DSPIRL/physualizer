import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fixtures from "../../../tests/fixtures/protocol_v1.json";
import { AUTH_FAILED_CODE } from "./client";
import { PhysualizerFeed, type PhysualizerFeedState } from "./physualizer";
import { PROTOCOL_MISMATCH_CODE } from "./protocol";
import {
  ABNORMAL_CLOSE,
  FetchSocket,
  MAX_RECORD_BYTES,
  RECORD,
  STREAM_CONTENT_TYPE,
  StreamDecoder,
  type StreamRecord,
  encodeRecord,
  frameFeedUrl,
} from "./stream";

function bytes(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

function hex(data: ArrayBuffer | Uint8Array): string {
  return Array.from(data instanceof Uint8Array ? data : new Uint8Array(data), (b) => b.toString(16).padStart(2, "0")).join("");
}

function plain(record: StreamRecord): Record<string, unknown> {
  return record.kind === "binary" ? { kind: "binary", hex: hex(record.data) } : { ...record };
}

const encoder = new TextEncoder();
const text = (value: unknown) => encodeRecord(RECORD.text, encoder.encode(JSON.stringify(value)));
const open = (id: string) => encodeRecord(RECORD.open, encoder.encode(id));
const close = (code: number, reason: string) => encodeRecord(RECORD.close, new Uint8Array([code & 0xff, code >> 8, ...encoder.encode(reason)]));

describe("StreamDecoder", () => {
  it("decodes the shared fixture records", () => {
    const decoder = new StreamDecoder();
    for (const entry of fixtures.stream.records) {
      expect(decoder.push(bytes(entry.hex)).map(plain)).toEqual([entry.decoded]);
    }
    expect(STREAM_CONTENT_TYPE).toBe(fixtures.stream.content_type);
  });

  it("reassembles records split at every byte", () => {
    const all = fixtures.stream.records.map((entry) => entry.hex).join("");
    const decoder = new StreamDecoder();
    const out: StreamRecord[] = [];
    for (const byte of bytes(all)) out.push(...decoder.push(new Uint8Array([byte])));
    expect(out.map(plain)).toEqual(fixtures.stream.records.map((entry) => entry.decoded));
    expect(decoder.pending).toBe(0);
  });

  it("skips unknown kinds and refuses oversized records", () => {
    const decoder = new StreamDecoder();
    for (const entry of fixtures.stream.skipped) expect(decoder.push(bytes(entry.hex))).toEqual([]);
    const header = new Uint8Array(5);
    header[0] = RECORD.binary;
    new DataView(header.buffer).setUint32(1, MAX_RECORD_BYTES + 1, true);
    expect(() => new StreamDecoder().push(header)).toThrow(/too large/);
  });

  it("encodes as the server does", () => {
    for (const entry of fixtures.stream.records) {
      const decoded = entry.decoded as Record<string, unknown>;
      const payload =
        decoded["kind"] === "binary"
          ? bytes(String(decoded["hex"]))
          : decoded["kind"] === "close"
            ? close(Number(decoded["code"]), String(decoded["reason"])).subarray(5)
            : encoder.encode(String(decoded["text"] ?? decoded["stream"] ?? ""));
      expect(hex(encodeRecord(RECORD[decoded["kind"] as keyof typeof RECORD], payload))).toBe(entry.hex);
    }
  });
});

interface Call {
  readonly url: string;
  readonly init: RequestInit;
}

class FakeServer {
  readonly calls: Call[] = [];
  controller: ReadableStreamDefaultController<Uint8Array> | null = null;
  streamStatus = 200;
  postStatus = 204;
  hang = false;

  readonly fetch = (url: string, init: RequestInit): Promise<Response> => {
    this.calls.push({ url, init });
    if (init.method === "POST") return Promise.resolve(new Response(null, { status: this.postStatus }));
    if (this.hang) return new Promise(() => undefined);
    if (this.streamStatus !== 200) return Promise.resolve(new Response(null, { status: this.streamStatus }));
    const body = new ReadableStream<Uint8Array>({ start: (controller) => void (this.controller = controller) });
    init.signal?.addEventListener("abort", () => this.controller?.error(new DOMException("aborted", "AbortError")));
    return Promise.resolve(new Response(body, { status: 200 }));
  };

  push(...records: Uint8Array[]): void {
    for (const record of records) this.controller?.enqueue(record);
  }

  end(): void {
    try {
      this.controller?.close();
    } catch {
      return;
    }
  }

  posts(): unknown[][] {
    return this.calls.filter((call) => call.init.method === "POST").map((call) => JSON.parse(String(call.init.body)) as unknown[]);
  }
}

const settle = () => vi.advanceTimersByTimeAsync(0);

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("FetchSocket", () => {
  it("builds the frame addresses from the page base", () => {
    expect(frameFeedUrl("https://page.invalid/")).toBe("https://page.invalid/stream");
    expect(frameFeedUrl("https://page.invalid/index.html?player=x")).toBe("https://page.invalid/stream");
  });

  it("opens on the open record, delivers records and posts batches in order", async () => {
    const server = new FakeServer();
    const socket = new FetchSocket("https://page.invalid/stream", { fetch: server.fetch });
    const events: unknown[] = [];
    socket.onopen = () => events.push("open");
    socket.onmessage = (event) => events.push(typeof event.data === "string" ? event.data : hex(event.data as ArrayBuffer));
    socket.send(JSON.stringify({ type: "early" }));
    await settle();
    expect(server.calls[0]!.init.headers).toEqual({ accept: STREAM_CONTENT_TYPE });
    server.push(open("s1"), text({ type: "hello" }), encodeRecord(RECORD.keepalive), encodeRecord(RECORD.binary, new Uint8Array([1, 2])));
    await settle();
    expect(events).toEqual(["open", '{"type":"hello"}', "0102"]);
    socket.send(JSON.stringify({ type: "a" }));
    socket.send(JSON.stringify({ type: "b" }));
    await settle();
    expect(server.calls.filter((c) => c.init.method === "POST").map((c) => c.url)).toEqual([
      "https://page.invalid/send?stream=s1",
      "https://page.invalid/send?stream=s1",
    ]);
    expect(server.posts()).toEqual([[{ type: "early" }], [{ type: "a" }, { type: "b" }]]);
  });

  it("closes with the code of a close record", async () => {
    const server = new FakeServer();
    const socket = new FetchSocket("https://page.invalid/stream", { fetch: server.fetch });
    const closes: [number, string][] = [];
    socket.onclose = (event) => closes.push([event.code, event.reason]);
    await settle();
    server.push(open("s1"), close(PROTOCOL_MISMATCH_CODE, "No client/hello"));
    await settle();
    expect(closes).toEqual([[PROTOCOL_MISMATCH_CODE, "No client/hello"]]);
    server.end();
    await settle();
    expect(closes).toHaveLength(1);
  });

  it("treats a refused page session as an auth failure", async () => {
    const server = new FakeServer();
    server.streamStatus = 403;
    const socket = new FetchSocket("https://page.invalid/stream", { fetch: server.fetch });
    const closes: number[] = [];
    socket.onclose = (event) => closes.push(event.code);
    await settle();
    expect(closes).toEqual([AUTH_FAILED_CODE]);
  });

  it("fails a stream that never opens, once, and reports it", async () => {
    const server = new FakeServer();
    server.hang = true;
    const failures: string[] = [];
    const socket = new FetchSocket("https://page.invalid/stream", { fetch: server.fetch, openTimeoutMs: 1000, onFailure: (d) => failures.push(d) });
    const closes: number[] = [];
    socket.onclose = (event) => closes.push(event.code);
    await vi.advanceTimersByTimeAsync(1000);
    expect(closes).toEqual([ABNORMAL_CLOSE]);
    expect(failures).toEqual(["The stream did not open in time"]);
    expect((server.calls[0]!.init.signal as AbortSignal).aborted).toBe(true);
  });

  it("closes abnormally when the stream ends or a post fails, without a failure report once open", async () => {
    for (const breakIt of [(s: FakeServer) => s.end(), (s: FakeServer) => void (s.postStatus = 429)]) {
      const server = new FakeServer();
      const failures: string[] = [];
      const socket = new FetchSocket("https://page.invalid/stream", { fetch: server.fetch, onFailure: (d) => failures.push(d) });
      const closes: number[] = [];
      socket.onclose = (event) => closes.push(event.code);
      await settle();
      server.push(open("s1"));
      await settle();
      breakIt(server);
      socket.send("{}");
      await settle();
      expect(closes).toEqual([ABNORMAL_CLOSE]);
      expect(failures).toEqual([]);
    }
  });

  it("aborts the stream on close and reports the close once", async () => {
    const server = new FakeServer();
    const socket = new FetchSocket("https://page.invalid/stream", { fetch: server.fetch });
    const closes: number[] = [];
    socket.onclose = (event) => closes.push(event.code);
    await settle();
    socket.close();
    socket.close();
    await settle();
    expect(closes).toEqual([1000]);
    expect((server.calls[0]!.init.signal as AbortSignal).aborted).toBe(true);
    socket.send("{}");
    await settle();
    expect(server.posts()).toEqual([]);
  });
});

describe("PhysualizerFeed over the frame transport", () => {
  const serverMessages = Object.fromEntries(fixtures.server.map((entry) => [entry.name, entry.message]));
  const binary = Object.fromEntries(fixtures.binary.map((entry) => [entry.name, entry.hex]));

  it("speaks the shared fixtures through the stream pair", async () => {
    const servers: FakeServer[] = [];
    const states: PhysualizerFeedState[] = [];
    const waveforms: number[] = [];
    const feed = new PhysualizerFeed({
      url: "https://page.invalid/stream",
      token: null,
      player: "kitchen",
      nowUs: () => 1_000,
      random: () => 0.5,
      createSocket: (url) => {
        const server = new FakeServer();
        servers.push(server);
        return new FetchSocket(url, { fetch: server.fetch });
      },
      handlers: { onState: (state) => states.push(state), onWaveform: (frame) => waveforms.push(frame.endUs) },
    });
    feed.start();
    await settle();
    const server = servers[0]!;
    server.push(open("s1"), text(serverMessages["hello"]));
    await settle();
    expect(server.posts()[0]).toEqual([
      { type: "client/hello", protocol: [1], types: ["waveform", "beat"], player: "kitchen" },
      { type: "client/time", client_us: 1_000 },
    ]);
    const listed = feed.request("presets/list");
    await settle();
    const request = server.posts().flat().find((m) => (m as { type?: string }).type === "presets/list") as { id: string };
    server.push(text({ type: "result", id: request.id, ok: true, data: { presets: [], favourites: [] } }));
    await expect(listed).resolves.toEqual({ presets: [], favourites: [] });
    server.push(text(serverMessages["stream start"]), encodeRecord(RECORD.binary, bytes(binary["mono u8 waveform"]!)));
    await settle();
    expect(waveforms).toEqual([fixtures.binary[0]!.decoded.end_us]);
    expect(states).toContain("streaming");
    server.end();
    await settle();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(servers).toHaveLength(2);
    expect(states.at(-1)).toBe("connecting");
    feed.stop();
  });
});
