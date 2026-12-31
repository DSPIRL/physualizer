import { Analyzer } from "./analyzer";
import type { AnalysisRequest, AnalysisResult } from "./protocol";

export interface AnalysisPort {
  onmessage: ((event: MessageEvent<AnalysisResult>) => void) | null;
  postMessage(request: AnalysisRequest, transfer?: Transferable[]): void;
  terminate(): void;
}

export type WorkerLike = Pick<Worker, "postMessage" | "terminate" | "onmessage" | "onerror">;

class AnalysisHost implements AnalysisPort {
  onmessage: ((event: MessageEvent<AnalysisResult>) => void) | null = null;
  private worker: WorkerLike | null = null;
  private analyzer: Analyzer | null = null;
  private configure: AnalysisRequest | null = null;

  constructor(create: () => WorkerLike) {
    try {
      const worker = create();
      worker.onmessage = (event: MessageEvent<AnalysisResult>) => {
        if (this.worker === worker) this.onmessage?.(event);
      };
      worker.onerror = (event: ErrorEvent) => {
        event.preventDefault();
        if (this.worker === worker) this.runInline();
      };
      this.worker = worker;
    } catch {
      this.runInline();
    }
  }

  get inline(): boolean {
    return this.analyzer !== null;
  }

  postMessage(request: AnalysisRequest, transfer: Transferable[] = []): void {
    if (request.type === "configure") this.configure = request;
    if (this.worker) {
      this.worker.postMessage(request, transfer);
      return;
    }
    const output = this.analyzer?.handle(request);
    if (output) queueMicrotask(() => this.onmessage?.(new MessageEvent("message", { data: output.result })));
  }

  terminate(): void {
    this.worker?.terminate();
    this.worker = null;
  }

  private runInline(): void {
    this.worker?.terminate();
    this.worker = null;
    this.analyzer ??= new Analyzer();
    if (this.configure) this.analyzer.handle(this.configure);
  }
}

export function spawnAnalysis(create: () => WorkerLike): AnalysisPort & { readonly inline: boolean } {
  return new AnalysisHost(create);
}
