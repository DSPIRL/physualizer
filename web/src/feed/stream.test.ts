import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fixtures from "../../../tests/fixtures/protocol_v2.json";
import { AUTH_FAILED_CODE } from "./client";
import { PhysualizerFeed, type PhysualizerFeedState } from "./physualizer";
import { HANDSHAKE_TIMEOUT_CODE, PROTOCOL_MISMATCH_CODE } from "./protocol";
import {
  ABNORMAL_CLOSE,
  FetchSocket,
  MAX_POLL_POST_BYTES,
  MAX_RECORD_BYTES,
  POLL_HIDDEN_MS,
  POLL_INTERVAL_MS,
  POLL_SOON_MS,
  PollSocket,
  RECORD,
  STREAM_CONTENT_TYPE,
  StreamDecoder,
  type StreamRecord,
  encodeRecord,
  frameFeedUrl,
  framePollUrl,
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
            : encoder.encode(String(decoded["text"] ?? decoded["stream"] ?? decoded["revision"] ?? ""));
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
    server.push(open("s1"), close(PROTOCOL_MISMATCH_CODE, "Unsupported protocol"));
    await settle();
    expect(closes).toEqual([[PROTOCOL_MISMATCH_CODE, "Unsupported protocol"]]);
    server.end();
    await settle();
    expect(closes).toHaveLength(1);
  });

  it("reports a stream the server closed for want of a hello as a failure", async () => {
    const server = new FakeServer();
    const failures: string[] = [];
    const socket = new FetchSocket("https://page.invalid/stream", { fetch: server.fetch, onFailure: (d) => failures.push(d) });
    const closes: number[] = [];
    socket.onclose = (event) => closes.push(event.code);
    await settle();
    server.push(open("s1"), close(HANDSHAKE_TIMEOUT_CODE, "No client/hello"));
    await settle();
    expect(failures).toEqual(["No client/hello"]);
    expect(closes).toEqual([HANDSHAKE_TIMEOUT_CODE]);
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

const revision = (value: number) => encodeRecord(RECORD.revision, encoder.encode(String(value)));

const joined = (...records: Uint8Array[]) => {
  const out = new Uint8Array(records.reduce((sum, record) => sum + record.length, 0));
  let offset = 0;
  for (const record of records) {
    out.set(record, offset);
    offset += record.length;
  }
  return out;
};

class FakePoller {
  readonly calls: Call[] = [];
  readonly answers: (Uint8Array | number)[] = [];
  postStatus = 204;
  pending: ((response: Response) => void) | null = null;
  hold = false;

  readonly fetch = (url: string, init: RequestInit): Promise<Response> => {
    this.calls.push({ url, init });
    if (init.method === "POST") return Promise.resolve(new Response(null, { status: this.postStatus }));
    if (this.hold) return new Promise((resolve) => void (this.pending = resolve));
    return Promise.resolve(this.answer());
  };

  answer(): Response {
    const next = this.answers.shift() ?? 204;
    return typeof next === "number" ? new Response(null, { status: next }) : new Response(next.slice().buffer, { status: 200 });
  }

  polls(): string[] {
    return this.calls.filter((call) => call.init.method === "GET").map((call) => call.url);
  }

  posts(): unknown[][] {
    return this.calls.filter((call) => call.init.method === "POST").map((call) => JSON.parse(String(call.init.body)) as unknown[]);
  }
}

describe("PollSocket", () => {
  const url = "https://page.invalid/poll";

  it("opens with its first poll, then polls after the revision it read", async () => {
    const server = new FakePoller();
    server.answers.push(joined(revision(2), open("s1"), text({ type: "hello" })), 204, joined(revision(3), text({ type: "player" })));
    expect(framePollUrl("https://page.invalid/index.html?x=1")).toBe(url);
    const socket = new PollSocket(url, { fetch: server.fetch, hidden: () => false });
    const events: unknown[] = [];
    socket.onopen = () => events.push("open");
    socket.onmessage = (event) => events.push(event.data);
    await settle();
    expect(events).toEqual(["open", '{"type":"hello"}']);
    await vi.advanceTimersByTimeAsync(POLL_SOON_MS);
    expect(server.polls()).toEqual([url, `${url}?stream=s1&after=2`]);
    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS - 1);
    expect(server.polls()).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(server.polls()).toHaveLength(3);
    expect(events.at(-1)).toBe('{"type":"player"}');
    await vi.advanceTimersByTimeAsync(POLL_SOON_MS);
    expect(server.polls().at(-1)).toBe(`${url}?stream=s1&after=3`);
    socket.close();
  });

  it("never overlaps polls, polls soon after a post or when asked, and slows down while hidden", async () => {
    const server = new FakePoller();
    let hidden = false;
    server.answers.push(joined(revision(1), open("s1")));
    const socket = new PollSocket(url, { fetch: server.fetch, hidden: () => hidden });
    await settle();
    await vi.advanceTimersByTimeAsync(POLL_SOON_MS);
    expect(server.polls()).toHaveLength(2);
    server.hold = true;
    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS);
    expect(server.polls()).toHaveLength(3);
    socket.pollNow();
    socket.send('{"type":"a"}');
    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS);
    expect(server.polls()).toHaveLength(3);
    expect(server.posts()).toEqual([[{ type: "a" }]]);
    server.hold = false;
    server.pending?.(new Response(null, { status: 204 }));
    await settle();
    await vi.advanceTimersByTimeAsync(POLL_SOON_MS);
    expect(server.polls()).toHaveLength(4);
    hidden = true;
    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS);
    expect(server.polls()).toHaveLength(5);
    await vi.advanceTimersByTimeAsync(POLL_HIDDEN_MS - 1);
    expect(server.polls()).toHaveLength(5);
    await vi.advanceTimersByTimeAsync(1);
    expect(server.polls()).toHaveLength(6);
    socket.close();
  });

  it("keeps posts small and answers a request too large to send itself", async () => {
    const server = new FakePoller();
    server.answers.push(joined(revision(1), open("s1")));
    const socket = new PollSocket(url, { fetch: server.fetch, hidden: () => false });
    const messages: unknown[] = [];
    socket.onmessage = (event) => messages.push(JSON.parse(String(event.data)));
    await settle();
    const big = "x".repeat(MAX_POLL_POST_BYTES / 2);
    socket.send(JSON.stringify({ type: "a", id: "r1", pad: big }));
    socket.send(JSON.stringify({ type: "b", id: "r2", pad: big }));
    socket.send(JSON.stringify({ type: "presets/save", id: "r3", preset: big + big }));
    await settle();
    expect(server.posts().map((batch) => batch.map((m) => (m as { id: string }).id))).toEqual([["r1"], ["r2"]]);
    expect(messages).toEqual([{ type: "result", id: "r3", ok: false, error: { code: "too_large", message: "This is too large to send over Remote Access" } }]);
    server.postStatus = 413;
    socket.send(JSON.stringify({ type: "c", id: 9 }));
    await settle();
    expect(messages.at(-1)).toMatchObject({ id: 9, ok: false, error: { code: "too_large" } });
    socket.close();
  });

  it("closes abnormally on a lost session, a failed poll or a first poll that opens nothing", async () => {
    for (const answers of [[joined(revision(1), open("s1")), 404], [500], [204]]) {
      const server = new FakePoller();
      server.answers.push(...answers);
      const socket = new PollSocket(url, { fetch: server.fetch, hidden: () => false });
      const closes: number[] = [];
      socket.onclose = (event) => closes.push(event.code);
      await vi.advanceTimersByTimeAsync(POLL_SOON_MS);
      expect(closes).toEqual([ABNORMAL_CLOSE]);
    }
    const refused = new FakePoller();
    refused.answers.push(403);
    const socket = new PollSocket(url, { fetch: refused.fetch });
    const closes: number[] = [];
    socket.onclose = (event) => closes.push(event.code);
    await settle();
    expect(closes).toEqual([AUTH_FAILED_CODE]);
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
      { type: "client/hello", protocol: [2], types: ["waveform", "beat"], player: "kitchen" },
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

  it("takes only the controls over polls, without clock pings", async () => {
    const server = new FakePoller();
    server.answers.push(joined(revision(2), open("s1"), text(serverMessages["hello"])));
    const feed = new PhysualizerFeed({
      url: "https://page.invalid/stream",
      token: null,
      player: null,
      audio: false,
      createSocket: () => new PollSocket("https://page.invalid/poll", { fetch: server.fetch, hidden: () => false }),
      handlers: {},
    });
    feed.start();
    await settle();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(server.posts()).toEqual([[{ type: "client/hello", protocol: [2], types: [] }]]);
    feed.refresh();
    const before = server.polls().length;
    await settle();
    expect(server.polls().length).toBe(before + 1);
    feed.stop();
  });
});
