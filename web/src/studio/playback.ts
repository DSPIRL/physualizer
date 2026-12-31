import type { StereoBlock } from "./signals";

export const PLAYBACK_LEAD_SECONDS = 0.06;
export const PLAYBACK_MAX_AHEAD_SECONDS = 0.5;

export interface PlaybackSource {
  buffer: AudioBuffer | null;
  connect(destination: AudioNode): unknown;
  start(when?: number): void;
  stop(when?: number): void;
  onended: ((this: AudioScheduledSourceNode, event: Event) => unknown) | null;
}

export interface PlaybackContext {
  readonly currentTime: number;
  readonly destination: AudioNode;
  readonly state: string;
  readonly baseLatency?: number;
  readonly outputLatency?: number;
  createBuffer(channels: number, length: number, sampleRate: number): AudioBuffer;
  createBufferSource(): PlaybackSource;
  createGain(): GainNode;
  resume(): Promise<void>;
  suspend(): Promise<void>;
}

export class TestPlayback {
  private context: PlaybackContext | null = null;
  private gain: GainNode | null = null;
  private next = 0;
  private volume = 0.5;
  private readonly playing = new Set<PlaybackSource>();
  enabled = false;

  constructor(private readonly create: () => PlaybackContext = () => new AudioContext() as unknown as PlaybackContext) {}

  async enable(): Promise<void> {
    this.enabled = true;
    if (!this.context) {
      this.context = this.create();
      this.gain = this.context.createGain();
      this.gain.gain.value = this.volume;
      this.gain.connect(this.context.destination);
    }
    this.next = 0;
    if (this.context.state !== "running") await this.context.resume();
  }

  disable(): void {
    this.enabled = false;
    this.flush();
    if (this.context?.state === "running") void this.context.suspend();
  }

  get time(): number {
    const context = this.context;
    if (!context) return Number.POSITIVE_INFINITY;
    return context.currentTime - (context.outputLatency || context.baseLatency || 0);
  }

  setVolume(value: number): void {
    this.volume = Math.min(1, Math.max(0, Number.isFinite(value) ? value : 0));
    if (this.gain) this.gain.gain.value = this.volume;
  }

  flush(): void {
    for (const source of this.playing) {
      source.onended = null;
      try {
        source.stop();
      } catch {}
    }
    this.playing.clear();
    this.next = 0;
  }

  push(block: StereoBlock, sampleRate: number): number | null {
    const context = this.context;
    if (!this.enabled || !context || !this.gain || block.left.length === 0) return null;
    const now = context.currentTime;
    if (this.next > now + PLAYBACK_MAX_AHEAD_SECONDS) return null;
    const buffer = context.createBuffer(2, block.left.length, sampleRate);
    buffer.getChannelData(0).set(block.left);
    buffer.getChannelData(1).set(block.right);
    const source = context.createBufferSource();
    source.buffer = buffer;
    source.connect(this.gain);
    const at = Math.max(this.next, now + PLAYBACK_LEAD_SECONDS);
    source.onended = () => this.playing.delete(source);
    source.start(at);
    this.playing.add(source);
    this.next = at + block.left.length / sampleRate;
    return this.next;
  }
}
