export const VISUALIZER_TYPES = ["waveform", "spectrum", "loudness", "peak", "beat", "color"] as const;
export const DEFAULT_VISUALIZER_TYPES: readonly string[] = ["waveform", "beat", "color"];
export const CONNECT_GRACE = 5000;

export type RelayFrame =
  | { readonly kind: "waveform"; readonly samples: Uint8Array }
  | { readonly kind: "spectrum"; readonly levels: Float32Array }
  | { readonly kind: "loudness"; readonly level: number }
  | { readonly kind: "peak"; readonly strength: number }
  | { readonly kind: "beat"; readonly isDownbeat: boolean };

type PageMessage = Record<string, unknown>;

interface Watch {
  readonly id: number;
  readonly onFrame: (frame: unknown) => void;
}

interface Relay {
  readonly player: string;
  readonly types: readonly string[];
  sampleRate: number | null;
  synchronized: boolean;
  due: RelayFrame[];
  colors: Record<string, readonly number[] | null> | undefined;
  stopped: boolean;
  waitingSince: number;
}

export class FakeApp {
  readonly watches: { readonly types: readonly string[]; readonly player: string | undefined }[] = [];
  readonly musicAssistant: Readonly<Record<string, unknown>>;
  activePlayer: string | undefined = "app-player";
  now = 0;
  stops = 0;
  private readonly page: MessagePort;
  private readonly host: MessagePort;
  private watching: Watch | undefined;
  private lastId = 0;
  private relay: Relay | undefined;
  private hostWatch: number | undefined;

  constructor() {
    const channel = new MessageChannel();
    this.page = channel.port1;
    this.host = channel.port2;
    this.page.onmessage = (event: MessageEvent) => {
      const message = event.data as PageMessage | null;
      const watch = this.watching;
      if (message?.["op"] === "visualizer" && watch && message["id"] === watch.id) watch.onFrame(message["frame"]);
    };
    this.host.onmessage = (event: MessageEvent) => this.onHost(event.data as PageMessage);
    const post = (message: PageMessage) => this.page.postMessage(message);
    this.musicAssistant = Object.freeze({
      version: 1,
      watchVisualizer: ({ types, player }: { types?: Iterable<unknown>; player?: unknown } = {}, onFrame: (frame: unknown) => void) => {
        const watch = { id: ++this.lastId, onFrame };
        this.watching = watch;
        post({
          op: "watchVisualizer",
          id: watch.id,
          types: types == null ? undefined : Array.from(types, String),
          player: player == null ? undefined : String(player),
        });
        return () => {
          if (this.watching !== watch) return;
          this.watching = undefined;
          post({ op: "stopVisualizer" });
        };
      },
    });
  }

  get connected(): Relay | undefined {
    return this.relay;
  }

  play(sampleRate: number): void {
    if (!this.relay) return;
    if (this.relay.sampleRate !== null) this.relay.waitingSince = this.now;
    this.relay.sampleRate = sampleRate;
    this.relay.synchronized = true;
  }

  end(): void {
    if (!this.relay) return;
    this.relay.sampleRate = null;
    this.relay.due = [];
  }

  queue(...frames: RelayFrame[]): void {
    this.relay?.due.push(...frames);
  }

  color(colors: Record<string, readonly number[] | null>): void {
    if (this.relay) this.relay.colors = colors;
  }

  tick(): void {
    const relay = this.relay;
    if (this.hostWatch === undefined) return;
    const post = (frame: unknown) => this.host.postMessage({ op: "visualizer", id: this.hostWatch, frame });
    if (!relay) {
      post({ type: "stopped" });
      this.hostWatch = undefined;
      return;
    }
    if (relay.colors) {
      post({ type: "color", colors: relay.colors });
      relay.colors = undefined;
    }
    if (relay.sampleRate !== null) {
      relay.stopped = false;
      for (const frame of relay.due.splice(0)) {
        if (frame.kind === "waveform" ? relay.types.includes("waveform") : relay.types.includes(frame.kind)) post(pageFrame(frame, relay.sampleRate));
      }
    } else if (!relay.synchronized && this.now - relay.waitingSince < CONNECT_GRACE) {
      return;
    } else if (!relay.stopped) {
      relay.stopped = true;
      post({ type: "stopped" });
    }
  }

  private onHost(message: PageMessage): void {
    if (message["op"] === "stopVisualizer") {
      this.stops++;
      this.relay = undefined;
      this.hostWatch = undefined;
      return;
    }
    if (message["op"] !== "watchVisualizer" || typeof message["id"] !== "number") return;
    const wanted: readonly unknown[] = Array.isArray(message["types"]) ? (message["types"] as unknown[]) : DEFAULT_VISUALIZER_TYPES;
    const known = VISUALIZER_TYPES.filter((type) => wanted.includes(type));
    this.relay = undefined;
    this.hostWatch = undefined;
    if (!known.length) return;
    const player = typeof message["player"] === "string" ? message["player"] : undefined;
    this.watches.push({ types: known, player });
    this.hostWatch = message["id"];
    const playerId = player ?? this.activePlayer;
    if (!playerId) return;
    this.relay = { player: playerId, types: known, sampleRate: null, synchronized: false, due: [], colors: undefined, stopped: false, waitingSince: this.now };
  }
}

function pageFrame(frame: RelayFrame, sampleRate: number): unknown {
  switch (frame.kind) {
    case "waveform":
      return { type: "waveform", samples: frame.samples.slice(), sampleRate };
    case "spectrum":
      return { type: "spectrum", levels: frame.levels };
    case "loudness":
      return { type: "loudness", level: frame.level };
    case "peak":
      return { type: "peak", strength: frame.strength };
    case "beat":
      return { type: "beat", downbeat: frame.isDownbeat };
  }
}

export const delivered = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
