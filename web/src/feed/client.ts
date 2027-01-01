import { ServerClock, clockSample } from "./clock";
import {
  type BeatFrame,
  type RgbTriple,
  type WaveformFrame,
  parseBinaryFrame,
  parseTextMessage,
} from "./frames";

export const AUTH_FAILED_CODE = 4001;

export type FeedState = "connecting" | "streaming" | "waiting" | "auth_failed" | "stopped";

export interface SocketLike {
  binaryType: BinaryType;
  onopen: ((event: Event) => void) | null;
  onmessage: ((event: MessageEvent) => void) | null;
  onclose: ((event: CloseEvent) => void) | null;
  onerror: ((event: Event) => void) | null;
  send(data: string): void;
  close(code?: number): void;
  pollNow?(): void;
}

export interface FeedHandlers {
  onWaveform?(frame: WaveformFrame): void;
  onBeat?(frame: BeatFrame): void;
  onPalette?(palette: Readonly<Record<string, RgbTriple | null>>): void;
  onStreamReset?(): void;
  onState?(state: FeedState, detail?: string): void;
}

export interface FeedOptions {
  readonly url: string;
  readonly token: string | null;
  readonly handlers: FeedHandlers;
  readonly clock?: ServerClock;
  readonly createSocket?: (url: string) => SocketLike;
  readonly nowUs?: () => number;
  readonly random?: () => number;
}

const SYNC_BURST = 8;
const SYNC_BURST_INTERVAL_MS = 250;
const SYNC_INTERVAL_MS = 5000;

export function reconnectDelayMs(attempt: number, random: () => number = Math.random): number {
  const base = Math.min(30_000, 1_000 * 2 ** Math.max(0, attempt));
  return Math.round(base * (0.8 + 0.4 * random()));
}

export class FeedClient {
  readonly clock: ServerClock;
  private socket: SocketLike | null = null;
  private attempt = 0;
  private running = false;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private syncTimer: ReturnType<typeof setTimeout> | null = null;
  private syncSent = 0;
  private readonly createSocket: (url: string) => SocketLike;
  private readonly nowUs: () => number;
  private readonly random: () => number;

  constructor(private readonly options: FeedOptions) {
    this.clock = options.clock ?? new ServerClock();
    this.createSocket = options.createSocket ?? ((url) => new WebSocket(url));
    this.nowUs = options.nowUs ?? (() => Math.round(performance.now() * 1000));
    this.random = options.random ?? Math.random;
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.connect();
  }

  stop(): void {
    this.running = false;
    this.clearTimers();
    const socket = this.socket;
    this.socket = null;
    socket?.close();
    this.setState("stopped");
  }

  private connect(): void {
    this.setState("connecting");
    const socket = this.createSocket(this.options.url);
    socket.binaryType = "arraybuffer";
    this.socket = socket;
    socket.onopen = () => {
      if (this.options.token) {
        socket.send(JSON.stringify({ type: "auth", token: this.options.token }));
      }
      this.syncSent = 0;
      this.sync();
    };
    socket.onmessage = (event) => this.receive(event.data);
    socket.onerror = () => undefined;
    socket.onclose = (event) => {
      if (this.socket !== socket) return;
      this.socket = null;
      this.clearTimers();
      if (event.code === AUTH_FAILED_CODE) {
        this.running = false;
        this.setState("auth_failed", event.reason);
        return;
      }
      if (this.running) this.scheduleReconnect();
    };
  }

  private receive(data: unknown): void {
    const { handlers } = this.options;
    if (data instanceof ArrayBuffer) {
      const frame = parseBinaryFrame(data);
      if (frame?.kind === "waveform") {
        this.markStreaming();
        handlers.onWaveform?.(frame);
      } else if (frame?.kind === "beat") {
        handlers.onBeat?.(frame);
      }
      return;
    }
    if (typeof data !== "string") return;
    const message = parseTextMessage(data);
    if (!message) return;
    switch (message.type) {
      case "server/time":
        this.clock.add(
          clockSample(
            message.clientTransmitted,
            message.serverReceived,
            message.serverTransmitted,
            this.nowUs(),
          ),
        );
        break;
      case "color":
        handlers.onPalette?.(message.palette);
        break;
      case "stream/start":
        this.markStreaming();
        break;
      case "stream/clear":
        handlers.onStreamReset?.();
        break;
      case "stream/end":
        handlers.onStreamReset?.();
        this.setState("waiting", "Playback stopped");
        break;
      case "error":
        this.setState("waiting", message.message);
        break;
      case "auth_ok":
        break;
    }
  }

  private markStreaming(): void {
    this.attempt = 0;
    this.setState("streaming");
  }

  private sync(): void {
    const socket = this.socket;
    if (!socket) return;
    socket.send(
      JSON.stringify({ type: "client/time", payload: { client_transmitted: this.nowUs() } }),
    );
    this.syncSent++;
    const delay = this.syncSent < SYNC_BURST ? SYNC_BURST_INTERVAL_MS : SYNC_INTERVAL_MS;
    this.syncTimer = setTimeout(() => this.sync(), delay);
  }

  private scheduleReconnect(): void {
    const delay = reconnectDelayMs(this.attempt, this.random);
    this.attempt++;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.running) this.connect();
    }, delay);
  }

  private clearTimers(): void {
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    if (this.syncTimer) clearTimeout(this.syncTimer);
    this.reconnectTimer = null;
    this.syncTimer = null;
  }

  private lastState: FeedState | null = null;
  private lastDetail: string | undefined;

  private setState(state: FeedState, detail?: string): void {
    if (state === this.lastState && detail === this.lastDetail) return;
    this.lastState = state;
    this.lastDetail = detail;
    this.options.handlers.onState?.(state, detail);
  }
}
