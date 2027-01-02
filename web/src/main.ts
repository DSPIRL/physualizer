import "./ui/styles/tokens.css";
import "./ui/styles/base.css";
import "./ui/styles/viewer.css";
import { ArtworkLoader } from "./ui/artwork";
import { SILENT_FEATURES, SPECTRUM_BINS, WAVEFORM_POINTS, type AudioFeatures } from "./analysis/features";
import type { AnalysisRequest, AnalysisResult } from "./analysis/protocol";
import { AnalysisResampler } from "./analysis/resample";
import { SampleRateEstimator } from "./analysis/sampleRate";
import { spawnAnalysis } from "./analysis/host";
import { serverFeatureTypes } from "./analysis/serverFeatures";
import AnalysisWorker from "./analysis/worker?worker&inline";
import { BeatPulse, BeatSourceSelector } from "./engine/beat";
import { createContext } from "./gl/context";
import { FrameCap, frameRate, frameTimes, QuietTimer } from "./engine/cadence";
import { FixedStepLoop } from "./engine/loop";
import { GpuTimer } from "./engine/gputimer";
import { AdaptiveResolution } from "./engine/resolution";
import { APP_VISUALIZER_TYPES, AppAudio, appBridge, appFollowing, appTrackShown, appWatchTarget } from "./feed/app";
import { AppFollow, controlEvents } from "./feed/appFollow";
import { PlayerPick } from "./feed/playerPick";
import { FeedClient, type FeedState } from "./feed/client";
import type { ServerClock } from "./feed/clock";
import { clearsStream, idleStreamState, PhysualizerFeed, type PhysualizerFeedState, STATUS_DETAIL } from "./feed/physualizer";
import { type ArtworkFrame, type Track, type WaveformFrame, waveformChannels } from "./feed/protocol";
import { capabilityReport } from "./feed/report";
import { Freshness, FrameScheduler } from "./feed/scheduler";
import { FetchSocket, FRAME_OPEN_TIMEOUT_MS, frameFeedUrl, framePollUrl, PollSocket } from "./feed/stream";
import { physualizerFeedUrl } from "./feed/url";
import { adoptServerFlags, injectedServerFlags, parseFlagParam, resolveFlags, storeDisplayFlag, storedDisplayFlags } from "./flags";
import { createTranslator } from "./i18n";
import { importPanel, LegacyAudio, legacyFactory } from "./legacy";
import { DEFAULT_PALETTE, type PaletteColours, type StreamState } from "./preset/bindings";
import { BUNDLED, DEFAULT_PRESET_ID } from "./preset/bundled";
import { ENGINE_CAPABILITIES } from "./preset/format";
import type { TrackText } from "./preset/simulation";
import { loadBundledFont } from "./text";
import { entryFromBody, PresetLibrary, switchFromDisplay } from "./preset/library";
import { paletteFromServer } from "./preset/palette";
import { sanitizeSwitch, step, SwitchPolicy, type SwitchSettings, switchingOverridden } from "./preset/policy";
import type { PresetEntry, RuntimeProblem } from "./preset/runtime";
import { Stage } from "./preset/stage";
import { displayId, PresetApi } from "./presets/api";
import { AutoSwitchControls, type ResetAvailability } from "./ui/autoswitch";
import { PresetBrowser } from "./ui/browser";
import { CustomizerPanel } from "./ui/customizer";
import { bundledShaderSet, ParamSession, usesOnlyBundledShaders } from "./ui/customizerModel";
import { type DialogHandle, modalOpen, openDialog } from "./ui/dialog";
import { Activity, controlsVisible, helpPanel, Hud } from "./ui/hud";
import { type Action, actionForKey, attachSwipe, attachWake, isStageTarget, isTypingTarget } from "./ui/input";
import { choosePlayer, playerFromDisplay, playerHint, storePlayerHint } from "./ui/player";
import { PlayerChooser } from "./ui/players";
import { eligibleEntries, initialSafeMode, safeEligible, storedSafeMode, storeSafeMode } from "./ui/safety";
import { feedStatus, type StatusMessage, StatusBoard, StatusView } from "./ui/status";
import { BeatHistory, clampOffset, TapPanel } from "./ui/tapsync";
import { icon } from "./ui/icons";
import { appFallbackCard, feedAccepted, markOnboardingSeen, OnboardingCard, onboardingSeen, PresetFlash } from "./ui/onboarding";
import { askForToken, forgetToken, rememberedToken } from "./ui/token";
import { viewerContext, withIngress } from "./viewer";
import { injectedPolicy, PresetMemory, resetDisplay, SERVER_DISPLAY_SETTINGS, type ServerDefaults, ServerPolicy, startPreset, withServerSwitch } from "./settings";

interface AudioBlock {
  readonly timestampUs: number;
  readonly samples: Float32Array;
  readonly right?: Float32Array;
  readonly sampleRate: number | null;
}

interface BeatHit {
  readonly timestampUs: number;
  readonly downbeat: boolean;
}

function safeLocalStorage(): Storage | null {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

const errorMessage = (error: unknown): string => (error instanceof Error ? error.message : String(error));

async function main(): Promise<void> {
  const canvas = document.querySelector<HTMLCanvasElement>("#stage");
  const status = document.querySelector<HTMLElement>("#status");
  const hud = document.querySelector<HTMLElement>("#hud");
  const overlay = document.querySelector<HTMLElement>("#overlay");
  const controls = document.querySelector<HTMLElement>("#controls");
  const fallbackPage = document.querySelector<HTMLElement>("#fallback");
  const ambient = document.querySelector<HTMLElement>("#ambient");
  if (!canvas || !status || !hud || !overlay || !controls || !fallbackPage || !ambient) return;

  const located = viewerContext(location);
  const storage = safeLocalStorage();
  const urlFlags = parseFlagParam(located.flagParam);
  const displayFlags = storedDisplayFlags(storage);
  const injected = injectedPolicy(document);
  const serverFlags = injectedServerFlags(storage, injected?.flags);
  const flags = resolveFlags(serverFlags, displayFlags, urlFlags);
  const context = withIngress(located, flags.enabled("ingress"));
  const onServerFlags = (received: unknown) => {
    if (adoptServerFlags(storage, flags, urlFlags, received, storedDisplayFlags(storage))) location.reload();
  };
  const serverPolicy = new ServerPolicy(storage, {
    lock: (locked) => lockSafe(locked),
    first: (defaults) => applyFirstDefaults(defaults),
    changed: () => {
      if (flags.enabled("server_defaults")) location.reload();
    },
  }, injected);
  let serverDefaults = flags.enabled("server_defaults") ? serverPolicy.defaults : null;
  const onServerDefaults = (received: unknown) => serverPolicy.receive(received);
  const t = createTranslator({ url: context.lang, storage, languages: navigator.languages ?? [navigator.language] });
  document.documentElement.lang = t.language;
  document.title = t.t("title");
  const embed = context.embed && flags.enabled("embed_mode");
  const kiosk = context.kiosk && !embed;
  const chrome = flags.enabled("hud") && !embed && !kiosk && context.hud !== false;
  for (const root of [document.documentElement, document.body]) {
    root.classList.toggle("embed", embed);
    root.classList.toggle("kiosk", kiosk);
  }

  const frameFeed = context.framed && flags.enabled("frame_feed") && flags.enabled("feed_physualizer");
  const appWatch = context.framed && flags.enabled("app_audio") ? appBridge(window) : null;
  const appMissing = context.framed && flags.enabled("app_audio") && !appWatch;
  const source = frameFeed ? "physualizer" : context.framed ? null : flags.enabled("feed_milkdrop") ? "milkdrop" : flags.enabled("feed_physualizer") ? "physualizer" : null;
  const reducedMotionQuery = window.matchMedia?.("(prefers-reduced-motion: reduce)") ?? null;
  const environment = {
    userAgent: navigator.userAgent,
    mode: context.mode,
    reducedMotion: reducedMotionQuery?.matches ?? false,
  };
  let onFrameFeedFailure = (): void => undefined;
  let framePolling = false;
  const onFrameStreamFailure = () => {
    if (appWatch && flags.enabled("frame_polling")) framePolling = true;
    else onFrameFeedFailure();
  };
  const feedTransport = () =>
    frameFeed
      ? {
          url: frameFeedUrl(document.baseURI),
          createSocket: (url: string) =>
            framePolling
              ? new PollSocket(framePollUrl(document.baseURI))
              : new FetchSocket(url, { openTimeoutMs: FRAME_OPEN_TIMEOUT_MS, onFailure: onFrameStreamFailure }),
        }
      : { url: physualizerFeedUrl(location, context.mode) };
  const reportFailure = (error: string, glContext: WebGL2RenderingContext | null) => {
    if (source !== "physualizer" || (context.mode === "route" && !rememberedToken(storage))) return;
    const reporter = new PhysualizerFeed({
      ...feedTransport(),
      token: context.mode === "route" ? rememberedToken(storage) : null,
      player: context.player,
      handlers: { onState: (state) => state === "waiting" && reporter.stop() },
    });
    reporter.report(capabilityReport(glContext, environment, error));
    reporter.start();
  };

  const board = new StatusBoard();
  const statusView = new StatusView({ t, toast: status, ambient, reload: () => location.reload() });
  const showStatus = (nowMs = performance.now()) =>
    statusView.render(embed ? board.fatal : kiosk ? board.kiosk(nowMs) : board.current(nowMs), embed || kiosk ? null : board.ambient(), chrome);
  const fatal = (message: StatusMessage, report: string, glContext: WebGL2RenderingContext | null) => {
    board.set("app", message);
    showStatus();
    reportFailure(report, glContext);
  };

  if (flags.enabled("text_labels")) void loadBundledFont();
  const gl = createContext(canvas, { opaque: !embed });
  if (!gl) {
    canvas.hidden = true;
    const [heading, hint] = [fallbackPage.querySelector("h1"), fallbackPage.querySelector("p")];
    if (heading) heading.textContent = t.t("status.no_webgl2");
    if (hint) hint.textContent = t.t("status.no_webgl2_hint");
    if (!embed) {
      const reload = document.createElement("button");
      reload.type = "button";
      reload.className = "fallback-reload";
      reload.textContent = t.t("status.action_reload");
      reload.addEventListener("click", () => location.reload());
      fallbackPage.append(reload);
    }
    fallbackPage.hidden = false;
    reportFailure("WebGL2 is not available", null);
    return;
  }

  let refreshBrowser = (): void => undefined;
  const library = new PresetLibrary(BUNDLED.entries, () => refreshBrowser());
  const fallback = library.find(DEFAULT_PRESET_ID) ?? BUNDLED.entries[0];
  if (!fallback) {
    fatal({ id: "no_presets" }, `bundled presets failed: ${BUNDLED.problems.join(" | ")}`, gl);
    return;
  }
  const onProblem = (entry: PresetEntry, problems: readonly RuntimeProblem[]) => {
    console.warn(`Preset ${entry.id} problem`, problems);
    const quarantined = problems.some((p) => p.where === "quarantine");
    const detail = problems
      .filter((p) => p.where !== "quarantine")
      .slice(0, 3)
      .map((p) => `${p.where}: ${p.message}`)
      .join("\n");
    board.notice(
      { id: quarantined ? "preset_quarantined" : "preset_failed", args: [entry.preset.meta.name], ...(detail ? { detail } : {}) },
      performance.now(),
    );
  };
  const legacyAudio = flags.enabled("legacy_milkdrop") ? new LegacyAudio() : null;
  const bundledShaders = bundledShaderSet(BUNDLED.entries);
  const lowPower = flags.enabled("low_power");
  const stage = new Stage(gl, {
    fallback,
    lowPower,
    importedShaders: flags.enabled("imported_shaders"),
    flashRiskReadout: flags.enabled("debug_hud"),
    trustShaders: (entry) => usesOnlyBundledShaders(entry, bundledShaders),
    capabilities: ENGINE_CAPABILITIES.filter(
      (c) =>
        (c !== "particles" || flags.enabled("particles")) &&
        (c !== "text" || flags.enabled("text_labels")) &&
        (c !== "spectrogram" || flags.enabled("spectrogram")) &&
        (c !== "milkdrop" || legacyAudio !== null),
    ),
    ...(legacyAudio ? { legacy: legacyFactory(legacyAudio) } : {}),
    onProblem,
  });

  const artwork = new ArtworkLoader((image) => stage.setArtwork(image));

  const safeAvailable = flags.enabled("safe_mode");
  let safeLocked = serverPolicy.locked;
  let storedSafe = storedSafeMode(storage);
  let safeExplicit = context.safe !== null || storedSafe !== null;
  let safe = initialSafeMode({ available: safeAvailable, url: context.safe, stored: storedSafe, reducedMotion: environment.reducedMotion, server: safeLocked ? "always" : (serverDefaults?.safeMode ?? "device") });
  stage.setFlashLimit(safe);

  const policy = new SwitchPolicy(sanitizeSwitch(withServerSwitch(context.switching, serverDefaults)));
  const display = displayId(storage);
  let store: PresetApi | null = null;
  let displayLoaded = false;
  let storeOnline = false;
  let syncOffsetMs = 0;
  let pinnedPlayer: string | null = null;
  const saveDisplay = (changes: Parameters<PresetApi["setDisplay"]>[1]) => {
    if (!store) return Promise.reject(new Error(t.t("status.store_unavailable")));
    return store.setDisplay(display, changes).catch((error: unknown) => {
      board.notice({ id: "storage_failed", args: [errorMessage(error)] }, performance.now());
      throw error;
    });
  };
  const memory = new PresetMemory((id) => {
    saveDisplay({ last_preset_id: id }).catch((error: unknown) => console.warn("Could not remember the preset", error));
  });
  const eligible = () => eligibleEntries(library.entries, safe).filter((e) => legacyAudio !== null || !e.preset.milkdrop);
  const ids = () => eligible().map((e) => e.id);
  const allowed = (entry: PresetEntry | undefined): boolean => !!entry && (!safe || safeEligible(entry));
  const sessionParams = new ParamSession();
  const select = (id: string | null, crossfade = true, persist = true) => {
    const entry = library.find(id);
    if (!entry || !allowed(entry) || !stage.activate(entry, sessionParams.get(entry.id), crossfade)) return;
    policy.switched();
    if (persist && displayLoaded) memory.remember(entry.id);
    refreshBrowser();
  };
  const leaveRemoved = (rotation: readonly string[]) => {
    const active = stage.activeEntry;
    if (!active || active.bundled || library.find(active.id)) return;
    const next = policy.successor(rotation, active.id, library.favourites);
    const target = next && allowed(library.find(next)) ? next : allowed(fallback) ? fallback.id : (ids()[0] ?? fallback.id);
    select(target);
  };
  const startId = startPreset(context.preset, serverDefaults, (id) => allowed(library.find(id)), allowed(fallback) ? fallback.id : (ids()[0] ?? fallback.id));
  select(startId, false);
  if (!stage.activeEntry) {
    fatal({ id: "default_failed" }, "default preset failed to start", gl);
    return;
  }
  const setSafe = (value: boolean, persist: boolean) => {
    if (!safeAvailable || safeLocked) return;
    if (persist) {
      safeExplicit = true;
      storeSafeMode(storage, value);
    }
    applySafe(value);
  };
  const applySafe = (value: boolean, persist = true) => {
    if (value === safe) return;
    safe = value;
    stage.setFlashLimit(safe);
    refreshBrowser();
    if (safe && !allowed(stage.activeEntry ?? undefined)) {
      const next = allowed(fallback) ? fallback.id : (ids()[0] ?? null);
      if (next) select(next, true, persist);
      else board.notice({ id: "no_preset_in_safe_mode" }, performance.now());
    }
  };
  reducedMotionQuery?.addEventListener?.("change", (event) => {
    if (!safeExplicit && serverDefaults?.safeMode !== "off") setSafe(event.matches, false);
  });
  const revealStage = () => {
    canvas.style.visibility = "";
  };
  const lockSafe = (locked: boolean) => {
    safeLocked = locked;
    if (locked) applySafe(true);
    flushControls();
  };
  const applyFirstDefaults = (next: ServerDefaults | null) => {
    if (!flags.enabled("server_defaults") || !next) return;
    serverDefaults = next;
    applySafe(initialSafeMode({ available: safeAvailable, url: context.safe, stored: storedSafe, reducedMotion: environment.reducedMotion, server: next.safeMode }));
    if (!switchingOverridden(context.switching)) policy.settings = sanitizeSwitch(withServerSwitch(context.switching, next));
    if (!context.preset && next.preset && allowed(library.find(next.preset))) select(next.preset, false);
  };
  if (resolveFlags(serverFlags).enabled("server_defaults") && serverPolicy.hold(revealStage)) canvas.style.visibility = "hidden";

  if (context.framed) {
    if (!frameFeed && appMissing) document.body.append(appFallbackCard(t));
    else if (!frameFeed && !appWatch) board.set("app", { id: "framed" });
  } else if (!source) board.set("app", { id: "no_feed" });
  else if (source === "milkdrop" && context.mode === "page") board.set("app", { id: "dev_feed_page" });

  let frameFeedFailed = false;
  onFrameFeedFailure = () => {
    if (frameFeedFailed || board.fatal) return;
    frameFeedFailed = true;
    if (appMissing) document.body.append(appFallbackCard(t));
    else board.set("app", { id: "frame_feed_failed" });
  };

  let palette: PaletteColours = DEFAULT_PALETTE;
  let trackKey: string | null = null;
  let trackChanged = false;
  let trackDuration = 0;
  let trackText: TrackText = { title: "", artist: "", album: "" };
  let trackStartedMs = performance.now();
  const loop = new FixedStepLoop();
  const resolution = new AdaptiveResolution();
  const cap = lowPower ? new FrameCap() : null;
  const quiet = new QuietTimer();
  const waveforms = new FrameScheduler<AudioBlock>();
  const beats = new FrameScheduler<BeatHit>({ maxLateUs: 200_000 });
  const beatTimes = new BeatHistory();
  const rate = new SampleRateEstimator();
  const resampler = new AnalysisResampler();
  const freshness = new Freshness();
  const beat = new BeatPulse();
  const beatSource = new BeatSourceSelector(flags.enabled("beat_estimation"));
  const worker = spawnAnalysis(() => new AnalysisWorker());
  let features: AudioFeatures = SILENT_FEATURES;
  let waveform: Float32Array = new Float32Array(WAVEFORM_POINTS * 2);
  let spectrum: Float32Array = new Float32Array(SPECTRUM_BINS);
  let tempoBpm: number | null = null;
  let beatConfidence = 0;
  let serverShare = 0;
  let configuredRate = 0;
  let feedState: FeedState | PhysualizerFeedState = "connecting";
  let streamedBefore = false;
  let serverStatus: string | null = null;
  let player: { readonly id: string; readonly name: string } | null = null;
  let physualizer: PhysualizerFeed | null = null;
  let syncPlayers = (): void => undefined;
  let flushControls = (): void => undefined;
  let playersOffered = false;
  let playerMissing = false;
  let generation = 0;
  worker.onmessage = (event: MessageEvent<AnalysisResult>) => {
    const result = event.data;
    if (result.generation !== generation) return;
    features = result.features;
    waveform = result.waveform;
    spectrum = result.spectrum;
    tempoBpm = result.tempoBpm;
    beatConfidence = result.beatConfidence;
    serverShare = result.serverShare;
    if (beatSource.accepts("estimated")) {
      for (const hit of result.beats) {
        beat.hit(hit.downbeat);
        beatTimes.add(hit.timestampUs);
      }
    }
  };
  const send = (request: AnalysisRequest, transfer: Transferable[] = []) =>
    worker.postMessage(request.type === "block" ? { ...request, generation } : request, transfer);

  const clearFeatures = () => {
    features = SILENT_FEATURES;
    waveform = new Float32Array(WAVEFORM_POINTS * 2);
    spectrum = new Float32Array(SPECTRUM_BINS);
    tempoBpm = null;
    serverShare = 0;
  };
  const receiveWaveform = (frame: WaveformFrame) => {
    for (const block of resampler.push(waveformChannels(frame), frame.sampleRate, frame.endUs)) waveforms.push(block);
  };
  const receiveBeat = (hit: BeatHit) => {
    beatSource.noteServerBeat();
    beats.push(hit);
  };
  const resetStream = () => {
    waveforms.clear();
    resampler.reset();
    freshness.clear();
    beats.clear();
    beatTimes.clear();
    rate.reset();
    beat.reset();
    beatSource.reset();
    clearFeatures();
    legacyAudio?.clear();
    generation += 1;
    send({ type: "reset" });
  };

  let feed: { readonly clock: ServerClock; readonly stats?: { gaps: number; stale: number }; stop(): void } | null = null;
  let token: string | null = null;
  let requested = choosePlayer(context.player, playerHint(storage));
  const onState = (state: FeedState | PhysualizerFeedState, detail?: string, stalled = false) => {
    feedState = state;
    if (state === "streaming") streamedBefore = true;
    if (frameFeedFailed && (state === "waiting" || state === "streaming")) {
      frameFeedFailed = false;
      board.set("app", null);
    }
    board.set("feed", feedStatus(state, detail, streamedBefore));
    if (feedAccepted(state)) revealOnboarding();
    if (clearsStream(state, stalled)) resetStream();
    if (state === "auth_failed") {
      forgetToken(storage);
      token = null;
      feed = null;
      void startFeed(t.t("token.refused"));
    }
  };
  const followApp = () => appFollowing(appWatch !== null, requested.player);
  const follow =
    appWatch && flags.enabled("app_player")
      ? new AppFollow({
          following: followApp,
          onChange: () => {
            showPlaying();
            flushControls();
          },
        })
      : null;
  const followHidden = () => follow?.view === "hidden";
  const shownStatus = () => (followHidden() ? null : serverStatus);
  const appIdleDetail = () => {
    const status = shownStatus();
    return (status ? STATUS_DETAIL[status] : undefined) ?? "Waiting for playback";
  };
  const appAudio = appWatch
    ? new AppAudio(
        appWatch,
        {
          onWaveform: (frame) => {
            if (feedState !== "streaming") onState("streaming");
            receiveWaveform(frame);
          },
          onFeature: (frame) => send({ type: "feature", frame }),
          onBeat: receiveBeat,
          onColors: (colors) => {
            palette = paletteFromServer(colors);
            physualizer?.refresh();
          },
          onStopped: () => {
            onState("waiting", appIdleDetail());
            showPlaying();
          },
          ...(follow
            ? {
                onWatchedPlayer: (id: string | null) => {
                  follow.announce(id);
                  showPlaying();
                  flushControls();
                },
              }
            : {}),
        },
        { types: [...APP_VISUALIZER_TYPES, ...serverFeatureTypes(flags)] },
      )
    : null;
  let serverTrack: Track | null = null;
  let serverArtwork: ArtworkFrame | null = null;
  let playingCount: number | null = null;
  let controlConnected = false;
  let playingShown: boolean | null = null;
  const trackShown = () => {
    const view = follow?.view ?? "rule";
    if (view !== "rule") return view === "shown";
    return appTrackShown({
      following: followApp(),
      connected: controlConnected,
      playing: playingCount,
      lastFrameUs: appAudio?.lastFrameUs ?? null,
      nowUs: performance.now() * 1000,
    });
  };
  const showTrack = () => {
    const track = trackShown() ? serverTrack : null;
    const key = track ? (track.queueItemId ?? `${track.title}|${track.artist}`) : null;
    if (key !== trackKey) {
      trackChanged = trackKey !== null && key !== null;
      trackKey = key;
      trackStartedMs = performance.now();
    }
    trackDuration = track?.duration ?? 0;
    trackText = { title: track?.title ?? "", artist: track?.artist ?? "", album: track?.album ?? "" };
  };
  const showArtwork = () => {
    if (serverArtwork && trackShown()) void artwork.receive(serverArtwork);
    else artwork.clear();
  };
  const showPlaying = () => {
    playingShown = trackShown();
    showTrack();
    showArtwork();
    if (appAudio && feedState === "waiting") board.set("feed", feedStatus("waiting", appIdleDetail(), streamedBefore));
  };
  const stopApp = () => {
    follow?.restartWatch();
    appAudio?.stop();
    showPlaying();
  };
  let watchTarget: string | null = null;
  const appTarget = () => appWatchTarget(requested.player, playerMissing);
  const watchApp = (next: string | null) => {
    if (!appAudio) return;
    watchTarget = next;
    resetStream();
    follow?.restartWatch();
    if (document.visibilityState === "hidden") appAudio.stop();
    else appAudio.watch(next);
    showPlaying();
  };
  const playerGone = () => {
    const client = physualizer;
    if (!client || feed !== client || followApp()) return;
    if (!flags.enabled("player_picker") || !client.supportsPlayers || requested.player === context.player) return;
    playerMissing = true;
    void client.followForNow().catch(() => undefined);
    watchApp(appTarget());
    board.notice({ id: "player_gone" }, performance.now(), 6_000);
    void panel?.players?.refresh();
  };
  const rewatch = () => {
    if (appAudio && (!appAudio.watching || watchTarget !== appTarget())) watchApp(appTarget());
  };
  const playerPick = new PlayerPick({
    chosen: () => physualizer?.chosenPlayer ?? null,
    select: (next) => {
      const client = physualizer;
      if (!client || feed !== client) return Promise.reject(new Error(t.t("status.stopped")));
      return client.selectPlayer(next);
    },
    apply: (next) => {
      if (context.player) requested = next ? { player: next, source: "url" } : { player: null, source: "auto" };
      else {
        requested = choosePlayer(null, next);
        storePlayerHint(storage, next);
      }
    },
    remember: async (next) => {
      if (context.player || !store || !displayLoaded) return true;
      const remembered = await saveDisplay({ player_id: next }).then(
        () => true,
        () => false,
      );
      if (remembered) pinnedPlayer = next;
      return remembered;
    },
    found: () => {
      playerMissing = false;
    },
    rewatch: () => {
      rewatch();
      flushControls();
    },
    onGone: () => playerGone(),
  });
  const restartFeed = () => {
    const previous = feed;
    feed = null;
    previous?.stop();
    follow?.attach(null);
    playerPick.reset();
    player = null;
    resetStream();
    watchApp(appTarget());
    void startFeed();
  };
  const switchPlayer = (next: string | null) => {
    requested = choosePlayer(context.player, next);
    playerMissing = false;
    storePlayerHint(storage, context.player ? null : next);
    restartFeed();
  };
  const connectStore = async (api: PresetApi) => {
    try {
      const rotation = ids();
      await library.sync(api);
      leaveRemoved(rotation);
      const settings = await api.getDisplay(display);
      if (store !== api) return;
      displayLoaded = true;
      storeOnline = true;
      syncOffsetMs = clampOffset(settings.sync_offset_ms);
      if (!switchingOverridden(context.switching)) policy.settings = switchFromDisplay(settings, policy.settings);
      refreshBrowser();
      if (context.preset && context.preset !== stage.activeEntry?.id && allowed(library.find(context.preset))) {
        select(context.preset);
      } else if (!context.preset && settings.last_preset_id && settings.last_preset_id !== stage.activeEntry?.id) {
        select(settings.last_preset_id);
      }
      const fromDisplay = playerFromDisplay(context.player, settings.player_id);
      pinnedPlayer = fromDisplay.pinned;
      if (fromDisplay.adopt) {
        storePlayerHint(storage, settings.player_id);
        if (settings.player_id !== requested.player) switchPlayer(settings.player_id);
      }
    } catch (error) {
      if ((error as { code?: unknown })?.code !== "unsupported") {
        console.warn("Preset store unavailable", error);
        board.notice({ id: "store_unavailable" }, performance.now());
      }
    }
    for (const [id, problem] of library.problems) console.warn(`Stored preset ${id} cannot run: ${problem}`);
    const [firstProblem] = library.problems.values();
    if (firstProblem) board.notice({ id: "preset_rejected", detail: firstProblem }, performance.now());
  };
  const onboarding = chrome && flags.enabled("onboarding") && !onboardingSeen(storage) ? new OnboardingCard(t, () => markOnboardingSeen(storage)) : null;
  const revealOnboarding = () => {
    if (onboarding && !onboarding.dismissed && !onboarding.element.isConnected) document.body.append(onboarding.element);
  };
  let askingToken = false;
  const startFeed = async (error?: string) => {
    const needsToken = source === "milkdrop" || context.mode === "route";
    if (needsToken && !token) {
      if (askingToken) return;
      askingToken = true;
      token = (!error && rememberedToken(storage)) || (await askForToken(overlay, storage, t, error, true));
      askingToken = false;
      if (!token) {
        if (!error) board.set("feed", { id: "token_required" });
        showStatus();
        return;
      }
    }
    if (feed) return;
    if (source === "physualizer") {
      let synced = false;
      serverStatus = null;
      serverArtwork = null;
      playingCount = null;
      controlConnected = false;
      artwork.clear();
      const events = controlEvents({
        follow,
        pick: playerPick,
        onAttached: (id, name, moved) => {
          player = { id, name };
          if (id === requested.player && playerMissing) {
            playerMissing = false;
            rewatch();
          }
          if (moved) {
            serverTrack = null;
            serverArtwork = null;
            serverStatus = null;
          }
          if (!follow) return;
          showPlaying();
          flushControls();
        },
        onDetached: () => {
          player = null;
          showPlaying();
          flushControls();
        },
      });
      const client: PhysualizerFeed = new PhysualizerFeed({
        ...feedTransport(),
        token: needsToken ? token : null,
        player: requested.player,
        audio: !appAudio,
        features: serverFeatureTypes(flags),
        handlers: {
          onWaveform: receiveWaveform,
          onFeature: (frame) => send({ type: "feature", frame }),
          onBeat: receiveBeat,
          onTrack: (track) => {
            if (feed !== client) return;
            serverTrack = track;
            showTrack();
          },
          onPalette: (colors) => {
            if (!appAudio) palette = paletteFromServer(colors);
          },
          onArtwork: (frame) => {
            if (feed !== client) return;
            serverArtwork = frame;
            showArtwork();
          },
          onPlaying: (count) => {
            if (feed !== client) return;
            playingCount = count;
            showPlaying();
          },
          onConnection: (connected) => {
            if (feed !== client) return;
            controlConnected = connected;
            events.onConnection(connected);
            if (!connected) playingCount = null;
            showPlaying();
            flushControls();
          },
          onStatus: (state) => {
            if (feed !== client) return;
            serverStatus = state;
            if (appAudio && feedState !== "streaming") onState("waiting", appIdleDetail());
          },
          onPlayer: (id, name) => {
            if (feed === client) events.onPlayer(id, name);
          },
          onPlayerGone: (gone, chosen) => {
            if (feed === client) events.onPlayerGone(gone, chosen);
          },
          ...(appAudio ? {} : { onStreamReset: resetStream }),
          onState: (state, detail) => {
            if (feed !== client) return;
            if (!appAudio || state === "incompatible") onState(state, detail, client.stalled);
            else if (feedAccepted(state)) revealOnboarding();
            syncPlayers();
            if (state === "connecting" || state === "stopped") {
              synced = false;
              if (storeOnline) {
                storeOnline = false;
                refreshBrowser();
              }
            }
            else if (store && !synced && (state === "streaming" || state === "waiting")) {
              synced = true;
              void connectStore(store);
            }
          },
          onPresetsChanged: (change, id) => {
            if (!store) return;
            if (change === "deleted") {
              const rotation = ids();
              sessionParams.forget(id);
              library.remove(id);
              leaveRemoved(rotation);
            } else void library.refresh(store, id).catch((error: unknown) => console.warn(`Could not load preset ${id}`, error));
          },
          onFavouritesChanged: (favourites) => library.setFavourites(favourites),
          onFlags: onServerFlags,
          onDefaults: onServerDefaults,
        },
      });
      store = flags.enabled("preset_store") ? new PresetApi(client) : null;
      client.report(capabilityReport(gl, environment));
      follow?.attach(client);
      feed = client;
      physualizer = client;
      client.start();
      return;
    }
    const client: FeedClient = new FeedClient({
      url: context.milkdropUrl,
      token,
      handlers: {
        onWaveform: (frame) => waveforms.push({ ...frame, sampleRate: null }),
        onBeat: (frame) => {
          beatSource.noteServerBeat();
          beats.push(frame);
        },
        onStreamReset: resetStream,
        onState: (state, detail) => {
          if (feed === client) onState(state, detail);
        },
      },
    });
    feed = client;
    client.start();
  };
  statusView.onAction = (action, message) => {
    if (action === "token") void startFeed(message.id === "auth_failed" ? t.t("token.refused") : undefined);
    else if (message.id === "store_unavailable") {
      board.dismiss(message.id);
      showStatus();
      if (store) void connectStore(store);
    } else restartFeed();
  };
  if (appAudio) {
    onState("connecting");
    watchApp(appTarget());
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "hidden") stopApp();
      else if (!appAudio.watching) watchApp(appTarget());
    });
  }
  if (source === "physualizer" || (source === "milkdrop" && context.mode === "route")) void startFeed();
  else revealOnboarding();

  const activity = new Activity();
  const presetFlash = chrome ? new PresetFlash() : null;
  if (presetFlash) document.body.append(presetFlash.element);
  type PanelKind = "help" | "sync" | "import" | "customize" | "browser" | "players";
  let panel: {
    readonly element: HTMLElement;
    readonly kind: PanelKind;
    readonly tap?: TapPanel;
    readonly browser?: PresetBrowser;
    readonly customizer?: CustomizerPanel;
    readonly players?: PlayerChooser;
    readonly dialog: DialogHandle;
  } | null = null;
  const desktopQuery = window.matchMedia?.("(pointer: fine) and (min-width: 1024px)") ?? null;
  let paused = false;
  const available = (action: Action): boolean => {
    switch (action) {
      case "next":
      case "previous":
      case "pause":
      case "close":
        return true;
      case "fullscreen":
        return document.fullscreenEnabled !== false;
      case "safe":
        return safeAvailable || safeLocked;
      case "sync":
        return chrome && flags.enabled("tap_sync");
      case "customize":
        return chrome && flags.enabled("customizer");
      case "browser":
        return chrome && flags.enabled("preset_browser");
      case "studio":
        return chrome && flags.enabled("studio") && (desktopQuery?.matches ?? false);
      case "player":
        return chrome && !context.player && !playersOffered;
      case "hud":
      case "help":
      case "favourite":
        return chrome;
    }
  };
  const releasePanel = () => {
    const current = panel;
    if (!current) return;
    panel = null;
    if (current.customizer) sessionParams.keep(current.customizer.entryId, current.customizer.values, current.customizer.changed);
    current.players?.dispose();
    activity.wake(performance.now());
    current.dialog.close();
  };
  const closePanel = () => {
    panel?.tap?.cancel();
    releasePanel();
  };
  const showPanel = (
    element: HTMLElement,
    kind: PanelKind,
    extra: { tap?: TapPanel; customizer?: CustomizerPanel; browser?: PresetBrowser; players?: PlayerChooser } = {},
  ) => {
    onboarding?.dismiss();
    const scrim = kind === "help" || kind === "import" || kind === "players";
    panel = { element, kind, ...extra, dialog: openDialog(overlay, element, { onDismiss: closePanel, onClosed: () => flushControls(), scrim }) };
    flushControls();
  };
  const toggleFullscreen = () => {
    if (document.fullscreenElement) void document.exitFullscreen?.().catch(() => undefined);
    else void document.documentElement.requestFullscreen?.().catch(() => undefined);
  };
  const toggleFavourite = () => {
    const id = stage.activeEntry?.id;
    if (!store || !id) return;
    store
      .setFavourite(id, !library.favourites.has(id))
      .then((favourites) => {
        library.setFavourites(favourites);
        flushControls();
      })
      .catch((error: unknown) => board.notice({ id: "storage_failed", args: [errorMessage(error)] }, performance.now()));
  };
  const togglePlayer = () => {
    if (!store || !displayLoaded || context.player) return;
    if (!pinnedPlayer && follow && !follow.pinnable) return;
    const next = pinnedPlayer ? null : (player?.id ?? null);
    if (!pinnedPlayer && !next) return;
    const pin = () =>
      saveDisplay({ player_id: next }).then(() => {
        pinnedPlayer = next;
        storePlayerHint(storage, next);
        if (!next) switchPlayer(null);
        else {
          requested = choosePlayer(null, next);
          watchApp(appTarget());
        }
        flushControls();
      });
    (follow ? follow.manual(pin) : pin()).catch(() => undefined);
  };
  const pickPlayer = (next: string | null) => (follow ? follow.manual(() => playerPick.pick(next)) : playerPick.pick(next));
  const openPlayers = () => {
    if (panel?.kind === "players") return closePanel();
    if (!physualizer?.supportsPlayers) return;
    closePanel();
    const chooser: PlayerChooser = new PlayerChooser({
      t,
      locked: !!context.player,
      followApp: appAudio !== null,
      missing: () => playerMissing,
      current: () => requested.player,
      list: () => (physualizer ? physualizer.listPlayers() : Promise.reject(new Error(t.t("status.stopped")))),
      onChoose: pickPlayer,
      onClose: () => {
        if (panel?.players === chooser) closePanel();
      },
    });
    showPanel(chooser.element, "players", { players: chooser });
  };
  const openSync = () => {
    if (!store || !displayLoaded) return;
    const tap: TapPanel = new TapPanel({
      t,
      currentOffsetMs: () => syncOffsetMs,
      serverNowUs: () => (appAudio ? Math.round(performance.now() * 1000) : (feed?.clock.toServer(Math.round(performance.now() * 1000)) ?? null)),
      delayOnly: appAudio !== null,
      beats: () => beatTimes.values,
      onPreview: (ms) => {
        syncOffsetMs = ms;
      },
      onSave: async (ms) => {
        const saved = await saveDisplay({ sync_offset_ms: ms });
        syncOffsetMs = clampOffset(saved.sync_offset_ms);
        board.notice({ id: "sync_saved", args: [syncOffsetMs] }, performance.now(), 3_000);
      },
      onClose: () => {
        if (panel?.tap === tap) releasePanel();
      },
    });
    showPanel(tap.element, "sync", { tap });
  };
  const openCustomizer = () => {
    const entry = stage.activeEntry;
    if (!entry) return;
    const customizer: CustomizerPanel = new CustomizerPanel({
      t,
      entry,
      initial: sessionParams.get(entry.id) ?? {},
      canSave: () => store !== null && displayLoaded,
      onChange: (values) => {
        if (stage.activeEntry?.id === entry.id) stage.setParams(values);
      },
      onSave: async (preset) => {
        if (!store) throw new Error(t.t("status.store_unavailable"));
        const saved = await store.save(preset as unknown as Readonly<Record<string, unknown>>);
        await library.refresh(store, saved.id);
        board.notice({ id: "preset_saved", args: [saved.meta.name] }, performance.now(), 4_000);
        if (panel?.customizer !== customizer) return;
        closePanel();
        select(saved.id);
      },
      onClose: () => {
        if (panel?.customizer === customizer) closePanel();
      },
    });
    showPanel(customizer.element, "customize", { customizer });
  };
  const requireStore = () => {
    if (!store) throw new Error(t.t("status.store_unavailable"));
    return store;
  };
  const setSwitching = (settings: SwitchSettings) => {
    policy.settings = settings;
    policy.switched();
    if (displayLoaded && !switchingOverridden(context.switching)) void saveDisplay({ mode: settings.mode, timer_seconds: settings.intervalSec, favourites_only: settings.favouritesOnly }).catch(() => undefined);
  };
  const setLowPower = (on: boolean) => {
    if (!storeDisplayFlag(storage, "low_power", on)) return false;
    location.reload();
    return true;
  };
  const resetState = (): ResetAvailability => {
    if (!storage) return "storage";
    if (!flags.enabled("preset_store")) return "ready";
    if (!store || !displayLoaded || !storeOnline) return "offline";
    return physualizer?.supportsDisplayReset ? "ready" : "unsupported";
  };
  const resetToServer = async () => {
    const state = resetState();
    if (state !== "ready") throw new Error(t.t(state === "storage" ? "browser.reset_storage_blocked" : "browser.reset_offline"));
    const api = flags.enabled("preset_store") ? store : null;
    await resetDisplay({
      memory,
      server: api ? () => api.resetDisplay(display, SERVER_DISPLAY_SETTINGS) : null,
      storage,
      storageError: t.t("browser.reset_storage"),
      sources: (settings) => ({
        defaults: serverDefaults,
        locked: safeLocked,
        display: settings,
        url: context,
        safeAvailable,
        reducedMotion: reducedMotionQuery?.matches ?? false,
        random: policy.settings.random,
      }),
      apply: (next) => {
        storedSafe = null;
        safeExplicit = context.safe !== null;
        applySafe(next.safe, false);
        if (next.switching) {
          policy.settings = next.switching;
          policy.switched();
        }
        if (next.preset && next.preset !== stage.activeEntry?.id && allowed(library.find(next.preset))) select(next.preset, true, false);
      },
    });
    refreshBrowser();
    flushControls();
    if (resolveFlags(serverFlags, urlFlags).enabled("low_power") !== lowPower) location.reload();
  };
  const openBrowser = () => {
    const browser: PresetBrowser = new PresetBrowser({
      t,
      entries: eligible,
      favourites: () => library.favourites,
      activeId: () => stage.activeEntry?.id ?? null,
      onSelect: (id) => {
        select(id);
        flushControls();
      },
      onClose: () => {
        if (panel?.browser === browser) closePanel();
      },
      canManage: () => store !== null && displayLoaded,
      canDelete: (id) => library.editable(id),
      onImport: async (file) => {
        const api = requireStore();
        const saved = await api.import(file, (body) => {
          const result = entryFromBody("user:import", body);
          if (!result.ok) throw new Error(result.message);
        });
        await library.refresh(api, saved.id);
        const hidden = !allowed(library.find(saved.id));
        board.notice({ id: hidden ? "preset_imported_hidden" : "preset_imported", args: [saved.meta.name] }, performance.now(), hidden ? 8_000 : 4_000);
        if (!hidden) select(saved.id);
        return saved.id;
      },
      onExport: async (id) => {
        const file = await requireStore().export(id);
        const link = document.createElement("a");
        link.href = URL.createObjectURL(file.blob);
        link.download = file.filename;
        link.click();
        setTimeout(() => URL.revokeObjectURL(link.href), 10_000);
      },
      onDelete: async (id) => {
        const name = library.find(id)?.preset.meta.name ?? id;
        await requireStore().delete(id);
        const rotation = ids();
        sessionParams.forget(id);
        library.remove(id);
        leaveRemoved(rotation);
        board.notice({ id: "preset_deleted", args: [name] }, performance.now(), 4_000);
      },
      footer: new AutoSwitchControls({
        t,
        settings: () => policy.settings,
        onChange: setSwitching,
        lowPower,
        lowPowerLock: urlFlags.low_power !== undefined ? "url" : storage ? null : "storage",
        onLowPower: setLowPower,
        ...(flags.enabled("settings_reset") ? { reset: { state: resetState, run: resetToServer } } : {}),
      }),
    });
    showPanel(browser.element, "browser", { browser });
  };
  refreshBrowser = () => panel?.browser?.refresh();
  const studioHref = () => {
    const params = new URLSearchParams();
    const id = stage.activeEntry?.id;
    if (id) params.set("preset", id);
    if (context.lang) params.set("lang", context.lang);
    if (context.flagParam) params.set("flags", context.flagParam);
    if (context.player) params.set("player", context.player);
    return `studio.html?${params.toString()}`;
  };
  const openStudio = () => {
    const link = controlsHud?.studioLink();
    if (link) link.click();
    else window.open(studioHref(), "_blank", "noopener");
  };
  const run = (action: Action) => {
    if (!available(action)) return;
    const now = performance.now();
    switch (action) {
      case "next":
      case "previous":
        onboarding?.dismiss();
        select(step(ids(), stage.activeEntry?.id ?? null, action === "next" ? 1 : -1));
        break;
      case "pause":
        paused = !paused;
        break;
      case "fullscreen":
        toggleFullscreen();
        break;
      case "hud":
        activity.toggle(now);
        break;
      case "safe":
        setSafe(!safe, true);
        break;
      case "favourite":
        toggleFavourite();
        break;
      case "player":
        togglePlayer();
        break;
      case "sync":
        if (panel?.kind === "sync") closePanel();
        else {
          closePanel();
          openSync();
        }
        break;
      case "customize":
        if (panel?.kind === "customize") closePanel();
        else {
          closePanel();
          openCustomizer();
        }
        break;
      case "studio":
        openStudio();
        break;
      case "browser":
        if (panel?.kind === "browser") closePanel();
        else {
          closePanel();
          openBrowser();
        }
        break;
      case "help":
        if (panel?.kind === "help") closePanel();
        else {
          closePanel();
          showPanel(helpPanel(t, (action) => (action !== "safe" || !safeLocked) && available(action), closePanel), "help");
        }
        break;
      case "close":
        closePanel();
        break;
    }
    flushControls();
  };
  const controlsHud = chrome ? new Hud(t, available, run, () => flushControls(), { studio: studioHref }) : null;
  desktopQuery?.addEventListener("change", () => controlsHud?.refreshAvailable());
  if (controlsHud) controls.append(controlsHud.element);
  const playersButton = controlsHud && flags.enabled("player_picker") ? controlsHud.addButton("speakers", "hud.choose_player", openPlayers) : null;
  if (playersButton) {
    playersButton.hidden = true;
    playersButton.setAttribute("aria-haspopup", "dialog");
  }
  syncPlayers = () => {
    const offered = !!physualizer && feed === physualizer && physualizer.supportsPlayers;
    if (playersButton) playersButton.hidden = !offered;
    if (!offered && panel?.kind === "players") closePanel();
    if (playersOffered !== (offered && playersButton !== null)) {
      playersOffered = offered && playersButton !== null;
      controlsHud?.refreshAvailable();
      flushControls();
    }
  };
  syncPlayers();
  if (controlsHud && legacyAudio) {
    controlsHud.addButton("upload", "hud.import_milkdrop", () => {
      if (panel?.kind === "import") return closePanel();
      closePanel();
      if (!store) {
        board.notice({ id: "store_unavailable" }, performance.now());
        return;
      }
      const api = store;
      const element = importPanel({
        t,
        save: (preset) => api.save(preset),
        onSaved: (id) => {
          void library
            .refresh(api, id)
            .then(() => select(id))
            .catch((error: unknown) => console.warn(`Could not load preset ${id}`, error));
        },
        onClose: () => {
          if (panel?.element === element) closePanel();
        },
      });
      showPanel(element, "import");
    });
  }
  const browse = (action: "next" | "previous") => {
    const hidden = !controlsShown;
    run(action);
    if (hidden) presetFlash?.show(stage.activeEntry?.preset.meta.name ?? "");
  };
  const wake = () => {
    if (!chrome) return;
    const now = performance.now();
    const shown = activity.visible(now);
    activity.wake(now);
    if (!shown) flushControls();
  };
  attachWake(window, canvas, status, wake);
  window.addEventListener("keydown", (event) => {
    if (isTypingTarget(event.target) || overlay.querySelector(".token-form")) return;
    if (panel?.tap && (event.key === " " || event.key.toLowerCase() === "t")) {
      event.preventDefault();
      if (!event.repeat) panel.tap.tap();
      return;
    }
    if (event.key === "Escape" && onboarding?.shown && !modalOpen(overlay)) {
      event.preventDefault();
      onboarding.dismiss();
      return;
    }
    const action = actionForKey(event);
    const browsing = (action === "next" || action === "previous") && !controlsShown;
    if (action !== "hud" && !browsing) wake();
    if (!action || !available(action)) return;
    if (action !== "close" && modalOpen(overlay)) return;
    if (action === "pause" && event.target instanceof HTMLButtonElement) return;
    if ((action === "next" || action === "previous") && !isStageTarget(event.target, [document.body, document.documentElement, canvas])) return;
    event.preventDefault();
    if (action === "next" || action === "previous") browse(action);
    else run(action);
  });
  if (flags.enabled("hud") && !embed) attachSwipe(canvas, browse, wake);

  const resize = () => stage.resize(canvas.clientWidth, canvas.clientHeight, window.devicePixelRatio || 1);
  window.addEventListener("resize", resize);
  resize();

  let lost = false;
  const gpuTimer = flags.enabled("debug_hud") ? new GpuTimer(gl) : null;
  let cpuMs = 0;
  canvas.addEventListener("webglcontextlost", (event) => {
    event.preventDefault();
    lost = true;
    gpuTimer?.reset();
    board.set("gpu", { id: "context_lost" });
    stage.contextLost();
  });
  canvas.addEventListener("webglcontextrestored", () => {
    stage.contextRestored(gl);
    const restored = stage.activeEntry;
    const restoredParams = restored ? sessionParams.current(restored.id, panel?.customizer) : undefined;
    if (restoredParams) stage.setParams(restoredParams);
    stage.setScale(resolution.scale);
    resize();
    lost = false;
    board.set("gpu", null);
    board.notice({ id: "context_restored" }, performance.now(), 4_000);
  });

  let resumed = true;
  let hiddenSkipped = false;
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") resumed = true;
    else if (lowPower) hiddenSkipped = true;
  });

  let lastMs = performance.now();
  let elapsedSec = 0;
  let frameCount = 0;
  let fps = 0;
  let lastDownbeat = 0;
  let controlsShown = false;
  const streamState = (): StreamState => {
    if (feedState !== "streaming") return idleStreamState(shownStatus());
    return features.levels.rms.slow < 0.01 ? "silence" : "playing";
  };
  const updateControls = (nowMs: number) => {
    if (panel?.customizer && panel.customizer.entryId !== stage.activeEntry?.id) closePanel();
    const visible = controlsVisible({
      chrome,
      active: activity.visible(nowMs),
      hiddenByUser: activity.mode === "hidden",
      dialog: modalOpen(overlay),
      engaged: controlsHud?.engaged ?? false,
    });
    if (visible !== controlsShown) {
      controlsShown = visible;
      controlsHud?.setShown(visible);
      document.body.classList.toggle("controls-visible", visible);
      document.body.classList.toggle("idle", !visible && chrome);
    }
    if (!visible || !controlsHud) return;
    const entry = stage.activeEntry;
    controlsHud.update({
      preset: entry?.preset.meta.name ?? "",
      favourite: store && entry ? library.favourites.has(entry.id) : null,
      safe: safeAvailable || safeLocked ? safe : null,
      safeLocked,
      paused,
      player: followHidden() ? null : (player?.name ?? null),
      pinned: context.player ? null : playersOffered ? requested.player !== null : store && displayLoaded ? pinnedPlayer !== null : null,
      chooser: playersOffered,
      playerMissing,
      offsetMs: store && displayLoaded ? syncOffsetMs : null,
      fullscreen: !!document.fullscreenElement,
      customized: !!entry && sessionParams.has(entry.id),
    });
  };
  flushControls = () => updateControls(performance.now());
  document.addEventListener("fullscreenchange", flushControls);
  const isQuiet = () =>
    streamState() !== "playing" && features.levels.rms.fast < 0.01 && beat.pulse < 0.01 && beat.downbeat < 0.01 && !stage.transitioning;
  const frame = (nowMs: number) => {
    requestAnimationFrame(frame);
    if (appAudio && trackShown() !== playingShown) showPlaying();
    updateControls(nowMs);
    const hidden = lowPower && document.visibilityState === "hidden";
    const tick =
      cap?.tick(
        nowMs,
        frameRate({
          lowPower,
          paused,
          hidden,
          quiet: quiet.observe(isQuiet(), nowMs),
          engaged: controlsShown || panel !== null,
        }),
      ) ?? null;
    const intervalMs = tick ? tick.intervalMs : nowMs - lastMs;
    lastMs = nowMs;
    showStatus(nowMs);
    if (hidden) {
      hiddenSkipped = true;
      return;
    }
    if (resumed) {
      resumed = false;
      loop.reset();
      resolution.reset();
      cap?.reset();
      quiet.reset();
      if (hiddenSkipped) {
        hiddenSkipped = false;
        resetStream();
      }
      return;
    }
    const { wallSec, stepSec: dt } = frameTimes(intervalMs, tick !== null);
    if (!tick || tick.draw) fps += (1000 / Math.max(1, intervalMs) - fps) * 0.05;
    const serverNow = appAudio ? Math.round(nowMs * 1000) : (feed?.clock.toServer(Math.round(nowMs * 1000)) ?? null);
    if (serverNow !== null) {
      const playhead = serverNow - (appAudio ? Math.max(0, syncOffsetMs) : syncOffsetMs) * 1000;
      if (freshness.expired(playhead)) {
        clearFeatures();
        legacyAudio?.clear();
        generation += 1;
        send({ type: "reset" });
      }
      for (const block of waveforms.drainDue(playhead)) {
        freshness.note(block.timestampUs);
        const sampleRate = block.sampleRate ?? rate.observe(block.timestampUs);
        if (sampleRate !== configuredRate) {
          configuredRate = sampleRate;
          send({ type: "configure", sampleRate });
        }
        legacyAudio?.push(block.samples, block.right, sampleRate);
        const transfer: Transferable[] = [block.samples.buffer];
        if (block.right) transfer.push(block.right.buffer);
        send(
          block.right
            ? { type: "block", timestampUs: block.timestampUs, samples: block.samples, right: block.right }
            : { type: "block", timestampUs: block.timestampUs, samples: block.samples },
          transfer,
        );
      }
      for (const hit of beats.drainDue(playhead)) {
        if (!beatSource.accepts("ma")) continue;
        beat.hit(hit.downbeat);
        beatTimes.add(hit.timestampUs);
      }
    }
    if (paused || (tick && !tick.draw)) return;
    elapsedSec += wallSec;
    beat.advance(wallSec);
    loop.advance(dt);
    const downbeatHit = beat.downbeat > 0.95 && lastDownbeat <= 0.95;
    lastDownbeat = beat.downbeat;
    if (policy.update(wallSec, { downbeat: downbeatHit, trackChanged }) && !stage.transitioning) {
      const next = policy.pick(ids(), stage.activeEntry?.id ?? null, library.favourites);
      if (next === stage.activeEntry?.id) policy.switched();
      else select(next);
    }
    trackChanged = false;
    const scale = tick ? (tick.loadMs === null ? resolution.scale : resolution.observe(tick.loadMs)) : resolution.observe(intervalMs);
    if (!lost) stage.setScale(scale);
    const stats = stage.stats;
    const [width, height] = stats?.internal ?? [16, 9];
    if (flags.enabled("debug_hud")) {
      const { levels, bands } = features;
      hud.hidden = false;
      hud.textContent = [
        `feed ${source ?? "none"} ${feedState}  rate ${configuredRate || "?"}  buffered ${waveforms.size}${feed?.stats ? `  gaps ${feed.stats.gaps}  stale ${feed.stats.stale}` : ""}`,
        `clock offset ${feed?.clock.offsetUs !== null && feed?.clock.offsetUs !== undefined ? (feed.clock.offsetUs / 1000).toFixed(1) + " ms" : "?"}  sync ${syncOffsetMs} ms  player ${player?.id ?? "?"} (${requested.source})`,
        `preset ${stage.activeEntry?.preset.meta.name ?? "?"}${stage.transitioning ? " (fading in)" : ""}  switch ${policy.settings.mode}  library ${library.entries.length}${library.problems.size ? ` (${library.problems.size} broken)` : ""}  safe ${safe ? "on" : "off"}${stage.flashDimmed ? " dimmed" : ""}${stage.flashRisk === null ? "" : `  flash risk ${stage.flashRisk.toFixed(2)}${stage.flashRisk > 0.5 ? " limiting" : ""}`}`,
        `cpu ${cpuMs.toFixed(2)} ms  gpu ${gpuTimer?.ms === null || gpuTimer?.ms === undefined ? (gpuTimer?.supported ? "…" : "n/a") : `${gpuTimer.ms.toFixed(2)} ms`}`,
        `fps ${fps.toFixed(0)}  scale ${scale.toFixed(2)}  internal ${width}x${height}  ${stats?.floatTargets ? "f16" : "rgba8"}  shapes ${stats?.shapes ?? 0}${stage.shapesDropped ? ` (+${stage.shapesDropped} dropped)` : ""}`,
        `rms ${levels.rms.fast.toFixed(2)}  bass ${levels.bass.fast.toFixed(2)}  mid ${levels.mid.fast.toFixed(2)}  treb ${levels.treb.fast.toFixed(2)}`,
        `flux ${levels.flux.fast.toFixed(2)}  centroid ${levels.centroid.fast.toFixed(2)}  balance ${levels.balance.fast.toFixed(2)}  spectrum ${serverShare === 0 ? "wave" : serverShare === 1 ? "server" : `server ${serverShare.toFixed(2)}`}`,
        `bands ${[...bands.fast].map((v) => v.toFixed(1)).join(" ")}`,
        `beat ${beat.pulse.toFixed(2)}  downbeat ${beat.downbeat.toFixed(2)}  source ${beatSource.source}  tempo ${tempoBpm ? tempoBpm.toFixed(0) : "?"} (${beatConfidence.toFixed(2)})`,
      ].join("\n");
    }
    if (!lost) {
      const renderStart = gpuTimer ? performance.now() : 0;
      gpuTimer?.begin();
      stage.render({
        timeSec: elapsedSec,
        dtSec: dt,
        frame: frameCount++,
        aspect: width / height,
        features,
        beatPulse: beat.pulse,
        downbeat: beat.downbeat,
        beatSource: beatSource.source === "ma" ? 1 : beatSource.source === "estimated" ? 2 : 0,
        beatCount: beat.count,
        tempoBpm: tempoBpm ?? 0,
        streamState: streamState(),
        palette,
        trackDuration,
        trackPosition: (nowMs - trackStartedMs) / 1000,
        artworkReady: artwork.ready ? 1 : 0,
        waveform,
        spectrum,
        beatSourceName: beatSource.source,
        allowShake: !safe,
        track: trackText,
      });
      const dimmed = stage.flashDimmed;
      if (dimmed !== (board.get("safe") !== null)) board.set("safe", dimmed ? { id: "safe_dimmed" } : null);
      if (gpuTimer) {
        gpuTimer.end();
        cpuMs += (performance.now() - renderStart - cpuMs) * 0.1;
      }
    }
  };
  requestAnimationFrame(frame);
}

void main();
