import "../ui/styles/tokens.css";
import "../ui/styles/base.css";
import "../ui/styles/studio.css";
import { SILENT_FEATURES, SPECTRUM_BINS, WAVEFORM_POINTS, type AudioFeatures } from "../analysis/features";
import type { AnalysisRequest, AnalysisResult } from "../analysis/protocol";
import { SampleRateEstimator } from "../analysis/sampleRate";
import { spawnAnalysis } from "../analysis/host";
import { serverFeatureTypes } from "../analysis/serverFeatures";
import AnalysisWorker from "../analysis/worker?worker&inline";
import { BEAT_SOURCE_CODE, BeatPulse, BeatSourceSelector, type BeatSource } from "../engine/beat";
import { ShaderError } from "../engine/gl";
import { Renderer } from "../engine/renderer";
import { PhysualizerFeed, type PhysualizerFeedState } from "../feed/physualizer";
import { type ArtworkFrame, waveformChannels } from "../feed/protocol";
import { AnalysisResampler } from "../analysis/resample";
import { Freshness, FrameScheduler } from "../feed/scheduler";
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
import { guardStage, injectedPolicy } from "../settings";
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
  EDITOR_TABS,
  type EditorTab,
  problemDiagnostic,
  SHADER_TABS,
  ShaderCheck,
  shaderDiagnostics,
  type StudioDiagnostic,
  WORKSPACE_TABS,
  workspaceCounts,
  type WorkspaceTab,
} from "./diagnostics";
import { DRAFT_KEY_PREFIX, DraftStore, recoveryFor, type StoredDraft } from "./draft";
import { CodeEditor, marksFor } from "./editor";
import { bindSaveShortcut } from "./keys";
import { Banner, isShaderTab, PreviewFrame, TabStrip, tabState, waitingBanner } from "./layout";
import { chooseTemplate, confirmDialog } from "./dialogs";
import { AudioMeters } from "./meters";
import { bindFileDrop, readImport } from "./importer";
import { draftControls, draftParams, draftValues, paramDefaults, ParamsView, sameExceptDefaults } from "./params";
import { canInsert, ReferencePanel } from "./reference";
import { TEMPLATES } from "./templates";
import { presetAddress, UnloadGuard, untitledAtRisk } from "./untitled";
import { DraftKeeper, ExternalDrafts, feedOutcome, leaveIsSafe, type PersistResult, StudioDocument } from "./session";
import { applyBeatOverrides, applyFeatureOverrides, OVERRIDE_RANGES, type OverrideInput, type Overrides } from "./overrides";
import { TestPlayback } from "./playback";
import { TEST_RATE, TEST_SIGNALS, type TestSignal, TestSignalSource } from "./signals";

type AudioChoice = "live" | TestSignal;

const DESKTOP_QUERY = "(pointer: fine) and (min-width: 1024px)";
const CHECK_DELAY_MS = 300;
const TAB_KEYS: Readonly<Record<WorkspaceTab, MessageKey>> = {
  code: "studio.tab_code",
  params: "studio.tab_params",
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
  const guide = flags.enabled("studio_guide");
  const actions = element("div", "studio-actions");
  const newButton = element("button", "", t.t("studio.new"));
  newButton.type = "button";
  newButton.title = t.t("studio.new_title");
  const importButton = element("button", "", t.t("studio.import"));
  importButton.type = "button";
  importButton.title = t.t("studio.import_title");
  const importInput = element("input");
  importInput.type = "file";
  importInput.accept = ".json,application/json";
  importInput.hidden = true;
  importInput.tabIndex = -1;
  const saveButton = element("button", "", t.t("studio.save"));
  const saveAsButton = element("button", "primary", t.t("studio.save_as"));
  const exportButton = element("button", "", t.t("studio.export"));
  for (const button of [saveButton, saveAsButton, exportButton]) button.type = "button";
  actions.append(...(guide ? [newButton, importButton, importInput] : []), saveButton, saveAsButton, exportButton);
  const session = element("div", "studio-session");
  const connection = element("span", "connection");
  const connectButton = element("button", "", t.t("studio.connect"));
  connectButton.type = "button";
  connectButton.title = t.t("studio.connect_title");
  connectButton.setAttribute("aria-label", t.t("studio.connect_title"));
  session.append(connection, connectButton, back);
  header.append(brand, docGroup, actions, session);
  const banner = new Banner(t);

  const editors = element("section", "studio-editors");
  const frameBox = element("div", "editor-frame");
  const tabList: readonly WorkspaceTab[] = guide ? WORKSPACE_TABS : EDITOR_TABS;
  const tabs = new TabStrip<WorkspaceTab>(tabList, "studio-tab", (name) => showTab(name));
  const editorHost = element("div", "editor-host");
  editorHost.id = "studio-tabpanel";
  editorHost.setAttribute("role", "tabpanel");
  for (const name of tabList) tabs.button(name)?.setAttribute("aria-controls", editorHost.id);
  const layerHint = element("p", "layer-hint");
  const editorFoot = element("div", "editor-foot");
  const editorHint = element("span", "editor-hint", t.t("studio.editor_hint"));
  editorHint.id = "studio-editor-hint";
  editorFoot.append(editorHint);
  frameBox.append(tabs.element, layerHint, editorHost, editorFoot);
  const summary = element("p", "summary");
  summary.setAttribute("role", "status");
  const notice = element("p", "studio-notice");
  notice.setAttribute("role", "status");
  notice.hidden = true;
  const problemList = element("ul", "problems");
  editors.append(frameBox, summary, notice, problemList);

  const side = element("aside", "studio-side");
  const canvas = element("canvas", "preview");
  const previewFrame = new PreviewFrame(canvas, t);
  const reducedMotion = window.matchMedia?.("(prefers-reduced-motion: reduce)") ?? null;
  const meters = guide ? new AudioMeters(t, () => reducedMotion?.matches ?? false) : null;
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
  side.append(previewFrame.element, ...(meters ? [meters.element] : []), audioLabel, ...(listening ? [listenRow] : []), beatRow, overridesBox);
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
  const serverPolicy = guardStage(stage, storage, (locked) => previewFrame.setSafeRequired(locked), injectedPolicy(document));
  if (resolveFlags(storedServerFlags(storage)).enabled("server_defaults") && serverPolicy.hold(() => (canvas.style.visibility = ""))) canvas.style.visibility = "hidden";

  let editable = new Set<string>();
  const doc = new StudioDocument(fallback.preset);
  let tab: EditorTab = "code";
  let view: WorkspaceTab = "code";
  let lastGood: Preset | null = null;
  let activePreset: Preset | null = null;
  const drafts = new DraftStore(storage);
  drafts.sweep();
  let draftsWarned = false;
  const warnDrafts = () => {
    if (draftsWarned) return;
    draftsWarned = true;
    notice.textContent = t.t("studio.drafts_off");
    notice.hidden = false;
  };
  const editor = new CodeEditor(
    t.t("studio.editor_label", t.t(TAB_KEYS.code)),
    (text) => {
      if (doc.locked) {
        editor.value = doc.draft.text(tab);
        return;
      }
      doc.draft.setText(tab, text);
      if (tab === "json") {
        nameInput.value = doc.draft.name;
        syncLocks();
      }
      markDirty();
      updateTabs();
      scheduleCheck();
    },
    (armed) => {
      editorHint.textContent = t.t(armed ? "studio.editor_hint_armed" : "studio.editor_hint");
      editorFoot.classList.toggle("armed", armed);
    },
  );
  editor.textarea.setAttribute("aria-describedby", editorHint.id);
  editorHost.append(editor.element);
  const paramsView = guide
    ? new ParamsView(t, (id, value) => {
        if (doc.locked || !doc.draft.setParamDefault(id, value)) {
          renderParams();
          return;
        }
        if (tab === "json") editor.value = doc.draft.json;
        if (activePreset && stage.activeEntry?.id === entryId()) {
          const value = doc.draft.value;
          stage.setParams(draftValues(draftControls(lastGood, value), draftParams(value)));
        }
        markDirty();
        updateTabs();
        scheduleCheck();
      })
    : null;
  if (paramsView) {
    paramsView.element.hidden = true;
    editorHost.append(paramsView.element);
  }
  const renderParams = () => {
    if (!paramsView || view !== "params") return;
    const value = doc.draft.value;
    if (!doc.draft.editable || (lastGood === null && draftParams(value) !== null)) {
      paramsView.render({ kind: "message", message: "studio.params_unavailable" });
      return;
    }
    paramsView.render({ kind: "controls", controls: draftControls(lastGood, value), values: draftParams(value) ?? {}, disabled: doc.locked });
  };
  const reference = guide ? new ReferencePanel(t, { editable: () => canInsert(view, editor.readOnly), insert: (text, caret) => editor.insert(text, caret) }) : null;
  if (reference) editors.append(reference.element);

  const unloadGuard = guide ? new UnloadGuard(window) : null;
  const markDirty = (edited = true) => {
    if (edited) doc.touch();
    dirtyBadge.hidden = !doc.dirty;
    unloadGuard?.sync(untitledAtRisk(doc));
  };
  const syncLocks = () => {
    editor.readOnly = doc.locked || (tab !== "json" && !doc.draft.editable);
    nameInput.readOnly = !doc.editable;
    importButton.disabled = doc.locked;
    reference?.syncEditable();
    renderParams();
  };
  const showTab = (name: WorkspaceTab) => {
    view = name;
    if (name !== "params") tab = name;
    tabs.select(name);
    editor.element.hidden = name === "params";
    editorFoot.hidden = name === "params";
    if (paramsView) paramsView.element.hidden = name !== "params";
    editorHost.setAttribute("aria-labelledby", tabs.id(name));
    editor.textarea.setAttribute("aria-label", t.t("studio.editor_label", t.t(TAB_KEYS[tab])));
    editor.value = doc.draft.text(tab);
    syncLocks();
    showDiagnostics();
  };
  const all = () => [...checkProblems, ...runtimeProblems];
  const updateTabs = () => {
    const diagnostics = all();
    const tabCounts = workspaceCounts(diagnostics, guide);
    for (const key of tabList) tabs.render(key, t.t(TAB_KEYS[key]), tabState(key, (layer) => doc.draft.hasLayer(layer), tabCounts), t);
    layerHint.hidden = !(isShaderTab(view) && doc.draft.editable && !doc.draft.hasLayer(view));
    layerHint.textContent = t.t("studio.no_layer", t.t(TAB_KEYS[tab]));
  };
  const showDiagnostics = () => {
    const diagnostics = all();
    updateTabs();
    renderParams();
    const blocked = lastGood !== null && !shadersAllowed(lastGood);
    previewFrame.setStale(checkProblems.length > 0 || runtimeProblems.length > 0 || blocked);
    editor.setMarks(marksFor(diagnostics.filter((d) => d.tab === tab)));
    problemList.replaceChildren(
      ...diagnostics.map((d) => {
        const item = element("li");
        const link = element("button", "problem");
        link.type = "button";
        const place = d.line !== null ? `${t.t(TAB_KEYS[d.tab])} ${d.line}:${d.column ?? 1}` : `${t.t(TAB_KEYS[d.tab])} · ${d.where}`;
        link.append(element("span", "where", place), element("span", "message", d.message));
        link.addEventListener("click", () => {
          if (view !== d.tab) showTab(d.tab);
          if (d.line !== null) editor.reveal(d.line, d.column, d.length);
        });
        item.append(link);
        return item;
      }),
    );
    if (checkProblems.length > 0) summary.textContent = t.t("studio.problems", checkProblems.length);
    else if (blocked) summary.textContent = t.t("studio.shaders_off");
    else summary.textContent = runtimeProblems.length > 0 ? t.t("studio.problems", runtimeProblems.length) : t.t("studio.ok");
    summary.dataset["level"] = checkProblems.length > 0 || runtimeProblems.length > 0 ? "error" : blocked ? "warning" : "ok";
  };

  const entryId = () => `studio:${doc.baseId ?? "draft"}`;
  const draftEntry = (preset: Preset): PresetEntry => ({ id: entryId(), bundled: false, preset });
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
  const shaderCheck = new ShaderCheck(compileShaders);
  const fullCheck = (json: string, id: string): { ok: boolean; preset: Preset | null; diagnostics: StudioDiagnostic[] } => {
    const result = checkDraft(json, { capabilities, id });
    if (!result.ok) return { ok: false, preset: result.preset, diagnostics: [...result.diagnostics] };
    const shaderProblems = presetUsesShaders(result.preset) ? shaderCheck.run({ id, bundled: false, preset: result.preset }) : [];
    return { ok: shaderProblems.length === 0, preset: result.preset, diagnostics: [...shaderProblems] };
  };

  const storageValue = (key: string): string | null => {
    try {
      return storage?.getItem(key) ?? null;
    } catch {
      return null;
    }
  };
  const onPersist = (result: PersistResult) => {
    if (result === "failed") warnDrafts();
    else if (result === "conflict" && doc.baseId) {
      const key = DRAFT_KEY_PREFIX + doc.baseId;
      const record = drafts.foreign(key, storageValue(key));
      if (record) offerExternal(record);
    }
  };
  const keeper = new DraftKeeper(doc, drafts, CHECK_DELAY_MS, (result) => onPersist(result));
  const persistDraft = () => keeper.persist();
  const scheduleCheck = () => {
    summary.textContent = t.t("studio.checking");
    keeper.schedule(() => runCheck());
  };
  const runCheck = () => {
    const result = fullCheck(doc.draft.json, entryId());
    checkProblems = result.diagnostics;
    if (result.ok && result.preset) {
      lastGood = result.preset;
      reference?.setPreset(result.preset);
      if (shadersAllowed(result.preset)) {
        runtimeProblems = [];
        if (guide && activePreset && stage.activeEntry?.id === entryId() && sameExceptDefaults(activePreset, result.preset)) {
          stage.setParams(paramDefaults(result.preset));
        } else {
          activePreset = stage.activate(draftEntry(result.preset), undefined, false) ? result.preset : null;
        }
      }
    }
    showDiagnostics();
  };

  const applyDraftText = (json: string) => {
    doc.draft.setText("json", json);
    nameInput.value = doc.draft.name;
    markDirty();
    if (!doc.draft.editable) tab = view = "json";
    showTab(view);
    runCheck();
  };
  const revertTo = (id: string | null) => {
    keeper.discard(id);
    load(id, doc.base, { recover: false, keepUrl: true, flush: false });
  };
  const external = new ExternalDrafts(drafts);
  const offerExternal = (record: StoredDraft) => {
    const outcome = external.offer(record);
    if (outcome === "ignored" || (outcome === "updated" && banner.topic === "external")) return;
    banner.show({
      topic: "external",
      tone: "warn",
      text: t.t("studio.external_draft"),
      actions: [
        {
          label: t.t("studio.load_external"),
          run: () => {
            const latest = external.take();
            banner.hide();
            if (latest && doc.baseId === latest.base) applyDraftText(latest.json);
          },
        },
        {
          label: t.t("studio.keep_mine"),
          run: () => {
            external.take();
            banner.hide();
            persistDraft();
          },
        },
      ],
      onDismiss: () => {
        external.take();
      },
    });
  };
  window.addEventListener("storage", (event) => {
    const record = drafts.foreign(event.key, event.newValue);
    if (record && record.base === doc.baseId && !doc.locked) offerExternal(record);
  });

  const load = (id: string | null, preset: unknown, options: { recover?: boolean; keepUrl?: boolean; flush?: boolean } = {}) => {
    if (options.flush === false) keeper.cancel();
    else keeper.leave();
    doc.open(id, preset);
    external.reset();
    fillPicker();
    if (!(doc.locked && banner.topic === "waiting")) banner.hide();
    nameInput.value = doc.draft.name;
    presetSelect.value = id ?? "";
    markDirty(false);
    runtimeProblems = [];
    lastGood = null;
    reference?.setPreset(null);
    updateButtons();
    showTab(view);
    runCheck();
    if ((id || guide) && !options.keepUrl) history.replaceState(null, "", presetAddress(location.href, id));
    if (!id || options.recover === false || doc.locked) return;
    const recovery = recoveryFor(drafts.get(id), doc.draft.json, (json) => fullCheck(json, `studio:${id}`).ok);
    if (recovery.kind === "none") {
      drafts.clear(id);
      return;
    }
    applyDraftText(recovery.draft.json);
    drafts.acknowledge(recovery.draft);
    const broken = recovery.kind === "broken";
    banner.show({
      topic: "recovery",
      tone: broken ? "warn" : "info",
      text: t.t(broken ? "studio.recovered_broken" : "studio.recovered"),
      actions: [{ label: t.t(broken ? "studio.discard_draft" : "studio.revert"), run: () => revertTo(id) }],
    });
  };
  const resolvePending = (keepUrl: boolean) => {
    if (!doc.locked) return;
    doc.locked = false;
    banner.hide("waiting");
    load(fallback.id, fallback.preset, { keepUrl });
  };
  const fillPicker = () => {
    const selected = presetSelect.value || doc.baseId;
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
    if (doc.baseId && !library.find(doc.baseId)) {
      const option = element("option", "", doc.draft.name || doc.baseId);
      option.value = doc.baseId;
      yours.append(option);
    }
    const untitled = element("option", "", t.t("studio.untitled"));
    untitled.value = "";
    untitled.disabled = true;
    presetSelect.replaceChildren(
      ...(doc.baseId === null ? [untitled] : []),
      group(t.t("studio.group_bundled"), library.entries.filter((e) => e.bundled)),
      ...(yours.children.length > 0 ? [yours] : []),
    );
    presetSelect.value = doc.baseId === null ? "" : (selected ?? "");
  };
  const confirmLeave = async (): Promise<boolean> => {
    const left = keeper.leave();
    if (leaveIsSafe(left, doc)) return true;
    const message = t.t(left === "conflict" ? "studio.discard_conflict" : "studio.discard");
    if (!guide) return confirm(message);
    return confirmDialog(overlay, { title: t.t("studio.leave_title"), message, confirm: t.t("studio.leave_confirm"), cancel: t.t("studio.cancel") });
  };
  const unlock = () => {
    if (!doc.locked) return;
    doc.locked = false;
    banner.hide("waiting");
  };
  let switching = false;
  const switchTo = async (open: () => void) => {
    if (switching) return;
    switching = true;
    try {
      if (!(await confirmLeave())) return;
      unlock();
      open();
    } finally {
      switching = false;
    }
  };
  presetSelect.addEventListener("change", () => {
    const entry = library.find(presetSelect.value);
    presetSelect.value = doc.baseId ?? "";
    if (!entry) return;
    void switchTo(() => load(entry.id, entry.preset, { flush: false }));
  });
  newButton.addEventListener("click", () => {
    void chooseTemplate(overlay, t, TEMPLATES).then((template) => {
      if (!template) return;
      void switchTo(() => load(null, template.build(t.t(template.name), t.t(template.description), (key) => t.t(key)), { flush: false }));
    });
  });
  nameInput.addEventListener("input", () => {
    if (!doc.editable || !doc.draft.setName(nameInput.value)) {
      nameInput.value = doc.draft.name;
      return;
    }
    if (tab === "json") editor.value = doc.draft.json;
    markDirty();
    scheduleCheck();
  });

  let store: PresetApi | null = null;
  let storeReady = false;
  const updateButtons = () => {
    const canStore = store !== null && storeReady;
    const baseId = doc.baseId;
    saveAsButton.disabled = !canStore || doc.locked;
    importButton.disabled = doc.locked;
    saveButton.disabled = !canStore || doc.locked || !baseId || !editable.has(baseId);
    saveButton.title = baseId?.startsWith("bundled:") ? t.t("studio.read_only") : "";
    connection.textContent = canStore ? t.t("studio.connected_short") : t.t("studio.offline");
    connection.title = canStore ? t.t("studio.connected") : t.t("studio.no_store");
    connection.dataset["state"] = canStore ? "on" : "off";
    connectButton.hidden = canStore || context.mode !== "route";
    connection.hidden = !connectButton.hidden;
  };
  let saving = false;
  const saveWith = async (target: "current" | "new") => {
    if (!store || saving || doc.locked) return;
    const id = target === "current" ? doc.baseId : null;
    const result = checkDraft(doc.draft.json, { capabilities });
    if (!result.ok) {
      checkProblems = [...result.diagnostics];
      showDiagnostics();
      return;
    }
    const value = doc.draft.value;
    if (!value) return;
    const body = structuredClone(value);
    const stamp = doc.stamp();
    saving = true;
    try {
      const saved = await store.save(body, id);
      editable = new Set([...editable, saved.id]);
      await library.refresh(store, saved.id);
      const settled = doc.settleSave(stamp, saved.id, body, drafts);
      fillPicker();
      if (settled !== "stale") {
        banner.hide("recovery");
        banner.hide("import");
        markDirty(false);
        presetSelect.value = saved.id;
        if (settled === "edited") persistDraft();
        const url = new URL(location.href);
        url.searchParams.set("preset", saved.id);
        history.replaceState(null, "", url);
      }
      updateButtons();
      summary.textContent = t.t("studio.saved", saved.meta.name);
    } catch (error) {
      summary.textContent = t.t("studio.save_failed", errorMessage(error));
      summary.dataset["level"] = "error";
    } finally {
      saving = false;
    }
  };
  bindSaveShortcut(
    window,
    () => ({
      connected: store !== null && storeReady && !doc.locked,
      editable: doc.baseId !== null && editable.has(doc.baseId),
      gated: root.hidden !== false,
      modal: modalOpen(overlay),
    }),
    (action) => {
      if (action === "save") void saveWith("current");
      else if (action === "save_as") void saveWith("new");
      else {
        summary.textContent = t.t("studio.no_store");
        summary.dataset["level"] = "warning";
      }
    },
  );
  saveButton.addEventListener("click", () => void saveWith("current"));
  saveAsButton.addEventListener("click", () => void saveWith("new"));
  const importFile = async (file: File) => {
    if (doc.locked) return;
    let result;
    try {
      result = await readImport(file, { capabilities, id: "studio:import" });
    } catch {
      banner.show({ topic: "import", tone: "warn", text: t.t("studio.import_failed", file.name) });
      return;
    }
    if (!result.ok) {
      const text =
        result.error === "too_large"
          ? t.t("studio.import_too_large", file.name, result.detail)
          : result.error === "invalid_json"
            ? t.t("studio.import_invalid_json", file.name, result.detail)
            : t.t("studio.import_invalid", file.name, result.detail);
      banner.show({ topic: "import", tone: "warn", text });
      return;
    }
    const preset = result.preset;
    if (doc.locked) return;
    await switchTo(() => {
      load(null, preset, { flush: false });
      markDirty();
      banner.show({ topic: "import", tone: "info", text: t.t("studio.import_done", preset.meta.name || file.name) });
    });
  };
  if (guide) {
    importButton.addEventListener("click", () => importInput.click());
    importInput.addEventListener("change", () => {
      const file = importInput.files?.[0];
      importInput.value = "";
      if (file) void importFile(file);
    });
    bindFileDrop(root, (file) => void importFile(file), () => !modalOpen(overlay) && !switching && !doc.locked);
  }
  exportButton.addEventListener("click", () => {
    const body = doc.draft.value;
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
    keeper.leave();
    if (doc.dirty) event.preventDefault();
  });
  window.addEventListener("pagehide", () => keeper.leave());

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
  const resampler = new AnalysisResampler();
  const freshness = new Freshness();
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
  const clearFeatures = () => {
    features = SILENT_FEATURES;
    waveform = new Float32Array(WAVEFORM_POINTS * 2);
    spectrum = new Float32Array(SPECTRUM_BINS);
    tempoBpm = null;
  };
  const resetAudio = () => {
    waveforms.clear();
    resampler.reset();
    freshness.clear();
    serverBeats.clear();
    rate.reset();
    beat.reset();
    beatSource.reset();
    clearFeatures();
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
      if (wanted && wanted !== doc.baseId && !doc.dirty) {
        const entry = library.find(wanted);
        const record = entry ? null : await api.get(wanted).catch(() => null);
        if (store !== api) return;
        const found = entry ? { id: entry.id, preset: entry.preset } : record ? { id: record.id, preset: record.preset } : null;
        if (found && (doc.locked || !doc.dirty)) {
          doc.locked = false;
          load(found.id, found.preset);
        } else resolvePending(false);
      } else resolvePending(true);
    } catch (error) {
      console.warn("Preset store unavailable", error);
      storeReady = false;
      updateButtons();
      resolvePending(true);
    }
  };
  const connect = (token: string | null) => {
    const previous = feed;
    feed = null;
    previous?.stop();
    liveArtwork = null;
    let synced = false;
    const client: PhysualizerFeed = new PhysualizerFeed({
      url: physualizerFeedUrl(location, context.mode),
      token,
      player: context.player,
      features: serverFeatureTypes(flags),
      handlers: {
        onWaveform: (frame) => {
          for (const block of resampler.push(waveformChannels(frame), frame.sampleRate, frame.endUs)) waveforms.push(block);
        },
        onFeature: (frame) => {
          if (audio === "live") send({ type: "feature", frame });
        },
        onBeat: (frame) => {
          beatSource.noteServerBeat();
          serverBeats.push(frame);
        },
        onStreamReset: () => {
          if (audio === "live") resetAudio();
        },
        onFlags: onServerFlags,
        onDefaults: (received) => serverPolicy.receive(received),
        onArtwork: (frame) => {
          if (feed !== client) return;
          liveArtwork = frame;
          if (audio === "live") void artwork.receive(frame);
        },
        onState: (state) => {
          if (feed !== client) return;
          feedState = state;
          const outcome = feedOutcome(state);
          if (outcome === "needs_token") {
            forgetToken(storage);
            feed = null;
            client.stop();
            store = null;
            storeReady = false;
            updateButtons();
            void askForToken(overlay, storage, t, t.t("token.refused"), true).then((next) => {
              if (next === null) resolvePending(true);
              else connect(next);
            });
            return;
          }
          if (outcome === "failed") resolvePending(true);
          if (outcome !== "ready") synced = false;
          else if (!store) resolvePending(true);
          else if (!synced) {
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
    void askForToken(overlay, storage, t, undefined, true).then((next) => {
      if (next !== null) connect(next);
    });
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
  const storeExpected =
    flags.enabled("feed_physualizer") && flags.enabled("preset_store") && (context.mode !== "route" || rememberedToken(storage) !== null);
  doc.locked = context.preset !== null && !requested && storeExpected;
  load(initial.id, initial.preset, { keepUrl: context.preset !== null && !requested });
  if (doc.locked) banner.show(waitingBanner(t, () => resolvePending(true)));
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
        if (freshness.expired(serverNow)) {
          clearFeatures();
          generation += 1;
          send({ type: "reset" });
        }
        for (const block of waveforms.drainDue(serverNow)) {
          freshness.note(block.timestampUs);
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
    if (root.hidden === false) meters?.update(
      { bass: current.levels.bass.fast, mid: current.levels.mid.fast, treb: current.levels.treb.fast, rms: current.levels.rms.fast },
      beats.pulse,
      beat.count,
      nowMs,
    );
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
      allowShake: !serverPolicy.locked && !(reducedMotion?.matches ?? false),
      track: testTrack,
    });
  };
  requestAnimationFrame(frame);
}

main();
