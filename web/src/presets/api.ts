import type { RequestType } from "../feed/protocol";

export const SUPPORTED_FORMAT = 1;
export const MAX_PRESET_BYTES = 256 * 1024;
export const PRESET_SUFFIX = ".physualizer.json";
export const INTENSITIES = ["chill", "energetic", "high-flash"] as const;
export const SWITCH_MODES = ["manual", "timer", "track", "downbeat"] as const;
export const DISPLAY_ID_KEY = "physualizer.display_id";
const MAX_NAME = 120;
const MAX_TEXT = 200;
const MAX_DESCRIPTION = 2_000;
const MAX_TAGS = 16;
const MAX_TAG = 32;
const DISPLAY_ID = /^[A-Za-z0-9_.:-]{1,64}$/;
const PRIVATE_KEYS = new Set(["token", "access_token", "auth", "password", "secret", "owner", "owner_id", "owner_name", "user_id", "user"]);

export type Intensity = (typeof INTENSITIES)[number];
export type SwitchMode = (typeof SWITCH_MODES)[number];

export interface PresetMeta {
  readonly name: string;
  readonly author?: string;
  readonly licence?: string;
  readonly intensity?: Intensity;
  readonly tags?: readonly string[];
  readonly description?: string;
}

export interface PresetOwner {
  readonly id: string;
  readonly name: string;
}

export interface PresetSummary {
  readonly id: string;
  readonly source: "bundled" | "user";
  readonly meta: PresetMeta;
  readonly owner: PresetOwner | null;
  readonly created: number | null;
  readonly updated: number | null;
  readonly editable: boolean;
  readonly favourite: boolean;
}

export interface PresetRecord extends PresetSummary {
  readonly preset: Readonly<Record<string, unknown>>;
}

export interface PresetList {
  readonly presets: readonly PresetSummary[];
  readonly favourites: readonly string[];
}

export interface DisplaySettings {
  readonly mode: SwitchMode;
  readonly timer_seconds: number;
  readonly favourites_only: boolean;
  readonly sync_offset_ms: number;
  readonly last_preset_id: string | null;
  readonly player_id: string | null;
}

export interface Requester {
  request(type: RequestType, fields?: Readonly<Record<string, unknown>>, timeoutMs?: number): Promise<unknown>;
}

export class PresetError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "PresetError";
  }
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const isInt = (value: unknown): value is number => typeof value === "number" && Number.isInteger(value);
const bad = (message: string): PresetError => new PresetError("bad_response", message);

export function checkPreset(body: unknown): PresetMeta {
  if (!isObject(body)) throw new PresetError("invalid_preset", "A preset must be a JSON object");
  const format = body["format"];
  if (!isInt(format) || format < 1) throw new PresetError("invalid_preset", "A preset needs an integer format of at least 1");
  if (format > SUPPORTED_FORMAT) {
    throw new PresetError(
      "unsupported_format",
      `The preset uses format ${format}; this display supports format ${SUPPORTED_FORMAT}. Update Physualizer to use it.`,
    );
  }
  const meta = body["meta"];
  if (!isObject(meta)) throw new PresetError("invalid_preset", "A preset needs a meta object");
  const name = meta["name"];
  if (typeof name !== "string" || !name.trim() || name.length > MAX_NAME) {
    throw new PresetError("invalid_preset", `meta.name must be text of 1 to ${MAX_NAME} characters`);
  }
  const result: { -readonly [K in keyof PresetMeta]: PresetMeta[K] } = { name: name.trim() };
  for (const key of ["author", "licence"] as const) {
    const value = meta[key];
    if (value === undefined || value === null) continue;
    if (typeof value !== "string" || value.length > MAX_TEXT) {
      throw new PresetError("invalid_preset", `meta.${key} must be text of up to ${MAX_TEXT}`);
    }
    result[key] = value;
  }
  const intensity = meta["intensity"];
  if (intensity !== undefined && intensity !== null) {
    if (!(INTENSITIES as readonly unknown[]).includes(intensity)) {
      throw new PresetError("invalid_preset", `meta.intensity must be one of ${INTENSITIES.join(", ")}`);
    }
    result.intensity = intensity as Intensity;
  }
  const tags = meta["tags"];
  if (tags !== undefined && tags !== null) {
    if (
      !Array.isArray(tags) ||
      tags.length > MAX_TAGS ||
      !tags.every((tag) => typeof tag === "string" && tag.length > 0 && tag.length <= MAX_TAG)
    ) {
      throw new PresetError("invalid_preset", `meta.tags must be up to ${MAX_TAGS} tags of ${MAX_TAG} characters`);
    }
    result.tags = tags as string[];
  }
  const description = meta["description"];
  if (description !== undefined && description !== null) {
    if (typeof description !== "string" || description.length > MAX_DESCRIPTION) {
      throw new PresetError("invalid_preset", `meta.description must be text of up to ${MAX_DESCRIPTION}`);
    }
    result.description = description;
  }
  return result;
}

export function presetBytes(body: unknown): number {
  return new TextEncoder().encode(JSON.stringify(body)).byteLength;
}

function parseMeta(value: unknown): PresetMeta {
  try {
    return checkPreset({ format: SUPPORTED_FORMAT, meta: value });
  } catch {
    throw bad("A preset summary has invalid metadata");
  }
}

export function parseSummary(value: unknown): PresetSummary {
  if (!isObject(value)) throw bad("A preset summary must be an object");
  const { id, source, owner, created, updated, editable, favourite } = value;
  if (typeof id !== "string" || (source !== "bundled" && source !== "user")) throw bad("A preset summary needs an id and source");
  let parsedOwner: PresetOwner | null = null;
  if (isObject(owner) && typeof owner["id"] === "string" && typeof owner["name"] === "string") {
    parsedOwner = { id: owner["id"], name: owner["name"] };
  }
  return {
    id,
    source,
    meta: parseMeta(value["meta"]),
    owner: parsedOwner,
    created: isInt(created) ? created : null,
    updated: isInt(updated) ? updated : null,
    editable: editable === true,
    favourite: favourite === true,
  };
}

function parseIds(value: unknown): string[] {
  if (!Array.isArray(value)) throw bad("Expected a list of preset ids");
  return value.filter((id): id is string => typeof id === "string");
}

export function parseList(value: unknown): PresetList {
  if (!isObject(value) || !Array.isArray(value["presets"])) throw bad("Expected a preset list");
  return { presets: value["presets"].map(parseSummary), favourites: parseIds(value["favourites"]) };
}

export function parseRecord(value: unknown): PresetRecord {
  const summary = parseSummary(value);
  const preset = (value as Record<string, unknown>)["preset"];
  if (!isObject(preset)) throw bad("A preset record needs its preset");
  return { ...summary, preset };
}

export function parseDisplay(value: unknown): DisplaySettings {
  const settings = isObject(value) ? value["settings"] : undefined;
  if (!isObject(settings)) throw bad("Expected display settings");
  const { mode, timer_seconds, favourites_only, sync_offset_ms, last_preset_id, player_id } = settings;
  if (
    !(SWITCH_MODES as readonly unknown[]).includes(mode) ||
    !isInt(timer_seconds) ||
    typeof favourites_only !== "boolean" ||
    !isInt(sync_offset_ms)
  ) {
    throw bad("Display settings have invalid fields");
  }
  return {
    mode: mode as SwitchMode,
    timer_seconds,
    favourites_only,
    sync_offset_ms,
    last_preset_id: typeof last_preset_id === "string" ? last_preset_id : null,
    player_id: typeof player_id === "string" ? player_id : null,
  };
}

function withoutPrivate(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutPrivate);
  if (!isObject(value)) return value;
  const result: Record<string, unknown> = {};
  for (const [key, inner] of Object.entries(value)) {
    if (!PRIVATE_KEYS.has(key.toLowerCase())) result[key] = withoutPrivate(inner);
  }
  return result;
}

export function exportBody(preset: Readonly<Record<string, unknown>>): Record<string, unknown> {
  const meta = isObject(preset["meta"]) ? withoutPrivate(preset["meta"]) : preset["meta"];
  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(preset)) {
    if (!PRIVATE_KEYS.has(key.toLowerCase())) result[key] = key === "meta" ? meta : value;
  }
  return result;
}

export function exportFilename(name: string): string {
  const stem = name
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
  return (stem || "preset") + PRESET_SUFFIX;
}

export interface PresetExport {
  readonly blob: Blob;
  readonly filename: string;
}

export function exportPreset(preset: Readonly<Record<string, unknown>>): PresetExport {
  const meta = checkPreset(preset);
  const body = exportBody(preset);
  return {
    blob: new Blob([JSON.stringify(body, null, 2) + "\n"], { type: "application/json" }),
    filename: exportFilename(meta.name),
  };
}

export async function readPresetFile(file: Blob): Promise<Record<string, unknown>> {
  if (file.size > MAX_PRESET_BYTES) {
    throw new PresetError("too_large", `The file is ${file.size} bytes; the limit is ${MAX_PRESET_BYTES}`);
  }
  let body: unknown;
  try {
    body = JSON.parse(await file.text());
  } catch {
    throw new PresetError("invalid_preset", "The file is not valid JSON");
  }
  checkPreset(body);
  return body as Record<string, unknown>;
}

export function displayId(storage: Pick<Storage, "getItem" | "setItem"> | null, random: () => string = () => crypto.randomUUID()): string {
  const stored = storage?.getItem(DISPLAY_ID_KEY);
  if (stored && DISPLAY_ID.test(stored)) return stored;
  const created = random();
  try {
    storage?.setItem(DISPLAY_ID_KEY, created);
  } catch {
    return created;
  }
  return created;
}

export type PresetValidator = (preset: Readonly<Record<string, unknown>>) => void;

export class PresetApi {
  constructor(private readonly requester: Requester) {}

  private async call(type: RequestType, fields?: Readonly<Record<string, unknown>>): Promise<unknown> {
    try {
      return await this.requester.request(type, fields);
    } catch (error) {
      if (error instanceof PresetError) throw error;
      const code = typeof (error as { code?: unknown })?.code === "string" ? (error as { code: string }).code : "unknown";
      throw new PresetError(code, error instanceof Error ? error.message : String(error));
    }
  }

  async list(): Promise<PresetList> {
    return parseList(await this.call("presets/list"));
  }

  async get(id: string): Promise<PresetRecord> {
    return parseRecord(await this.call("presets/get", { preset_id: id }));
  }

  async save(preset: Readonly<Record<string, unknown>>, id: string | null = null): Promise<PresetSummary> {
    checkPreset(preset);
    const bytes = presetBytes(preset);
    if (bytes > MAX_PRESET_BYTES) throw new PresetError("too_large", `The preset is ${bytes} bytes; the limit is ${MAX_PRESET_BYTES}`);
    return parseSummary(await this.call("presets/save", id === null ? { preset } : { preset_id: id, preset }));
  }

  async delete(id: string): Promise<void> {
    await this.call("presets/delete", { preset_id: id });
  }

  async setFavourite(id: string, favourite: boolean): Promise<string[]> {
    const data = await this.call("favourites/set", { preset_id: id, favourite });
    return parseIds(isObject(data) ? data["favourites"] : undefined);
  }

  async getDisplay(displayId: string): Promise<DisplaySettings> {
    return parseDisplay(await this.call("display/get", { display_id: displayId }));
  }

  async setDisplay(displayId: string, settings: Partial<DisplaySettings>): Promise<DisplaySettings> {
    return parseDisplay(await this.call("display/set", { display_id: displayId, settings }));
  }

  async resetDisplay(displayId: string, names: readonly (keyof DisplaySettings)[]): Promise<DisplaySettings> {
    return parseDisplay(await this.call("display/reset", { display_id: displayId, settings: names }));
  }

  async import(file: Blob, validate?: PresetValidator): Promise<PresetSummary> {
    const body = await readPresetFile(file);
    validate?.(body);
    return this.save(body);
  }

  async export(id: string): Promise<PresetExport> {
    return exportPreset((await this.get(id)).preset);
  }
}
