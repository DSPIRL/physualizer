export const WAVEFORM_FRAME = 22;
export const BEAT_FRAME = 17;
export const WAVEFORM_SAMPLES = 1024;
const HEADER_BYTES = 9;

export interface WaveformFrame {
  readonly kind: "waveform";
  readonly timestampUs: number;
  readonly samples: Float32Array;
}

export interface BeatFrame {
  readonly kind: "beat";
  readonly timestampUs: number;
  readonly downbeat: boolean;
}

export type BinaryFrame = WaveformFrame | BeatFrame;

export type RgbTriple = readonly [number, number, number];

export type TextMessage =
  | { readonly type: "auth_ok" }
  | { readonly type: "error"; readonly message: string }
  | { readonly type: "stream/start" }
  | { readonly type: "stream/clear" }
  | { readonly type: "stream/end" }
  | { readonly type: "color"; readonly palette: Readonly<Record<string, RgbTriple | null>> }
  | {
      readonly type: "server/time";
      readonly clientTransmitted: number;
      readonly serverReceived: number;
      readonly serverTransmitted: number;
    };

export function parseBinaryFrame(buffer: ArrayBuffer): BinaryFrame | null {
  if (buffer.byteLength < HEADER_BYTES) return null;
  const view = new DataView(buffer);
  const type = view.getUint8(0);
  const timestampUs = Number(view.getBigInt64(1, false));
  if (type === WAVEFORM_FRAME) {
    if (buffer.byteLength !== HEADER_BYTES + WAVEFORM_SAMPLES) return null;
    const raw = new Uint8Array(buffer, HEADER_BYTES);
    const samples = new Float32Array(WAVEFORM_SAMPLES);
    for (let i = 0; i < WAVEFORM_SAMPLES; i++) samples[i] = ((raw[i] ?? 128) - 128) / 128;
    return { kind: "waveform", timestampUs, samples };
  }
  if (type === BEAT_FRAME) {
    if (buffer.byteLength !== HEADER_BYTES + 1) return null;
    return { kind: "beat", timestampUs, downbeat: (view.getUint8(HEADER_BYTES) & 1) === 1 };
  }
  return null;
}

const isFiniteNumber = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value);

const isRgb = (value: unknown): value is RgbTriple =>
  Array.isArray(value) && value.length === 3 && value.every(isFiniteNumber);

export function parseTextMessage(raw: string): TextMessage | null {
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof data !== "object" || data === null) return null;
  const { type, payload, message } = data as Record<string, unknown>;
  const body = (typeof payload === "object" && payload !== null ? payload : {}) as Record<
    string,
    unknown
  >;
  switch (type) {
    case "auth_ok":
    case "stream/start":
    case "stream/clear":
    case "stream/end":
      return { type };
    case "error":
      return { type, message: typeof message === "string" ? message : "" };
    case "color": {
      const palette: Record<string, RgbTriple | null> = {};
      for (const [key, value] of Object.entries(body)) {
        palette[key] = isRgb(value) ? value : null;
      }
      return { type, palette };
    }
    case "server/time": {
      const { client_transmitted, server_received, server_transmitted } = body;
      if (
        !isFiniteNumber(client_transmitted) ||
        !isFiniteNumber(server_received) ||
        !isFiniteNumber(server_transmitted)
      ) {
        return null;
      }
      return {
        type,
        clientTransmitted: client_transmitted,
        serverReceived: server_received,
        serverTransmitted: server_transmitted,
      };
    }
    default:
      return null;
  }
}
