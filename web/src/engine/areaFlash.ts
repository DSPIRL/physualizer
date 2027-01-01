import { createProgram } from "./gl";
import { FULLSCREEN_VERTEX } from "./shaders";
import { createTarget, deleteTarget, type RenderTarget } from "./targets";

export const FLASH_BUDGET = 6;
export const FLAG_TRANSITIONS = 4;
export const SLOT_SEC = 0.25;
export const SLOTS = 5;
export const RISK_GATE = 0.5;
export const RISK_TILES_PER_FIELD = 8;
export const LUMA_STEP = 0.099;
export const DARK_LIMIT = 0.802;
export const SATURATED = 0.799;
export const FALLBACK_LUMINANCE = 0.09;
export const FALLBACK_GREY = Math.round(255 * linearToSrgb(FALLBACK_LUMINANCE)) / 255;
export const RECOVERY_SEC = SLOTS * SLOT_SEC;

export const FIRST_REDUCTION = 4;

export function srgbToLinear(channel: number): number {
  return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
}

export function linearToSrgb(channel: number): number {
  return channel <= 0.0031308 ? channel * 12.92 : 1.055 * channel ** (1 / 2.4) - 0.055;
}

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

export function limiterBytes(width: number, height: number): number {
  const grid = riskGrid(width, height);
  const pixels = width * height;
  const chain = reductionSizes(width, height).slice(0, grid.reductions).reduce((sum, [w, h]) => sum + w * h, 0);
  return pixels * (4 + 2 * 4 + 2 * 8 + 1) + chain + grid.columns * grid.rows * (4 + 3);
}

export function slotClears(previousBucket: number, bucket: number): number {
  if (bucket - previousBucket >= SLOTS) return (1 << SLOTS) - 1;
  let mask = 0;
  for (let b = previousBucket + 1; b <= bucket; b++) mask |= 1 << (b % SLOTS);
  return mask;
}

export interface RiskGrid {
  readonly reductions: number;
  readonly tile: number;
  readonly columns: number;
  readonly rows: number;
  readonly windowColumns: number;
  readonly windowRows: number;
  readonly tileArea: number;
}

export function riskGrid(width: number, height: number): RiskGrid {
  const fieldWidth = (341 / 1024) * width;
  const fieldHeight = (256 / 768) * height;
  let reductions = 1;
  while (FIRST_REDUCTION * 2 ** reductions <= fieldWidth / RISK_TILES_PER_FIELD) reductions++;
  const tile = FIRST_REDUCTION * 2 ** (reductions - 1);
  const [columns, rows] = reductionSizes(width, height)[reductions - 1] ?? [1, 1];
  return {
    reductions,
    tile,
    columns,
    rows,
    windowColumns: Math.ceil(fieldWidth / tile) + 1,
    windowRows: Math.ceil(fieldHeight / tile) + 1,
    tileArea: (tile * tile) / ((fieldWidth * fieldHeight) / 4),
  };
}

const LIMIT_FRAGMENT = `#version 300 es
precision highp float;
precision highp int;
precision highp usampler2D;
layout(location = 0) out vec4 colorOut;
layout(location = 1) out uvec4 stateOut;
layout(location = 2) out vec4 maskOut;
uniform sampler2D u_frame;
uniform sampler2D u_previous;
uniform usampler2D u_state;
uniform sampler2D u_gate;
uniform sampler2D u_linear;
uniform sampler2D u_carry_color;
uniform usampler2D u_carry_state;
uniform int u_carry;
uniform float u_spent;
uniform float u_dim;
uniform int u_tile;
uniform uint u_slot;
uniform uint u_clear;
uniform float u_reset;
const float LUMA_STEP = ${LUMA_STEP};
const float DARK = ${DARK_LIMIT};
const float SATURATED = ${SATURATED};
struct Detector { float extreme; bool up; bool red; uint slots; };
vec3 toLinear(vec3 c) {
  ivec3 code = ivec3(c * 255.0 + 0.5);
  return vec3(texelFetch(u_linear, ivec2(code.r, 0), 0).r, texelFetch(u_linear, ivec2(code.g, 0), 0).r, texelFetch(u_linear, ivec2(code.b, 0), 0).r);
}
vec3 toSrgb(vec3 c) {
  return mix(c * 12.92, 1.055 * pow(c, vec3(1.0 / 2.4)) - 0.055, step(0.0031308, c));
}
float luma(vec3 linear) {
  return dot(linear, vec3(0.2126, 0.7152, 0.0722));
}
bool saturated(vec3 linear) {
  float sum = linear.r + linear.g + linear.b;
  return sum > 0.0 && linear.r >= SATURATED * sum;
}
uint total(uint slots) {
  uint sum = 0u;
  for (uint i = 0u; i < ${SLOTS}u; i++) sum += (slots >> (3u * i)) & 7u;
  return sum;
}
Detector decode(uint v) {
  uint kept = 0u;
  for (uint i = 0u; i < ${SLOTS}u; i++) {
    if ((u_clear & (1u << i)) == 0u) kept |= ((v >> (13u + 3u * i)) & 7u) << (3u * i);
  }
  return Detector(float(v & 2047u) / 2047.0, (v & 2048u) != 0u, (v & 4096u) != 0u, kept);
}
uint encode(Detector d) {
  return uint(clamp(d.extreme, 0.0, 1.0) * 2047.0 + 0.5) | (d.up ? 2048u : 0u) | (d.red ? 4096u : 0u) | (d.slots << 13u);
}
Detector fresh(vec3 linear) {
  return Detector(luma(linear), true, saturated(linear), 0u);
}
bool flashes(Detector d, vec3 linear) {
  float l = luma(linear);
  bool general = d.up ? d.extreme - l >= LUMA_STEP && l < DARK : l - d.extreme >= LUMA_STEP && d.extreme < DARK;
  return general || saturated(linear) != d.red;
}
Detector advance(Detector d, vec3 linear) {
  float l = luma(linear);
  bool moved = false;
  if (d.up && d.extreme - l >= LUMA_STEP && l < DARK) {
    d.up = false;
    d.extreme = l;
    moved = true;
  } else if (!d.up && l - d.extreme >= LUMA_STEP && d.extreme < DARK) {
    d.up = true;
    d.extreme = l;
    moved = true;
  } else {
    d.extreme = d.up ? max(d.extreme, l) : min(d.extreme, l);
  }
  bool red = saturated(linear);
  if (red != d.red) {
    d.red = red;
    moved = true;
  }
  if (moved) {
    uint shift = 3u * u_slot;
    d.slots = (d.slots & ~(7u << shift)) | (min(((d.slots >> shift) & 7u) + 1u, 7u) << shift);
  }
  return d;
}
void main() {
  ivec2 p = ivec2(gl_FragCoord.xy);
  vec3 current = texelFetch(u_frame, p, 0).rgb;
  vec3 linear = toLinear(current);
  vec3 previous = vec3(${FALLBACK_GREY.toFixed(7)});
  uvec4 state = uvec4(0u);
  if (u_reset < 0.5) {
    previous = texelFetch(u_previous, p, 0).rgb;
    state = texelFetch(u_state, p, 0);
  } else if (u_carry == 1) {
    ivec2 size = textureSize(u_carry_color, 0);
    ivec2 q = clamp(p + ivec2(0, size.y - textureSize(u_frame, 0).y), ivec2(0), size - 1);
    previous = texelFetch(u_carry_color, q, 0).rgb;
    state = texelFetch(u_carry_state, q, 0);
  }
  Detector shown = Detector(luma(toLinear(previous)), true, false, 0u);
  Detector seen = fresh(linear);
  if (u_reset < 0.5 || u_carry == 1) {
    shown = decode(state.x);
    seen = decode(state.y);
  }
  seen = advance(seen, linear);
  vec3 color = current;
  ivec2 tile = min(p / u_tile, textureSize(u_gate, 0) - 1);
  bool spent = u_spent > 0.5 || total(shown.slots) >= ${FLASH_BUDGET}u;
  bool gated = u_spent > 0.5 || texelFetch(u_gate, tile, 0).r * 4.0 > ${RISK_GATE - 2 / 255};
  if (spent && gated && flashes(shown, linear)) {
    vec3 before = toLinear(previous);
    float low = 0.0;
    float high = 1.0;
    color = previous;
    for (int i = 0; i < 8; i++) {
      float a = 0.5 * (low + high);
      vec3 candidate = floor(toSrgb(mix(before, linear, a)) * 255.0 + 0.5) / 255.0;
      if (flashes(shown, toLinear(candidate))) {
        high = a;
      } else {
        low = a;
        color = candidate;
      }
    }
  }
  if (u_dim > 0.5) color = floor(toSrgb(vec3(${FALLBACK_LUMINANCE} * clamp(luma(linear), 0.0, 1.0))) * 255.0 + 0.5) / 255.0;
  shown = advance(shown, color == current ? linear : toLinear(color));
  colorOut = vec4(color, 1.0);
  stateOut = uvec4(encode(shown), encode(seen), 0u, 0u);
  maskOut = vec4(total(seen.slots) >= ${FLAG_TRANSITIONS}u ? 1.0 : 0.0, 0.0, 0.0, 1.0);
}
`;

const DIM_FRAGMENT = `#version 300 es
precision highp float;
out vec4 fragColor;
uniform sampler2D u_frame;
void main() {
  vec3 c = texelFetch(u_frame, ivec2(gl_FragCoord.xy), 0).rgb;
  vec3 linear = mix(c / 12.92, pow((c + 0.055) / 1.055, vec3(2.4)), step(0.04045, c));
  float y = ${FALLBACK_LUMINANCE} * clamp(dot(linear, vec3(0.2126, 0.7152, 0.0722)), 0.0, 1.0);
  float shade = y <= 0.0031308 ? y * 12.92 : 1.055 * pow(y, 1.0 / 2.4) - 0.055;
  fragColor = vec4(vec3(shade), 1.0);
}
`;

const REDUCE_FRAGMENT = `#version 300 es
precision highp float;
out vec4 fragColor;
uniform sampler2D u_source;
uniform float u_factor;
void main() {
  vec2 size = vec2(textureSize(u_source, 0));
  vec2 base = floor(gl_FragCoord.xy) * u_factor;
  float value;
  if (u_factor > 2.5) {
    value = 0.25 * (texture(u_source, (base + vec2(1.0, 1.0)) / size).r + texture(u_source, (base + vec2(3.0, 1.0)) / size).r
      + texture(u_source, (base + vec2(1.0, 3.0)) / size).r + texture(u_source, (base + vec2(3.0, 3.0)) / size).r);
  } else {
    value = texture(u_source, (base + 1.0) / size).r;
  }
  fragColor = vec4(value, 0.0, 0.0, 1.0);
}
`;

const sumFragment = (count: number) => `#version 300 es
precision highp float;
precision highp int;
out uint sumOut;
uniform sampler2D u_source;
void main() {
  ivec2 p = ivec2(gl_FragCoord.xy);
  int last = textureSize(u_source, 0).x - 1;
  uint sum = 0u;
  for (int k = 0; k < ${count}; k++) {
    if (p.x + k <= last) sum += uint(texelFetch(u_source, ivec2(p.x + k, p.y), 0).r * 255.0 + 0.5);
  }
  sumOut = sum;
}
`;

const riskFragment = (count: number, scale: number) => `#version 300 es
precision highp float;
precision highp int;
precision highp usampler2D;
out vec4 fragColor;
uniform usampler2D u_source;
void main() {
  ivec2 p = ivec2(gl_FragCoord.xy);
  int last = textureSize(u_source, 0).y - 1;
  uint sum = 0u;
  for (int k = 0; k < ${count}; k++) {
    if (p.y + k <= last) sum += texelFetch(u_source, ivec2(p.x, p.y + k), 0).r;
  }
  fragColor = vec4(min(float(sum) * ${(scale / 4).toFixed(9)}, 1.0), 0.0, 0.0, 1.0);
}
`;

const spreadFragment = (count: number, across: boolean) => `#version 300 es
precision highp float;
precision highp int;
out vec4 fragColor;
uniform sampler2D u_source;
void main() {
  ivec2 p = ivec2(gl_FragCoord.xy);
  float value = 0.0;
  for (int k = 0; k < ${count}; k++) {
    ivec2 q = p - ivec2(${across ? "k, 0" : "0, k"});
    if (q.x >= 0 && q.y >= 0) value = max(value, texelFetch(u_source, q, 0).r);
  }
  fragColor = vec4(value, 0.0, 0.0, 1.0);
}
`;


interface Surface {
  readonly framebuffer: WebGLFramebuffer;
  readonly textures: readonly WebGLTexture[];
}

type Layer = RenderTarget & Surface;

interface Targets {
  readonly input: Layer;
  readonly mask: WebGLTexture;
  readonly history: [Surface | null, Surface | null];
  readonly chain: Layer[];
  readonly sums: Layer;
  readonly anchors: Layer;
  readonly spread: Layer;
  readonly gate: Layer;
  readonly grid: RiskGrid;
  readonly windows: readonly WebGLProgram[];
}

interface Carry {
  readonly surface: Surface;
  readonly color: WebGLTexture;
  readonly state: WebGLTexture;
}

interface Owned {
  readonly textures: WebGLTexture[];
  readonly framebuffers: WebGLFramebuffer[];
  readonly programs: WebGLProgram[];
}

function surfaces(targets: Targets): Surface[] {
  return [targets.input, ...targets.history.filter((layer): layer is Surface => layer !== null), ...targets.chain, targets.sums, targets.anchors, targets.spread, targets.gate];
}

export type LimiterMode = "live" | "dim" | "dark";

export function clearSafe(gl: WebGL2RenderingContext): void {
  gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  gl.disable(gl.SCISSOR_TEST);
  gl.colorMask(true, true, true, true);
  gl.clearColor(FALLBACK_GREY, FALLBACK_GREY, FALLBACK_GREY, 1);
  gl.clear(gl.COLOR_BUFFER_BIT);
  gl.clearColor(0, 0, 0, 0);
}

export class AreaFlashLimiter {
  private limit: WebGLProgram | null = null;
  private reduce: WebGLProgram | null = null;
  private vao: WebGLVertexArrayObject | null = null;
  private linear: WebGLTexture | null = null;
  private readonly locations = new Map<WebGLProgram, Map<string, WebGLUniformLocation | null>>();
  private targets: Targets | null = null;
  private fallback: Layer | null = null;
  private dim: WebGLProgram | null = null;
  private carry: Carry | null = null;
  private owned: Owned | null = null;
  private state: LimiterMode = "live";
  private broken = false;
  private size: readonly [number, number] = [0, 0];
  private failed: readonly [number, number] | null = null;
  private pending: "blank" | "carry" | null = "blank";
  private dwell = 0;
  private spentUntil = 0;
  private dimUntil = 0;
  private current = 0;
  private clock = 0;
  private bucket = 0;
  private readout: { readonly buffer: WebGLBuffer; sync: WebGLSync | null } | null = null;
  risk: number | null = null;

  constructor(private readonly gl: WebGL2RenderingContext, options: { readonly readout?: boolean } = {}) {
    try {
      this.drain();
      this.limit = createProgram(gl, FULLSCREEN_VERTEX, LIMIT_FRAGMENT);
      this.reduce = createProgram(gl, FULLSCREEN_VERTEX, REDUCE_FRAGMENT);
      this.vao = gl.createVertexArray();
      this.linear = this.texture(256, 1, gl.R32F, gl.NEAREST);
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 256, 1, gl.RED, gl.FLOAT, Float32Array.from({ length: 256 }, (_, i) => srgbToLinear(i / 255)));
      if (!this.vao || gl.getError() !== gl.NO_ERROR || gl.isContextLost()) throw new Error("The flash limiter could not be set up");
      const buffer = options.readout ? gl.createBuffer() : null;
      if (buffer) this.readout = { buffer, sync: null };
    } catch {
      this.broken = true;
      this.state = "dark";
    }
  }

  get mode(): LimiterMode {
    return this.state;
  }

  get degraded(): boolean {
    return this.state !== "live";
  }

  private drain(): void {
    for (let i = 0; i < 16 && this.gl.getError() !== this.gl.NO_ERROR; i++);
  }

  private at(program: WebGLProgram, name: string): WebGLUniformLocation | null {
    let names = this.locations.get(program);
    if (!names) this.locations.set(program, (names = new Map()));
    if (!names.has(name)) names.set(name, this.gl.getUniformLocation(program, name));
    return names.get(name) ?? null;
  }

  private texture(width: number, height: number, internal: number, filter: number): WebGLTexture {
    const { gl } = this;
    const texture = gl.createTexture();
    if (!texture) throw new Error("createTexture failed");
    this.owned?.textures.push(texture);
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texStorage2D(gl.TEXTURE_2D, 1, internal, width, height);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filter);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    return texture;
  }

  private surface(textures: readonly WebGLTexture[]): Surface {
    const { gl } = this;
    const framebuffer = gl.createFramebuffer();
    if (!framebuffer) throw new Error("createFramebuffer failed");
    this.owned?.framebuffers.push(framebuffer);
    gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
    textures.forEach((texture, index) => gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0 + index, gl.TEXTURE_2D, texture, 0));
    gl.drawBuffers(textures.map((_, index) => gl.COLOR_ATTACHMENT0 + index));
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    return { framebuffer, textures };
  }

  private single(width: number, height: number, filter: number, internal: number = this.gl.R8): Layer {
    const texture = this.texture(width, height, internal, filter);
    return { ...this.surface([texture]), texture, width, height };
  }

  private complete(surfaces: readonly Surface[]): boolean {
    const { gl } = this;
    const ok = surfaces.every((surface) => {
      gl.bindFramebuffer(gl.FRAMEBUFFER, surface.framebuffer);
      return gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE;
    });
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    return ok && gl.getError() === gl.NO_ERROR && !gl.isContextLost();
  }

  private track<T>(build: () => T): T | null {
    const owned: Owned = { textures: [], framebuffers: [], programs: [] };
    this.owned = owned;
    try {
      return build();
    } catch {
      this.free(owned);
      return null;
    } finally {
      this.owned = null;
    }
  }

  private free(owned: Owned): void {
    const { gl } = this;
    for (const framebuffer of owned.framebuffers) gl.deleteFramebuffer(framebuffer);
    for (const texture of owned.textures) gl.deleteTexture(texture);
    for (const program of owned.programs) {
      gl.deleteProgram(program);
      this.locations.delete(program);
    }
  }

  private program(source: string): WebGLProgram {
    const program = createProgram(this.gl, FULLSCREEN_VERTEX, source);
    this.owned?.programs.push(program);
    return program;
  }

  target(width: number, height: number): RenderTarget | null {
    try {
      return this.prepare(width, height);
    } catch {
      this.fail();
      return null;
    }
  }

  private prepare(width: number, height: number): RenderTarget | null {
    if (this.broken) return null;
    const same = this.size[0] === width && this.size[1] === height;
    if (this.state === "live" && this.targets && same) return this.targets.input;
    if (this.state !== "live") {
      const retry = this.dwell >= RECOVERY_SEC && !(this.failed?.[0] === width && this.failed[1] === height);
      if (!retry) return same ? this.fallback : this.degrade(width, height);
    }
    return this.allocate(width, height);
  }

  private allocate(width: number, height: number): RenderTarget | null {
    const live = this.state === "live";
    this.drain();
    if (live && this.targets && this.pending === null) {
      this.carry = this.capture();
      this.pending = this.carry ? "carry" : "blank";
    }
    this.releaseLive();
    this.releaseFallback();
    this.size = [width, height];
    const targets = this.track(() => this.build(width, height));
    if (!targets || !this.complete(surfaces(targets))) {
      if (targets) this.targets = targets;
      this.failed = [width, height];
      return this.degrade(width, height);
    }
    this.targets = targets;
    this.current = 1;
    this.pending = live ? (this.pending ?? "blank") : "blank";
    this.state = "live";
    this.failed = null;
    return targets.input;
  }

  private build(width: number, height: number): Targets {
    const { gl } = this;
    const grid = riskGrid(width, height);
    const mask = this.texture(width, height, gl.R8, gl.LINEAR);
    return {
      input: this.single(width, height, gl.LINEAR, gl.RGBA8),
      mask,
      history: [this.layer(width, height, mask), null],
      chain: reductionSizes(width, height).slice(0, grid.reductions).map(([w, h]) => this.single(w, h, gl.LINEAR)),
      sums: this.single(grid.columns, grid.rows, gl.NEAREST, gl.R32UI),
      anchors: this.single(grid.columns, grid.rows, gl.NEAREST),
      spread: this.single(grid.columns, grid.rows, gl.NEAREST),
      gate: this.single(grid.columns, grid.rows, gl.NEAREST),
      grid,
      windows: [
        sumFragment(grid.windowColumns),
        riskFragment(grid.windowRows, grid.tileArea / 255),
        spreadFragment(grid.windowColumns, true),
        spreadFragment(grid.windowRows, false),
      ].map((source) => this.program(source)),
    };
  }

  private layer(width: number, height: number, mask: WebGLTexture): Surface {
    const { gl } = this;
    return this.surface([this.texture(width, height, gl.RGBA8, gl.NEAREST), this.texture(width, height, gl.RG32UI, gl.NEAREST), mask]);
  }

  private capture(): Carry | null {
    const { gl, targets } = this;
    if (!targets) return null;
    const surface = targets.history[this.current];
    const [color, state] = surface?.textures ?? [];
    if (!surface || !color || !state) return null;
    const textures = new Set<WebGLTexture>();
    for (const other of surfaces(targets)) {
      if (other !== surface) gl.deleteFramebuffer(other.framebuffer);
      for (const texture of other.textures) if (!surface.textures.includes(texture)) textures.add(texture);
    }
    for (const texture of textures) gl.deleteTexture(texture);
    for (const program of targets.windows) {
      gl.deleteProgram(program);
      this.locations.delete(program);
    }
    this.targets = null;
    return { surface, color, state };
  }

  private degrade(width: number, height: number): RenderTarget | null {
    const { gl } = this;
    if (this.state === "live") this.dwell = 0;
    this.releaseLive();
    this.releaseFallback();
    this.dropCarry();
    this.pending = "blank";
    this.size = [width, height];
    this.state = "dark";
    this.drain();
    this.dim ??= this.track(() => createProgram(gl, FULLSCREEN_VERTEX, DIM_FRAGMENT));
    if (!this.dim) return null;
    const input = this.track(() => this.single(width, height, gl.LINEAR, gl.RGBA8));
    if (!input) return null;
    this.fallback = input;
    if (!this.complete([input])) {
      this.releaseFallback();
      return null;
    }
    this.state = "dim";
    return input;
  }

  private fail(): void {
    this.broken = true;
    this.state = "dark";
    try {
      this.release();
    } catch {
      this.targets = null;
      this.fallback = null;
      this.carry = null;
    }
  }

  private bind(program: WebGLProgram, textures: readonly (readonly [string, WebGLTexture])[]): void {
    const { gl } = this;
    gl.useProgram(program);
    textures.forEach(([name, texture], unit) => {
      gl.activeTexture(gl.TEXTURE0 + unit);
      gl.bindTexture(gl.TEXTURE_2D, texture);
      gl.uniform1i(this.at(program, name), unit);
    });
  }

  present(dtSec: number): void {
    const step = Number.isFinite(dtSec) ? Math.max(0, dtSec) : 0;
    try {
      if (this.state !== "live") this.dwell += step;
      if (this.state === "dim" && this.fallback && this.dim) this.presentDim(this.fallback, this.dim);
      else if (this.state === "live" && this.targets && this.limit && this.reduce && this.linear) this.presentLive(this.targets, this.limit, this.reduce, this.linear, step);
      else clearSafe(this.gl);
    } catch {
      this.fail();
      try {
        clearSafe(this.gl);
      } catch {
        return;
      }
    }
  }

  private presentDim(input: Layer, dim: WebGLProgram): void {
    const { gl } = this;
    gl.disable(gl.BLEND);
    gl.disable(gl.SCISSOR_TEST);
    gl.bindVertexArray(this.vao);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, input.width, input.height);
    this.bind(dim, [["u_frame", input.texture]]);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    gl.bindVertexArray(null);
  }

  private presentLive(targets: Targets, limit: WebGLProgram, reduce: WebGLProgram, linear: WebGLTexture, step: number): void {
    const { gl } = this;
    const { input, grid, history } = targets;
    const next = 1 - this.current;
    this.clock += step;
    const bucket = Math.floor(this.clock / SLOT_SEC);
    const clear = slotClears(this.bucket, bucket);
    this.bucket = bucket;
    if (this.pending) this.spentUntil = this.clock + RECOVERY_SEC;
    if (this.pending === "blank") this.dimUntil = this.clock + RECOVERY_SEC;
    const from = history[this.current];
    const to = history[next];
    if (!to) throw new Error("The flash limiter lost its history");
    const carry = this.pending === "carry" ? this.carry : null;
    const previous: readonly [WebGLTexture, WebGLTexture] = carry ? [carry.color, carry.state] : from ? [from.textures[0]!, from.textures[1]!] : [linear, targets.sums.texture];
    gl.disable(gl.BLEND);
    gl.disable(gl.SCISSOR_TEST);
    gl.bindVertexArray(this.vao);
    gl.bindFramebuffer(gl.FRAMEBUFFER, to.framebuffer);
    gl.viewport(0, 0, input.width, input.height);
    this.bind(limit, [
      ["u_frame", input.texture],
      ["u_previous", from && !this.pending ? from.textures[0]! : previous[0]],
      ["u_state", from && !this.pending ? from.textures[1]! : previous[1]],
      ["u_gate", targets.gate.texture],
      ["u_linear", linear],
      ["u_carry_color", previous[0]],
      ["u_carry_state", previous[1]],
    ]);
    gl.uniform1ui(this.at(limit, "u_slot"), this.bucket % SLOTS);
    gl.uniform1ui(this.at(limit, "u_clear"), clear);
    gl.uniform1f(this.at(limit, "u_reset"), this.pending ? 1 : 0);
    gl.uniform1i(this.at(limit, "u_carry"), carry ? 1 : 0);
    gl.uniform1f(this.at(limit, "u_spent"), this.clock < this.spentUntil ? 1 : 0);
    gl.uniform1f(this.at(limit, "u_dim"), this.clock < this.dimUntil ? 1 : 0);
    gl.uniform1i(this.at(limit, "u_tile"), grid.tile);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    this.bind(reduce, []);
    gl.activeTexture(gl.TEXTURE0);
    gl.uniform1i(this.at(reduce, "u_source"), 0);
    let source = targets.mask;
    targets.chain.forEach((level, index) => {
      gl.uniform1f(this.at(reduce, "u_factor"), index === 0 ? FIRST_REDUCTION : 2);
      gl.bindFramebuffer(gl.FRAMEBUFFER, level.framebuffer);
      gl.viewport(0, 0, level.width, level.height);
      gl.bindTexture(gl.TEXTURE_2D, source);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      source = level.texture;
    });
    const steps = [source, targets.sums.texture, targets.anchors.texture, targets.spread.texture];
    const outputs = [targets.sums, targets.anchors, targets.spread, targets.gate];
    targets.windows.forEach((program, index) => {
      const target = outputs[index]!;
      gl.bindFramebuffer(gl.FRAMEBUFFER, target.framebuffer);
      gl.viewport(0, 0, target.width, target.height);
      this.bind(program, [["u_source", steps[index]!]]);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    });
    gl.bindVertexArray(null);
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, to.framebuffer);
    gl.readBuffer(gl.COLOR_ATTACHMENT0);
    gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, null);
    gl.blitFramebuffer(0, 0, input.width, input.height, 0, 0, input.width, input.height, gl.COLOR_BUFFER_BIT, gl.NEAREST);
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, null);
    this.sample(targets.gate);
    this.current = next;
    this.pending = null;
    this.dropCarry();
    if (!history[1 - next]) this.allocateHistory(targets, 1 - next);
  }

  private allocateHistory(targets: Targets, index: number): void {
    const [width, height] = this.size;
    const layer = this.track(() => this.layer(width, height, targets.mask));
    if (layer) targets.history[index] = layer;
    if (!layer || !this.complete([layer])) {
      this.failed = [width, height];
      this.degrade(width, height);
    }
  }

  private sample(gate: Layer): void {
    const { gl, readout } = this;
    if (!readout) return;
    const size = gate.width * gate.height * 4;
    if (readout.sync) {
      if (gl.getSyncParameter(readout.sync, gl.SYNC_STATUS) !== gl.SIGNALED) return;
      gl.deleteSync(readout.sync);
      readout.sync = null;
      const data = new Uint8Array(size);
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, readout.buffer);
      gl.getBufferSubData(gl.PIXEL_PACK_BUFFER, 0, data);
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
      let peak = 0;
      for (let i = 0; i < size; i += 4) peak = Math.max(peak, data[i] ?? 0);
      this.risk = (peak / 255) * 4;
      return;
    }
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, gate.framebuffer);
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, readout.buffer);
    gl.bufferData(gl.PIXEL_PACK_BUFFER, size, gl.STREAM_READ);
    gl.readPixels(0, 0, gate.width, gate.height, gl.RGBA, gl.UNSIGNED_BYTE, 0);
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, null);
    readout.sync = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
  }

  private dropCarry(): void {
    const { carry } = this;
    if (!carry) return;
    this.gl.deleteFramebuffer(carry.surface.framebuffer);
    for (const texture of carry.surface.textures) this.gl.deleteTexture(texture);
    this.carry = null;
  }

  private releaseFallback(): void {
    if (!this.fallback) return;
    this.gl.deleteFramebuffer(this.fallback.framebuffer);
    this.gl.deleteTexture(this.fallback.texture);
    this.fallback = null;
  }

  private releaseLive(): void {
    const { gl, targets } = this;
    if (!targets) return;
    const textures = new Set<WebGLTexture>();
    for (const surface of surfaces(targets)) {
      gl.deleteFramebuffer(surface.framebuffer);
      for (const texture of surface.textures) textures.add(texture);
    }
    for (const texture of textures) gl.deleteTexture(texture);
    for (const program of targets.windows) {
      gl.deleteProgram(program);
      this.locations.delete(program);
    }
    this.targets = null;
  }

  release(): void {
    this.releaseLive();
    this.releaseFallback();
    this.dropCarry();
  }

  dispose(): void {
    this.release();
    const { gl } = this;
    for (const program of [this.limit, this.reduce, this.dim]) if (program) gl.deleteProgram(program);
    if (this.linear) gl.deleteTexture(this.linear);
    if (this.readout) {
      if (this.readout.sync) gl.deleteSync(this.readout.sync);
      gl.deleteBuffer(this.readout.buffer);
      this.readout = null;
    }
    if (this.vao) gl.deleteVertexArray(this.vao);
  }
}
