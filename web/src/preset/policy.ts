export type SwitchMode = "manual" | "timer" | "track" | "downbeat";

export interface SwitchSettings {
  readonly mode: SwitchMode;
  readonly intervalSec: number;
  readonly random: boolean;
  readonly favouritesOnly: boolean;
}

export const DEFAULT_SWITCH: SwitchSettings = Object.freeze({
  mode: "manual",
  intervalSec: 60,
  random: true,
  favouritesOnly: false,
});

export interface SwitchEvents {
  readonly downbeat: boolean;
  readonly trackChanged: boolean;
}

const MIN_INTERVAL_SEC = 5;

export function sanitizeSwitch(settings: { readonly mode?: string; readonly intervalSec?: number; readonly random?: boolean; readonly favouritesOnly?: boolean }): SwitchSettings {
  const mode = (["manual", "timer", "track", "downbeat"] as const).includes(settings.mode as SwitchMode)
    ? (settings.mode as SwitchMode)
    : DEFAULT_SWITCH.mode;
  const interval = settings.intervalSec;
  return {
    mode,
    intervalSec:
      typeof interval === "number" && Number.isFinite(interval)
        ? Math.max(MIN_INTERVAL_SEC, Math.min(3_600, interval))
        : DEFAULT_SWITCH.intervalSec,
    random: settings.random ?? DEFAULT_SWITCH.random,
    favouritesOnly: settings.favouritesOnly ?? DEFAULT_SWITCH.favouritesOnly,
  };
}

export function switchingOverridden(url: { readonly mode?: string; readonly intervalSec?: number }): boolean {
  return url.mode !== undefined || url.intervalSec !== undefined;
}

export class SwitchPolicy {
  private elapsed = 0;

  constructor(public settings: SwitchSettings = DEFAULT_SWITCH) {}

  switched(): void {
    this.elapsed = 0;
  }

  update(dtSec: number, events: SwitchEvents): boolean {
    this.elapsed += Number.isFinite(dtSec) && dtSec > 0 ? dtSec : 0;
    const { mode, intervalSec } = this.settings;
    switch (mode) {
      case "manual":
        return false;
      case "timer":
        return this.elapsed >= intervalSec;
      case "track":
        return events.trackChanged && this.elapsed >= MIN_INTERVAL_SEC;
      case "downbeat":
        return events.downbeat && this.elapsed >= intervalSec;
    }
  }

  pick(ids: readonly string[], currentId: string | null, favourites: ReadonlySet<string>, random: () => number = Math.random): string | null {
    const favouritePool = ids.filter((id) => favourites.has(id));
    const pool = this.settings.favouritesOnly && favouritePool.length > 0 ? favouritePool : ids;
    if (pool.length === 0) return null;
    const others = pool.filter((id) => id !== currentId);
    if (others.length === 0) return pool[0] ?? null;
    if (this.settings.random) return others[Math.floor(random() * others.length) % others.length] ?? null;
    const index = currentId === null ? -1 : pool.indexOf(currentId);
    return pool[(index + 1) % pool.length] ?? null;
  }

  successor(ids: readonly string[], removedId: string, favourites: ReadonlySet<string>): string | null {
    const favouritePool = ids.filter((id) => id === removedId || favourites.has(id));
    const pool = this.settings.favouritesOnly && favouritePool.some((id) => id !== removedId) ? favouritePool : ids;
    const index = pool.indexOf(removedId);
    const order = index < 0 ? pool : [...pool.slice(index + 1), ...pool.slice(0, index)];
    return order.find((id) => id !== removedId) ?? null;
  }
}

export function step(ids: readonly string[], currentId: string | null, direction: 1 | -1): string | null {
  if (ids.length === 0) return null;
  const index = currentId === null ? -1 : ids.indexOf(currentId);
  if (index < 0) return ids[direction === 1 ? 0 : ids.length - 1] ?? null;
  return ids[(index + direction + ids.length) % ids.length] ?? null;
}
