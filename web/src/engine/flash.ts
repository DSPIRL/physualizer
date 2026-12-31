import { createProgram } from "./gl";
import { FULLSCREEN_VERTEX } from "./shaders";
import { createTarget, deleteTarget, type RenderTarget } from "./targets";

export const MAX_FLASHES_PER_SEC = 3;
export const FLASH_THRESHOLD = 0.1;
export const LUMINANCE_SLEW_PER_SEC = 2 * FLASH_THRESHOLD * MAX_FLASHES_PER_SEC * 0.8;
export const TILE_LEVELS = 4;

export function srgbToLinear(channel: number): number {
  return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
}

export function relativeLuminance(r: number, g: number, b: number): number {
  return 0.2126 * srgbToLinear(r) + 0.7152 * srgbToLinear(g) + 0.0722 * srgbToLinear(b);
}

export function maxLuminanceStep(dtSec: number): number {
  const dt = Number.isFinite(dtSec) ? Math.max(0, Math.min(0.1, dtSec)) : 0;
  return LUMINANCE_SLEW_PER_SEC * dt;
}

export function flashGain(current: number, previous: number, maxStep: number): number {
  const delta = Math.abs(current - previous);
  return delta > maxStep && delta > 0 ? maxStep / delta : 1;
}

export function countFlashes(luminance: readonly number[], threshold = FLASH_THRESHOLD): number {
  let low = luminance[0] ?? 0;
  let high = low;
  let direction = 0;
  let transitions = 0;
  for (const value of luminance.slice(1)) {
    if (direction !== 1 && value - low >= threshold) {
      transitions++;
      direction = 1;
      high = value;
    } else if (direction !== -1 && high - value >= threshold) {
      transitions++;
      direction = -1;
      low = value;
    }
    high = direction === -1 ? value : Math.max(high, value);
    low = direction === 1 ? value : Math.min(low, value);
  }
  return Math.floor(transitions / 2);
}

const LIMIT_FRAGMENT = `#version 300 es
precision highp float;
in vec2 v_uv;
out vec4 fragColor;
uniform sampler2D u_frame;
uniform sampler2D u_previous;
uniform float u_tile_level;
uniform float u_global_level;
uniform float u_max_step;
uniform float u_reset;
vec3 toLinear(vec3 c) {
  return mix(c / 12.92, pow((c + 0.055) / 1.055, vec3(2.4)), step(0.04045, c));
}
float luma(vec3 c) {
  return dot(toLinear(clamp(c, 0.0, 1.0)), vec3(0.2126, 0.7152, 0.0722));
}
float gain(float current, float previous) {
  float delta = abs(current - previous);
  return delta > u_max_step ? u_max_step / delta : 1.0;
}
void main() {
  vec3 current = texture(u_frame, v_uv).rgb;
  if (u_reset > 0.5) {
    fragColor = vec4(current, 1.0);
    return;
  }
  vec3 previous = texture(u_previous, v_uv).rgb;
  float tile = gain(luma(textureLod(u_frame, v_uv, u_tile_level).rgb), luma(textureLod(u_previous, v_uv, u_tile_level).rgb));
  float whole = gain(luma(textureLod(u_frame, vec2(0.5), u_global_level).rgb), luma(textureLod(u_previous, vec2(0.5), u_global_level).rgb));
  fragColor = vec4(mix(previous, current, min(tile, whole)), 1.0);
}
`;

export class FlashLimiter {
  private readonly program: WebGLProgram;
  private readonly vao: WebGLVertexArrayObject;
  private readonly uniforms: Record<"frame" | "previous" | "tile" | "global" | "step" | "reset", WebGLUniformLocation | null>;
  private input: RenderTarget | null = null;
  private history: [RenderTarget, RenderTarget] | null = null;
  private current = 0;
  private fresh = true;

  constructor(private readonly gl: WebGL2RenderingContext) {
    this.program = createProgram(gl, FULLSCREEN_VERTEX, LIMIT_FRAGMENT);
    this.vao = gl.createVertexArray();
    const at = (name: string) => gl.getUniformLocation(this.program, name);
    this.uniforms = {
      frame: at("u_frame"),
      previous: at("u_previous"),
      tile: at("u_tile_level"),
      global: at("u_global_level"),
      step: at("u_max_step"),
      reset: at("u_reset"),
    };
  }

  target(width: number, height: number): RenderTarget {
    if (this.input && this.input.width === width && this.input.height === height && this.history) return this.input;
    this.release();
    const make = () => {
      const target = createTarget(this.gl, width, height, { internalFormat: this.gl.RGBA8, type: this.gl.UNSIGNED_BYTE, float: false });
      this.gl.bindTexture(this.gl.TEXTURE_2D, target.texture);
      this.gl.texParameteri(this.gl.TEXTURE_2D, this.gl.TEXTURE_MIN_FILTER, this.gl.LINEAR_MIPMAP_LINEAR);
      this.gl.generateMipmap(this.gl.TEXTURE_2D);
      return target;
    };
    this.input = make();
    this.history = [make(), make()];
    this.fresh = true;
    return this.input;
  }

  reset(): void {
    this.fresh = true;
  }

  present(dtSec: number): void {
    const { gl, input, history } = this;
    if (!input || !history) return;
    const previous = history[this.current];
    const output = history[1 - this.current];
    if (!previous || !output) return;
    gl.bindTexture(gl.TEXTURE_2D, input.texture);
    gl.generateMipmap(gl.TEXTURE_2D);
    const top = Math.floor(Math.log2(Math.max(input.width, input.height)));
    gl.bindFramebuffer(gl.FRAMEBUFFER, output.framebuffer);
    gl.viewport(0, 0, output.width, output.height);
    gl.disable(gl.BLEND);
    gl.useProgram(this.program);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, input.texture);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, previous.texture);
    gl.uniform1i(this.uniforms.frame, 0);
    gl.uniform1i(this.uniforms.previous, 1);
    gl.uniform1f(this.uniforms.tile, Math.max(0, top - TILE_LEVELS));
    gl.uniform1f(this.uniforms.global, top);
    gl.uniform1f(this.uniforms.step, maxLuminanceStep(dtSec));
    gl.uniform1f(this.uniforms.reset, this.fresh ? 1 : 0);
    gl.bindVertexArray(this.vao);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    gl.bindTexture(gl.TEXTURE_2D, output.texture);
    gl.generateMipmap(gl.TEXTURE_2D);
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, output.framebuffer);
    gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, null);
    gl.blitFramebuffer(0, 0, output.width, output.height, 0, 0, output.width, output.height, gl.COLOR_BUFFER_BIT, gl.NEAREST);
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, null);
    this.current = 1 - this.current;
    this.fresh = false;
  }

  release(): void {
    deleteTarget(this.gl, this.input);
    for (const target of this.history ?? []) deleteTarget(this.gl, target);
    this.input = null;
    this.history = null;
  }

  dispose(): void {
    this.release();
    this.gl.deleteProgram(this.program);
    this.gl.deleteVertexArray(this.vao);
  }
}
