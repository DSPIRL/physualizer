export interface FlagDefinition {
  readonly default: boolean;
  readonly dependsOn?: readonly string[];
  readonly description: string;
}

export const FLAG_DEFINITIONS = {
  feed_physualizer: {
    default: true,
    description: "Use the Physualizer provider's own audio feed (protocol v1).",
  },
  feed_milkdrop: {
    default: false,
    description: "Use the MilkDrop visualizer relay as the audio feed instead (development source).",
  },
  beat_estimation: {
    default: true,
    description: "Estimate beats from the audio when the server sends none.",
  },
  server_features: {
    default: true,
    description: "Use Music Assistant's spectrum, when available, to keep detail in quiet passages that the waveform alone loses.",
  },
  imported_shaders: {
    default: false,
    description: "Allow presets that were not bundled to run their own shaders.",
  },
  legacy_milkdrop: {
    default: false,
    dependsOn: ["preset_store"],
    description: "Play imported MilkDrop (Butterchurn) presets, run in an isolated worker, and offer their import.",
  },
  preset_store: {
    default: true,
    description: "Keep presets, favourites and display settings in the server's shared preset store.",
  },
  particles: {
    default: true,
    description: "Run particle emitters in presets.",
  },
  text_labels: {
    default: true,
    description: "Show text labels, such as the track title, in presets.",
  },
  spectrogram: {
    default: true,
    description: "Give preset shaders the last few seconds of the spectrum, for waterfall views.",
  },
  hud: {
    default: true,
    description: "Show the auto-hiding controls, keyboard shortcuts, help and swipe gestures.",
  },
  embed_mode: {
    default: true,
    description: "Honour embed=1: a compact, transparent page without controls, for dashboard cards.",
  },
  safe_mode: {
    default: true,
    description: "Offer Safe Mode: bundled presets only, fewer flashes and no camera shake; on with prefers-reduced-motion. It reduces flashes and motion but cannot guarantee protection against all flashing patterns.",
  },
  tap_sync: {
    default: true,
    dependsOn: ["hud"],
    description: "Offer the tap-to-sync helper for the display's sync offset.",
  },
  customizer: {
    default: true,
    dependsOn: ["hud"],
    description: "Offer the Customizer for a preset's declared params, with live preview and Save as.",
  },
  preset_browser: {
    default: true,
    dependsOn: ["hud"],
    description: "Offer the preset picker: search, descriptions, intensity and favourites, opened from the preset name.",
  },
  onboarding: {
    default: true,
    dependsOn: ["hud"],
    description: "Show first-run hints once per device: player following, browsing presets and the shortcut list.",
  },
  player_picker: {
    default: true,
    dependsOn: ["hud"],
    description: "Offer a chooser for the player to show, with Follow playback as the default.",
  },
  server_defaults: {
    default: true,
    description: "Start from the server-wide display defaults in the plugin settings, beneath the display's own choices.",
  },
  settings_reset: {
    default: true,
    dependsOn: ["hud", "server_defaults"],
    description: "Offer Reset to server defaults in the display settings: clear this display's own switching, start preset, Safe Mode and low power choices.",
  },
  studio: {
    default: true,
    description: "Offer the authoring Studio (desktop browsers only): code and shader editors, test audio and input sliders.",
  },
  studio_listen: {
    default: true,
    dependsOn: ["studio"],
    description: "Let the Studio play its test loops aloud.",
  },
  studio_guide: {
    default: true,
    dependsOn: ["studio"],
    description: "Help newcomers in the Studio: starter templates, audio meters, a quick reference, a Params tab and file import.",
  },
  ingress: {
    default: true,
    description: "Connect through Home Assistant Ingress, signed in by Home Assistant, when the page is opened there.",
  },
  frame_feed: {
    default: true,
    description: "In the Music Assistant app's page frame, reach the track, artwork, player choice and preset store over the app's relayed requests.",
  },
  app_audio: {
    default: true,
    description: "In the Music Assistant app's page frame, take the audio from the app's own visualizer connection; off streams it over the relayed requests.",
  },
  app_player: {
    default: true,
    dependsOn: ["app_audio"],
    description: "In the app's page frame, while following the app, show the track, artwork and status of the player the app says it watches, however many play.",
  },
  frame_polling: {
    default: true,
    dependsOn: ["frame_feed"],
    description: "In the app's page frame, poll for the track, artwork and preset changes when the app cannot stream the relayed requests, as over Remote Access.",
  },
  low_power: {
    default: false,
    description: "Save power: 30 fps cap, reduced resolution, 8-bit render targets and a slower idle cadence.",
  },
  debug_hud: {
    default: false,
    description: "Show feed, clock and audio feature diagnostics on screen.",
  },
} as const satisfies Record<string, FlagDefinition>;

export type FlagName = keyof typeof FLAG_DEFINITIONS;

export type FlagOverrides = Partial<Record<string, boolean>>;

export interface Flags {
  enabled(name: FlagName): boolean;
  readonly values: Readonly<Record<FlagName, boolean>>;
}

export function parseFlagParam(param: string | null): FlagOverrides {
  const overrides: FlagOverrides = {};
  for (const raw of (param ?? "").split(",")) {
    const token = raw.trim();
    if (!token) continue;
    const off = token.startsWith("-");
    overrides[off ? token.slice(1) : token] = !off;
  }
  return overrides;
}

export function resolveValues(
  definitions: Readonly<Record<string, FlagDefinition>>,
  layers: readonly FlagOverrides[],
): Record<string, boolean> {
  const values: Record<string, boolean> = {};
  for (const [name, definition] of Object.entries(definitions)) {
    let value = definition.default;
    for (const layer of layers) {
      const override = layer[name];
      if (override !== undefined) value = override;
    }
    values[name] = value;
  }
  let changed = true;
  while (changed) {
    changed = false;
    for (const [name, definition] of Object.entries(definitions)) {
      const deps = definition.dependsOn ?? [];
      if (values[name] && deps.some((dep) => !values[dep])) {
        values[name] = false;
        changed = true;
      }
    }
  }
  return values;
}

export function resolveFlags(...layers: FlagOverrides[]): Flags {
  const values = resolveValues(FLAG_DEFINITIONS, layers) as Record<FlagName, boolean>;
  return { values, enabled: (name) => values[name] };
}

export const SERVER_FLAGS_KEY = "physualizer.server_flags";
export const DISPLAY_FLAGS_KEY = "physualizer.display_flags";

type FlagStorage = Pick<Storage, "getItem" | "setItem">;

function knownFlags(value: unknown): FlagOverrides {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return {};
  const known: FlagOverrides = {};
  for (const name of Object.keys(FLAG_DEFINITIONS).sort()) {
    const on = (value as Record<string, unknown>)[name];
    if (typeof on === "boolean") known[name] = on;
  }
  return known;
}

function storedFlags(storage: Pick<Storage, "getItem"> | null, key: string): FlagOverrides {
  try {
    return knownFlags(JSON.parse(storage?.getItem(key) ?? "{}"));
  } catch {
    return {};
  }
}

export function storedServerFlags(storage: Pick<Storage, "getItem"> | null): FlagOverrides {
  return storedFlags(storage, SERVER_FLAGS_KEY);
}

export function injectedServerFlags(storage: FlagStorage | null, injected: unknown): FlagOverrides {
  if (injected === undefined) return storedServerFlags(storage);
  const flags = knownFlags(injected);
  try {
    storage?.setItem(SERVER_FLAGS_KEY, JSON.stringify(flags));
  } catch {
    return flags;
  }
  return flags;
}

export function storedDisplayFlags(storage: Pick<Storage, "getItem"> | null): FlagOverrides {
  return storedFlags(storage, DISPLAY_FLAGS_KEY);
}

export function storeDisplayFlag(storage: FlagStorage | null, name: FlagName, on: boolean): boolean {
  const text = JSON.stringify({ ...storedDisplayFlags(storage), [name]: on });
  try {
    if (!storage) return false;
    storage.setItem(DISPLAY_FLAGS_KEY, text);
    return storage.getItem(DISPLAY_FLAGS_KEY) === text;
  } catch {
    return false;
  }
}

export function adoptServerFlags(storage: FlagStorage | null, applied: Flags, url: FlagOverrides, received: unknown, display: FlagOverrides = {}): boolean {
  const flags = knownFlags(received);
  const text = JSON.stringify(flags);
  try {
    if (!storage) return false;
    storage.setItem(SERVER_FLAGS_KEY, text);
    if (storage.getItem(SERVER_FLAGS_KEY) !== text) return false;
  } catch {
    return false;
  }
  const next = resolveFlags(flags, display, url).values;
  return (Object.keys(next) as FlagName[]).some((name) => next[name] !== applied.values[name]);
}
