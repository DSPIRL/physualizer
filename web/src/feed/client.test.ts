import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AUTH_FAILED_CODE, FeedClient, type FeedState, type SocketLike, reconnectDelayMs } from "./client";

class FakeSocket implements SocketLike {
  binaryType: BinaryType = "blob";
  onopen: ((event: Event) => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onclose: ((event: CloseEvent) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  sent: string[] = [];
  closed = false;

  constructor(readonly url: string) {}

  send(data: string): void {
    this.sent.push(data);
  }

  close(): void {
    this.closed = true;
  }

  open(): void {
    this.onopen?.(new Event("open"));
  }

  message(data: string | ArrayBuffer): void {
    this.onmessage?.({ data } as MessageEvent);
  }

  remoteClose(code: number, reason = ""): void {
    this.onclose?.({ code, reason } as CloseEvent);
  }
}

function setup(token: string | null = "secret") {
  const sockets: FakeSocket[] = [];
  const states: [FeedState, string | undefined][] = [];
  const waveforms: number[] = [];
  let now = 1_000;
  const client = new FeedClient({
    url: "ws://ma/milkdrop_visualizer",
    token,
    createSocket: (url) => {
      const socket = new FakeSocket(url);
      sockets.push(socket);
      return socket;
    },
    nowUs: () => now,
    random: () => 0.5,
    handlers: {
      onState: (state, detail) => states.push([state, detail]),
      onWaveform: (frame) => waveforms.push(frame.timestampUs),
    },
  });
  return { client, sockets, states, waveforms, setNow: (v: number) => (now = v) };
}

function waveformBuffer(timestampUs: bigint): ArrayBuffer {
  const buffer = new ArrayBuffer(9 + 1024);
  const view = new DataView(buffer);
  view.setUint8(0, 22);
  view.setBigInt64(1, timestampUs, false);
  return buffer;
}

describe("reconnectDelayMs", () => {
  it("backs off exponentially up to 30 s with jitter", () => {
    expect(reconnectDelayMs(0, () => 0.5)).toBe(1_000);
    expect(reconnectDelayMs(3, () => 0.5)).toBe(8_000);
    expect(reconnectDelayMs(10, () => 0.5)).toBe(30_000);
    expect(reconnectDelayMs(0, () => 0)).toBe(800);
    expect(reconnectDelayMs(0, () => 1)).toBe(1_200);
  });
});

describe("FeedClient", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("authenticates first, then syncs the clock", () => {
    const { client, sockets } = setup();
    client.start();
    const socket = sockets[0]!;
    expect(socket.binaryType).toBe("arraybuffer");
    socket.open();
    expect(JSON.parse(socket.sent[0]!)).toEqual({ type: "auth", token: "secret" });
    expect(JSON.parse(socket.sent[1]!)).toEqual({
      type: "client/time",
      payload: { client_transmitted: 1_000 },
    });
    client.stop();
  });

  it("sends no auth message without a token", () => {
    const { client, sockets } = setup(null);
    client.start();
    sockets[0]!.open();
    expect(JSON.parse(sockets[0]!.sent[0]!).type).toBe("client/time");
    client.stop();
  });

  it("feeds time replies into the clock", () => {
    const { client, sockets, setNow } = setup();
    client.start();
    sockets[0]!.open();
    setNow(3_000);
    sockets[0]!.message(
      '{"type":"server/time","payload":{"client_transmitted":1000,"server_received":6000,"server_transmitted":6000}}',
    );
    expect(client.clock.offsetUs).toBe(4_000);
    client.stop();
  });

  it("delivers waveform frames and reports streaming", () => {
    const { client, sockets, states, waveforms } = setup();
    client.start();
    sockets[0]!.open();
    sockets[0]!.message(waveformBuffer(42n));
    expect(waveforms).toEqual([42]);
    expect(states.at(-1)).toEqual(["streaming", undefined]);
    client.stop();
  });

  it("stops retrying after an authentication failure", () => {
    const { client, sockets, states } = setup();
    client.start();
    sockets[0]!.remoteClose(AUTH_FAILED_CODE, "Invalid or expired token");
    vi.advanceTimersByTime(60_000);
    expect(sockets).toHaveLength(1);
    expect(states.at(-1)).toEqual(["auth_failed", "Invalid or expired token"]);
  });

  it("reports the relay's error and reconnects after the socket closes", () => {
    const { client, sockets, states } = setup();
    client.start();
    sockets[0]!.open();
    sockets[0]!.message('{"type":"error","message":"no such player"}');
    expect(states.at(-1)).toEqual(["waiting", "no such player"]);
    sockets[0]!.remoteClose(1000);
    vi.advanceTimersByTime(999);
    expect(sockets).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(sockets).toHaveLength(2);
    client.stop();
  });

  it("does not reconnect after stop", () => {
    const { client, sockets } = setup();
    client.start();
    client.stop();
    expect(sockets[0]!.closed).toBe(true);
    sockets[0]!.remoteClose(1006);
    vi.advanceTimersByTime(60_000);
    expect(sockets).toHaveLength(1);
  });
});
