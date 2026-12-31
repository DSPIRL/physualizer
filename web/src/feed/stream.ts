import { AUTH_FAILED_CODE, type SocketLike } from "./client";

export const STREAM_CONTENT_TYPE = "application/vnd.physualizer.stream";
export const RECORD_HEADER_BYTES = 5;
export const MAX_RECORD_BYTES = 1024 * 1024;
export const OPEN_TIMEOUT_MS = 10_000;
export const MAX_QUEUED_MESSAGES = 64;
export const MAX_BATCH_MESSAGES = 32;
export const ABNORMAL_CLOSE = 1006;
export const NORMAL_CLOSE = 1000;

export const RECORD = { keepalive: 0, text: 1, binary: 2, close: 3, open: 4 } as const;

export type StreamRecord =
  | { readonly kind: "keepalive" }
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "binary"; readonly data: ArrayBuffer }
  | { readonly kind: "close"; readonly code: number; readonly reason: string }
  | { readonly kind: "open"; readonly stream: string };

export class StreamFormatError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StreamFormatError";
  }
}

const decoder = new TextDecoder();

function decodeRecord(kind: number, payload: Uint8Array): StreamRecord | null {
  switch (kind) {
    case RECORD.keepalive:
      return { kind: "keepalive" };
    case RECORD.text:
      return { kind: "text", text: decoder.decode(payload) };
    case RECORD.binary:
      return { kind: "binary", data: payload.slice().buffer };
    case RECORD.close: {
      if (payload.length < 2) throw new StreamFormatError("A close record needs a code");
      const code = payload[0]! | (payload[1]! << 8);
      return { kind: "close", code, reason: decoder.decode(payload.subarray(2)) };
    }
    case RECORD.open:
      return { kind: "open", stream: decoder.decode(payload) };
    default:
      return null;
  }
}

export class StreamDecoder {
  private buffer = new Uint8Array(0);

  push(chunk: Uint8Array): StreamRecord[] {
    const joined = new Uint8Array(this.buffer.length + chunk.length);
    joined.set(this.buffer);
    joined.set(chunk, this.buffer.length);
    const records: StreamRecord[] = [];
    let offset = 0;
    const view = new DataView(joined.buffer);
    while (joined.length - offset >= RECORD_HEADER_BYTES) {
      const kind = joined[offset]!;
      const length = view.getUint32(offset + 1, true);
      if (length > MAX_RECORD_BYTES) throw new StreamFormatError(`A record of ${length} bytes is too large`);
      if (joined.length - offset - RECORD_HEADER_BYTES < length) break;
      const start = offset + RECORD_HEADER_BYTES;
      const record = decodeRecord(kind, joined.subarray(start, start + length));
      if (record) records.push(record);
      offset = start + length;
    }
    this.buffer = joined.slice(offset);
    return records;
  }

  get pending(): number {
    return this.buffer.length;
  }
}

export function encodeRecord(kind: number, payload: Uint8Array = new Uint8Array(0)): Uint8Array {
  const out = new Uint8Array(RECORD_HEADER_BYTES + payload.length);
  out[0] = kind;
  new DataView(out.buffer).setUint32(1, payload.length, true);
  out.set(payload, RECORD_HEADER_BYTES);
  return out;
}

export type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

export interface FetchSocketOptions {
  readonly fetch?: FetchLike;
  readonly openTimeoutMs?: number;
  readonly onFailure?: (detail: string) => void;
}

export function frameFeedUrl(baseUri: string): string {
  return new URL("stream", baseUri).href;
}

function sendUrl(streamUrl: string, stream: string): string {
  const url = new URL("send", streamUrl);
  url.searchParams.set("stream", stream);
  return url.href;
}

export class FetchSocket implements SocketLike {
  binaryType: BinaryType = "arraybuffer";
  onopen: ((event: Event) => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onclose: ((event: CloseEvent) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  private readonly controller = new AbortController();
  private readonly fetch: FetchLike;
  private readonly onFailure: ((detail: string) => void) | undefined;
  private stream: string | null = null;
  private queued: string[] = [];
  private posting = false;
  private finished = false;
  private openTimer: ReturnType<typeof setTimeout> | null;

  constructor(
    readonly url: string,
    options: FetchSocketOptions = {},
  ) {
    this.fetch = options.fetch ?? ((input, init) => globalThis.fetch(input, init));
    this.onFailure = options.onFailure;
    this.openTimer = setTimeout(() => this.fail("The stream did not open in time"), options.openTimeoutMs ?? OPEN_TIMEOUT_MS);
    void this.read();
  }

  get opened(): boolean {
    return this.stream !== null;
  }

  send(data: string): void {
    if (this.finished) return;
    if (this.queued.length >= MAX_QUEUED_MESSAGES) {
      this.fail("Too many messages waiting to be sent");
      return;
    }
    this.queued.push(data);
    if (this.stream) queueMicrotask(() => void this.flush());
  }

  close(code: number = NORMAL_CLOSE, reason = ""): void {
    if (this.finished) return;
    queueMicrotask(() => this.finish(code, reason));
    this.finished = true;
    this.controller.abort();
    this.clearOpenTimer();
  }

  private async read(): Promise<void> {
    let response: Response;
    try {
      response = await this.fetch(this.url, {
        method: "GET",
        headers: { accept: STREAM_CONTENT_TYPE },
        signal: this.controller.signal,
      });
    } catch (error) {
      this.fail(error instanceof Error ? error.message : String(error));
      return;
    }
    if (response.status === 401 || response.status === 403) {
      this.end(AUTH_FAILED_CODE, "The page session was refused");
      return;
    }
    if (!response.ok || !response.body) {
      this.fail(`The stream answered ${response.status}`);
      return;
    }
    const reader = response.body.getReader();
    const decoder = new StreamDecoder();
    try {
      while (!this.finished) {
        const { done, value } = await reader.read();
        if (done) break;
        for (const record of decoder.push(value)) {
          this.handle(record);
          if (this.finished) break;
        }
      }
    } catch (error) {
      if (!this.finished) this.fail(error instanceof Error ? error.message : String(error));
      return;
    } finally {
      if (this.finished) void reader.cancel().catch(() => undefined);
    }
    if (!this.finished) this.fail("The stream ended");
  }

  private handle(record: StreamRecord): void {
    switch (record.kind) {
      case "open":
        if (this.stream) return;
        this.stream = record.stream;
        this.clearOpenTimer();
        this.onopen?.(new Event("open"));
        void this.flush();
        return;
      case "text":
        this.onmessage?.({ data: record.text } as MessageEvent);
        return;
      case "binary":
        this.onmessage?.({ data: record.data } as MessageEvent);
        return;
      case "close":
        this.end(record.code, record.reason);
        return;
      case "keepalive":
        return;
    }
  }

  private async flush(): Promise<void> {
    if (this.posting || !this.stream) return;
    this.posting = true;
    try {
      while (!this.finished && this.queued.length) {
        const batch = this.queued.splice(0, MAX_BATCH_MESSAGES);
        const response = await this.fetch(sendUrl(this.url, this.stream), {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: `[${batch.join(",")}]`,
          signal: this.controller.signal,
        });
        void response.body?.cancel().catch(() => undefined);
        if (!response.ok) throw new Error(`Sending answered ${response.status}`);
      }
    } catch (error) {
      if (!this.finished) this.fail(error instanceof Error ? error.message : String(error));
    } finally {
      this.posting = false;
    }
  }

  private fail(detail: string): void {
    if (this.finished) return;
    if (!this.stream) this.onFailure?.(detail);
    this.end(ABNORMAL_CLOSE, detail);
  }

  private end(code: number, reason: string): void {
    if (this.finished) return;
    this.finished = true;
    this.controller.abort();
    this.clearOpenTimer();
    this.finish(code, reason);
  }

  private finish(code: number, reason: string): void {
    this.queued = [];
    this.onclose?.({ code, reason, wasClean: code === NORMAL_CLOSE } as CloseEvent);
  }

  private clearOpenTimer(): void {
    if (this.openTimer) clearTimeout(this.openTimer);
    this.openTimer = null;
  }
}
