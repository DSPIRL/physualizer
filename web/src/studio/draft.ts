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

  setParamDefault(id: string, value: unknown): boolean {
    const params = this.parsed?.["params"];
    const decl = isObject(params) ? params[id] : undefined;
    if (!isObject(decl) || !this.parsed) return false;
    decl["default"] = Array.isArray(value) ? [...value] : value;
    this.jsonText = draftText(this.parsed);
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
export const LEGACY_DRAFT_CLOCK_KEY = "physualizer.studio.draft_clock";
export const DRAFT_FUTURE_LIMIT_MS = 365 * 24 * 60 * 60 * 1000;
export const DRAFT_TOMBSTONE_MAX_AGE_MS = 90 * 24 * 60 * 60 * 1000;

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

export function validRevision(value: unknown, now: number): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= now + DRAFT_FUTURE_LIMIT_MS;
}

function parseEntry(base: string, raw: string, now: number): Entry | "ignored" | null {
  try {
    const value: unknown = JSON.parse(raw);
    if (!isObject(value) || value["base"] !== base) return null;
    const deleted = value["deleted"] === true;
    const valid = validRevision(value["savedAt"], now);
    if (deleted && !valid) return "ignored";
    if (!deleted && typeof value["json"] !== "string") return null;
    const savedAt = valid ? (value["savedAt"] as number) : 0;
    const writer = typeof value["writer"] === "string" ? value["writer"] : "";
    return { base, json: deleted ? "" : (value["json"] as string), savedAt, writer, deleted };
  } catch {
    return null;
  }
}

const live = (entry: Entry): StoredDraft => ({ base: entry.base, json: entry.json, savedAt: entry.savedAt, writer: entry.writer });

export class DraftStore {
  private readonly seen = new Map<string, number>();

  constructor(
    private readonly storage: DraftStorage | null,
    private readonly now: () => number = () => Date.now(),
    readonly writer: string = randomWriter(),
  ) {}

  get available(): boolean {
    return this.storage !== null;
  }

  private clock(): number {
    const value = Math.floor(this.now());
    return Number.isSafeInteger(value) && value >= 0 ? Math.min(value, Number.MAX_SAFE_INTEGER - DRAFT_FUTURE_LIMIT_MS - 1) : 0;
  }

  private read(base: string): Entry | null | undefined {
    let raw: string | null = null;
    try {
      raw = this.storage?.getItem(DRAFT_KEY_PREFIX + base) ?? null;
    } catch {
      return undefined;
    }
    if (raw === null) return null;
    const entry = parseEntry(base, raw, this.clock());
    if (entry === "ignored") return null;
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

  private note(base: string, savedAt: number): void {
    this.seen.set(base, Math.max(savedAt, this.seen.get(base) ?? 0));
  }

  private owns(entry: Entry): boolean {
    return entry.deleted || entry.writer === this.writer || entry.savedAt <= this.seenAt(entry.base);
  }

  private next(base: string, existing: Entry | null): number {
    return Math.max(this.clock(), (existing?.savedAt ?? 0) + 1, (this.seen.get(base) ?? 0) + 1);
  }

  private write(base: string, value: Record<string, unknown>, savedAt: number): boolean {
    try {
      this.storage?.setItem(DRAFT_KEY_PREFIX + base, JSON.stringify({ base, ...value, savedAt, writer: this.writer }));
    } catch {
      return false;
    }
    this.note(base, savedAt);
    return true;
  }

  sweep(): number {
    const storage = this.storage;
    if (!storage) return 0;
    let blocked = false;
    try {
      storage.removeItem(LEGACY_DRAFT_CLOCK_KEY);
    } catch {
      blocked = true;
    }
    if (blocked || !storage.key || storage.length === undefined) return 0;
    const now = this.clock();
    const cutoff = now - DRAFT_TOMBSTONE_MAX_AGE_MS;
    const candidates: string[] = [];
    try {
      for (let i = 0; i < storage.length; i++) {
        const key = storage.key(i);
        if (key?.startsWith(DRAFT_KEY_PREFIX)) candidates.push(key.slice(DRAFT_KEY_PREFIX.length));
      }
    } catch {
      return 0;
    }
    let removed = 0;
    for (const base of candidates) {
      const current = this.read(base);
      if (!current?.deleted || current.savedAt >= cutoff) continue;
      this.remove(base);
      removed++;
    }
    return removed;
  }

  get(base: string): StoredDraft | null {
    const entry = this.read(base) ?? null;
    this.note(base, entry?.savedAt ?? 0);
    return entry && !entry.deleted ? live(entry) : null;
  }

  acknowledge(record: StoredDraft): void {
    if (validRevision(record.savedAt, this.clock())) this.note(record.base, record.savedAt);
  }

  put(base: string, json: string): PutResult {
    if (!this.storage) return "failed";
    const existing = this.read(base);
    if (existing === undefined) return "failed";
    if (existing && !this.owns(existing)) return "conflict";
    if (existing && !existing.deleted && existing.json === json && existing.writer === this.writer && existing.savedAt > 0) return "ok";
    return this.write(base, { json }, this.next(base, existing)) ? "ok" : "failed";
  }

  clear(base: string, onlyJson?: string): boolean {
    const existing = this.read(base);
    if (existing === undefined) return false;
    if (!existing || existing.deleted) return true;
    if (!this.owns(existing) || (onlyJson !== undefined && existing.json !== onlyJson)) return false;
    if (!this.write(base, { deleted: true }, this.next(base, existing))) this.remove(base);
    return true;
  }

  foreign(key: string | null, value: string | null): StoredDraft | null {
    if (!key?.startsWith(DRAFT_KEY_PREFIX) || value === null) return null;
    const entry = parseEntry(key.slice(DRAFT_KEY_PREFIX.length), value, this.clock());
    if (!entry || entry === "ignored" || entry.deleted || entry.writer === this.writer) return null;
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
