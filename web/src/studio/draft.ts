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

export type DraftStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;
export type PutResult = "ok" | "conflict" | "failed";

const randomWriter = (): string => {
  try {
    return crypto.randomUUID();
  } catch {
    return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
  }
};

function parseRecord(base: string, raw: string): StoredDraft | null {
  try {
    const value: unknown = JSON.parse(raw);
    if (!isObject(value) || value["base"] !== base || typeof value["json"] !== "string") return null;
    const savedAt = typeof value["savedAt"] === "number" && Number.isFinite(value["savedAt"]) ? value["savedAt"] : 0;
    const writer = typeof value["writer"] === "string" ? value["writer"] : "";
    return { base, json: value["json"], savedAt, writer };
  } catch {
    return null;
  }
}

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

  private read(base: string): StoredDraft | null | undefined {
    let raw: string | null = null;
    try {
      raw = this.storage?.getItem(DRAFT_KEY_PREFIX + base) ?? null;
    } catch {
      return undefined;
    }
    if (raw === null) return null;
    const record = parseRecord(base, raw);
    if (!record) this.remove(base);
    return record;
  }

  private remove(base: string): void {
    try {
      this.storage?.removeItem(DRAFT_KEY_PREFIX + base);
    } catch {
      return;
    }
  }

  private owns(record: StoredDraft): boolean {
    return record.writer === this.writer || record.savedAt <= (this.seen.get(record.base) ?? Number.NEGATIVE_INFINITY);
  }

  get(base: string): StoredDraft | null {
    const record = this.read(base) ?? null;
    this.seen.set(base, record?.savedAt ?? 0);
    return record;
  }

  acknowledge(record: StoredDraft): void {
    this.seen.set(record.base, Math.max(record.savedAt, this.seen.get(record.base) ?? 0));
  }

  put(base: string, json: string): PutResult {
    if (!this.storage) return "failed";
    const existing = this.read(base);
    if (existing === undefined) return "failed";
    if (existing && !this.owns(existing)) return "conflict";
    if (existing?.json === json && existing.writer === this.writer) return "ok";
    const savedAt = Math.max(this.now(), (existing?.savedAt ?? 0) + 1, (this.seen.get(base) ?? 0) + 1);
    try {
      this.storage.setItem(DRAFT_KEY_PREFIX + base, JSON.stringify({ base, json, savedAt, writer: this.writer }));
    } catch {
      return "failed";
    }
    this.seen.set(base, savedAt);
    return "ok";
  }

  clear(base: string, onlyJson?: string): boolean {
    const existing = this.read(base);
    if (!existing) return existing === null;
    if (!this.owns(existing) || (onlyJson !== undefined && existing.json !== onlyJson)) return false;
    this.remove(base);
    return true;
  }

  foreign(key: string | null, value: string | null): StoredDraft | null {
    if (!key?.startsWith(DRAFT_KEY_PREFIX) || value === null) return null;
    const record = parseRecord(key.slice(DRAFT_KEY_PREFIX.length), value);
    if (!record || record.writer === this.writer) return null;
    return record.savedAt > (this.seen.get(record.base) ?? Number.NEGATIVE_INFINITY) ? record : null;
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
