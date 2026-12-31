import type { DisplaySettings, PresetList, PresetRecord } from "../presets/api";
import { validatePreset } from "./format";
import { migrate } from "./migrate";
import type { SwitchSettings } from "./policy";
import { sanitizeSwitch } from "./policy";
import type { PresetEntry } from "./runtime";

const SYNC_CONCURRENCY = 4;

export interface LibraryApi {
  list(): Promise<PresetList>;
  get(id: string): Promise<PresetRecord>;
}

export type EntryResult = { readonly ok: true; readonly entry: PresetEntry } | { readonly ok: false; readonly message: string };

export function entryFromBody(id: string, body: unknown): EntryResult {
  const migrated = migrate(body);
  if (!migrated.ok) return { ok: false, message: migrated.message };
  const result = validatePreset(migrated.value);
  if (!result.ok) return { ok: false, message: result.errors.slice(0, 3).map((e) => `${e.path} ${e.message}`).join("; ") };
  return { ok: true, entry: { id, bundled: false, preset: result.preset } };
}

export function entryFromRecord(record: PresetRecord): EntryResult {
  return entryFromBody(record.id, record.preset);
}

interface Cached {
  readonly updated: number | null;
  readonly entry: PresetEntry | null;
  readonly editable: boolean;
}

export class PresetLibrary {
  private readonly user = new Map<string, Cached>();
  private readonly problemMap = new Map<string, string>();
  private favouriteIds = new Set<string>();
  private generation = 0;
  private readonly removals = new Map<string, number>();

  constructor(
    private readonly bundled: readonly PresetEntry[],
    private readonly onChange: () => void = () => {},
  ) {}

  get entries(): readonly PresetEntry[] {
    const user = [...this.user.values()]
      .flatMap((c) => (c.entry ? [c.entry] : []))
      .sort((a, b) => a.preset.meta.name.localeCompare(b.preset.meta.name));
    return [...this.bundled, ...user];
  }

  editable(id: string): boolean {
    return this.user.get(id)?.editable === true;
  }

  get favourites(): ReadonlySet<string> {
    return this.favouriteIds;
  }

  get problems(): ReadonlyMap<string, string> {
    return this.problemMap;
  }

  find(id: string | null): PresetEntry | undefined {
    return id === null ? undefined : this.entries.find((e) => e.id === id);
  }

  setFavourites(ids: readonly string[]): void {
    this.favouriteIds = new Set(ids);
    this.onChange();
  }

  remove(id: string): void {
    this.removals.set(id, (this.removals.get(id) ?? 0) + 1);
    this.problemMap.delete(id);
    if (this.user.delete(id)) this.onChange();
  }

  async sync(api: LibraryApi): Promise<void> {
    const generation = ++this.generation;
    const list = await api.list();
    if (generation !== this.generation) return;
    const listed = list.presets.filter((p) => p.source === "user");
    const ids = new Set(listed.map((p) => p.id));
    for (const id of [...this.user.keys()]) if (!ids.has(id)) this.user.delete(id);
    for (const id of [...this.problemMap.keys()]) if (!ids.has(id)) this.problemMap.delete(id);
    this.favouriteIds = new Set(list.favourites);
    for (const summary of listed) {
      const cached = this.user.get(summary.id);
      if (cached && cached.editable !== summary.editable) this.user.set(summary.id, { ...cached, editable: summary.editable });
    }
    const stale = listed.filter((p) => !this.user.has(p.id) || this.user.get(p.id)?.updated !== p.updated);
    const queue = stale.map((p) => p.id);
    const worker = async () => {
      for (let id = queue.shift(); id !== undefined && generation === this.generation; id = queue.shift()) {
        await this.load(api, id, generation);
      }
    };
    await Promise.all(Array.from({ length: Math.min(SYNC_CONCURRENCY, stale.length) }, worker));
    if (generation === this.generation) this.onChange();
  }

  async refresh(api: LibraryApi, id: string): Promise<void> {
    if (!id.startsWith("user:")) return;
    await this.load(api, id, this.generation);
    this.onChange();
  }

  private async load(api: LibraryApi, id: string, generation: number): Promise<void> {
    const removals = this.removals.get(id) ?? 0;
    const current = () => generation === this.generation && removals === (this.removals.get(id) ?? 0);
    let record: PresetRecord;
    try {
      record = await api.get(id);
    } catch (error) {
      if (current()) this.problemMap.set(id, error instanceof Error ? error.message : String(error));
      return;
    }
    if (!current()) return;
    const result = entryFromRecord(record);
    this.user.set(id, { updated: record.updated, entry: result.ok ? result.entry : null, editable: record.editable });
    if (result.ok) this.problemMap.delete(id);
    else this.problemMap.set(id, result.message);
  }
}

export function switchFromDisplay(display: DisplaySettings, current: SwitchSettings): SwitchSettings {
  return sanitizeSwitch({
    mode: display.mode,
    intervalSec: display.timer_seconds,
    random: current.random,
    favouritesOnly: display.favourites_only,
  });
}
