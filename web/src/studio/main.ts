import "../ui/styles/tokens.css";
import "../ui/styles/base.css";
import "../ui/styles/studio.css";
import { SILENT_FEATURES, SPECTRUM_BINS, WAVEFORM_POINTS, type AudioFeatures } from "../analysis/features";
import type { AnalysisRequest, AnalysisResult } from "../analysis/protocol";
import { SampleRateEstimator } from "../analysis/sampleRate";
import { spawnAnalysis } from "../analysis/host";
import AnalysisWorker from "../analysis/worker?worker&inline";
import { BEAT_SOURCE_CODE, BeatPulse, BeatSourceSelector, type BeatSource } from "../engine/beat";
import { ShaderError } from "../engine/gl";
import { Renderer } from "../engine/renderer";
import { PhysualizerFeed, type PhysualizerFeedState } from "../feed/physualizer";
import { type ArtworkFrame, frameEndUs, splitChannels } from "../feed/protocol";
import { FrameScheduler } from "../feed/scheduler";
import { physualizerFeedUrl } from "../feed/url";
import { adoptServerFlags, parseFlagParam, resolveFlags, storedServerFlags } from "../flags";
import { createContext } from "../gl/context";
import { createTranslator, type MessageKey } from "../i18n";
import { DEFAULT_PALETTE } from "../preset/bindings";
import { BUNDLED, DEFAULT_PRESET_ID } from "../preset/bundled";
import { ENGINE_CAPABILITIES, type Preset, presetUsesShaders } from "../preset/format";
import { PresetLibrary } from "../preset/library";
import { layerConfig, type PresetEntry, type RuntimeProblem } from "../preset/runtime";
import { Stage } from "../preset/stage";
import { exportPreset, PresetApi } from "../presets/api";
import { loadBundledFont } from "../text";
import { bundledShaderSet, usesOnlyBundledShaders } from "../ui/customizerModel";
import { ArtworkLoader, testArtwork } from "../ui/artwork";
import { modalOpen } from "../ui/dialog";
import { icon } from "../ui/icons";
import { askForToken, forgetToken, rememberedToken } from "../ui/token";
import { viewerContext, withIngress } from "../viewer";
import {
  checkDraft,
  countByTab,
  EDITOR_TABS,
  type EditorTab,
  problemDiagnostic,
  SHADER_TABS,
  shaderDiagnostics,
  type StudioDiagnostic,
} from "./diagnostics";
import { Draft, DraftStore, recoveryFor } from "./draft";
import { CodeEditor, marksFor } from "./editor";
import { bindSaveShortcut } from "./keys";
import { isShaderTab, PreviewFrame, RecoveryBanner, renderTab, tabState } from "./layout";
import { applyBeatOverrides, applyFeatureOverrides, OVERRIDE_RANGES, type OverrideInput, type Overrides } from "./overrides";
import { TestPlayback } from "./playback";
import { TEST_RATE, TEST_SIGNALS, type TestSignal, TestSignalSource } from "./signals";

type AudioChoice = "live" | TestSignal;

const DESKTOP_QUERY = "(pointer: fine) and (min-width: 1024px)";
const CHECK_DELAY_MS = 300;
const TAB_KEYS: Readonly<Record<EditorTab, MessageKey>> = {
  code: "studio.tab_code",
  background: "studio.tab_background",
  feedback: "studio.tab_feedback",
  post: "studio.tab_post",
  json: "studio.tab_json",
};
const AUDIO_KEYS: Readonly<Record<AudioChoice, MessageKey>> = {
  live: "studio.audio_live",
  kick: "studio.audio_kick",
  sweep: "studio.audio_sweep",
  noise: "studio.audio_noise",
  silence: "studio.audio_silence",
};

interface AudioBlock {
  readonly timestampUs: number;
  readonly samples: Float32Array;
  readonly right?: Float32Array;
  readonly sampleRate: number;
}

function safeLocalStorage(): Storage | null {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

const errorMessage = (error: unknown): string => (error instanceof Error ? error.message : String(error));

function element<K extends keyof HTMLElementTagNameMap>(tag: K, className?: string, text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function main(): void {
  const root = document.querySelector<HTMLElement>("#studio");
  const gate = document.querySelector<HTMLElement>("#gate");
  const overlay = document.querySelector<HTMLElement>("#overlay");
  if (!root || !gate || !overlay) return;
  const located = viewerContext(location);
  const storage = safeLocalStorage();
  const urlFlags = parseFlagParam(located.flagParam);
  const flags = resolveFlags(storedServerFlags(storage), urlFlags);
  const context = withIngress(located, flags.enabled("ingress"));
  const onServerFlags = (received: unknown) => void adoptServerFlags(storage, flags, urlFlags, received);
  const t = createTranslator({ url: context.lang, storage, languages: navigator.languages ?? [navigator.language] });
  document.documentElement.lang = t.language;
  document.title = t.t("studio.title");
  const viewerLink = () => {
    const params = new URLSearchParams();
    if (context.lang) params.set("lang", context.lang);
    if (context.flagParam) params.set("flags", context.flagParam);
    if (context.player) params.set("player", context.player);
    const query = params.toString();
    return `./${query ? `?${query}` : ""}`;
  };
  const desktop = window.matchMedia?.(DESKTOP_QUERY) ?? null;
  const showGate = (key: MessageKey) => {
    const card = element("div", "gate-card");
    const back = element("a", "button-link", t.t("studio.back"));
    back.href = viewerLink();
    card.append(icon("info", { size: 28, className: "gate-icon" }), element("h1", "", t.t("studio.title")), element("p", "", t.t(key)), back);
    gate.replaceChildren(card);
    gate.hidden = false;
    root.hidden = true;
  };
  if (!flags.enabled("studio")) {
    showGate("studio.disabled");
    return;
  }
  let started = false;
  const evaluate = () => {
    if (desktop && !desktop.matches) {
      showGate("studio.desktop_only");
      return;
    }
    gate.hidden = true;
    root.hidden = false;
    if (!started) {
      started = true;
      start(root, overlay, context, flags, storage, t, viewerLink(), onServerFlags);
    }
  };
  desktop?.addEventListener?.("change", evaluate);
  evaluate();
}

function start(
  root: HTMLElement,
  overlay: HTMLElement,
  context: ReturnType<typeof viewerContext>,
  flags: ReturnType<typeof resolveFlags>,
  storage: Storage | null,
  t: ReturnType<typeof createTranslator>,
  backHref: string,
  onServerFlags: (received: unknown) => void,
): void {
  const header = element("header", "studio-header");
  const brand = element("div", "studio-brand");
  brand.append(icon("sparkles", { size: 18 }), element("h1", "", t.t("studio.title")));
  const back = element("a", "button-link studio-back", t.t("studio.back"));
  back.href = backHref;
  const docGroup = element("div", "studio-doc");
  const presetLabel = element("label", "field preset-field");
  const presetSelect = element("select");
  presetLabel.append(element("span", "field-label", t.t("studio.preset")), presetSelect);
  const nameLabel = element("label", "field name-field");
  const nameInput = element("input");
  nameInput.type = "text";
  nameInput.maxLength = 120;
  nameLabel.append(element("span", "field-label", t.t("studio.name")), nameInput);
  const dirtyBadge = element("span", "unsaved");
  dirtyBadge.title = t.t("studio.unsaved");
  dirtyBadge.append(element("span", "unsaved-dot"), element("span", "unsaved-text", t.t("studio.unsaved_short")));
  dirtyBadge.hidden = true;
  docGroup.append(presetLabel, nameLabel, dirtyBadge);
  const actions = element("div", "studio-actions");
  const saveButton = element("button", "", t.t("studio.save"));
  const saveAsButton = element("button", "primary", t.t("studio.save_as"));
  const exportButton = element("button", "", t.t("studio.export"));
  for (const button of [saveButton, saveAsButton, exportButton]) button.type = "button";
  actions.append(saveButton, saveAsButton, exportButton);
  const session = element("div", "studio-session");
  const connection = element("span", "connection");
  const connectButton = element("button", "", t.t("studio.connect"));
  connectButton.type = "button";
  session.append(connection, connectButton, back);
  header.append(brand, docGroup, actions, session);
  const banner = new RecoveryBanner(t);

  const editors = element("section", "studio-editors");
  const frameBox = element("div", "editor-frame");
  const tabList = element("div", "tabs");
  tabList.setAttribute("role", "tablist");
  const editorHost = element("div", "editor-host");
  const layerHint = element("p", "layer-hint");
  const editorFoot = element("div", "editor-foot");
  const editorHint = element("span", "editor-hint", t.t("studio.editor_hint"));
  editorHint.id = "studio-editor-hint";
  editorFoot.append(editorHint);
  frameBox.append(tabList, layerHint, editorHost, editorFoot);
  const summary = element("p", "summary");
  summary.setAttribute("role", "status");
  const problemList = element("ul", "problems");
  editors.append(frameBox, summary, problemList);

  const side = element("aside", "studio-side");
  const canvas = element("canvas", "preview");
  const previewFrame = new PreviewFrame(canvas, t);
  const audioLabel = element("label", "field");
  const audioSelect = element("select");
  for (const choice of ["live", ...TEST_SIGNALS] as const) {
    const option = element("option", "", t.t(AUDIO_KEYS[choice]));
    option.value = choice;
    audioSelect.append(option);
  }
  audioSelect.value = "kick";
  audioLabel.append(element("span", "", t.t("studio.audio")), audioSelect);
  const overridesBox = element("fieldset", "overrides");
  overridesBox.append(element("legend", "", t.t("studio.inputs")));
  const beatRow = element("div", "row");
  const beatButton = element("button", "", t.t("studio.beat"));
  const downbeatButton = element("button", "", t.t("studio.downbeat"));
  beatButton.type = downbeatButton.type = "button";
  beatRow.append(beatButton, downbeatButton);
  const listenRow = element("div", "row listen");
  const listenButton = element("button", "", t.t("studio.listen"));
  listenButton.type = "button";
  listenButton.setAttribute("aria-pressed", "false");
  const volumeSlider = element("input");
  volumeSlider.type = "range";
  volumeSlider.min = "0";
  volumeSlider.max = "1";
  volumeSlider.step = "0.05";
  volumeSlider.value = "0.5";
  volumeSlider.setAttribute("aria-label", t.t("studio.volume"));
  listenRow.append(listenButton, volumeSlider);
  const listening = flags.enabled("studio_listen");
  side.append(previewFrame.element, audioLabel, ...(listening ? [listenRow] : []), beatRow, overridesBox);
  const body = element("main", "studio-main");
  body.append(editors, side);
  root.replaceChildren(header, banner.element, body);

  const gl = createContext(canvas);
  if (!gl) {
    summary.textContent = t.t("status.no_webgl2");
    return;
  }
  if (flags.enabled("text_labels")) void loadBundledFont();
  const capabilities = ENGINE_CAPABILITIES.filter(
    (c) => (c !== "particles" || flags.enabled("particles")) && (c !== "text" || flags.enabled("text_labels")) && (c !== "spectrogram" || flags.enabled("spectrogram")),
  );
  const importedShaders = flags.enabled("imported_shaders");
  const bundledShaders = bundledShaderSet(BUNDLED.entries);
  const library = new PresetLibrary(BUNDLED.entries, () => fillPicker());
  const fallback = library.find(DEFAULT_PRESET_ID) ?? BUNDLED.entries[0];
  if (!fallback) return;

  let runtimeProblems: StudioDiagnostic[] = [];
  let checkProblems: StudioDiagnostic[] = [];
  const stage = new Stage(gl, {
    fallback,
    importedShaders,
    capabilities,
    trustShaders: (entry) => usesOnlyBundledShaders(entry, bundledShaders),
    crossfadeSec: 0.1,
    onProblem: (_entry, problems: readonly RuntimeProblem[]) => {
      runtimeProblems = problems.map((p) => {
        const d = problemDiagnostic(p);
        return { ...d, message: t.t("studio.runtime", d.message) };
      });
      showDiagnostics();
    },
  });

  let baseId: string | null = null;
  let editable = new Set<string>();
  let dirty = false;
  let draft = new Draft(fallback.preset);
  let basePreset: Preset | Readonly<Record<string, unknown>> = fallback.preset;
  let tab: EditorTab = "code";
  let lastGood: Preset | null = null;
  const drafts = new DraftStore(storage);
  const editor = new CodeEditor(t.t("studio.editor_label", t.t(TAB_KEYS.code)), (text) => {
    draft.setText(tab, text);
    if (tab === "json") nameInput.value = draft.name;
    markDirty();
    updateTabs();
    scheduleCheck();
  });
  editor.textarea.setAttribute("aria-describedby", editorHint.id);
  const syncHint = () => {
    editorHint.textContent = t.t(editor.escaped ? "studio.editor_hint_armed" : "studio.editor_hint");
    editorFoot.classList.toggle("armed", editor.escaped);
  };
  editor.textarea.addEventListener("keyup", syncHint);
  editor.textarea.addEventListener("blur", syncHint);
  editorHost.append(editor.element);
  const tabButtons = new Map<EditorTab, HTMLButtonElement>();
  for (const name of EDITOR_TABS) {
    const button = element("button", "tab", t.t(TAB_KEYS[name]));
    button.type = "button";
    button.setAttribute("role", "tab");
    button.addEventListener("click", () => showTab(name));
    tabButtons.set(name, button);
    tabList.append(button);
  }

  const markDirty = (value = true) => {
    dirty = value;
    dirtyBadge.hidden = !dirty;
  };
  const showTab = (name: EditorTab) => {
    tab = name;
    for (const [key, button] of tabButtons) button.setAttribute("aria-selected", String(key === name));
    editor.textarea.setAttribute("aria-label", t.t("studio.editor_label", t.t(TAB_KEYS[name])));
    editor.value = draft.text(name);
    editor.readOnly = name !== "json" && !draft.editable;
    showDiagnostics();
  };
  const all = () => [...checkProblems, ...runtimeProblems];
  const updateTabs = () => {
    const counts = countByTab(all());
    for (const [key, button] of tabButtons) renderTab(button, t.t(TAB_KEYS[key]), tabState(key, (layer) => draft.hasLayer(layer), counts), t);
    layerHint.hidden = !(isShaderTab(tab) && draft.editable && !draft.hasLayer(tab));
    layerHint.textContent = t.t("studio.no_layer", t.t(TAB_KEYS[tab]));
  };
  const showDiagnostics = () => {
    const diagnostics = all();
    updateTabs();
    previewFrame.setStale(checkProblems.length > 0);
    editor.setMarks(marksFor(diagnostics.filter((d) => d.tab === tab)));
    problemList.replaceChildren(
      ...diagnostics.map((d) => {
        const item = element("li");
        const link = element("button", "problem");
        link.type = "button";
        const place = d.line !== null ? `${t.t(TAB_KEYS[d.tab])} ${d.line}:${d.column ?? 1}` : `${t.t(TAB_KEYS[d.tab])} · ${d.where}`;
        link.append(element("span", "where", place), element("span", "message", d.message));
        link.addEventListener("click", () => {
          if (tab !== d.tab) showTab(d.tab);
          if (d.line !== null) editor.reveal(d.line, d.column, d.length);
        });
        item.append(link);
        return item;
      }),
    );
    const blocked = lastGood !== null && !shadersAllowed(lastGood);
    if (checkProblems.length > 0) summary.textContent = t.t("studio.problems", checkProblems.length);
    else if (blocked) summary.textContent = t.t("studio.shaders_off");
    else summary.textContent = runtimeProblems.length > 0 ? t.t("studio.problems", runtimeProblems.length) : t.t("studio.ok");
    summary.dataset["level"] = checkProblems.length > 0 || runtimeProblems.length > 0 ? "error" : blocked ? "warning" : "ok";
  };

  const draftEntry = (preset: Preset): PresetEntry => ({ id: `studio:${baseId ?? "draft"}`, bundled: false, preset });
  const shadersAllowed = (preset: Preset) =>
    importedShaders || !presetUsesShaders(preset) || usesOnlyBundledShaders(draftEntry(preset), bundledShaders);
  const compileShaders = (entry: PresetEntry): StudioDiagnostic[] => {
    try {
      new Renderer(gl, layerConfig(entry)).dispose();
      return [];
    } catch (error) {
      if (!(error instanceof ShaderError)) return [{ tab: "json", line: null, column: null, length: 0, where: "shader", message: errorMessage(error) }];
    }
    const found: StudioDiagnostic[] = [];
    for (const name of SHADER_TABS) {
      const layer = entry.preset.layers[name];
      if (!layer?.shader) continue;
      const only: PresetEntry = { ...entry, preset: { ...entry.preset, layers: { [name]: layer } } };
      try {
        new Renderer(gl, layerConfig(only)).dispose();
      } catch (error) {
        if (error instanceof ShaderError) found.push(...shaderDiagnostics(name, error.diagnostics));
        else found.push({ tab: name, line: null, column: null, length: 0, where: name, message: errorMessage(error) });
      }
    }
    return found.length > 0 ? found : [{ tab: "json", line: null, column: null, length: 0, where: "shader", message: "the shaders could not be linked" }];
  };

  const persistDraft = () => {
    if (dirty && baseId) drafts.put(baseId, draft.json);
  };
  let checkTimer: ReturnType<typeof setTimeout> | null = null;
  const scheduleCheck = () => {
    if (checkTimer !== null) clearTimeout(checkTimer);
    summary.textContent = t.t("studio.checking");
    checkTimer = setTimeout(() => {
      checkTimer = null;
      persistDraft();
      runCheck();
    }, CHECK_DELAY_MS);
  };
  const runCheck = () => {
    const result = checkDraft(draft.json, { capabilities, id: `studio:${baseId ?? "draft"}` });
    if (!result.ok) {
      checkProblems = [...result.diagnostics];
      showDiagnostics();
      return;
    }
    const entry = draftEntry(result.preset);
    const shaderProblems = presetUsesShaders(result.preset) ? compileShaders(entry) : [];
    checkProblems = shaderProblems;
    if (shaderProblems.length === 0) {
      lastGood = result.preset;
      if (shadersAllowed(result.preset)) {
        runtimeProblems = [];
        stage.activate(entry, undefined, false);
      }
    }
    showDiagnostics();
  };

  const load = (id: string, preset: Preset | Readonly<Record<string, unknown>>, options: { recover?: boolean; keepUrl?: boolean } = {}) => {
    if (checkTimer !== null) clearTimeout(checkTimer);
    checkTimer = null;
    baseId = id;
    basePreset = preset;
    draft = new Draft(preset);
    banner.hide();
    nameInput.value = draft.name;
    presetSelect.value = id;
    markDirty(false);
    runtimeProblems = [];
    lastGood = null;
    updateButtons();
    showTab(tab);
    runCheck();
    if (!options.keepUrl) {
      const url = new URL(location.href);
      url.searchParams.set("preset", id);
      history.replaceState(null, "", url);
    }
    if (options.recover === false) return;
    const recovery = recoveryFor(drafts.get(id), draft.json, (json) => checkDraft(json, { capabilities, id: `studio:${id}` }).ok);
    if (recovery.kind === "none") {
      drafts.clear(id);
      return;
    }
    draft.setText("json", recovery.draft.json);
    nameInput.value = draft.name;
    markDirty();
    if (!draft.editable) tab = "json";
    showTab(tab);
    runCheck();
    banner.show(recovery.kind, () => {
      drafts.clear(id);
      load(id, basePreset, { recover: false });
    });
  };
  const fillPicker = () => {
    const selected = presetSelect.value || baseId;
    const group = (label: string, entries: readonly PresetEntry[]) => {
      const node = element("optgroup");
      node.label = label;
      for (const entry of entries) {
        const option = element("option", "", entry.preset.meta.name);
        option.value = entry.id;
        node.append(option);
      }
      return node;
    };
    const yours = group(t.t("studio.group_yours"), library.entries.filter((e) => !e.bundled));
    if (baseId && !library.find(baseId)) {
      const option = element("option", "", draft.name || baseId);
      option.value = baseId;
      yours.append(option);
    }
    presetSelect.replaceChildren(group(t.t("studio.group_bundled"), library.entries.filter((e) => e.bundled)), ...(yours.children.length > 0 ? [yours] : []));
    if (selected) presetSelect.value = selected;
  };
  presetSelect.addEventListener("change", () => {
    const entry = library.find(presetSelect.value);
    if (!entry) return;
    if (dirty && !confirm(t.t("studio.discard"))) {
      presetSelect.value = baseId ?? "";
      return;
    }
    if (dirty && baseId) drafts.clear(baseId);
    load(entry.id, entry.preset);
  });
  nameInput.addEventListener("input", () => {
    if (!draft.setName(nameInput.value)) return;
    if (tab === "json") editor.value = draft.json;
    markDirty();
    scheduleCheck();
  });

  let store: PresetApi | null = null;
  let storeReady = false;
  const updateButtons = () => {
    const canStore = store !== null && storeReady;
    saveAsButton.disabled = !canStore;
    saveButton.disabled = !canStore || !baseId || !editable.has(baseId);
    saveButton.title = baseId?.startsWith("bundled:") ? t.t("studio.read_only") : "";
    connection.textContent = canStore ? t.t("studio.connected_short") : t.t("studio.offline");
    connection.title = canStore ? t.t("studio.connected") : t.t("studio.no_store");
    connection.dataset["state"] = canStore ? "on" : "off";
    connectButton.hidden = canStore || context.mode !== "route";
    connection.hidden = !connectButton.hidden;
  };
  let saving = false;
  const saveWith = async (id: string | null) => {
    if (!store || saving) return;
    const result = checkDraft(draft.json, { capabilities });
    if (!result.ok) {
      checkProblems = [...result.diagnostics];
      showDiagnostics();
      return;
    }
    const body = draft.value;
    if (!body) return;
    saving = true;
    try {
      const saved = await store.save(body, id);
      editable = new Set([...editable, saved.id]);
      await library.refresh(store, saved.id);
      if (baseId) drafts.clear(baseId);
      drafts.clear(saved.id);
      banner.hide();
      markDirty(false);
      baseId = saved.id;
      basePreset = body;
      fillPicker();
      presetSelect.value = saved.id;
      updateButtons();
      summary.textContent = t.t("studio.saved", saved.meta.name);
      const url = new URL(location.href);
      url.searchParams.set("preset", saved.id);
      history.replaceState(null, "", url);
    } catch (error) {
      summary.textContent = t.t("studio.save_failed", errorMessage(error));
      summary.dataset["level"] = "error";
    } finally {
      saving = false;
    }
  };
  bindSaveShortcut(
    window,
    () => ({ connected: store !== null && storeReady, editable: baseId !== null && editable.has(baseId) }),
    (action) => {
      if (modalOpen(overlay)) return;
      if (action === "save") void saveWith(baseId);
      else if (action === "save_as") void saveWith(null);
      else {
        summary.textContent = t.t("studio.no_store");
        summary.dataset["level"] = "warning";
      }
    },
  );
  saveButton.addEventListener("click", () => void saveWith(baseId));
  saveAsButton.addEventListener("click", () => void saveWith(null));
  exportButton.addEventListener("click", () => {
    const body = draft.value;
    if (!body) return;
    try {
      const file = exportPreset(body);
      const link = element("a");
      link.href = URL.createObjectURL(file.blob);
      link.download = file.filename;
      link.click();
      setTimeout(() => URL.revokeObjectURL(link.href), 10_000);
    } catch (error) {
      summary.textContent = errorMessage(error);
    }
  });
  window.addEventListener("beforeunload", (event) => {
    persistDraft();
    if (dirty) event.preventDefault();
  });
  window.addEventListener("pagehide", persistDraft);

  const worker = spawnAnalysis(() => new AnalysisWorker());
  let features: AudioFeatures = SILENT_FEATURES;
  let waveform: Float32Array = new Float32Array(WAVEFORM_POINTS * 2);
  let spectrum: Float32Array = new Float32Array(SPECTRUM_BINS);
  let tempoBpm: number | null = null;
  let configuredRate = 0;
  const beat = new BeatPulse();
  const beatSource = new BeatSourceSelector(flags.enabled("beat_estimation"));
  const waveforms = new FrameScheduler<AudioBlock>();
  const serverBeats = new FrameScheduler<{ readonly timestampUs: number; readonly downbeat: boolean }>({ maxLateUs: 200_000 });
  const rate = new SampleRateEstimator();
  const signal = new TestSignalSource("kick");
  let audio: AudioChoice = "kick";
  let feedState: PhysualizerFeedState = "stopped";
  let generation = 0;
  const send = (request: AnalysisRequest, transfer: Transferable[] = []) =>
    worker.postMessage(request.type === "block" ? { ...request, generation } : request, transfer);
  worker.onmessage = (event: MessageEvent<AnalysisResult>) => {
    const result = event.data;
    if (result.generation !== generation) return;
    features = result.features;
    waveform = result.waveform;
    spectrum = result.spectrum;
    tempoBpm = result.tempoBpm;
    if (audio === "live" && beatSource.accepts("estimated")) for (const hit of result.beats) beat.hit(hit.downbeat);
  };
  const resetAudio = () => {
    waveforms.clear();
    serverBeats.clear();
    rate.reset();
    beat.reset();
    beatSource.reset();
    features = SILENT_FEATURES;
    waveform = new Float32Array(WAVEFORM_POINTS * 2);
    spectrum = new Float32Array(SPECTRUM_BINS);
    tempoBpm = null;
    configuredRate = 0;
    generation += 1;
    send({ type: "reset" });
  };
  const configure = (sampleRate: number) => {
    if (sampleRate === configuredRate) return;
    configuredRate = sampleRate;
    send({ type: "configure", sampleRate });
  };
  const playback = new TestPlayback();
  const heard: { readonly due: number; readonly deliver: () => void }[] = [];
  const updateListen = () => {
    listenButton.disabled = audio === "live";
    listenButton.setAttribute("aria-pressed", String(playback.enabled));
  };
  listenButton.addEventListener("click", () => {
    if (playback.enabled) {
      playback.disable();
      for (const item of heard.splice(0)) item.deliver();
    }
    else void playback.enable().catch((error: unknown) => {
      console.warn("Audio playback unavailable", error);
      playback.disable();
      updateListen();
    });
    updateListen();
  });
  volumeSlider.addEventListener("input", () => playback.setVolume(Number(volumeSlider.value)));
  const artwork = new ArtworkLoader((image) => stage.setArtwork(image));
  let liveArtwork: ArtworkFrame | null = null;
  const applyArtwork = () => {
    if (audio === "live") {
      if (liveArtwork) void artwork.receive(liveArtwork);
      else artwork.clear();
      return;
    }
    void testArtwork(t.t("studio.test_album")).then(
      (image) => (audio === "live" ? image.close() : artwork.show(image)),
      () => artwork.clear(),
    );
  };
  audioSelect.addEventListener("change", () => {
    const wasLive = audio === "live";
    audio = audioSelect.value as AudioChoice;
    if (wasLive !== (audio === "live")) applyArtwork();
    resetAudio();
    playback.flush();
    heard.length = 0;
    if (audio !== "live") signal.reset(audio);
    updateListen();
  });
  updateListen();

  const overrides: Overrides = {};
  for (const range of OVERRIDE_RANGES) {
    const row = element("label", "override");
    const toggle = element("input");
    toggle.type = "checkbox";
    toggle.setAttribute("aria-label", t.t("studio.override", range.label));
    const slider = element("input");
    slider.type = "range";
    slider.min = String(range.min);
    slider.max = String(range.max);
    slider.step = String(range.step);
    slider.value = String(range.name === "balance" ? 0 : range.min);
    slider.setAttribute("aria-label", range.label);
    const output = element("output", "", Number(slider.value).toFixed(2));
    const apply = () => {
      output.textContent = Number(slider.value).toFixed(2);
      const name: OverrideInput = range.name;
      if (toggle.checked) overrides[name] = Number(slider.value);
      else delete overrides[name];
    };
    toggle.addEventListener("change", apply);
    slider.addEventListener("input", () => {
      if (!toggle.checked) toggle.checked = true;
      apply();
    });
    row.append(toggle, element("code", "", range.label), slider, output);
    overridesBox.append(row);
  }
  beatButton.addEventListener("click", () => beat.hit(false));
  downbeatButton.addEventListener("click", () => beat.hit(true));

  let feed: PhysualizerFeed | null = null;
  const connectStore = async (api: PresetApi) => {
    try {
      await library.sync(api);
      const list = await api.list();
      if (store !== api) return;
      editable = new Set(list.presets.filter((p) => p.editable).map((p) => p.id));
      storeReady = true;
      fillPicker();
      updateButtons();
      const wanted = context.preset;
      if (wanted && wanted !== baseId && !dirty) {
        const entry = library.find(wanted);
        if (entry) load(entry.id, entry.preset);
        else {
          const record = await api.get(wanted).catch(() => null);
          if (record && !dirty) load(record.id, record.preset);
        }
      }
    } catch (error) {
      console.warn("Preset store unavailable", error);
      storeReady = false;
      updateButtons();
    }
  };
  const connect = (token: string | null) => {
    feed?.stop();
    liveArtwork = null;
    let synced = false;
    const client: PhysualizerFeed = new PhysualizerFeed({
      url: physualizerFeedUrl(location, context.mode),
      token,
      player: context.player,
      handlers: {
        onPcm: (frame) => waveforms.push({ timestampUs: frameEndUs(frame), sampleRate: frame.sampleRate, ...splitChannels(frame) }),
        onBeat: (frame) => {
          beatSource.noteServerBeat();
          serverBeats.push(frame);
        },
        onStreamReset: () => {
          if (audio === "live") resetAudio();
        },
        onFlags: onServerFlags,
        onArtwork: (frame) => {
          if (feed !== client) return;
          liveArtwork = frame;
          if (audio === "live") void artwork.receive(frame);
        },
        onState: (state) => {
          if (feed !== client) return;
          feedState = state;
          if (state === "auth_failed") {
            forgetToken(storage);
            client.stop();
            feed = null;
            store = null;
            storeReady = false;
            updateButtons();
            void askForToken(overlay, storage, t, t.t("token.refused")).then(connect);
            return;
          }
          if (state === "connecting" || state === "stopped") synced = false;
          else if (store && !synced && (state === "streaming" || state === "waiting")) {
            synced = true;
            void connectStore(store);
          }
        },
        onPresetsChanged: (change, id) => {
          if (!store) return;
          if (change === "deleted") library.remove(id);
          else void library.refresh(store, id).catch(() => undefined);
        },
      },
    });
    feed = client;
    store = flags.enabled("preset_store") ? new PresetApi(client) : null;
    updateButtons();
    client.start();
  };
  connectButton.addEventListener("click", () => {
    void askForToken(overlay, storage, t).then(connect);
  });
  if (flags.enabled("feed_physualizer")) {
    if (context.mode !== "route") connect(null);
    else {
      const token = rememberedToken(storage);
      if (token) connect(token);
    }
  }
  updateButtons();

  const requested = library.find(context.preset);
  const initial = requested ?? fallback;
  const pending = context.preset !== null && !requested;
  load(initial.id, initial.preset, { recover: !pending, keepUrl: pending });
  applyArtwork();
  fillPicker();
  presetSelect.value = initial.id;

  const resize = () => stage.resize(canvas.clientWidth, canvas.clientHeight, window.devicePixelRatio || 1);
  new ResizeObserver(resize).observe(canvas);
  resize();

  let lastMs = performance.now();
  let elapsed = 0;
  let frameCount = 0;
  const testTrack = { title: "Test Title", artist: "Test Artist", album: "Test Album" };
  const frame = (nowMs: number) => {
    requestAnimationFrame(frame);
    const dt = Math.min(0.1, Math.max(0, (nowMs - lastMs) / 1000));
    lastMs = nowMs;
    let source: BeatSource = "none";
    if (audio === "live") {
      source = beatSource.source;
      const serverNow = feed?.clock.toServer(Math.round(nowMs * 1000)) ?? null;
      if (serverNow !== null) {
        for (const block of waveforms.drainDue(serverNow)) {
          configure(block.sampleRate || rate.observe(block.timestampUs));
          const transfer: Transferable[] = [block.samples.buffer];
          if (block.right) transfer.push(block.right.buffer);
          send(
            block.right
              ? { type: "block", timestampUs: block.timestampUs, samples: block.samples, right: block.right }
              : { type: "block", timestampUs: block.timestampUs, samples: block.samples },
            transfer,
          );
        }
        for (const hit of serverBeats.drainDue(serverNow)) if (beatSource.accepts("ma")) beat.hit(hit.downbeat);
      }
    } else {
      configure(TEST_RATE);
      const produced = signal.advance(dt);
      let position = produced.start;
      for (const block of produced.blocks) {
        const first = position;
        position += block.left.length;
        const last = position;
        const timestampUs = Math.round((position / TEST_RATE) * 1e6);
        const deliver = () => {
          send({ type: "block", timestampUs, samples: block.left, right: block.right }, [block.left.buffer, block.right.buffer]);
          for (const hit of produced.beats) if (hit.sample >= first && hit.sample < last) beat.hit(hit.downbeat);
        };
        const due = playback.push(block, TEST_RATE);
        if (due === null) deliver();
        else heard.push({ due, deliver });
      }
      while (heard.length > 0 && (heard[0]?.due ?? 0) <= playback.time) heard.shift()?.deliver();
      source = audio === "kick" ? "ma" : "none";
    }
    elapsed += dt;
    beat.advance(dt);
    const beats = applyBeatOverrides(beat, overrides);
    const current = applyFeatureOverrides(features, overrides);
    const [width, height] = stage.stats?.internal ?? [16, 9];
    const playing = audio === "live" ? feedState === "streaming" : audio !== "silence";
    stage.render({
      timeSec: elapsed,
      dtSec: dt,
      frame: frameCount++,
      aspect: width / height,
      features: current,
      beatPulse: beats.pulse,
      downbeat: beats.downbeat,
      beatSource: BEAT_SOURCE_CODE[source],
      beatCount: beat.count,
      tempoBpm: audio === "kick" ? 120 : (tempoBpm ?? 0),
      streamState: playing ? (current.levels.rms.slow < 0.01 ? "silence" : "playing") : audio === "silence" ? "silence" : "waiting",
      palette: DEFAULT_PALETTE,
      trackDuration: 0,
      trackPosition: elapsed,
      artworkReady: artwork.ready ? 1 : 0,
      waveform,
      spectrum,
      beatSourceName: source,
      allowShake: !(window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false),
      track: testTrack,
    });
  };
  requestAnimationFrame(frame);
}

main();
