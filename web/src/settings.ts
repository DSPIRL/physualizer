import type { SwitchMode } from "./preset/policy";

export type SafePolicy = "off" | "device" | "always";

export interface ServerDefaults {
  readonly preset: string | null;
  readonly mode: SwitchMode;
  readonly intervalSec: number;
  readonly favouritesOnly: boolean;
  readonly safeMode: SafePolicy;
}

export const SERVER_DEFAULTS_KEY = "physualizer.server_defaults";

const SWITCH_MODES: readonly string[] = ["manual", "timer", "track"];
const SAFE_POLICIES: readonly string[] = ["off", "device", "always"];

export function parseServerDefaults(value: unknown): ServerDefaults | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const body = value as Record<string, unknown>;
  const { preset, mode, timer_seconds, favourites_only, safe_mode } = body;
  return {
    preset: typeof preset === "string" && preset ? preset : null,
    mode: SWITCH_MODES.includes(mode as string) ? (mode as SwitchMode) : "manual",
    intervalSec: typeof timer_seconds === "number" && Number.isInteger(timer_seconds) ? timer_seconds : 60,
    favouritesOnly: favourites_only === true,
    safeMode: SAFE_POLICIES.includes(safe_mode as string) ? (safe_mode as SafePolicy) : "device",
  };
}

export function storedServerDefaults(storage: Pick<Storage, "getItem"> | null): ServerDefaults | null {
  try {
    return parseServerDefaults(JSON.parse(storage?.getItem(SERVER_DEFAULTS_KEY) ?? "null"));
  } catch {
    return null;
  }
}

export function adoptServerDefaults(storage: Pick<Storage, "getItem" | "setItem" | "removeItem"> | null, applied: ServerDefaults | null, received: unknown): boolean {
  const next = parseServerDefaults(received);
  try {
    if (!storage) return false;
    if (next) storage.setItem(SERVER_DEFAULTS_KEY, JSON.stringify(received));
    else storage.removeItem(SERVER_DEFAULTS_KEY);
    if (JSON.stringify(storedServerDefaults(storage)) !== JSON.stringify(next)) return false;
  } catch {
    return false;
  }
  return JSON.stringify(next) !== JSON.stringify(applied);
}

export function withServerSwitch<T extends { readonly mode?: string; readonly intervalSec?: number; readonly favouritesOnly?: boolean }>(
  url: T,
  defaults: ServerDefaults | null,
): T {
  if (!defaults) return url;
  const defined = Object.fromEntries(Object.entries(url).filter(([, value]) => value !== undefined));
  return { mode: defaults.mode, intervalSec: defaults.intervalSec, favouritesOnly: defaults.favouritesOnly, ...defined } as T;
}

export function startPreset(url: string | null, defaults: ServerDefaults | null, allowed: (id: string | null) => boolean, fallback: string): string {
  if (url && allowed(url)) return url;
  if (defaults?.preset && allowed(defaults.preset)) return defaults.preset;
  return fallback;
}

export const FIRST_DEFAULTS_WAIT_MS = 2_000;

export function holdForDefaults(onHello: (received: unknown) => void, onTimeout: () => void, waitMs = FIRST_DEFAULTS_WAIT_MS): { receive(received: unknown): boolean } {
  let waiting = true;
  const timer = setTimeout(() => {
    if (!waiting) return;
    waiting = false;
    onTimeout();
  }, waitMs);
  return {
    receive(received) {
      if (!waiting) return false;
      waiting = false;
      clearTimeout(timer);
      onHello(received);
      return true;
    },
  };
}
