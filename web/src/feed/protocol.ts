export const PROTOCOL_VERSION = 2;
export const SUPPORTED_PROTOCOLS: readonly number[] = [2];
export const BEAT_KIND = 2;
export const ARTWORK_KIND = 3;
export const WAVEFORM_KIND = 4;
export const SPECTRUM_KIND = 5;
export const LOUDNESS_KIND = 6;
export const PEAK_KIND = 7;
export const ARTWORK_HEADER_BYTES = 8;
export const MAX_ARTWORK_BYTES = 512 * 1024;
export const ARTWORK_FORMATS: Readonly<Record<number, ArtworkFormat>> = { 1: "jpeg", 2: "png", 3: "webp" };
export const WAVEFORM_HEADER_BYTES = 24;
export const FEATURE_HEADER_BYTES = 16;
export const BEAT_FRAME_BYTES = 16;
export const MAX_FRAME_SAMPLES = 8192;
export const MAX_CHANNELS = 8;
export const MAX_SPECTRUM_BANDS = 256;
export const SAMPLE_FORMATS: Readonly<Record<number, SampleFormat>> = { 1: "u8", 2: "s16" };
const SAMPLE_BYTES: Readonly<Record<SampleFormat, number>> = { u8: 1, s16: 2 };
const FEATURE_KINDS: Readonly<Record<number, FeatureKind>> = { [SPECTRUM_KIND]: "spectrum", [LOUDNESS_KIND]: "loudness", [PEAK_KIND]: "peak" };
export const WAVEFORM_EXTENSION = "waveform";
export const BASE_TYPES: readonly string[] = ["waveform", "beat"];
export const PROTOCOL_MISMATCH_CODE = 4002;
export const HANDSHAKE_TIMEOUT_CODE = 4003;
export const PRESETS_EXTENSION = "presets";
export const PLAYERS_EXTENSION = "players";
export const DISPLAY_RESET_EXTENSION = "display_reset";
export const MAX_REQUEST_ID = 64;

export type RequestType =
  | "presets/list"
  | "presets/get"
  | "presets/save"
  | "presets/delete"
  | "favourites/set"
  | "display/get"
  | "display/set"
  | "display/reset"
  | "players/list"
  | "player/select";

export const requestExtension = (type: RequestType): string =>
  type === "players/list" || type === "player/select" ? PLAYERS_EXTENSION : type === "display/reset" ? DISPLAY_RESET_EXTENSION : PRESETS_EXTENSION;

export interface PlayerEntry {
  readonly playerId: string;
  readonly name: string;
  readonly playing: boolean;
}

export function parsePlayers(data: unknown): PlayerEntry[] {
  const players = typeof data === "object" && data !== null ? (data as Record<string, unknown>)["players"] : null;
  if (!Array.isArray(players)) return [];
  const found: PlayerEntry[] = [];
  for (const entry of players) {
    if (typeof entry !== "object" || entry === null) continue;
    const body = entry as Record<string, unknown>;
    const playerId = body["player_id"];
    if (typeof playerId !== "string" || !playerId) continue;
    const name = typeof body["name"] === "string" && body["name"] ? body["name"] : playerId;
    found.push({ playerId, name, playing: body["playing"] === true });
  }
  return found;
}

export type RequestId = string | number;

export interface ResultError {
  readonly code: string;
  readonly message: string;
}

export type SampleFormat = "u8" | "s16";

export interface WaveformFrame {
  readonly kind: "waveform";
  readonly generation: number;
  readonly sampleFormat: SampleFormat;
  readonly channels: number;
  readonly frames: number;
  readonly sampleRate: number;
  readonly endUs: number;
  readonly samples: Uint8Array | Int16Array;
}

export type FeatureKind = "spectrum" | "loudness" | "peak";

export interface FeatureFrame {
  readonly kind: FeatureKind;
  readonly generation: number;
  readonly timestampUs: number;
  readonly values: Uint16Array | Uint8Array;
}

export interface BeatFrame {
  readonly kind: "beat";
  readonly generation: number;
  readonly timestampUs: number;
  readonly downbeat: boolean;
}

export type ArtworkFormat = "jpeg" | "png" | "webp";

export interface ArtworkFrame {
  readonly kind: "artwork";
  readonly artworkId: number;
  readonly format: ArtworkFormat | null;
  readonly data: Uint8Array;
}

export type Frame = WaveformFrame | FeatureFrame | BeatFrame | ArtworkFrame;

export type Rgb = readonly [number, number, number];

export interface Track {
  readonly title: string | null;
  readonly artist: string | null;
  readonly album: string | null;
  readonly albumArtist: string | null;
  readonly duration: number | null;
  readonly mediaType: string | null;
  readonly queueItemId: string | null;
}

export interface AudioFormat {
  readonly sampleRate: number;
  readonly channels: number;
  readonly sampleFormat: SampleFormat;
  readonly frameSamples: number;
}

export interface AudioSource {
  readonly source: string;
  readonly frameSamples: number;
}

export type ServerMessage =
  | { readonly type: "auth_ok" }
  | {
      readonly type: "hello";
      readonly protocol: number;
      readonly supported: readonly number[];
      readonly serverUs: number;
      readonly user: string;
      readonly serverVersion: string;
      readonly extensions: readonly string[];
      readonly audio: AudioSource | null;
      readonly flags: Readonly<Record<string, boolean>>;
      readonly defaults: unknown;
    }
  | {
      readonly type: "server/time";
      readonly clientUs: number;
      readonly receivedUs: number;
      readonly sentUs: number;
    }
  | { readonly type: "player"; readonly playerId: string; readonly name: string }
  | { readonly type: "status"; readonly state: string }
  | { readonly type: "playing"; readonly count: number }
  | ({ readonly type: "stream/start"; readonly generation: number } & AudioFormat)
  | { readonly type: "stream/clear"; readonly generation: number; readonly previous: number | null; readonly sampleRate: number | null }
  | { readonly type: "stream/end"; readonly generation: number }
  | { readonly type: "track"; readonly track: Track | null }
  | { readonly type: "palette"; readonly colors: Readonly<Record<string, Rgb | null>> }
  | {
      readonly type: "error";
      readonly code: string;
      readonly message: string;
      readonly supported: readonly number[];
      readonly serverVersion: string | null;
      readonly playerId: string | null;
    }
  | { readonly type: "result"; readonly id: RequestId | null; readonly ok: true; readonly data: unknown }
  | { readonly type: "result"; readonly id: RequestId | null; readonly ok: false; readonly error: ResultError }
  | { readonly type: "presets/changed"; readonly change: "saved" | "deleted"; readonly id: string }
  | { readonly type: "favourites/changed"; readonly favourites: readonly string[] };

const littleEndian = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1;

export function parseFrame(buffer: ArrayBuffer): Frame | null {
  if (buffer.byteLength < 1) return null;
  const view = new DataView(buffer);
  const kind = view.getUint8(0);
  if (kind === WAVEFORM_KIND) return parseWaveform(buffer, view);
  if (kind in FEATURE_KINDS) return parseFeature(buffer, view, kind);
  if (kind === BEAT_KIND && buffer.byteLength === BEAT_FRAME_BYTES) {
    return {
      kind: "beat",
      generation: view.getUint32(4, true),
      timestampUs: Number(view.getBigInt64(8, true)),
      downbeat: (view.getUint8(1) & 1) === 1,
    };
  }
  if (kind === ARTWORK_KIND && buffer.byteLength >= ARTWORK_HEADER_BYTES) {
    const code = view.getUint8(1);
    const artworkId = view.getUint32(4, true);
    const length = buffer.byteLength - ARTWORK_HEADER_BYTES;
    if (code === 0 && length === 0) return { kind: "artwork", artworkId, format: null, data: new Uint8Array(0) };
    const format = ARTWORK_FORMATS[code];
    if (format && length > 0 && length <= MAX_ARTWORK_BYTES) {
      return { kind: "artwork", artworkId, format, data: new Uint8Array(buffer.slice(ARTWORK_HEADER_BYTES)) };
    }
  }
  return null;
}

function parseWaveform(buffer: ArrayBuffer, view: DataView): WaveformFrame | null {
  if (buffer.byteLength < WAVEFORM_HEADER_BYTES) return null;
  const sampleFormat = SAMPLE_FORMATS[view.getUint8(1)];
  const channels = view.getUint8(2);
  const frames = view.getUint16(4, true);
  const sampleRate = view.getUint32(12, true);
  if (!sampleFormat || channels < 1 || channels > MAX_CHANNELS || frames < 1 || frames > MAX_FRAME_SAMPLES || sampleRate < 1) return null;
  const count = frames * channels;
  if (buffer.byteLength !== WAVEFORM_HEADER_BYTES + count * SAMPLE_BYTES[sampleFormat]) return null;
  let samples: Uint8Array | Int16Array;
  if (sampleFormat === "u8") samples = new Uint8Array(buffer.slice(WAVEFORM_HEADER_BYTES));
  else if (littleEndian) samples = new Int16Array(buffer.slice(WAVEFORM_HEADER_BYTES));
  else {
    samples = new Int16Array(count);
    for (let i = 0; i < count; i++) samples[i] = view.getInt16(WAVEFORM_HEADER_BYTES + i * 2, true);
  }
  return {
    kind: "waveform",
    generation: view.getUint32(8, true),
    sampleFormat,
    channels,
    frames,
    sampleRate,
    endUs: Number(view.getBigInt64(16, true)),
    samples,
  };
}

function parseFeature(buffer: ArrayBuffer, view: DataView, code: number): FeatureFrame | null {
  const kind = FEATURE_KINDS[code];
  if (!kind || buffer.byteLength < FEATURE_HEADER_BYTES) return null;
  const count = view.getUint16(2, true);
  if (kind === "spectrum" ? count < 1 || count > MAX_SPECTRUM_BANDS : count !== 1) return null;
  const width = kind === "peak" ? 1 : 2;
  if (buffer.byteLength !== FEATURE_HEADER_BYTES + count * width) return null;
  let values: Uint16Array | Uint8Array;
  if (width === 1) values = new Uint8Array(buffer.slice(FEATURE_HEADER_BYTES));
  else {
    values = new Uint16Array(count);
    for (let i = 0; i < count; i++) values[i] = view.getUint16(FEATURE_HEADER_BYTES + i * 2, true);
  }
  return { kind, generation: view.getUint32(4, true), timestampUs: Number(view.getBigInt64(8, true)), values };
}

export function waveformChannels(frame: WaveformFrame): { samples: Float32Array; right?: Float32Array } {
  const { channels, frames, samples } = frame;
  const zero = frame.sampleFormat === "u8" ? 128 : 0;
  const scale = frame.sampleFormat === "u8" ? 128 : 32768;
  const value = (i: number) => ((samples[i] ?? zero) - zero) / scale;
  if (channels === 2) {
    const left = new Float32Array(frames);
    const right = new Float32Array(frames);
    for (let i = 0; i < frames; i++) {
      left[i] = value(i * 2);
      right[i] = value(i * 2 + 1);
    }
    return { samples: left, right };
  }
  const mono = new Float32Array(frames);
  for (let i = 0; i < frames; i++) {
    let sum = 0;
    for (let c = 0; c < channels; c++) sum += value(i * channels + c);
    mono[i] = sum / channels;
  }
  return { samples: mono };
}

export const windowUs = (frame: WaveformFrame): number => Math.round((frame.frames * 1_000_000) / frame.sampleRate);

const isFiniteNumber = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
const isGeneration = (value: unknown): value is number =>
  typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 0xffff_ffff;
const stringOrNull = (value: unknown): string | null => (typeof value === "string" ? value : null);
const numberOrNull = (value: unknown): number | null => (isFiniteNumber(value) ? value : null);
const isRgb = (value: unknown): value is Rgb =>
  Array.isArray(value) &&
  value.length === 3 &&
  value.every((v) => typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= 255);
const FLAG_NAME = /^[a-z][a-z0-9_]{0,63}$/;

const booleanFlags = (value: unknown): Record<string, boolean> => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return {};
  return Object.fromEntries(Object.entries(value).filter(([name, on]) => FLAG_NAME.test(name) && typeof on === "boolean"));
};

const strings = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
const requestIdOrNull = (value: unknown): RequestId | null =>
  (typeof value === "string" && value.length > 0 && value.length <= MAX_REQUEST_ID) ||
  (typeof value === "number" && Number.isSafeInteger(value))
    ? value
    : null;
const versions = (value: unknown): number[] =>
  Array.isArray(value) ? value.filter((v): v is number => typeof v === "number" && Number.isInteger(v)) : [];

function parseAudio(body: Record<string, unknown>): AudioFormat | null {
  const { sample_rate, channels, frame_samples, sample_format } = body;
  if (!isFiniteNumber(sample_rate) || !isFiniteNumber(channels) || !isFiniteNumber(frame_samples)) return null;
  if (sample_format !== "u8" && sample_format !== "s16") return null;
  return { sampleRate: sample_rate, channels, sampleFormat: sample_format, frameSamples: frame_samples };
}

function parseAudioSource(value: unknown): AudioSource | null {
  if (typeof value !== "object" || value === null) return null;
  const { source, frame_samples } = value as Record<string, unknown>;
  if (typeof source !== "string" || !isFiniteNumber(frame_samples)) return null;
  return { source, frameSamples: frame_samples };
}

function parseTrack(value: unknown): Track | null {
  if (typeof value !== "object" || value === null) return null;
  const track = value as Record<string, unknown>;
  return {
    title: stringOrNull(track["title"]),
    artist: stringOrNull(track["artist"]),
    album: stringOrNull(track["album"]),
    albumArtist: stringOrNull(track["album_artist"]),
    duration: numberOrNull(track["duration"]),
    mediaType: stringOrNull(track["media_type"]),
    queueItemId: stringOrNull(track["queue_item_id"]),
  };
}

export function parseMessage(raw: string): ServerMessage | null {
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof data !== "object" || data === null || Array.isArray(data)) return null;
  const body = data as Record<string, unknown>;
  switch (body["type"]) {
    case "auth_ok":
      return { type: "auth_ok" };
    case "hello": {
      const { protocol, server_us } = body;
      if (!isFiniteNumber(protocol) || !isFiniteNumber(server_us)) return null;
      return {
        type: "hello",
        protocol,
        supported: versions(body["supported"]),
        serverUs: server_us,
        user: stringOrNull(body["user"]) ?? "",
        serverVersion: stringOrNull(body["server_version"]) ?? "",
        extensions: strings(body["extensions"]),
        audio: parseAudioSource(body["audio"]),
        flags: booleanFlags(body["flags"]),
        defaults: body["defaults"] ?? null,
      };
    }
    case "server/time": {
      const { client_us, received_us, sent_us } = body;
      if (!isFiniteNumber(client_us) || !isFiniteNumber(received_us) || !isFiniteNumber(sent_us)) return null;
      return { type: "server/time", clientUs: client_us, receivedUs: received_us, sentUs: sent_us };
    }
    case "player": {
      const playerId = stringOrNull(body["player_id"]);
      if (playerId === null) return null;
      return { type: "player", playerId, name: stringOrNull(body["name"]) ?? playerId };
    }
    case "status": {
      const state = stringOrNull(body["state"]);
      return state === null ? null : { type: "status", state };
    }
    case "playing": {
      const count = body["count"];
      return isFiniteNumber(count) && count >= 0 ? { type: "playing", count } : null;
    }
    case "stream/start": {
      const audio = parseAudio(body);
      if (!isGeneration(body["generation"]) || !audio) return null;
      return { type: "stream/start", generation: body["generation"], ...audio };
    }
    case "stream/clear": {
      if (!isGeneration(body["generation"])) return null;
      const previous = isGeneration(body["previous"]) ? body["previous"] : null;
      const sampleRate = isFiniteNumber(body["sample_rate"]) && body["sample_rate"] > 0 ? body["sample_rate"] : null;
      return { type: "stream/clear", generation: body["generation"], previous, sampleRate };
    }
    case "stream/end":
      return isGeneration(body["generation"]) ? { type: "stream/end", generation: body["generation"] } : null;
    case "track":
      return { type: "track", track: parseTrack(body["track"]) };
    case "palette": {
      const colors: Record<string, Rgb | null> = {};
      const source = body["colors"];
      if (typeof source !== "object" || source === null) return null;
      for (const [key, value] of Object.entries(source)) colors[key] = isRgb(value) ? value : null;
      return { type: "palette", colors };
    }
    case "error":
      return {
        type: "error",
        code: stringOrNull(body["code"]) ?? "",
        message: stringOrNull(body["message"]) ?? "",
        supported: versions(body["supported"]),
        serverVersion: stringOrNull(body["server_version"]),
        playerId: stringOrNull(body["player_id"]),
      };
    case "result": {
      const id = requestIdOrNull(body["id"]);
      if (body["ok"] === true) return { type: "result", id, ok: true, data: body["data"] ?? null };
      const error = body["error"];
      if (body["ok"] !== false || typeof error !== "object" || error === null) return null;
      const detail = error as Record<string, unknown>;
      return {
        type: "result",
        id,
        ok: false,
        error: { code: stringOrNull(detail["code"]) ?? "unknown", message: stringOrNull(detail["message"]) ?? "" },
      };
    }
    case "presets/changed": {
      const { change, id } = body;
      if ((change !== "saved" && change !== "deleted") || typeof id !== "string") return null;
      return { type: "presets/changed", change, id };
    }
    case "favourites/changed":
      return Array.isArray(body["favourites"]) ? { type: "favourites/changed", favourites: strings(body["favourites"]) } : null;
    default:
      return null;
  }
}

export function agreedVersion(offered: readonly number[], supported: readonly number[] = SUPPORTED_PROTOCOLS): number | null {
  const common = offered.filter((v) => supported.includes(v));
  return common.length ? Math.max(...common) : null;
}

export type ReportValue = string | number | boolean | null;

export const authMessage = (token: string, player: string | null) =>
  player ? { type: "auth", token, player } : { type: "auth", token };

export const clientHello = (player: string | null, features: readonly FeatureKind[] = [], audio = true) => {
  const hello = { type: "client/hello", protocol: [...SUPPORTED_PROTOCOLS], types: audio ? [...BASE_TYPES, ...features] : [] };
  return player ? { ...hello, player } : hello;
};

export const clientTime = (clientUs: number) => ({ type: "client/time", client_us: clientUs });

export const clientReport = (report: Readonly<Record<string, ReportValue>>) => ({ type: "client/report", report });

export const clientRequest = (type: RequestType, id: RequestId, fields: Readonly<Record<string, unknown>> = {}) => ({
  ...fields,
  type,
  id,
});
