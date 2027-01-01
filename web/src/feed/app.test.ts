import { describe, expect, it } from "vitest";
import { APP_GAP_US, APP_LEAD_US, APP_VISUALIZER_TYPES, AppAudio, type AppBeat, appBridge } from "./app";
import { CONNECT_GRACE, delivered, FakeApp } from "./appTesting";
import type { WaveformFrame } from "./protocol";

const samples = (count: number, value = 128) => new Uint8Array(count).fill(value);

function setup(types?: readonly string[]) {
  const app = new FakeApp();
  let now = 10_000_000;
  const waveforms: WaveformFrame[] = [];
  const beats: AppBeat[] = [];
  const colors: unknown[] = [];
  const others: unknown[] = [];
  let stopped = 0;
  const bridge = appBridge(app)!;
  const audio = new AppAudio(
    bridge,
    {
      onWaveform: (frame) => waveforms.push(frame),
      onBeat: (beat) => beats.push(beat),
      onColors: (palette) => colors.push(palette),
      onStopped: () => stopped++,
      onFrame: (frame) => others.push(frame),
    },
    { nowUs: () => now, ...(types ? { types } : {}) },
  );
  return {
    app,
    audio,
    waveforms,
    beats,
    colors,
    others,
    stopped: () => stopped,
    advance: (us: number) => void (now += us),
    now: () => now,
  };
}

describe("appBridge", () => {
  it("finds watchVisualizer, and nothing in an app without it", () => {
    expect(appBridge(new FakeApp())).not.toBeNull();
    expect(appBridge({})).toBeNull();
    expect(appBridge({ musicAssistant: { version: 1, toast: () => undefined } })).toBeNull();
    expect(appBridge({ musicAssistant: null })).toBeNull();
  });
});

describe("AppAudio against the app's bridge", () => {
  it("asks for its types and the chosen player, and follows the app's player without one", async () => {
    const { app, audio } = setup();
    audio.watch("kitchen");
    await delivered();
    audio.watch(null);
    await delivered();
    expect(app.watches).toEqual([
      { types: [...APP_VISUALIZER_TYPES], player: "kitchen" },
      { types: [...APP_VISUALIZER_TYPES], player: undefined },
    ]);
    expect(app.connected?.player).toBe("app-player");
    expect(app.stops).toBe(0);
    audio.stop();
    await delivered();
    expect(app.stops).toBe(1);
    expect(audio.watching).toBe(false);
  });

  it("paces the waveform by its sample rate when several frames come at once", async () => {
    const { app, audio, waveforms, now } = setup();
    audio.watch(null);
    await delivered();
    app.play(44_100);
    app.queue({ kind: "waveform", samples: samples(1024) }, { kind: "waveform", samples: samples(1024) }, { kind: "waveform", samples: samples(1024, 255) });
    app.tick();
    await delivered();
    const step = (1024 / 44_100) * 1_000_000;
    expect(waveforms.map((f) => f.endUs)).toEqual([now(), Math.round(now() + step), Math.round(now() + 2 * step)]);
    expect(waveforms.every((f) => f.sampleRate === 44_100 && f.channels === 1 && f.sampleFormat === "u8" && f.frames === 1024)).toBe(true);
    expect(waveforms[2]!.samples[0]).toBe(255);
  });

  it("starts over after a gap or at a new sample rate, and never runs far ahead", async () => {
    const { app, audio, waveforms, advance, now } = setup();
    audio.watch(null);
    await delivered();
    app.play(48_000);
    app.queue({ kind: "waveform", samples: samples(1024) });
    app.tick();
    await delivered();
    advance(APP_GAP_US * 3);
    app.queue({ kind: "waveform", samples: samples(1024) });
    app.tick();
    await delivered();
    expect(waveforms[1]!.endUs).toBe(now());
    app.play(44_100);
    app.queue({ kind: "waveform", samples: samples(1024) });
    app.tick();
    await delivered();
    expect(waveforms[2]!.endUs).toBe(now());
    for (let i = 0; i < 20; i++) app.queue({ kind: "waveform", samples: samples(1024) });
    app.tick();
    await delivered();
    expect(Math.max(...waveforms.map((f) => f.endUs))).toBeLessThanOrEqual(now() + APP_LEAD_US);
  });

  it("applies beats when due, passes colors and other types on, and stops", async () => {
    const { app, audio, beats, colors, others, stopped, now } = setup([...APP_VISUALIZER_TYPES, "loudness"]);
    audio.watch(null);
    await delivered();
    app.play(44_100);
    app.color({ primary: [1, 2, 3], accent: null });
    app.queue({ kind: "beat", isDownbeat: true }, { kind: "loudness", level: 0.5 }, { kind: "spectrum", levels: new Float32Array(64) });
    app.tick();
    await delivered();
    expect(beats).toEqual([{ timestampUs: now(), downbeat: true }]);
    expect(colors).toEqual([{ primary: [1, 2, 3], accent: null }]);
    expect(others).toEqual([{ type: "loudness", level: 0.5 }]);
    app.end();
    app.tick();
    await delivered();
    expect(stopped()).toBe(1);
  });

  it("is told that nothing plays once the grace runs out", async () => {
    const { app, audio, stopped } = setup();
    audio.watch("nobody");
    await delivered();
    app.tick();
    await delivered();
    expect(stopped()).toBe(0);
    app.now += CONNECT_GRACE;
    app.tick();
    await delivered();
    expect(stopped()).toBe(1);
  });

  it("drops frames of a watch it stopped or replaced", async () => {
    const { app, audio, waveforms } = setup();
    audio.watch(null);
    await delivered();
    app.play(44_100);
    app.queue({ kind: "waveform", samples: samples(512) });
    app.tick();
    audio.stop();
    await delivered();
    expect(waveforms).toEqual([]);
  });
});
