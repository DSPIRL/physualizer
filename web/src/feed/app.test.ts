import { describe, expect, it } from "vitest";
import fixtures from "../../../tests/fixtures/visualizer_features.json";
import { bandPower, MAX_SKEW_US, SERVER_FEATURE_TYPES, ServerSpectrumTimeline } from "../analysis/serverFeatures";
import { AnalysisResampler } from "../analysis/resample";
import { APP_DRIFT_US, APP_FRESH_US, APP_VISUALIZER_TYPES, AppAudio, type AppBeat, appBridge, appFollowing, appTrackShown } from "./app";
import { CONNECT_GRACE, delivered, FakeApp, type RelayFrame } from "./appTesting";
import type { FeatureFrame, WaveformFrame } from "./protocol";

const samples = (count: number, value = 128) => new Uint8Array(count).fill(value);

function setup(types?: readonly string[]) {
  const app = new FakeApp();
  let now = 10_000_000;
  const waveforms: WaveformFrame[] = [];
  const arrivals: number[] = [];
  const features: FeatureFrame[] = [];
  const beats: AppBeat[] = [];
  const colors: unknown[] = [];
  const others: unknown[] = [];
  let stopped = 0;
  const bridge = appBridge(app)!;
  const audio = new AppAudio(
    bridge,
    {
      onWaveform: (frame) => waveforms.push(frame),
      onFeature: (frame) => features.push(frame),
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
    arrivals,
    features,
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

describe("appTrackShown", () => {
  const live = { following: true, connected: true, playing: 1, lastFrameUs: 9_500_000, nowUs: 10_000_000 };

  it("always shows the track of a chosen player", () => {
    expect(appTrackShown({ ...live, following: false, connected: false, playing: null, lastFrameUs: null })).toBe(true);
  });

  it("while following the app, shows it only with the controls connected, one player playing and the watch delivering", () => {
    expect(appTrackShown(live)).toBe(true);
    expect(appTrackShown({ ...live, connected: false })).toBe(false);
    expect(appTrackShown({ ...live, playing: null })).toBe(false);
    expect(appTrackShown({ ...live, playing: 0 })).toBe(false);
    expect(appTrackShown({ ...live, playing: 2 })).toBe(false);
    expect(appTrackShown({ ...live, lastFrameUs: null })).toBe(false);
    expect(appTrackShown({ ...live, nowUs: live.lastFrameUs + APP_FRESH_US })).toBe(true);
    expect(appTrackShown({ ...live, nowUs: live.lastFrameUs + APP_FRESH_US + 1 })).toBe(false);
  });

  it("follows the watch: fresh with audio, cleared when stopped, replaced or going quiet, fresh again on recovery", async () => {
    const { app, audio, advance, now } = setup();
    const shown = () => appTrackShown({ ...live, lastFrameUs: audio.lastFrameUs, nowUs: now() });
    audio.watch(null);
    await delivered();
    expect(shown()).toBe(false);
    app.play(48_000);
    app.queue({ kind: "waveform", samples: samples(1024) });
    app.tick();
    await delivered();
    expect(shown()).toBe(true);
    advance(APP_FRESH_US + 1);
    expect(shown()).toBe(false);
    app.queue({ kind: "waveform", samples: samples(1024) });
    app.tick();
    await delivered();
    expect(shown()).toBe(true);
    app.end();
    app.tick();
    await delivered();
    expect(shown()).toBe(false);
    app.play(48_000);
    app.queue({ kind: "waveform", samples: samples(1024) });
    app.tick();
    await delivered();
    expect(shown()).toBe(true);
    audio.watch("idle-b");
    await delivered();
    expect(shown()).toBe(false);
  });
});

describe("appFollowing", () => {
  it("follows the app only with its audio and no chosen player", () => {
    expect(appFollowing(true, null)).toBe(true);
    expect(appFollowing(true, "kitchen")).toBe(false);
    expect(appFollowing(false, null)).toBe(false);
    expect(appFollowing(false, "kitchen")).toBe(false);
  });
});

describe("appTrackShown with the app's watched player", () => {
  const told = { following: true, connected: true, playing: 3, lastFrameUs: null, nowUs: 10_000_000, watched: "attic", shown: "attic" };

  it("shows the watched player's track while the controls show that player, however many play and without audio", () => {
    expect(appTrackShown(told)).toBe(true);
    expect(appTrackShown({ ...told, playing: 0 })).toBe(true);
    expect(appTrackShown({ ...told, playing: null })).toBe(true);
  });

  it("hides it without the controls, on another player, or without a watched player", () => {
    expect(appTrackShown({ ...told, connected: false })).toBe(false);
    expect(appTrackShown({ ...told, shown: "kitchen" })).toBe(false);
    expect(appTrackShown({ ...told, shown: null })).toBe(false);
    expect(appTrackShown({ ...told, watched: null, shown: null })).toBe(false);
    expect(appTrackShown({ ...told, watched: null })).toBe(false);
  });

  it("keeps the one playing rule until the app names a player", () => {
    const untold = { ...told, watched: undefined, playing: 1, lastFrameUs: 9_500_000 };
    expect(appTrackShown(untold)).toBe(true);
    expect(appTrackShown({ ...untold, playing: 2 })).toBe(false);
    expect(appTrackShown({ ...untold, lastFrameUs: null })).toBe(false);
  });

  it("always shows a chosen player's track", () => {
    expect(appTrackShown({ ...told, following: false, connected: false, watched: null })).toBe(true);
  });
});

function manualBridge() {
  const watches: ((frame: unknown) => void)[] = [];
  const bridge = appBridge({ musicAssistant: { watchVisualizer: (_options: unknown, onFrame: (frame: unknown) => void) => (watches.push(onFrame), () => undefined) } })!;
  const watched: (string | null)[] = [];
  const others: unknown[] = [];
  const audio = new AppAudio(bridge, { onWaveform: () => undefined, onWatchedPlayer: (player) => watched.push(player), onFrame: (frame) => others.push(frame) });
  return { audio, watched, others, send: (frame: unknown) => watches.at(-1)?.(frame), sendTo: (index: number, frame: unknown) => watches[index]?.(frame) };
}

describe("AppAudio's watched player", () => {
  it("is unknown until the app names one, as apps without player frames never do", async () => {
    const { app, audio } = setup();
    audio.watch(null);
    app.play(48_000);
    app.queue({ kind: "waveform", samples: samples(1024) });
    app.tick();
    await delivered();
    expect(audio.watched).toBeUndefined();
  });

  it("takes the app's player frames, null included, and drops malformed ones", () => {
    const { audio, watched, others, send } = manualBridge();
    audio.watch(null);
    send({ type: "player", player: "kitchen" });
    expect(audio.watched).toBe("kitchen");
    send({ type: "player", player: null });
    expect(audio.watched).toBeNull();
    send({ type: "player", player: "attic" });
    for (const player of [undefined, "", 3, {}, ["attic"]]) send({ type: "player", player });
    send({ type: "player" });
    expect(watched).toEqual(["kitchen", null, "attic"]);
    expect(audio.watched).toBe("attic");
    expect(others).toEqual([]);
  });

  it("forgets the player when the watch restarts or stops, and ignores a replaced watch", () => {
    const { audio, watched, send, sendTo } = manualBridge();
    audio.watch(null);
    send({ type: "player", player: "kitchen" });
    audio.watch(null);
    expect(audio.watched).toBeUndefined();
    sendTo(0, { type: "player", player: "cellar" });
    expect(audio.watched).toBeUndefined();
    send({ type: "player", player: "attic" });
    expect(audio.watched).toBe("attic");
    audio.stop();
    expect(audio.watched).toBeUndefined();
    expect(watched).toEqual(["kitchen", "attic"]);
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

  it("places each batch by the time it covers, never by the frames inside it", async () => {
    const { app, audio, waveforms, advance, now } = setup();
    audio.watch(null);
    await delivered();
    app.play(44_100);
    const step = (1024 / 44_100) * 1_000_000;
    const batch = (count: number, marked = -1) => {
      for (let i = 0; i < count; i++) app.queue({ kind: "waveform", samples: samples(1024, i === marked ? 255 : 128) });
      app.tick();
      return delivered();
    };
    await batch(3, 2);
    advance(3 * step);
    await batch(3);
    expect(waveforms).toEqual([]);
    const heldUs = now();
    advance(3 * step);
    await batch(1);
    expect(waveforms.map((f) => f.endUs)).toEqual([-5, -4, -3, -2, -1, 0, 1].map((k) => Math.round(heldUs + k * step)));
    expect(waveforms.every((f) => f.sampleRate === 44_100 && f.channels === 1 && f.sampleFormat === "u8" && f.frames === 1024)).toBe(true);
    expect(waveforms[2]!.samples[0]).toBe(255);
    expect(new Set(waveforms.map((f) => f.generation)).size).toBe(1);
  });

  it("starts a new timeline at a new sample rate", async () => {
    const { app, audio, waveforms, advance } = setup();
    audio.watch(null);
    await delivered();
    app.play(48_000);
    for (const rate of [48_000, 48_000, 48_000, 44_100, 44_100, 44_100]) {
      if (rate !== 48_000) app.play(rate);
      app.queue({ kind: "waveform", samples: samples(1024) });
      app.tick();
      await delivered();
      advance((1024 / rate) * 1_000_000);
    }
    expect(waveforms.map((f) => f.sampleRate)).toEqual([48_000, 48_000, 48_000, 44_100, 44_100, 44_100]);
    expect(waveforms[3]!.generation).not.toBe(waveforms[0]!.generation);
  });

  it.each([
    [0.25, 16_667],
    [0.5, 16_667],
    [1, 16_667],
    [2, 16_667],
    [4, 16_667],
    [0.25, 100_000],
    [1, 100_000],
    [4, 100_000],
  ])("keeps the resampler going at %f× speed with the app handing frames over every %i µs", async (speed, tickUs) => {
    const context = setup();
    const { waveforms, now } = await deliver(context, { speed, tickUs, packets: 300 });
    expect(waveforms).toHaveLength(300);
    expect(new Set(waveforms.map((f) => f.generation)).size).toBe(1);
    expect(blocksOf(waveforms)).toBeGreaterThanOrEqual(Math.floor((300 * 1024 * 22_050) / 48_000 / 1024) - 1);
    expect(Math.max(...waveforms.map((f, i) => f.endUs - context.arrivals[i]!))).toBeLessThanOrEqual(tickUs + 25_000);
    expect(Math.abs(waveforms.at(-1)!.endUs - now())).toBeLessThanOrEqual(tickUs + 25_000);
  });

  it("starts over once, cleanly, after the tab stalls and the app catches up", async () => {
    const context = setup();
    const { waveforms, now } = await deliver(context, { speed: 1, tickUs: 16_667, packets: 400, stallFromUs: 2_000_000, stallUs: 3_000_000 });
    const generations = [...new Set(waveforms.map((f) => f.generation))];
    expect(generations).toHaveLength(2);
    for (const generation of generations) {
      const ends = waveforms.filter((f) => f.generation === generation).map((f) => f.endUs);
      expect(ends.every((end, i) => i === 0 || end > ends[i - 1]!)).toBe(true);
    }
    const after = waveforms.filter((f) => f.generation === generations[1]);
    expect(blocksOf(after)).toBeGreaterThanOrEqual(Math.floor((after.length * 1024 * 22_050) / 48_000 / 1024) - 1);
    expect(Math.abs(waveforms.at(-1)!.endUs - now())).toBeLessThanOrEqual(50_000);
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

const MAX_LATE_US = 100_000;

function blocksOf(waveforms: readonly WaveformFrame[]): number {
  const resampler = new AnalysisResampler();
  let blocks = 0;
  for (const frame of waveforms) blocks += resampler.push({ samples: new Float32Array(frame.frames) }, frame.sampleRate, frame.endUs).length;
  return blocks;
}

async function deliver(
  context: ReturnType<typeof setup>,
  { speed, tickUs, packets, stallFromUs = Infinity, stallUs = 0 }: { speed: number; tickUs: number; packets: number; stallFromUs?: number; stallUs?: number },
) {
  const { app, audio, advance, now, waveforms, arrivals } = context;
  audio.watch(null);
  await delivered();
  app.play(48_000);
  const frameUs = (1024 / 48_000) * 1_000_000;
  const startUs = now();
  let next = 0;
  for (let wireUs = 0; next < packets; wireUs += tickUs) {
    if (wireUs >= stallFromUs && wireUs < stallFromUs + stallUs) continue;
    advance(startUs + wireUs - now());
    while (next < packets && (next * frameUs) / speed <= wireUs) {
      if ((next * frameUs) / speed >= wireUs - MAX_LATE_US) app.queue({ kind: "waveform", samples: samples(1024, 128 + (next % 64)) });
      next++;
    }
    const before = waveforms.length;
    app.tick();
    await delivered();
    for (let i = before; i < waveforms.length; i++) arrivals.push(now());
  }
  return context;
}

type Signal = (typeof fixtures.signals)[number];

function spectraOf(signal: Signal): { readonly timestampUs: number; readonly values: Uint16Array }[] {
  const bytes = Uint8Array.from(atob(signal.spectrum.bands), (c) => c.charCodeAt(0));
  const bands = new Uint16Array(bytes.buffer);
  const count = bands.length / signal.spectrum.timestamps_us.length;
  return signal.spectrum.timestamps_us.map((timestampUs, i) => ({ timestampUs, values: bands.slice(i * count, (i + 1) * count) }));
}

const pageLevels = (values: Uint16Array) => Float32Array.from(values, (value) => value / 65_535);

async function replay(signal: Signal, tickUs: number) {
  const context = setup([...APP_VISUALIZER_TYPES, ...SERVER_FEATURE_TYPES]);
  const { app, audio, advance, now } = context;
  audio.watch(null);
  await delivered();
  app.play(fixtures.sample_rate);
  const frameSamples = (fixtures.sample_rate * (signal.waveform.end_us[1]! - signal.waveform.end_us[0]!)) / 1_000_000;
  const spectra = spectraOf(signal);
  const due: { readonly timestampUs: number; readonly frame: RelayFrame }[] = [
    ...signal.waveform.end_us.map((timestampUs) => ({ timestampUs, frame: { kind: "waveform", samples: samples(Math.round(frameSamples)) } as const })),
    ...spectra.map(({ timestampUs, values }) => ({ timestampUs, frame: { kind: "spectrum", levels: pageLevels(values) } as const })),
  ].sort((a, b) => a.timestampUs - b.timestampUs);
  const startUs = now();
  for (let wireUs = 0; due.length; wireUs += tickUs) {
    advance(startUs + wireUs - now());
    while (due.length && due[0]!.timestampUs <= wireUs) {
      app.queue(due.shift()!.frame);
    }
    app.tick();
    await delivered();
  }
  return { ...context, spectra };
}

describe("AppAudio with the server's spectrum", () => {
  it("asks for the spectrum beside its own types", async () => {
    const { app, audio } = setup([...APP_VISUALIZER_TYPES, ...SERVER_FEATURE_TYPES]);
    audio.watch(null);
    await delivered();
    expect(app.watches[0]?.types).toEqual(["waveform", "spectrum", "beat", "color"]);
  });

  it("turns the page's levels back into the wire's bands, power for power", async () => {
    for (const signal of fixtures.signals) {
      const { features, spectra } = await replay(signal, 16_667);
      expect(features).toHaveLength(spectra.length);
      features.forEach((frame, i) => {
        expect(frame.kind).toBe("spectrum");
        expect([...frame.values]).toEqual([...spectra[i]!.values]);
        expect([...frame.values].map(bandPower)).toEqual([...spectra[i]!.values].map(bandPower));
      });
    }
  });

  it.each([16_667, 100_000])("stamps the spectrum on the waveform's timeline without a skew, with the app ticking every %i µs", async (tickUs) => {
    const signal = fixtures.signals.find((entry) => entry.name === "drums")!;
    const { waveforms, features, spectra } = await replay(signal, tickUs);
    const ends = signal.waveform.end_us;
    const halfFrameUs = (ends[1]! - ends[0]!) / 2;
    const toLocal = (wireUs: number) => {
      const next = Math.max(1, Math.min(ends.length - 1, ends.findIndex((endUs) => endUs > wireUs)));
      const [from, to] = [ends[next - 1]!, ends[next]!];
      const [start, end] = [waveforms[next - 1]!.endUs, waveforms[next]!.endUs];
      return start + ((wireUs - from) / (to - from)) * (end - start);
    };
    const errors = features.map((frame, i) => frame.timestampUs - toLocal(spectra[i]!.timestampUs));
    expect(Math.max(...errors.map(Math.abs))).toBeLessThanOrEqual(MAX_SKEW_US / 2);
    expect(Math.abs(errors.reduce((sum, error) => sum + error, 0) / errors.length)).toBeLessThan(halfFrameUs / 4);
    const timeline = new ServerSpectrumTimeline();
    for (const frame of features) timeline.add(frame);
    spectra.forEach(({ timestampUs, values }) => expect(timeline.at(toLocal(timestampUs), MAX_SKEW_US)).toEqual(values));
  });

  it("drops a spectrum with no waveform to place it by, holds one with the first batch, and follows a new timeline", async () => {
    const { app, audio, features, waveforms, advance } = setup([...APP_VISUALIZER_TYPES, ...SERVER_FEATURE_TYPES]);
    audio.watch(null);
    await delivered();
    app.play(48_000);
    const frameUs = (1024 / 48_000) * 1_000_000;
    app.queue({ kind: "spectrum", levels: new Float32Array(64).fill(0.5) });
    app.tick();
    await delivered();
    expect(features).toEqual([]);
    for (const level of [0.5, 0.5, 0.5, 2]) {
      advance(level === 2 ? APP_DRIFT_US * 3 : frameUs);
      app.queue({ kind: "waveform", samples: samples(1024) }, { kind: "spectrum", levels: new Float32Array(64).fill(level) });
      app.tick();
      await delivered();
    }
    expect(features.map((frame) => frame.generation)).toEqual(waveforms.map((frame) => frame.generation));
    expect(features[0]!.timestampUs).toBeGreaterThan(waveforms[0]!.endUs);
    expect(features.at(-1)!.generation).not.toBe(features[0]!.generation);
    expect(features.at(-1)!.values.every((value) => value === 65_535)).toBe(true);
  });
});
