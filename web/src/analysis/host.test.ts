import { describe, expect, it } from "vitest";
import { spawnAnalysis, type WorkerLike } from "./host";
import type { AnalysisResult } from "./protocol";

const block = () => ({ type: "block" as const, timestampUs: 1_000_000, samples: new Float32Array(1024) });

function fakeWorker(): WorkerLike & { sent: unknown[] } {
  const sent: unknown[] = [];
  return {
    sent,
    onmessage: null,
    onerror: null,
    postMessage: (message: unknown) => sent.push(message),
    terminate: () => undefined,
  } as unknown as WorkerLike & { sent: unknown[] };
}

const nextResult = (host: { onmessage: ((event: MessageEvent<AnalysisResult>) => void) | null }) =>
  new Promise<AnalysisResult>((resolve) => {
    host.onmessage = (event) => resolve(event.data);
  });

describe("spawnAnalysis", () => {
  it("hands requests to the worker while it runs", () => {
    const worker = fakeWorker();
    const host = spawnAnalysis(() => worker);
    host.postMessage(block());
    expect(host.inline).toBe(false);
    expect(worker.sent).toHaveLength(1);
  });

  it("analyses on the page when no worker may be created", async () => {
    const host = spawnAnalysis(() => {
      throw new DOMException("blocked", "SecurityError");
    });
    expect(host.inline).toBe(true);
    const result = nextResult(host);
    host.postMessage({ type: "configure", sampleRate: 22_050 });
    host.postMessage(block());
    expect((await result).timestampUs).toBe(1_000_000);
  });

  it("moves to the page when the worker fails to start", async () => {
    const worker = fakeWorker();
    const host = spawnAnalysis(() => worker);
    host.postMessage({ type: "configure", sampleRate: 22_050 });
    worker.onerror?.call(worker as unknown as Worker, { preventDefault: () => undefined } as ErrorEvent);
    expect(host.inline).toBe(true);
    const result = nextResult(host);
    host.postMessage(block());
    expect((await result).type).toBe("features");
    expect(worker.sent).toHaveLength(1);
  });
});
