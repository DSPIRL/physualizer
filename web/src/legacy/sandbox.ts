import type { ButterchurnAudio } from "./audio";
import type { ButterchurnPreset } from "./preset";

export type HostMessage =
  | { readonly type: "init"; readonly source: string; readonly preset: ButterchurnPreset; readonly width: number; readonly height: number }
  | { readonly type: "resize"; readonly width: number; readonly height: number }
  | { readonly type: "frame"; readonly dt: number; readonly audio: ButterchurnAudio };

export type SandboxMessage =
  | { readonly type: "ready" }
  | { readonly type: "frame"; readonly bitmap: ImageBitmap }
  | { readonly type: "error"; readonly message: string };

export const BLOCKED_GLOBALS = [
  "fetch",
  "XMLHttpRequest",
  "WebSocket",
  "WebTransport",
  "EventSource",
  "importScripts",
  "Worker",
  "SharedWorker",
  "BroadcastChannel",
  "indexedDB",
  "caches",
  "RTCPeerConnection",
] as const;

export function sandboxMain(blocked: readonly string[]): void {
  type Visualizer = {
    loadPreset(preset: unknown, blendTime: number): void;
    setRendererSize(width: number, height: number): void;
    render(options: unknown): void;
  };
  type Library = { createVisualizer(context: null, canvas: OffscreenCanvas, options: Record<string, number>): Visualizer };
  const scope = globalThis as unknown as Record<string, unknown>;
  const post = (message: unknown, transfer: Transferable[] = []) =>
    (globalThis as unknown as { postMessage(m: unknown, t: Transferable[]): void }).postMessage(message, transfer);
  const listen = globalThis.addEventListener.bind(globalThis);

  class ImageShim {
    onload: (() => void) | null = null;
    bitmap: ImageBitmap | null = null;
    set src(url: string) {
      const match = /^data:([^;,]+);base64,(.*)$/.exec(url);
      if (!match) return;
      const bytes = Uint8Array.from(atob(match[2] ?? ""), (c) => c.charCodeAt(0));
      createImageBitmap(new Blob([bytes], { type: match[1] ?? "" })).then(
        (bitmap) => {
          this.bitmap = bitmap;
          this.onload?.();
        },
        () => undefined,
      );
    }
  }
  const proto = WebGL2RenderingContext.prototype as unknown as Record<string, (...args: unknown[]) => unknown>;
  const texImage2D = proto["texImage2D"];
  if (texImage2D) {
    proto["texImage2D"] = function (this: unknown, ...args: unknown[]) {
      const last = args[args.length - 1];
      if (last instanceof ImageShim) {
        if (!last.bitmap) return undefined;
        args[args.length - 1] = last.bitmap;
      }
      return texImage2D.apply(this, args);
    };
  }
  scope["window"] = globalThis;
  scope["Image"] = ImageShim;
  scope["document"] = { createElement: () => new OffscreenCanvas(1, 1) };

  for (let target: object | null = globalThis; target; target = Object.getPrototypeOf(target) as object | null) {
    for (const name of blocked) {
      if (!Object.prototype.hasOwnProperty.call(target, name)) continue;
      try {
        Object.defineProperty(target, name, { value: undefined, writable: false, configurable: false });
      } catch {
        continue;
      }
    }
  }
  for (const name of blocked) {
    try {
      Object.defineProperty(globalThis, name, { value: undefined, writable: false, configurable: false });
    } catch {
      continue;
    }
  }

  let visualizer: Visualizer | null = null;
  let canvas: OffscreenCanvas | null = null;
  const size = (value: unknown) => Math.max(1, Math.min(4096, Math.round(Number(value) || 1)));
  listen("message", (event: MessageEvent) => {
    const data = event.data as { type?: unknown; [key: string]: unknown };
    try {
      if (data.type === "init" && !visualizer) {
        (0, eval)(String(data["source"]));
        const exported = scope["butterchurn"] as (Library & { default?: Library }) | undefined;
        const library = exported?.createVisualizer ? exported : exported?.default;
        if (!library) throw new Error("Butterchurn did not load");
        const width = size(data["width"]);
        const height = size(data["height"]);
        canvas = new OffscreenCanvas(width, height);
        visualizer = library.createVisualizer(null, canvas, { width, height, pixelRatio: 1, textureRatio: 1 });
        visualizer.loadPreset(data["preset"], 0);
        post({ type: "ready" });
      } else if (data.type === "resize" && visualizer && canvas) {
        const width = size(data["width"]);
        const height = size(data["height"]);
        canvas.width = width;
        canvas.height = height;
        visualizer.setRendererSize(width, height);
      } else if (data.type === "frame" && visualizer && canvas) {
        const dt = Number(data["dt"]);
        visualizer.render({ audioLevels: data["audio"], elapsedTime: Number.isFinite(dt) && dt > 0 ? dt : 1 / 60 });
        const bitmap = canvas.transferToImageBitmap();
        post({ type: "frame", bitmap }, [bitmap]);
      }
    } catch (error) {
      post({ type: "error", message: String(error instanceof Error ? error.message : error).slice(0, 300) });
    }
  });
}

export function sandboxScript(): string {
  return `(${sandboxMain.toString()})(${JSON.stringify(BLOCKED_GLOBALS)});`;
}

export function sandboxUrl(): string {
  return `data:text/javascript;charset=utf-8,${encodeURIComponent(sandboxScript())}`;
}

export function readSandboxMessage(data: unknown): SandboxMessage | null {
  if (typeof data !== "object" || data === null) return null;
  const message = data as Record<string, unknown>;
  switch (message["type"]) {
    case "ready":
      return { type: "ready" };
    case "frame":
      return typeof ImageBitmap !== "undefined" && message["bitmap"] instanceof ImageBitmap ? { type: "frame", bitmap: message["bitmap"] } : null;
    case "error":
      return { type: "error", message: String(message["message"] ?? "").slice(0, 300) };
    default:
      return null;
  }
}
