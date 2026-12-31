import { describe, expect, it } from "vitest";
import { PLAYBACK_LEAD_SECONDS, PLAYBACK_MAX_AHEAD_SECONDS, type PlaybackContext, type PlaybackSource, TestPlayback } from "./playback";
import { renderSignal, TEST_RATE } from "./signals";

class FakeSource implements PlaybackSource {
  buffer: AudioBuffer | null = null;
  started: number | null = null;
  stopped = false;
  onended: PlaybackSource["onended"] = null;
  connect(): void {}
  start(when = 0): void {
    this.started = when;
  }
  stop(): void {
    this.stopped = true;
  }
}

class FakeContext implements PlaybackContext {
  currentTime = 10;
  state = "suspended";
  outputLatency = 0.02;
  readonly destination = {} as AudioNode;
  readonly sources: FakeSource[] = [];
  readonly gainNode = { gain: { value: 1 }, connect: () => undefined } as unknown as GainNode;
  createBuffer(channels: number, length: number, sampleRate: number): AudioBuffer {
    const data = Array.from({ length: channels }, () => new Float32Array(length));
    return { length, sampleRate, numberOfChannels: channels, getChannelData: (c: number) => data[c] } as unknown as AudioBuffer;
  }
  createBufferSource(): PlaybackSource {
    const source = new FakeSource();
    this.sources.push(source);
    return source;
  }
  createGain(): GainNode {
    return this.gainNode;
  }
  async resume(): Promise<void> {
    this.state = "running";
  }
  async suspend(): Promise<void> {
    this.state = "suspended";
  }
}

describe("Studio test loop playback", () => {
  it("plays nothing until it is enabled", () => {
    const playback = new TestPlayback(() => new FakeContext());
    expect(playback.push(renderSignal("kick", 0, 1024), TEST_RATE)).toBeNull();
    expect(playback.time).toBe(Number.POSITIVE_INFINITY);
  });

  it("schedules blocks back to back after a short lead and reports when each one is heard", async () => {
    const context = new FakeContext();
    const playback = new TestPlayback(() => context);
    await playback.enable();
    expect(context.state).toBe("running");
    const block = renderSignal("kick", 0, 1024);
    const first = playback.push(block, TEST_RATE);
    const second = playback.push(renderSignal("kick", 1024, 1024), TEST_RATE);
    const length = 1024 / TEST_RATE;
    expect(context.sources[0]?.started).toBeCloseTo(10 + PLAYBACK_LEAD_SECONDS, 9);
    expect(first).toBeCloseTo(10 + PLAYBACK_LEAD_SECONDS + length, 9);
    expect(context.sources[1]?.started).toBeCloseTo(first ?? 0, 9);
    expect(second).toBeCloseTo((first ?? 0) + length, 9);
    expect(context.sources[0]?.buffer?.getChannelData(1)).toEqual(block.right);
    expect(playback.time).toBeCloseTo(10 - 0.02, 9);
  });

  it("drops blocks that would queue too far ahead", async () => {
    const context = new FakeContext();
    const playback = new TestPlayback(() => context);
    await playback.enable();
    let queued = 0;
    for (let i = 0; i < 40; i++) if (playback.push(renderSignal("noise", i * 1024, 1024), TEST_RATE) !== null) queued++;
    expect(queued).toBe(Math.floor((PLAYBACK_MAX_AHEAD_SECONDS - PLAYBACK_LEAD_SECONDS) / (1024 / TEST_RATE)) + 1);
  });

  it("stops what is queued when disabled or flushed, and clamps the volume", async () => {
    const context = new FakeContext();
    const playback = new TestPlayback(() => context);
    playback.setVolume(3);
    await playback.enable();
    expect(context.gainNode.gain.value).toBe(1);
    playback.setVolume(0.25);
    expect(context.gainNode.gain.value).toBe(0.25);
    playback.push(renderSignal("sweep", 0, 1024), TEST_RATE);
    playback.disable();
    expect(context.sources[0]?.stopped).toBe(true);
    expect(context.state).toBe("suspended");
    expect(playback.push(renderSignal("sweep", 1024, 1024), TEST_RATE)).toBeNull();
  });
});
