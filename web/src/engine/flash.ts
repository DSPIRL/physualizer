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

export const FIRST_REDUCTION = 4;

export function reductionSizes(width: number, height: number): [number, number][] {
  const sizes: [number, number][] = [];
  let w = Math.max(1, Math.floor(width));
  let h = Math.max(1, Math.floor(height));
  while (w > 1 || h > 1) {
    const factor = sizes.length === 0 ? FIRST_REDUCTION : 2;
    w = Math.ceil(w / factor);
    h = Math.ceil(h / factor);
    sizes.push([w, h]);
  }
  return sizes;
}

export function tileLevel(width: number, height: number): number {
  return Math.max(0, Math.floor(Math.log2(Math.max(width, height))) - TILE_LEVELS);
}

const REDUCE_FRAGMENT = `#version 300 es
precision highp float;
out vec4 fragColor;
uniform sampler2D u_source;
uniform float u_factor;
void main() {
  vec2 size = vec2(textureSize(u_source, 0));
  vec2 base = floor(gl_FragCoord.xy) * u_factor;
  vec3 color;
  if (u_factor > 2.5) {
    color = 0.25 * (texture(u_source, (base + vec2(1.0, 1.0)) / size).rgb + texture(u_source, (base + vec2(3.0, 1.0)) / size).rgb
      + texture(u_source, (base + vec2(1.0, 3.0)) / size).rgb + texture(u_source, (base + vec2(3.0, 3.0)) / size).rgb);
  } else {
    color = texture(u_source, (base + 1.0) / size).rgb;
  }
  fragColor = vec4(color, 1.0);
}
`;

const LIMIT_FRAGMENT = `#version 300 es
precision highp float;
in vec2 v_uv;
out vec4 fragColor;
uniform sampler2D u_frame;
uniform sampler2D u_previous;
uniform sampler2D u_frame_tiles;
uniform sampler2D u_previous_tiles;
uniform sampler2D u_frame_global;
uniform sampler2D u_previous_global;
uniform vec2 u_tile_scale;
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
  vec2 tileUv = v_uv * u_tile_scale;
  float tile = gain(luma(texture(u_frame_tiles, tileUv).rgb), luma(texture(u_previous_tiles, tileUv).rgb));
  float whole = gain(luma(texelFetch(u_frame_global, ivec2(0), 0).rgb), luma(texelFetch(u_previous_global, ivec2(0), 0).rgb));
  fragColor = vec4(mix(previous, current, min(tile, whole)), 1.0);
}
`;

type LimitUniform = "frame" | "previous" | "frameTiles" | "previousTiles" | "frameGlobal" | "previousGlobal" | "tileScale" | "step" | "reset";

export class FlashLimiter {
  private readonly program: WebGLProgram;
  private readonly reduce: WebGLProgram;
  private readonly vao: WebGLVertexArrayObject;
  private readonly uniforms: Record<LimitUniform, WebGLUniformLocation | null>;
  private readonly sourceUniform: WebGLUniformLocation | null;
  private readonly factorUniform: WebGLUniformLocation | null;
  private input: RenderTarget | null = null;
  private history: [RenderTarget, RenderTarget] | null = null;
  private chains: [RenderTarget[], RenderTarget[]] | null = null;
  private level = 0;
  private current = 0;
  private fresh = true;

  constructor(private readonly gl: WebGL2RenderingContext) {
    this.program = createProgram(gl, FULLSCREEN_VERTEX, LIMIT_FRAGMENT);
    this.reduce = createProgram(gl, FULLSCREEN_VERTEX, REDUCE_FRAGMENT);
    this.vao = gl.createVertexArray();
    const at = (name: string) => gl.getUniformLocation(this.program, name);
    this.uniforms = {
      frame: at("u_frame"),
      previous: at("u_previous"),
      frameTiles: at("u_frame_tiles"),
      previousTiles: at("u_previous_tiles"),
      frameGlobal: at("u_frame_global"),
      previousGlobal: at("u_previous_global"),
      tileScale: at("u_tile_scale"),
      step: at("u_max_step"),
      reset: at("u_reset"),
    };
    this.sourceUniform = gl.getUniformLocation(this.reduce, "u_source");
    this.factorUniform = gl.getUniformLocation(this.reduce, "u_factor");
  }

  target(width: number, height: number): RenderTarget {
    if (this.input && this.input.width === width && this.input.height === height && this.history && this.chains) return this.input;
    this.release();
    const make = (w: number, h: number) =>
      createTarget(this.gl, w, h, { internalFormat: this.gl.RGBA8, type: this.gl.UNSIGNED_BYTE, float: false });
    const sizes = reductionSizes(width, height);
    const chain = () => (sizes.length > 0 ? sizes : [[1, 1] as [number, number]]).map(([w, h]) => make(w, h));
    this.input = make(width, height);
    this.history = [make(width, height), make(width, height)];
    this.chains = [chain(), chain()];
    this.level = Math.min(tileLevel(width, height) - Math.log2(FIRST_REDUCTION), this.chains[0].length - 1);
    this.fresh = true;
    return this.input;
  }

  reset(): void {
    this.fresh = true;
  }

  private reduceInto(source: RenderTarget, chain: readonly RenderTarget[]): void {
    const { gl } = this;
    gl.useProgram(this.reduce);
    gl.activeTexture(gl.TEXTURE0);
    gl.uniform1i(this.sourceUniform, 0);
    let from = source;
    for (const level of chain) {
      gl.uniform1f(this.factorUniform, from === source ? FIRST_REDUCTION : 2);
      gl.bindFramebuffer(gl.FRAMEBUFFER, level.framebuffer);
      gl.viewport(0, 0, level.width, level.height);
      gl.bindTexture(gl.TEXTURE_2D, from.texture);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      from = level;
    }
  }

  private tiles(chain: readonly RenderTarget[], source: RenderTarget): RenderTarget {
    return this.level >= 0 ? (chain[this.level] as RenderTarget) : source;
  }

  present(dtSec: number): void {
    const { gl, input, history, chains } = this;
    if (!input || !history || !chains) return;
    const previous = history[this.current];
    const output = history[1 - this.current];
    if (!previous || !output) return;
    const [frameChain, previousChain] = chains;
    gl.disable(gl.BLEND);
    gl.bindVertexArray(this.vao);
    if (!this.fresh) this.reduceInto(input, frameChain);
    const frameTiles = this.tiles(frameChain, input);
    const previousTiles = this.tiles(previousChain, previous);
    gl.bindFramebuffer(gl.FRAMEBUFFER, output.framebuffer);
    gl.viewport(0, 0, output.width, output.height);
    gl.useProgram(this.program);
    const textures: [WebGLUniformLocation | null, WebGLTexture][] = [
      [this.uniforms.frame, input.texture],
      [this.uniforms.previous, previous.texture],
      [this.uniforms.frameTiles, frameTiles.texture],
      [this.uniforms.previousTiles, previousTiles.texture],
      [this.uniforms.frameGlobal, (frameChain[frameChain.length - 1] as RenderTarget).texture],
      [this.uniforms.previousGlobal, (previousChain[previousChain.length - 1] as RenderTarget).texture],
    ];
    textures.forEach(([location, texture], unit) => {
      gl.activeTexture(gl.TEXTURE0 + unit);
      gl.bindTexture(gl.TEXTURE_2D, texture);
      gl.uniform1i(location, unit);
    });
    const scale = this.level >= 0 ? FIRST_REDUCTION * 2 ** this.level : 1;
    gl.uniform2f(this.uniforms.tileScale, output.width / (frameTiles.width * scale), output.height / (frameTiles.height * scale));
    gl.uniform1f(this.uniforms.step, maxLuminanceStep(dtSec));
    gl.uniform1f(this.uniforms.reset, this.fresh ? 1 : 0);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    this.reduceInto(output, previousChain);
    gl.bindVertexArray(null);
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
    for (const chain of this.chains ?? []) for (const target of chain) deleteTarget(this.gl, target);
    this.input = null;
    this.history = null;
    this.chains = null;
  }

  dispose(): void {
    this.release();
    this.gl.deleteProgram(this.program);
    this.gl.deleteProgram(this.reduce);
    this.gl.deleteVertexArray(this.vao);
  }
}
