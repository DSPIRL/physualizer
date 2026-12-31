import { createProgram } from "../engine/gl";
import { LIMITS } from "../engine/limits";
import type { RendererStats } from "../engine/renderer";
import { FULLSCREEN_VERTEX } from "../engine/shaders";
import { internalSize, presentationSize, type RenderTarget } from "../engine/targets";
import type { RuntimeProblem } from "../preset/runtime";
import type { LegacyAudio } from "./audio";
import type { ButterchurnPreset } from "./preset";
import { type HostMessage, readSandboxMessage, sandboxUrl } from "./sandbox";
import { butterchurnSource } from "./vendor";

const PRESENT_FRAGMENT = `#version 300 es
precision highp float;
in vec2 v_uv;
out vec4 fragColor;
uniform sampler2D u_image;
void main() {
  fragColor = vec4(texture(u_image, vec2(v_uv.x, 1.0 - v_uv.y)).rgb, 1.0);
}
`;

export const LEGACY_MAX_SIDE = 1920;
export const LEGACY_FRAME_TIMEOUT_SEC = 4;
export const LEGACY_START_TIMEOUT_SEC = 15;

export interface LegacyRendererOptions {
  readonly audio: LegacyAudio;
  readonly spawn?: () => Worker;
  readonly source?: () => Promise<string>;
  readonly maxPixelRatio?: number;
  readonly lowPower?: boolean;
}

export function legacySize(width: number, height: number): [number, number] {
  const longest = Math.max(width, height);
  const factor = longest > LEGACY_MAX_SIDE ? LEGACY_MAX_SIDE / longest : 1;
  return [Math.max(1, Math.round(width * factor)), Math.max(1, Math.round(height * factor))];
}

export class LegacyRenderer {
  private worker: Worker | null = null;
  private ready = false;
  private pending = false;
  private waitedSec = 0;
  private bitmap: ImageBitmap | null = null;
  private uploaded = false;
  private failure: RuntimeProblem | null = null;
  private readonly program: WebGLProgram;
  private readonly vao: WebGLVertexArrayObject;
  private readonly texture: WebGLTexture;
  private readonly imageLocation: WebGLUniformLocation | null;
  private readonly maxPixelRatio: number;
  private canvasDims: [number, number] = [1, 1];
  private internalDims: [number, number] = [1, 1];
  private sentDims: [number, number] | null = null;
  private scale = 1;

  constructor(
    private readonly gl: WebGL2RenderingContext,
    preset: ButterchurnPreset,
    private readonly options: LegacyRendererOptions,
  ) {
    this.maxPixelRatio = options.maxPixelRatio ?? LIMITS.maxPixelRatio;
    this.program = createProgram(gl, FULLSCREEN_VERTEX, PRESENT_FRAGMENT);
    this.imageLocation = gl.getUniformLocation(this.program, "u_image");
    this.vao = gl.createVertexArray();
    this.texture = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, this.texture);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    let worker: Worker;
    try {
      worker = (options.spawn ?? (() => new Worker(sandboxUrl())))();
    } catch {
      this.fail("this browser cannot run MilkDrop presets in an isolated worker");
      return;
    }
    this.worker = worker;
    worker.onmessage = (event: MessageEvent) => this.receive(event.data);
    worker.onerror = (event: ErrorEvent) => {
      event.preventDefault();
      this.fail(`the MilkDrop preset stopped with an error${event.message ? `: ${event.message.slice(0, 200)}` : ""}`);
    };
    worker.onmessageerror = () => this.fail("the MilkDrop preset sent an unreadable frame");
    (options.source ?? butterchurnSource)().then(
      (source) => {
        if (this.worker !== worker) return;
        const [width, height] = legacySize(...this.internalDims);
        this.sentDims = [width, height];
        this.send({ type: "init", source, preset, width, height });
      },
      () => this.fail("the MilkDrop player could not be loaded"),
    );
  }

  get problem(): RuntimeProblem | null {
    return this.failure;
  }

  get stats(): RendererStats {
    return { canvas: this.canvasDims, internal: this.internalDims, floatTargets: false, shapes: 0 };
  }

  get canvasSize(): readonly [number, number] {
    return this.canvasDims;
  }

  setScale(scale: number): void {
    if (scale === this.scale) return;
    this.scale = scale;
    this.layout();
  }

  resize(cssWidth: number, cssHeight: number, devicePixelRatio: number): void {
    const [width, height] = presentationSize(cssWidth, cssHeight, devicePixelRatio, this.maxPixelRatio, this.options.lowPower ?? false);
    const canvas = this.gl.canvas as HTMLCanvasElement;
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width;
      canvas.height = height;
    }
    this.canvasDims = [width, height];
    this.layout();
  }

  render(input: { readonly dtSec: number }, destination: RenderTarget | null = null): void {
    const { gl } = this;
    const dt = Number.isFinite(input.dtSec) && input.dtSec > 0 ? input.dtSec : 0;
    if (!this.failure) {
      if (this.ready && !this.pending) {
        const audio = this.options.audio.levels();
        this.send({ type: "frame", dt: dt || 1 / 60, audio }, [audio.timeByteArray.buffer, audio.timeByteArrayL.buffer, audio.timeByteArrayR.buffer]);
        this.pending = true;
        this.waitedSec = 0;
      } else {
        this.waitedSec += dt;
        const limit = this.ready ? LEGACY_FRAME_TIMEOUT_SEC : LEGACY_START_TIMEOUT_SEC;
        if (this.waitedSec > limit) this.fail("the MilkDrop preset stopped responding");
      }
    }
    if (this.bitmap) {
      gl.bindTexture(gl.TEXTURE_2D, this.texture);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, this.bitmap);
      this.bitmap.close();
      this.bitmap = null;
      this.uploaded = true;
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, destination?.framebuffer ?? null);
    gl.viewport(0, 0, this.canvasDims[0], this.canvasDims[1]);
    gl.disable(gl.BLEND);
    if (!this.uploaded) {
      gl.clearColor(0, 0, 0, 1);
      gl.clear(gl.COLOR_BUFFER_BIT);
      return;
    }
    gl.useProgram(this.program);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.texture);
    gl.uniform1i(this.imageLocation, 0);
    gl.bindVertexArray(this.vao);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    gl.bindVertexArray(null);
  }

  dispose(): void {
    this.stop();
    this.gl.deleteProgram(this.program);
    this.gl.deleteVertexArray(this.vao);
    this.gl.deleteTexture(this.texture);
  }

  private layout(): void {
    this.internalDims = internalSize(this.canvasDims[0], this.canvasDims[1], this.scale);
    if (!this.ready || !this.sentDims) return;
    const [width, height] = legacySize(...this.internalDims);
    if (width === this.sentDims[0] && height === this.sentDims[1]) return;
    this.sentDims = [width, height];
    this.send({ type: "resize", width, height });
  }

  private receive(data: unknown): void {
    const message = readSandboxMessage(data);
    if (!message || this.failure) {
      if (message?.type === "frame") message.bitmap.close();
      return;
    }
    switch (message.type) {
      case "ready":
        this.ready = true;
        this.waitedSec = 0;
        this.layout();
        break;
      case "frame":
        this.bitmap?.close();
        this.bitmap = message.bitmap;
        this.pending = false;
        this.waitedSec = 0;
        break;
      case "error":
        this.fail(`the MilkDrop preset failed${message.message ? `: ${message.message}` : ""}`);
        break;
    }
  }

  private send(message: HostMessage, transfer: Transferable[] = []): void {
    try {
      this.worker?.postMessage(message, transfer);
    } catch {
      this.fail("the MilkDrop preset could not be started");
    }
  }

  private fail(message: string): void {
    if (this.failure) return;
    this.failure = { where: "milkdrop", message };
    this.stop();
  }

  private stop(): void {
    this.worker?.terminate();
    this.worker = null;
    this.bitmap?.close();
    this.bitmap = null;
  }
}
