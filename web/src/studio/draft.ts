import type { EditorTab, ShaderTab } from "./diagnostics";

type Json = Record<string, unknown>;

const isObject = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);

export function draftText(value: unknown): string {
  return JSON.stringify(value, null, 2) + "\n";
}

export class Draft {
  private jsonText: string;
  private parsed: Json | null;

  constructor(value: unknown) {
    this.parsed = isObject(value) ? structuredClone(value) : null;
    this.jsonText = draftText(value);
  }

  get json(): string {
    return this.jsonText;
  }

  get value(): Json | null {
    return this.parsed;
  }

  get editable(): boolean {
    return this.parsed !== null;
  }

  get name(): string {
    const meta = this.parsed?.["meta"];
    const name = isObject(meta) ? meta["name"] : undefined;
    return typeof name === "string" ? name : "";
  }

  text(tab: EditorTab): string {
    if (tab === "json") return this.jsonText;
    if (tab === "code") {
      const code = this.parsed?.["code"];
      return typeof code === "string" ? code : "";
    }
    const shader = this.layer(tab)?.["shader"];
    return typeof shader === "string" ? shader : "";
  }

  hasLayer(tab: ShaderTab): boolean {
    return this.layer(tab) !== null;
  }

  setText(tab: EditorTab, text: string): boolean {
    if (tab === "json") {
      this.jsonText = text;
      try {
        const value: unknown = JSON.parse(text);
        this.parsed = isObject(value) ? value : null;
      } catch {
        this.parsed = null;
      }
      return this.parsed !== null;
    }
    const value = this.parsed;
    if (!value) return false;
    if (tab === "code") {
      if (text) value["code"] = text;
      else delete value["code"];
    } else this.setShader(value, tab, text);
    this.jsonText = draftText(value);
    return true;
  }

  setName(name: string): boolean {
    const value = this.parsed;
    if (!value) return false;
    value["meta"] = { ...(isObject(value["meta"]) ? value["meta"] : {}), name };
    this.jsonText = draftText(value);
    return true;
  }

  private layer(tab: ShaderTab): Json | null {
    const layers = this.parsed?.["layers"];
    const layer = isObject(layers) ? layers[tab] : undefined;
    return isObject(layer) ? layer : null;
  }

  private setShader(value: Json, tab: ShaderTab, text: string): void {
    const existing = value["layers"];
    const layers: Json = isObject(existing) ? existing : {};
    value["layers"] = layers;
    const layer = isObject(layers[tab]) ? layers[tab] : null;
    if (text) {
      if (layer) layer["shader"] = text;
      else layers[tab] = { shader: text };
      return;
    }
    if (!layer) return;
    if (tab === "feedback") delete layer["shader"];
    else delete layers[tab];
  }
}

export const DRAFT_KEY_PREFIX = "physualizer.studio.draft:";

export interface StoredDraft {
  readonly base: string;
  readonly json: string;
  readonly savedAt: number;
  readonly writer: string;
}

export type DraftStorage = Pick<Storage, "getItem" | "setItem" | "removeItem"> & Partial<Pick<Storage, "key" | "length">>;
export type PutResult = "ok" | "conflict" | "failed";
export const MAX_DRAFT_TOMBSTONES = 64;
export const DRAFT_CLOCK_KEY = "physualizer.studio.draft_clock";

interface Entry extends StoredDraft {
  readonly deleted: boolean;
}

const randomWriter = (): string => {
  try {
    return crypto.randomUUID();
  } catch {
    return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
  }
};

function parseEntry(base: string, raw: string): Entry | null {
  try {
    const value: unknown = JSON.parse(raw);
    if (!isObject(value) || value["base"] !== base) return null;
    const deleted = value["deleted"] === true;
    if (!deleted && typeof value["json"] !== "string") return null;
    const savedAt = typeof value["savedAt"] === "number" && Number.isFinite(value["savedAt"]) ? value["savedAt"] : 0;
    const writer = typeof value["writer"] === "string" ? value["writer"] : "";
    return { base, json: deleted ? "" : (value["json"] as string), savedAt, writer, deleted };
  } catch {
    return null;
  }
}

const live = (entry: Entry): StoredDraft => ({ base: entry.base, json: entry.json, savedAt: entry.savedAt, writer: entry.writer });

export class DraftStore {
  private readonly seen = new Map<string, number>();
  private highestSeen = 0;

  constructor(
    private readonly storage: DraftStorage | null,
    private readonly now: () => number = () => Date.now(),
    readonly writer: string = randomWriter(),
  ) {}

  get available(): boolean {
    return this.storage !== null;
  }

  private read(base: string): Entry | null | undefined {
    let raw: string | null = null;
    try {
      raw = this.storage?.getItem(DRAFT_KEY_PREFIX + base) ?? null;
    } catch {
      return undefined;
    }
    if (raw === null) return null;
    const entry = parseEntry(base, raw);
    if (!entry) this.remove(base);
    return entry;
  }

  private remove(base: string): void {
    try {
      this.storage?.removeItem(DRAFT_KEY_PREFIX + base);
    } catch {
      return;
    }
  }

  private seenAt(base: string): number {
    return this.seen.get(base) ?? Number.NEGATIVE_INFINITY;
  }

  private owns(entry: Entry): boolean {
    return entry.deleted || entry.writer === this.writer || entry.savedAt <= this.seenAt(entry.base);
  }

  private note(base: string, savedAt: number): void {
    this.seen.set(base, Math.max(savedAt, this.seen.get(base) ?? 0));
    this.highestSeen = Math.max(this.highestSeen, savedAt);
  }

  private highWater(): number {
    try {
      const value = Number(this.storage?.getItem(DRAFT_CLOCK_KEY) ?? 0);
      return Number.isFinite(value) ? value : 0;
    } catch {
      return 0;
    }
  }

  private raise(savedAt: number): void {
    if (savedAt <= this.highWater()) return;
    try {
      this.storage?.setItem(DRAFT_CLOCK_KEY, String(savedAt));
    } catch {
      return;
    }
  }

  private next(base: string, existing: Entry | null): number {
    return Math.max(this.now(), (existing?.savedAt ?? 0) + 1, (this.seen.get(base) ?? 0) + 1, this.highWater() + 1, this.highestSeen + 1);
  }

  private write(base: string, value: Record<string, unknown>, savedAt: number): boolean {
    try {
      this.storage?.setItem(DRAFT_KEY_PREFIX + base, JSON.stringify({ base, ...value, savedAt, writer: this.writer }));
    } catch {
      return false;
    }
    this.raise(savedAt);
    this.note(base, savedAt);
    return true;
  }

  private prune(): void {
    const storage = this.storage;
    if (!storage?.key || storage.length === undefined) return;
    const tombstones: Entry[] = [];
    try {
      for (let i = 0; i < storage.length; i++) {
        const key = storage.key(i);
        if (!key?.startsWith(DRAFT_KEY_PREFIX)) continue;
        const raw = storage.getItem(key);
        const entry = raw === null ? null : parseEntry(key.slice(DRAFT_KEY_PREFIX.length), raw);
        if (entry?.deleted) tombstones.push(entry);
      }
    } catch {
      return;
    }
    tombstones.sort((a, b) => a.savedAt - b.savedAt);
    for (const scanned of tombstones.slice(0, Math.max(0, tombstones.length - MAX_DRAFT_TOMBSTONES))) {
      const current = this.read(scanned.base);
      if (!current?.deleted || current.savedAt !== scanned.savedAt || current.writer !== scanned.writer) continue;
      this.raise(scanned.savedAt);
      if (this.highWater() < scanned.savedAt) continue;
      this.remove(scanned.base);
    }
  }

  get(base: string): StoredDraft | null {
    const entry = this.read(base) ?? null;
    this.note(base, entry?.savedAt ?? 0);
    return entry && !entry.deleted ? live(entry) : null;
  }

  acknowledge(record: StoredDraft): void {
    this.note(record.base, record.savedAt);
  }

  put(base: string, json: string): PutResult {
    if (!this.storage) return "failed";
    const existing = this.read(base);
    if (existing === undefined) return "failed";
    if (existing && !this.owns(existing)) return "conflict";
    if (existing && !existing.deleted && existing.json === json && existing.writer === this.writer) return "ok";
    return this.write(base, { json }, this.next(base, existing)) ? "ok" : "failed";
  }

  clear(base: string, onlyJson?: string): boolean {
    const existing = this.read(base);
    if (existing === undefined) return false;
    if (!existing || existing.deleted) return true;
    if (!this.owns(existing) || (onlyJson !== undefined && existing.json !== onlyJson)) return false;
    if (!this.write(base, { deleted: true }, this.next(base, existing))) {
      this.remove(base);
      return true;
    }
    this.prune();
    return true;
  }

  foreign(key: string | null, value: string | null): StoredDraft | null {
    if (!key?.startsWith(DRAFT_KEY_PREFIX) || value === null) return null;
    const entry = parseEntry(key.slice(DRAFT_KEY_PREFIX.length), value);
    if (!entry || entry.deleted || entry.writer === this.writer) return null;
    return entry.savedAt > this.seenAt(entry.base) ? live(entry) : null;
  }
}

export type Recovery =
  | { readonly kind: "none" }
  | { readonly kind: "recovered"; readonly draft: StoredDraft }
  | { readonly kind: "broken"; readonly draft: StoredDraft };

export function recoveryFor(stored: StoredDraft | null, presetText: string, valid: (json: string) => boolean): Recovery {
  if (!stored || stored.json === presetText) return { kind: "none" };
  let healthy = false;
  try {
    healthy = valid(stored.json);
  } catch {
    healthy = false;
  }
  return healthy ? { kind: "recovered", draft: stored } : { kind: "broken", draft: stored };
}
