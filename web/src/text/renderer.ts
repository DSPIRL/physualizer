import { createProgram } from "../engine/gl";
import { LIMITS } from "../engine/limits";
import { labelKey, sanitizeLabels, type TextLabel, type TextLabelSpec } from "./layout";
import { type CanvasFactory, defaultCanvasFactory, fontPixels, LabelRasterizer, labelQuad, type RasterizedLabel } from "./raster";

export const TEXT_VERTEX = `#version 300 es
uniform mat3 u_view;
uniform vec2 u_center;
uniform vec2 u_half;
uniform float u_rotation;
out vec2 v_uv;
void main() {
  vec2 corner = vec2(float(gl_VertexID & 1), float(gl_VertexID >> 1));
  v_uv = vec2(corner.x, 1.0 - corner.y);
  vec2 local = (corner * 2.0 - 1.0) * u_half;
  float c = cos(u_rotation);
  float s = sin(u_rotation);
  vec2 world = u_center + vec2(local.x * c - local.y * s, local.x * s + local.y * c);
  vec3 clip = u_view * vec3(world, 1.0);
  gl_Position = vec4(clip.xy, 0.0, 1.0);
}
`;

export const TEXT_FRAGMENT = `#version 300 es
precision highp float;
uniform sampler2D u_text;
uniform vec4 u_color;
in vec2 v_uv;
out vec4 fragColor;
void main() {
  float a = texture(u_text, v_uv).a * u_color.a;
  fragColor = vec4(u_color.rgb * a, a);
}
`;

export interface TextRendererOptions {
  readonly createCanvas?: CanvasFactory;
  readonly textureUnit?: number;
  readonly cacheSize?: number;
}

interface CacheEntry {
  readonly texture: WebGLTexture;
  readonly raster: RasterizedLabel;
  used: number;
}

export function pixelsPerUnit(viewportHeight: number, zoom = 1): number {
  const height = Number.isFinite(viewportHeight) && viewportHeight > 0 ? viewportHeight : 1;
  const z = Number.isFinite(zoom) && zoom > 0 ? zoom : 1;
  return (height * z) / 2;
}

export class TextRenderer {
  private readonly program: WebGLProgram;
  private readonly vao: WebGLVertexArrayObject;
  private readonly rasterizer: LabelRasterizer;
  private readonly cache = new Map<string, CacheEntry>();
  private readonly locations: Record<"view" | "center" | "half" | "rotation" | "text" | "color", WebGLUniformLocation | null>;
  private readonly textureUnit: number;
  private readonly cacheSize: number;
  private frame = 0;
  private epoch = 0;
  private readonly onFonts = () => {
    this.epoch++;
  };
  lastDrawn = 0;

  constructor(
    private readonly gl: WebGL2RenderingContext,
    options: TextRendererOptions = {},
  ) {
    this.program = createProgram(gl, TEXT_VERTEX, TEXT_FRAGMENT);
    this.vao = gl.createVertexArray();
    this.rasterizer = new LabelRasterizer(options.createCanvas ?? defaultCanvasFactory);
    this.textureUnit = options.textureUnit ?? 0;
    this.cacheSize = Math.max(LIMITS.maxTextLabels, Math.min(LIMITS.maxTextLabels * 4, options.cacheSize ?? LIMITS.maxTextLabels * 2));
    const at = (name: string) => gl.getUniformLocation(this.program, name);
    this.locations = {
      view: at("u_view"),
      center: at("u_center"),
      half: at("u_half"),
      rotation: at("u_rotation"),
      text: at("u_text"),
      color: at("u_color"),
    };
    globalThis.document?.fonts?.addEventListener?.("loadingdone", this.onFonts);
  }

  get cachedTextures(): number {
    return this.cache.size;
  }

  invalidate(): void {
    this.epoch++;
  }

  draw(specs: readonly TextLabelSpec[], view: Float32Array, pixelsPerUnitValue: number): number {
    const labels = sanitizeLabels(specs);
    const { gl } = this;
    this.frame++;
    let drawn = 0;
    if (labels.length > 0) {
      gl.useProgram(this.program);
      gl.bindVertexArray(this.vao);
      gl.uniformMatrix3fv(this.locations.view, false, view);
      gl.uniform1i(this.locations.text, this.textureUnit);
      gl.activeTexture(gl.TEXTURE0 + this.textureUnit);
      gl.enable(gl.BLEND);
      gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
      for (const label of labels) {
        const entry = this.entry(label, pixelsPerUnitValue);
        if (!entry) continue;
        const quad = labelQuad(label, { ...entry.raster, unitsPerPixel: label.size / entry.raster.lineHeightPx });
        gl.bindTexture(gl.TEXTURE_2D, entry.texture);
        gl.uniform2f(this.locations.center, quad.centerX, quad.centerY);
        gl.uniform2f(this.locations.half, quad.halfWidth, quad.halfHeight);
        gl.uniform1f(this.locations.rotation, label.rotation);
        const [r, g, b, a] = label.color;
        gl.uniform4f(this.locations.color, r, g, b, a);
        gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
        drawn++;
      }
      gl.disable(gl.BLEND);
      gl.bindVertexArray(null);
    }
    this.evict();
    this.lastDrawn = drawn;
    return drawn;
  }

  dispose(): void {
    globalThis.document?.fonts?.removeEventListener?.("loadingdone", this.onFonts);
    for (const entry of this.cache.values()) this.gl.deleteTexture(entry.texture);
    this.cache.clear();
    this.gl.deleteVertexArray(this.vao);
    this.gl.deleteProgram(this.program);
  }

  private entry(label: TextLabel, ppu: number): CacheEntry | null {
    const key = labelKey(label, fontPixels(label, ppu), this.epoch);
    const cached = this.cache.get(key);
    if (cached) {
      cached.used = this.frame;
      return cached;
    }
    const raster = this.rasterizer.rasterize(label, ppu);
    if (!raster) return null;
    const { gl } = this;
    const texture = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, raster.canvas);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    const entry: CacheEntry = { texture, raster, used: this.frame };
    this.cache.set(key, entry);
    return entry;
  }

  private evict(): void {
    if (this.cache.size <= this.cacheSize) return;
    const stale = [...this.cache.entries()].filter(([, e]) => e.used < this.frame).sort((a, b) => a[1].used - b[1].used);
    for (const [key, entry] of stale) {
      if (this.cache.size <= this.cacheSize) break;
      this.gl.deleteTexture(entry.texture);
      this.cache.delete(key);
    }
  }
}
