import { AUTH_FAILED_CODE, type SocketLike, reconnectDelayMs } from "./client";
import { ServerClock, clockSample } from "./clock";
import {
  type ArtworkFrame,
  type BeatFrame,
  type FeatureFrame,
  type FeatureKind,
  type WaveformFrame,
  DISPLAY_RESET_EXTENSION,
  PLAYERS_EXTENSION,
  type PlayerEntry,
  PRESETS_EXTENSION,
  PROTOCOL_MISMATCH_CODE,
  type ReportValue,
  type RequestId,
  type RequestType,
  type Rgb,
  SUPPORTED_PROTOCOLS,
  type Track,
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
  windowUs,
} from "./protocol";

export type PhysualizerFeedState = "connecting" | "streaming" | "waiting" | "auth_failed" | "incompatible" | "stopped";

export interface PhysualizerHandlers {
  onWaveform?(frame: WaveformFrame): void;
  onFeature?(frame: FeatureFrame): void;
  onBeat?(frame: BeatFrame): void;
  onTrack?(track: Track | null): void;
  onPalette?(colors: Readonly<Record<string, Rgb | null>>): void;
  onArtwork?(artwork: ArtworkFrame): void;
  onPlayer?(playerId: string, name: string): void;
  onPlaying?(count: number): void;
  onConnection?(connected: boolean): void;
  onPlayerGone?(player: string, chosen: boolean): void;
  onStatus?(state: string): void;
  onStreamReset?(generation: number | null): void;
  onState?(state: PhysualizerFeedState, detail?: string): void;
  onPresetsChanged?(change: "saved" | "deleted", id: string): void;
  onFavouritesChanged?(favourites: readonly string[]): void;
  onFlags?(flags: Readonly<Record<string, boolean>>): void;
  onDefaults?(defaults: unknown): void;
}

export interface PhysualizerFeedOptions {
  readonly url: string;
  readonly token: string | null;
  readonly player: string | null;
  readonly features?: readonly FeatureKind[];
  readonly audio?: boolean;
  readonly handlers: PhysualizerHandlers;
  readonly clock?: ServerClock;
  readonly createSocket?: (url: string) => SocketLike;
  readonly nowUs?: () => number;
  readonly random?: () => number;
  readonly requestTimeoutMs?: number;
}

export type RequestFailureCode = "timeout" | "disconnected" | "stopped" | "unsupported" | (string & {});

export class RequestFailure extends Error {
  constructor(
    readonly code: RequestFailureCode,
    message: string,
  ) {
    super(message);
    this.name = "RequestFailure";
  }
}

interface PendingRequest {
  readonly message: object;
  readonly extension: string;
  readonly resolve: (data: unknown) => void;
  readonly reject: (error: RequestFailure) => void;
  readonly timer: ReturnType<typeof setTimeout>;
  readonly answered?: () => void;
  sent: boolean;
}

export const DEFAULT_REQUEST_TIMEOUT_MS = 10_000;
const MAX_PENDING_REQUESTS = 32;

export interface FeedStats {
  received: number;
  stale: number;
  gaps: number;
  malformed: number;
}

export function idleStreamState(status: string | null): "paused" | "ended" | "no_audio" | "waiting" {
  if (status === "paused") return "paused";
  if (status === "idle") return "ended";
  if (status === "no_visualizer" || status === "unsupported") return "no_audio";
  return "waiting";
}

export function clearsStream(state: string, stalled: boolean): boolean {
  return state === "waiting" && !stalled;
}

export const STATUS_DETAIL: Readonly<Record<string, string>> = {
  idle: "Nothing is playing",
  paused: "Paused",
  no_queue: "The player has no queue",
  no_item: "Nothing is loaded",
  no_visualizer: "This source doesn't provide visualizer audio",
  waiting_data: "Waiting for visualizer audio",
  unsupported: "This Music Assistant server has no visualizer data; update it to 2.12 or later",
  no_player: "No player is playing",
  starting: "Starting",
};

const SYNC_BURST = 8;
const SYNC_BURST_INTERVAL_MS = 250;
const SYNC_INTERVAL_MS = 5000;
const MAX_PENDING_REPORTS = 8;

export function incompatibleDetail(serverSupported: readonly number[], serverVersion: string | null): string {
  const server = serverSupported.length ? serverSupported.join(", ") : "unknown";
  const ma = serverVersion ? ` (Music Assistant ${serverVersion})` : "";
  return `The server speaks protocol ${server}${ma}; this display speaks ${SUPPORTED_PROTOCOLS.join(", ")}. Update the Physualizer plugin or reload the page.`;
}

export class PhysualizerFeed {
  readonly clock: ServerClock;
  readonly stats: FeedStats = { received: 0, stale: 0, gaps: 0, malformed: 0 };
  generation: number | null = null;
  stalled = false;
  private socket: SocketLike | null = null;
  private attempt = 0;
  private running = false;
  private greeted = false;
  private nextEndUs: number | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private syncTimer: ReturnType<typeof setTimeout> | null = null;
  private syncSent = 0;
  private pendingReports: Record<string, ReportValue>[] = [];
  private lastState: PhysualizerFeedState | null = null;
  private lastDetail: string | undefined;
  private extensions: readonly string[] | null = null;
  private player: string | null;
  private fallenBack = false;
  private attached: string | null = null;
  private accepted: string | null = null;
  private requestCounter = 0;
  private readonly pending = new Map<RequestId, PendingRequest>();
  private readonly createSocket: (url: string) => SocketLike;
  private readonly nowUs: () => number;
  private readonly random: () => number;

  constructor(private readonly options: PhysualizerFeedOptions) {
    this.clock = options.clock ?? new ServerClock();
    this.createSocket = options.createSocket ?? ((url) => new WebSocket(url));
    this.nowUs = options.nowUs ?? (() => Math.round(performance.now() * 1000));
    this.random = options.random ?? Math.random;
    this.player = options.player;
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
    this.failRequests(() => true, "stopped", "The display stopped");
    this.setState("stopped");
  }

  get supportsPresets(): boolean {
    return this.extensions?.includes(PRESETS_EXTENSION) ?? false;
  }

  get supportsPlayers(): boolean {
    return this.extensions?.includes(PLAYERS_EXTENSION) ?? false;
  }

  get supportsDisplayReset(): boolean {
    return this.extensions?.includes(DISPLAY_RESET_EXTENSION) ?? false;
  }

  get chosenPlayer(): string | null {
    return this.player;
  }

  get attachedPlayer(): string | null {
    return this.attached;
  }

  get acceptedPlayer(): string | null {
    return this.accepted;
  }

  async listPlayers(): Promise<PlayerEntry[]> {
    return parsePlayers(await this.request("players/list"));
  }

  async selectPlayer(playerId: string | null): Promise<void> {
    await this.request("player/select", { player_id: playerId }, undefined, () => {
      this.player = playerId;
      this.accepted = playerId;
      this.fallenBack = false;
    });
  }

  refresh(): void {
    this.socket?.pollNow?.();
  }

  followForNow(): Promise<unknown> {
    this.fallenBack = true;
    return this.request("player/select", { player_id: null }, undefined, () => {
      this.accepted = null;
    });
  }

  request(type: RequestType, fields: Readonly<Record<string, unknown>> = {}, timeoutMs?: number, answered?: () => void): Promise<unknown> {
    if (!this.running) return Promise.reject(new RequestFailure("stopped", "The display is not connected"));
    const extension = requestExtension(type);
    if (this.extensions && !this.extensions.includes(extension)) return Promise.reject(unsupported(extension));
    if (this.pending.size >= MAX_PENDING_REQUESTS) return Promise.reject(new RequestFailure("busy", "Too many requests at once"));
    const id = `r${++this.requestCounter}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new RequestFailure("timeout", "The server did not answer in time"));
      }, timeoutMs ?? this.options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS);
      const entry: PendingRequest = { message: clientRequest(type, id, fields), extension, resolve, reject, timer, sent: false, ...(answered ? { answered } : {}) };
      this.pending.set(id, entry);
      if (this.greeted) this.sendRequest(entry);
    });
  }

  private sendRequest(entry: PendingRequest): void {
    if (!this.socket) return;
    this.send(entry.message);
    entry.sent = true;
  }

  private failRequests(match: (entry: PendingRequest) => boolean, code: RequestFailureCode, message: string): void {
    for (const [id, entry] of this.pending) {
      if (!match(entry)) continue;
      clearTimeout(entry.timer);
      this.pending.delete(id);
      entry.reject(new RequestFailure(code, message));
    }
  }

  private settle(id: RequestId | null, outcome: { ok: true; data: unknown } | { ok: false; code: string; message: string }): void {
    const entry = id === null ? undefined : this.pending.get(id);
    if (!entry || id === null) return;
    clearTimeout(entry.timer);
    this.pending.delete(id);
    if (outcome.ok) {
      entry.answered?.();
      entry.resolve(outcome.data);
    }
    else entry.reject(new RequestFailure(outcome.code, outcome.message));
  }

  report(report: Readonly<Record<string, ReportValue>>): void {
    if (this.socket && this.greeted) {
      this.send(clientReport(report));
    } else if (this.pendingReports.length < MAX_PENDING_REPORTS) {
      this.pendingReports.push({ ...report });
    }
  }

  private lose(named: string | null): void {
    const player = named ?? this.attached ?? this.player;
    if (player === null || this.fallenBack) return;
    if (player === this.attached) this.attached = null;
    else if (this.attached !== null || player !== this.player) return;
    this.options.handlers.onPlayerGone?.(player, true);
  }

  private connect(): void {
    this.setState("connecting");
    this.greeted = false;
    this.fallenBack = false;
    this.attached = null;
    this.accepted = this.player;
    const socket = this.createSocket(this.options.url);
    socket.binaryType = "arraybuffer";
    this.socket = socket;
    socket.onopen = () => {
      if (this.options.token) this.send(authMessage(this.options.token, this.player));
      this.send(clientHello(this.player, this.options.features, this.options.audio ?? true));
      this.syncSent = 0;
      this.clock.restart();
      if (this.options.audio ?? true) this.sync();
    };
    socket.onmessage = (event) => this.receive(event.data);
    socket.onerror = () => undefined;
    socket.onclose = (event) => {
      if (this.socket !== socket) return;
      this.socket = null;
      this.clearTimers();
      this.endGeneration();
      if (this.greeted) this.options.handlers.onConnection?.(false);
      this.greeted = false;
      this.failRequests((entry) => entry.sent, "disconnected", "The connection to the server was lost");
      if (event.code === AUTH_FAILED_CODE) {
        this.running = false;
        this.setState("auth_failed", event.reason);
        return;
      }
      if (event.code === PROTOCOL_MISMATCH_CODE) {
        this.running = false;
        if (this.lastState !== "incompatible") this.setState("incompatible", event.reason);
        return;
      }
      if (this.running) this.scheduleReconnect();
    };
  }

  private send(message: object): void {
    this.socket?.send(JSON.stringify(message));
  }

  private receive(data: unknown): void {
    if (data instanceof ArrayBuffer) {
      this.receiveFrame(data);
      return;
    }
    if (typeof data !== "string") return;
    const message = parseMessage(data);
    if (!message) return;
    const { handlers } = this.options;
    switch (message.type) {
      case "hello": {
        const offered = message.supported.length ? message.supported : [message.protocol];
        if (agreedVersion(offered) === null) {
          this.running = false;
          this.setState("incompatible", incompatibleDetail(offered, message.serverVersion));
          this.socket?.close();
          return;
        }
        this.greeted = true;
        this.attempt = 0;
        this.extensions = message.extensions;
        handlers.onConnection?.(true);
        handlers.onFlags?.(message.flags);
        handlers.onDefaults?.(message.defaults);
        for (const report of this.pendingReports.splice(0)) this.send(clientReport(report));
        for (const [id, entry] of this.pending) {
          if (!message.extensions.includes(entry.extension)) {
            clearTimeout(entry.timer);
            this.pending.delete(id);
            entry.reject(unsupported(entry.extension));
          } else if (!entry.sent) this.sendRequest(entry);
        }
        this.setState("waiting", "Waiting for playback");
        break;
      }
      case "server/time":
        this.clock.add(clockSample(message.clientUs, message.receivedUs, message.sentUs, this.nowUs()));
        break;
      case "player":
        this.attached = message.playerId;
        handlers.onPlayer?.(message.playerId, message.name);
        break;
      case "playing":
        handlers.onPlaying?.(message.count);
        break;
      case "status":
        if (message.state === "no_player" && this.attached !== null) {
          const gone = this.attached;
          this.attached = null;
          handlers.onPlayerGone?.(gone, false);
        }
        handlers.onStatus?.(message.state);
        if (message.state === "waiting_data" && this.generation !== null) {
          this.stalled = true;
          this.setState("waiting", STATUS_DETAIL[message.state]);
        } else if (message.state === "playing" && this.stalled) {
          this.stalled = false;
          this.setState("streaming");
        } else if (message.state !== "playing" && this.generation === null) {
          this.setState("waiting", STATUS_DETAIL[message.state] ?? message.state);
        }
        break;
      case "stream/start":
      case "stream/clear":
        this.beginGeneration(message.generation);
        break;
      case "stream/end":
        if (message.generation === this.generation) {
          this.endGeneration();
          this.setState("waiting", "Playback stopped");
        }
        break;
      case "track":
        handlers.onTrack?.(message.track);
        break;
      case "palette":
        handlers.onPalette?.(message.colors);
        break;
      case "error":
        if (message.code === "protocol") {
          this.running = false;
          this.setState("incompatible", incompatibleDetail(message.supported, message.serverVersion));
        } else {
          this.setState("waiting", message.message || message.code);
          if (message.code === "no_player") this.lose(message.playerId);
        }
        break;
      case "result":
        if (message.ok) this.settle(message.id, { ok: true, data: message.data });
        else this.settle(message.id, { ok: false, code: message.error.code, message: message.error.message });
        break;
      case "presets/changed":
        handlers.onPresetsChanged?.(message.change, message.id);
        break;
      case "favourites/changed":
        handlers.onFavouritesChanged?.(message.favourites);
        break;
      case "auth_ok":
        break;
    }
  }

  private receiveFrame(data: ArrayBuffer): void {
    const frame = parseFrame(data);
    if (!frame) {
      this.stats.malformed++;
      return;
    }
    if (frame.kind === "artwork") {
      this.options.handlers.onArtwork?.(frame);
      return;
    }
    if (frame.generation !== this.generation) {
      this.stats.stale++;
      return;
    }
    if (frame.kind === "beat") {
      this.options.handlers.onBeat?.(frame);
      return;
    }
    if (frame.kind !== "waveform") {
      this.options.handlers.onFeature?.(frame);
      return;
    }
    const window = windowUs(frame);
    if (this.nextEndUs !== null && frame.endUs - this.nextEndUs > window / 2) this.stats.gaps++;
    this.nextEndUs = frame.endUs + window;
    this.stats.received++;
    this.stalled = false;
    this.setState("streaming");
    this.options.handlers.onWaveform?.(frame);
  }

  private beginGeneration(generation: number): void {
    this.generation = generation;
    this.stalled = false;
    this.nextEndUs = null;
    this.options.handlers.onStreamReset?.(generation);
    this.setState("streaming");
  }

  private endGeneration(): void {
    if (this.generation === null) return;
    this.generation = null;
    this.stalled = false;
    this.nextEndUs = null;
    this.options.handlers.onStreamReset?.(null);
  }

  private sync(): void {
    if (!this.socket) return;
    this.send(clientTime(this.nowUs()));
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

  private setState(state: PhysualizerFeedState, detail?: string): void {
    if (state === this.lastState && detail === this.lastDetail) return;
    this.lastState = state;
    this.lastDetail = detail;
    if (state === "auth_failed" || state === "incompatible") {
      this.failRequests(() => true, state, detail ?? "The display cannot reach the preset store");
    }
    this.options.handlers.onState?.(state, detail);
  }
}

function unsupported(extension: string): RequestFailure {
  const missing = extension === PLAYERS_EXTENSION ? "can not choose players" : extension === DISPLAY_RESET_EXTENSION ? "can not reset displays" : "has no preset store";
  return new RequestFailure("unsupported", `This Physualizer plugin ${missing}; update the plugin`);
}
