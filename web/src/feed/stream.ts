import { AUTH_FAILED_CODE, type SocketLike } from "./client";
import { HANDSHAKE_TIMEOUT_CODE } from "./protocol";

export const STREAM_CONTENT_TYPE = "application/vnd.physualizer.stream";
export const RECORD_HEADER_BYTES = 5;
export const MAX_RECORD_BYTES = 1024 * 1024;
export const OPEN_TIMEOUT_MS = 10_000;
export const FRAME_OPEN_TIMEOUT_MS = 2_000;
export const POLL_INTERVAL_MS = 2_000;
export const POLL_HIDDEN_MS = 15_000;
export const POLL_SOON_MS = 150;
export const MAX_POLL_POST_BYTES = 40 * 1024;
export const TOO_LARGE_STATUS = 413;
export const MAX_QUEUED_MESSAGES = 64;
export const MAX_BATCH_MESSAGES = 32;
export const ABNORMAL_CLOSE = 1006;
export const NORMAL_CLOSE = 1000;

export const RECORD = { keepalive: 0, text: 1, binary: 2, close: 3, open: 4, revision: 5 } as const;

export type StreamRecord =
  | { readonly kind: "keepalive" }
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "binary"; readonly data: ArrayBuffer }
  | { readonly kind: "close"; readonly code: number; readonly reason: string }
  | { readonly kind: "open"; readonly stream: string }
  | { readonly kind: "revision"; readonly revision: number };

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
    case RECORD.revision: {
      const revision = Number(decoder.decode(payload));
      if (!Number.isSafeInteger(revision) || revision < 0) throw new StreamFormatError("A revision record needs a revision");
      return { kind: "revision", revision };
    }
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

export interface PollSocketOptions {
  readonly fetch?: FetchLike;
  readonly hidden?: () => boolean;
}

export function frameFeedUrl(baseUri: string): string {
  return new URL("stream", baseUri).href;
}

export function framePollUrl(baseUri: string): string {
  return new URL("poll", baseUri).href;
}

function sendUrl(streamUrl: string, stream: string): string {
  const url = new URL("send", streamUrl);
  url.searchParams.set("stream", stream);
  return url.href;
}

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

abstract class RecordSocket implements SocketLike {
  binaryType: BinaryType = "arraybuffer";
  onopen: ((event: Event) => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onclose: ((event: CloseEvent) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  protected readonly controller = new AbortController();
  protected readonly fetch: FetchLike;
  protected stream: string | null = null;
  protected queued: string[] = [];
  protected finished = false;
  private posting = false;

  constructor(
    readonly url: string,
    fetch: FetchLike | undefined,
  ) {
    this.fetch = fetch ?? ((input, init) => globalThis.fetch(input, init));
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
    this.stopTimers();
  }

  protected handle(record: StreamRecord): void {
    switch (record.kind) {
      case "open":
        if (this.stream) return;
        this.stream = record.stream;
        this.opening();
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
      case "revision":
        this.revised(record.revision);
        return;
      case "keepalive":
        return;
    }
  }

  protected batch(): string[] {
    return this.queued.splice(0, MAX_BATCH_MESSAGES);
  }

  protected refused(_batch: readonly string[]): boolean {
    return false;
  }

  protected posted(): void {
    return;
  }

  protected opening(): void {
    return;
  }

  protected revised(_revision: number): void {
    return;
  }

  protected stopTimers(): void {
    return;
  }

  private async flush(): Promise<void> {
    if (this.posting || !this.stream) return;
    this.posting = true;
    try {
      while (!this.finished && this.queued.length) {
        const batch = this.batch();
        if (!batch.length) continue;
        const response = await this.fetch(sendUrl(this.url, this.stream), {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: `[${batch.join(",")}]`,
          signal: this.controller.signal,
        });
        void response.body?.cancel().catch(() => undefined);
        if (response.status === TOO_LARGE_STATUS && this.refused(batch)) continue;
        if (!response.ok) throw new Error(`Sending answered ${response.status}`);
      }
      if (!this.finished) this.posted();
    } catch (error) {
      if (!this.finished) this.fail(errorText(error));
    } finally {
      this.posting = false;
    }
  }

  protected fail(detail: string): void {
    this.end(ABNORMAL_CLOSE, detail);
  }

  protected end(code: number, reason: string): void {
    if (this.finished) return;
    this.finished = true;
    this.controller.abort();
    this.stopTimers();
    this.finish(code, reason);
  }

  private finish(code: number, reason: string): void {
    this.queued = [];
    this.onclose?.({ code, reason, wasClean: code === NORMAL_CLOSE } as CloseEvent);
  }
}

export class FetchSocket extends RecordSocket {
  private readonly onFailure: ((detail: string) => void) | undefined;
  private openTimer: ReturnType<typeof setTimeout> | null;

  constructor(url: string, options: FetchSocketOptions = {}) {
    super(url, options.fetch);
    this.onFailure = options.onFailure;
    this.openTimer = setTimeout(() => this.fail("The stream did not open in time"), options.openTimeoutMs ?? OPEN_TIMEOUT_MS);
    void this.read();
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
      this.fail(errorText(error));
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
      if (!this.finished) this.fail(errorText(error));
      return;
    } finally {
      if (this.finished) void reader.cancel().catch(() => undefined);
    }
    if (!this.finished) this.fail("The stream ended");
  }

  protected override opening(): void {
    this.stopTimers();
  }

  protected override fail(detail: string): void {
    if (this.finished) return;
    if (!this.stream) this.onFailure?.(detail);
    super.fail(detail);
  }

  protected override end(code: number, reason: string): void {
    if (this.finished) return;
    if (code === HANDSHAKE_TIMEOUT_CODE) this.onFailure?.(reason);
    super.end(code, reason);
  }

  protected override stopTimers(): void {
    if (this.openTimer) clearTimeout(this.openTimer);
    this.openTimer = null;
  }
}

const encoded = new TextEncoder();

export class PollSocket extends RecordSocket {
  private readonly hidden: () => boolean;
  private revision = 0;
  private polling = false;
  private again = false;
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(url: string, options: PollSocketOptions = {}) {
    super(url, options.fetch);
    this.hidden = options.hidden ?? (() => globalThis.document?.visibilityState === "hidden");
    void this.poll();
  }

  pollNow(): void {
    if (this.stream) this.schedule(0);
  }

  protected override revised(revision: number): void {
    this.revision = revision;
  }

  protected override posted(): void {
    this.schedule(POLL_SOON_MS);
  }

  protected override batch(): string[] {
    const batch: string[] = [];
    let size = 2;
    while (this.queued.length && batch.length < MAX_BATCH_MESSAGES) {
      const next = this.queued[0]!;
      const length = encoded.encode(next).length + 1;
      if (batch.length && size + length > MAX_POLL_POST_BYTES) break;
      this.queued.shift();
      if (length > MAX_POLL_POST_BYTES) this.refused([next]);
      else {
        batch.push(next);
        size += length;
      }
    }
    return batch;
  }

  protected override refused(batch: readonly string[]): boolean {
    for (const text of batch) {
      let id: unknown = null;
      try {
        id = (JSON.parse(text) as { id?: unknown }).id ?? null;
      } catch {
        id = null;
      }
      if (typeof id !== "string" && typeof id !== "number") continue;
      const result = { type: "result", id, ok: false, error: { code: "too_large", message: "This is too large to send over Remote Access" } };
      queueMicrotask(() => {
        if (!this.finished) this.onmessage?.({ data: JSON.stringify(result) } as MessageEvent);
      });
    }
    return true;
  }

  protected override stopTimers(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  private schedule(delayMs: number): void {
    if (this.finished) return;
    if (this.polling) {
      this.again ||= delayMs <= POLL_SOON_MS;
      return;
    }
    this.stopTimers();
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.poll();
    }, delayMs);
  }

  private async poll(): Promise<void> {
    if (this.polling || this.finished) return;
    this.polling = true;
    this.again = false;
    let changed = false;
    try {
      const url = new URL(this.url);
      if (this.stream) {
        url.searchParams.set("stream", this.stream);
        url.searchParams.set("after", String(this.revision));
      }
      const response = await this.fetch(url.href, { method: "GET", headers: { accept: STREAM_CONTENT_TYPE }, signal: this.controller.signal });
      if (response.status === 401 || response.status === 403) {
        this.end(AUTH_FAILED_CODE, "The page session was refused");
        return;
      }
      if (response.status === 204) void response.body?.cancel().catch(() => undefined);
      else if (!response.ok) {
        this.fail(`The poll answered ${response.status}`);
        return;
      } else {
        changed = true;
        const records = new StreamDecoder().push(new Uint8Array(await response.arrayBuffer()));
        for (const record of records) {
          if (this.finished) return;
          this.handle(record);
        }
      }
    } catch (error) {
      if (!this.finished) this.fail(errorText(error));
      return;
    } finally {
      this.polling = false;
    }
    if (!this.stream) {
      this.fail("The poll did not open a session");
      return;
    }
    this.schedule(changed || this.again ? POLL_SOON_MS : this.hidden() ? POLL_HIDDEN_MS : POLL_INTERVAL_MS);
  }
}
