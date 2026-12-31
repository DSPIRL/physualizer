import { LOW_POWER } from "./limits";
import type { LayerConfig } from "./renderer";

export interface RenderTarget {
  readonly framebuffer: WebGLFramebuffer;
  readonly texture: WebGLTexture;
  readonly width: number;
  readonly height: number;
}

export interface TargetFormat {
  readonly internalFormat: number;
  readonly type: number;
  readonly float: boolean;
}

export function chooseTargetFormat(gl: WebGL2RenderingContext, lowPower = false): TargetFormat {
  if (!lowPower && gl.getExtension("EXT_color_buffer_float")) {
    return { internalFormat: gl.RGBA16F, type: gl.HALF_FLOAT, float: true };
  }
  return { internalFormat: gl.RGBA8, type: gl.UNSIGNED_BYTE, float: false };
}

export function createTarget(
  gl: WebGL2RenderingContext,
  width: number,
  height: number,
  format: TargetFormat,
): RenderTarget {
  const texture = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, texture);
  gl.texImage2D(gl.TEXTURE_2D, 0, format.internalFormat, width, height, 0, gl.RGBA, format.type, null);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  const framebuffer = gl.createFramebuffer();
  gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
  gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, 0);
  gl.clearColor(0, 0, 0, 1);
  gl.viewport(0, 0, width, height);
  gl.clear(gl.COLOR_BUFFER_BIT);
  gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  return { framebuffer, texture, width, height };
}

export function deleteTarget(gl: WebGL2RenderingContext, target: RenderTarget | null): void {
  if (!target) return;
  gl.deleteFramebuffer(target.framebuffer);
  gl.deleteTexture(target.texture);
}

export function blitTarget(gl: WebGL2RenderingContext, from: RenderTarget, to: RenderTarget): void {
  gl.bindFramebuffer(gl.READ_FRAMEBUFFER, from.framebuffer);
  gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, to.framebuffer);
  gl.blitFramebuffer(0, 0, from.width, from.height, 0, 0, to.width, to.height, gl.COLOR_BUFFER_BIT, gl.LINEAR);
  gl.bindFramebuffer(gl.READ_FRAMEBUFFER, null);
  gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, null);
}

export function internalSize(canvasWidth: number, canvasHeight: number, scale: number): [number, number] {
  const s = Number.isFinite(scale) ? Math.max(0.1, Math.min(1, scale)) : 1;
  return [Math.max(1, Math.round(canvasWidth * s)), Math.max(1, Math.round(canvasHeight * s))];
}

export function canvasSize(cssWidth: number, cssHeight: number, devicePixelRatio: number, maxRatio: number): [number, number] {
  const ratio = Math.min(Number.isFinite(devicePixelRatio) && devicePixelRatio > 0 ? devicePixelRatio : 1, maxRatio);
  return [Math.max(1, Math.round(cssWidth * ratio)), Math.max(1, Math.round(cssHeight * ratio))];
}

export function lowPowerCanvasSize(cssWidth: number, cssHeight: number): [number, number] {
  const [width, height] = canvasSize(cssWidth, cssHeight, LOW_POWER.pixelRatio, LOW_POWER.pixelRatio);
  const scale = Math.min(LOW_POWER.canvasScale, LOW_POWER.maxCanvasEdge / Math.max(width, height));
  return [Math.max(1, Math.round(width * scale)), Math.max(1, Math.round(height * scale))];
}

export interface TargetPlan {
  readonly frames: 0 | 1 | 2;
  readonly background: boolean;
}

export function targetPlan(layers: Pick<LayerConfig, "background" | "feedback">, direct: boolean): TargetPlan {
  if (layers.feedback) return { frames: 2, background: Boolean(layers.background) };
  return { frames: direct ? 0 : 1, background: false };
}

export type Presentation = "post" | "copy" | "direct";

export interface PresentationConditions {
  readonly lowPower: boolean;
  readonly post?: string | undefined;
  readonly feedback: boolean;
  readonly scale: number;
  readonly flashLimited: boolean;
}

export function presentation(conditions: PresentationConditions): Presentation {
  if (!conditions.lowPower || conditions.post || conditions.flashLimited) return "post";
  return !conditions.feedback && conditions.scale === 1 ? "direct" : "copy";
}

export const SAFE_MAX_PIXELS = 1920 * 1080;

export function cappedPixelRatio(cssWidth: number, cssHeight: number, devicePixelRatio: number, maxPixels: number): number {
  const ratio = Number.isFinite(devicePixelRatio) && devicePixelRatio > 0 ? devicePixelRatio : 1;
  const area = Math.max(1, cssWidth) * Math.max(1, cssHeight);
  return Math.min(ratio, Math.sqrt(maxPixels / area));
}

export function presentationSize(
  cssWidth: number,
  cssHeight: number,
  devicePixelRatio: number,
  maxRatio: number,
  lowPower: boolean,
): [number, number] {
  return lowPower ? lowPowerCanvasSize(cssWidth, cssHeight) : canvasSize(cssWidth, cssHeight, devicePixelRatio, maxRatio);
}
