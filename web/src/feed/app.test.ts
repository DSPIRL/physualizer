import { describe, expect, it } from "vitest";
import fixtures from "../../../tests/fixtures/visualizer_features.json";
import { bandPower, MAX_SKEW_US, SERVER_FEATURE_TYPES, ServerSpectrumTimeline } from "../analysis/serverFeatures";
import { AnalysisResampler } from "../analysis/resample";
import { APP_DRIFT_US, APP_STEP_CHANGE, APP_VISUALIZER_TYPES, AppAudio, type AppBeat, appBridge, appTrackShown } from "./app";
import { CONNECT_GRACE, delivered, FakeApp, type RelayFrame } from "./appTesting";
import type { FeatureFrame, WaveformFrame } from "./protocol";

const samples = (count: number, value = 128) => new Uint8Array(count).fill(value);

function setup(types?: readonly string[]) {
  const app = new FakeApp();
  let now = 10_000_000;
  const waveforms: WaveformFrame[] = [];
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
  it("shows the track of a chosen player, and while following the app only when one player plays", () => {
    expect(appTrackShown(false, null)).toBe(true);
    expect(appTrackShown(false, 3)).toBe(true);
    expect(appTrackShown(true, 1)).toBe(true);
    expect(appTrackShown(true, 0)).toBe(false);
    expect(appTrackShown(true, 2)).toBe(false);
    expect(appTrackShown(true, null)).toBe(false);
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
    expect(waveforms[0]!.endUs).toBe(now());
    for (let i = 1; i < 3; i++) {
      const spacing = waveforms[i]!.endUs - waveforms[i - 1]!.endUs;
      expect(spacing).toBeGreaterThanOrEqual(step * (1 - APP_STEP_CHANGE) ** i - 1);
      expect(spacing).toBeLessThanOrEqual(step + 1);
    }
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
    advance(APP_DRIFT_US * 3);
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
    expect(Math.max(...waveforms.map((f) => f.endUs))).toBeLessThanOrEqual(now() + APP_DRIFT_US);
  });

  it.each([0.25, 0.5, 1, 2, 4])("keeps the resampler going at %f× speed, as the app hands frames over at each tick", async (speed) => {
    const { app, audio, waveforms, advance, now } = setup();
    audio.watch(null);
    await delivered();
    app.play(48_000);
    const frameUs = (1024 / 48_000) * 1_000_000;
    const startUs = now();
    let queued = 0;
    for (let tickUs = 0; queued < 300; tickUs += 16_667) {
      advance(startUs + tickUs - now());
      while (queued < 300 && (queued * frameUs) / speed <= tickUs) {
        app.queue({ kind: "waveform", samples: samples(1024, 128 + (queued % 64)) });
        queued++;
      }
      app.tick();
      await delivered();
    }
    const resampler = new AnalysisResampler();
    let blocks = 0;
    for (const frame of waveforms) blocks += resampler.push({ samples: new Float32Array(frame.frames) }, frame.sampleRate, frame.endUs).length;
    expect(waveforms).toHaveLength(300);
    expect(new Set(waveforms.map((f) => f.generation)).size).toBe(1);
    expect(blocks).toBeGreaterThanOrEqual(Math.floor((300 * 1024 * 22_050) / 48_000 / 1024) - 1);
    expect(Math.abs(waveforms.at(-1)!.endUs - now())).toBeLessThan(APP_DRIFT_US / 2);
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

  it("drops a spectrum with no waveform to place it by, and starts a new generation with the timeline", async () => {
    const { app, audio, features, waveforms, advance } = setup([...APP_VISUALIZER_TYPES, ...SERVER_FEATURE_TYPES]);
    audio.watch(null);
    await delivered();
    app.play(48_000);
    app.queue({ kind: "spectrum", levels: new Float32Array(64).fill(0.5) });
    app.tick();
    await delivered();
    expect(features).toEqual([]);
    app.queue({ kind: "waveform", samples: samples(1024) }, { kind: "spectrum", levels: new Float32Array(64).fill(0.5) });
    app.tick();
    await delivered();
    advance(APP_DRIFT_US * 3);
    app.queue({ kind: "waveform", samples: samples(1024) }, { kind: "spectrum", levels: new Float32Array(64).fill(2) });
    app.tick();
    await delivered();
    expect(features.map((frame) => frame.generation)).toEqual(waveforms.map((frame) => frame.generation));
    expect(features[0]!.generation).not.toBe(features[1]!.generation);
    expect(features[1]!.values.every((value) => value === 65_535)).toBe(true);
  });
});
