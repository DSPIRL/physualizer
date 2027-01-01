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

export const SERVER_POLICY_ID = "server-policy";

export interface InjectedPolicy {
  readonly defaults: unknown;
}

export function injectedPolicy(doc: Pick<Document, "getElementById">): InjectedPolicy | null {
  const text = doc.getElementById(SERVER_POLICY_ID)?.textContent;
  if (!text) return null;
  try {
    const body: unknown = JSON.parse(text);
    return typeof body === "object" && body !== null && "defaults" in body ? { defaults: body.defaults } : null;
  } catch {
    return null;
  }
}

export interface PolicyHandlers {
  readonly lock: (locked: boolean) => void;
  readonly first?: (defaults: ServerDefaults | null) => void;
  readonly changed?: () => void;
}

export class ServerPolicy {
  private known: ServerDefaults | null;
  private readonly injected: boolean;
  private holding: { receive(received: unknown): boolean } | null = null;

  constructor(
    private readonly storage: Pick<Storage, "getItem" | "setItem" | "removeItem"> | null,
    private readonly handlers: PolicyHandlers,
    injected: InjectedPolicy | null = null,
  ) {
    this.injected = injected !== null;
    if (injected) adoptServerDefaults(storage, null, injected.defaults);
    this.known = injected ? parseServerDefaults(injected.defaults) : storedServerDefaults(storage);
  }

  get defaults(): ServerDefaults | null {
    return this.known;
  }

  get locked(): boolean {
    return this.known?.safeMode === "always";
  }

  hold(reveal: () => void, waitMs = FIRST_DEFAULTS_WAIT_MS): boolean {
    if (this.known || this.injected) return false;
    this.holding = holdForDefaults(
      (received) => {
        this.handlers.first?.(parseServerDefaults(received));
        reveal();
      },
      reveal,
      waitMs,
    );
    return true;
  }

  receive(received: unknown): void {
    const stored = adoptServerDefaults(this.storage, this.known, received);
    const wasLocked = this.locked;
    this.known = parseServerDefaults(received);
    if (this.locked !== wasLocked) this.handlers.lock(this.locked);
    if (this.holding?.receive(received)) return;
    if (stored) this.handlers.changed?.();
  }
}

export function guardStage(
  stage: { setFlashLimit(enabled: boolean): void },
  storage: Pick<Storage, "getItem" | "setItem" | "removeItem"> | null,
  onLock: (locked: boolean) => void = () => undefined,
  injected: InjectedPolicy | null = null,
): ServerPolicy {
  const lock = (locked: boolean) => {
    stage.setFlashLimit(locked);
    onLock(locked);
  };
  const policy = new ServerPolicy(storage, { lock }, injected);
  lock(policy.locked);
  return policy;
}
