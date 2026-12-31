import { type AudioFeatures, SCALAR_FEATURES, SPECTRUM_BINS, WAVEFORM_POINTS } from "../analysis/features";
import { BEAT_SOURCE_CODE, type BeatSource } from "./beat";
import { type CameraState, viewMatrix, worldUnitsPerPixel } from "./camera";
import { type FeedbackParams, feedbackGrid, frameFeedback, sanitizeOffsets } from "./feedback";
import { createProgram } from "./gl";
import { LIMITS } from "./limits";
import {
  BAND_UNIFORMS,
  DEFAULT_FEEDBACK,
  DEFAULT_POST,
  FEEDBACK_MAIN,
  FEEDBACK_UNIFORMS,
  FEEDBACK_VERTEX,
  FRAGMENT_PRELUDE,
  FULLSCREEN_VERTEX,
  SCENE_FRAGMENT,
  SCENE_VERTEX,
  TEXTURE_UNITS,
} from "./shaders";
import { SHADERTOY_PRELUDE, wrapShadertoy } from "../preset/shadertoy";
import { SHAPE_FLOATS, type ShapeBatch } from "./shapes";
import { SPECTROGRAM_ROWS, SpectrogramClock } from "./spectrogram";
import { pixelsPerUnit, type TextLabelSpec, TextRenderer } from "../text";

const TEXT_TEXTURE_UNIT = 4;
import {
  blitTarget,
  chooseTargetFormat,
  createTarget,
  deleteTarget,
  internalSize,
  type Presentation,
  presentation,
  presentationSize,
  type RenderTarget,
  type TargetFormat,
  type TargetPlan,
  targetPlan,
} from "./targets";

export interface LayerConfig {
  readonly id: string;
  readonly bundled: boolean;
  readonly header?: string;
  readonly background?: string;
  readonly backgroundShadertoy?: boolean;
  readonly feedback?: { readonly shader?: string };
  readonly scene?: boolean;
  readonly post?: string;
  readonly postShadertoy?: boolean;
}

export interface FrameInput {
  readonly timeSec: number;
  readonly dtSec: number;
  readonly frame: number;
  readonly features: AudioFeatures;
  readonly waveform: Float32Array;
  readonly spectrum: Float32Array;
  readonly beatPulse: number;
  readonly downbeat: number;
  readonly beatSource: BeatSource;
  readonly feedback: Readonly<FeedbackParams>;
  readonly feedbackOffsets?: Float32Array;
  readonly camera: Readonly<CameraState>;
  readonly allowShake: boolean;
  readonly shapes: ShapeBatch;
  readonly q?: Float32Array;
  readonly params?: ReadonlyMap<string, number | readonly number[]>;
  readonly labels?: readonly TextLabelSpec[];
}

export interface RendererOptions {
  readonly maxPixelRatio?: number;
  readonly lowPower?: boolean;
}

export interface RendererStats {
  readonly canvas: readonly [number, number];
  readonly internal: readonly [number, number];
  readonly floatTargets: boolean;
  readonly shapes: number;
  readonly targets?: number;
  readonly presentation?: Presentation;
}

class Pass {
  private readonly locations = new Map<string, WebGLUniformLocation | null>();

  constructor(
    private readonly gl: WebGL2RenderingContext,
    readonly program: WebGLProgram,
  ) {}

  location(name: string): WebGLUniformLocation | null {
    let location = this.locations.get(name);
    if (location === undefined) {
      location = this.gl.getUniformLocation(this.program, name);
      this.locations.set(name, location);
    }
    return location;
  }

  float(name: string, value: number): void {
    const location = this.location(name);
    if (location) this.gl.uniform1f(location, value);
  }

  vec2(name: string, x: number, y: number): void {
    const location = this.location(name);
    if (location) this.gl.uniform2f(location, x, y);
  }

  vec3(name: string, x: number, y: number, z: number): void {
    const location = this.location(name);
    if (location) this.gl.uniform3f(location, x, y, z);
  }

  int(name: string, value: number): void {
    const location = this.location(name);
    if (location) this.gl.uniform1i(location, value);
  }

  floats(name: string, values: Float32Array): void {
    const location = this.location(name);
    if (location) this.gl.uniform1fv(location, values);
  }

  dispose(): void {
    this.gl.deleteProgram(this.program);
  }
}

interface Programs {
  readonly background: Pass | null;
  readonly feedback: Pass | null;
  readonly post: Pass;
}

const lineCount = (text: string) => text.split("\n").length - 1;

function fragmentSource(config: LayerConfig, body: string, shadertoy: boolean): { source: string; offset: number } {
  const header = FRAGMENT_PRELUDE + (config.header ?? "");
  if (!shadertoy) return { source: header + body, offset: lineCount(header) };
  const wrapped = wrapShadertoy(body);
  return { source: header + wrapped, offset: lineCount(header) + lineCount(SHADERTOY_PRELUDE) };
}

function compilePrograms(gl: WebGL2RenderingContext, config: LayerConfig): Programs {
  const built: Pass[] = [];
  try {
    let background: Pass | null = null;
    if (config.background) {
      const { source, offset } = fragmentSource(config, config.background, config.backgroundShadertoy ?? false);
      background = new Pass(gl, createProgram(gl, FULLSCREEN_VERTEX, source, offset));
      built.push(background);
    }
    let feedback: Pass | null = null;
    if (config.feedback) {
      const header = FRAGMENT_PRELUDE + (config.header ?? "") + FEEDBACK_UNIFORMS;
      const source = header + (config.feedback.shader ?? DEFAULT_FEEDBACK) + FEEDBACK_MAIN;
      feedback = new Pass(gl, createProgram(gl, FEEDBACK_VERTEX, source, lineCount(header)));
      built.push(feedback);
    }
    const postSource = fragmentSource(config, config.post ?? DEFAULT_POST, config.post ? (config.postShadertoy ?? false) : false);
    const post = new Pass(gl, createProgram(gl, FULLSCREEN_VERTEX, postSource.source, postSource.offset));
    return { background, feedback, post };
  } catch (error) {
    for (const pass of built) pass.dispose();
    throw error;
  }
}

export interface AudioSamplers {
  readonly waveform: boolean;
  readonly spectrum: boolean;
  readonly spectrogram: boolean;
}

function audioSamplers(programs: Programs): AudioSamplers {
  const passes = [programs.background, programs.feedback, programs.post].filter((pass): pass is Pass => pass !== null);
  const uses = (name: string) => passes.some((pass) => pass.location(name) !== null);
  return { waveform: uses("u_waveform"), spectrum: uses("u_spectrum"), spectrogram: uses("u_spectrogram") };
}

function configureTexture(gl: WebGL2RenderingContext, texture: WebGLTexture, width: number, height: number): void {
  gl.bindTexture(gl.TEXTURE_2D, texture);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.R16F, width, height, 0, gl.RED, gl.FLOAT, new Float32Array(width * height));
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
}

export class Renderer {
  private programs: Programs;
  private config: LayerConfig;
  private readonly scene: Pass;
  private readonly format: TargetFormat;
  private readonly fullscreenVao: WebGLVertexArrayObject;
  private readonly gridVao: WebGLVertexArrayObject;
  private readonly gridOffsets: WebGLBuffer;
  private readonly gridIndexCount: number;
  private readonly gridVertexCount: number;
  private readonly sceneVao: WebGLVertexArrayObject;
  private text: TextRenderer | null = null;
  private readonly instances: WebGLBuffer;
  private readonly waveformTexture: WebGLTexture;
  private readonly spectrumTexture: WebGLTexture;
  private readonly spectrogramTexture: WebGLTexture;
  private readonly spectrogram = new SpectrogramClock();
  private readonly spectrogramRows = new Float32Array(SPECTRUM_BINS * SPECTROGRAM_ROWS);
  private spectrogramStale = false;
  private samplers: AudioSamplers;
  private readonly artworkTexture: WebGLTexture;
  private readonly blankTexture: WebGLTexture;
  private artworkReady = false;
  private readonly buffers: WebGLBuffer[] = [];
  private readonly maxPixelRatio: number;
  private readonly lowPower: boolean;
  private frames: RenderTarget[] = [];
  private backgroundTarget: RenderTarget | null = null;
  private allocated = false;
  private plan: TargetPlan = { frames: 0, background: false };
  private flashLimited = false;
  private current = 0;
  private canvasDims: [number, number] = [1, 1];
  private internalDims: [number, number] = [1, 1];
  private scale = 1;
  private offsetsDirty = false;
  private lastShapes = 0;

  constructor(
    private readonly gl: WebGL2RenderingContext,
    config: LayerConfig,
    options: RendererOptions = {},
  ) {
    this.maxPixelRatio = options.maxPixelRatio ?? LIMITS.maxPixelRatio;
    this.lowPower = options.lowPower ?? false;
    this.format = chooseTargetFormat(gl, this.lowPower);
    this.programs = compilePrograms(gl, config);
    this.samplers = audioSamplers(this.programs);
    this.config = config;
    try {
      this.scene = new Pass(gl, createProgram(gl, SCENE_VERTEX, SCENE_FRAGMENT));
    } catch (error) {
      this.disposePrograms(this.programs);
      throw error;
    }
    this.fullscreenVao = gl.createVertexArray();

    const grid = feedbackGrid();
    this.gridVertexCount = grid.vertexCount;
    this.gridIndexCount = grid.indices.length;
    this.gridVao = gl.createVertexArray();
    gl.bindVertexArray(this.gridVao);
    this.buffer(gl.ARRAY_BUFFER, grid.positions, gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    this.gridOffsets = this.buffer(gl.ARRAY_BUFFER, new Float32Array(grid.vertexCount * 2), gl.DYNAMIC_DRAW);
    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1, 2, gl.FLOAT, false, 0, 0);
    this.buffer(gl.ELEMENT_ARRAY_BUFFER, grid.indices, gl.STATIC_DRAW);
    gl.bindVertexArray(null);

    this.sceneVao = gl.createVertexArray();
    gl.bindVertexArray(this.sceneVao);
    this.instances = this.buffer(gl.ARRAY_BUFFER, new Float32Array(LIMITS.maxShapes * SHAPE_FLOATS), gl.DYNAMIC_DRAW);
    for (let i = 0; i < 4; i++) {
      gl.enableVertexAttribArray(i);
      gl.vertexAttribPointer(i, 4, gl.FLOAT, false, SHAPE_FLOATS * 4, i * 16);
      gl.vertexAttribDivisor(i, 1);
    }
    gl.bindVertexArray(null);

    this.waveformTexture = gl.createTexture();
    configureTexture(gl, this.waveformTexture, WAVEFORM_POINTS, 2);
    this.spectrumTexture = gl.createTexture();
    configureTexture(gl, this.spectrumTexture, SPECTRUM_BINS, 1);
    this.spectrogramTexture = gl.createTexture();
    configureTexture(gl, this.spectrogramTexture, SPECTRUM_BINS, SPECTROGRAM_ROWS);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.REPEAT);
    this.blankTexture = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, this.blankTexture);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([0, 0, 0, 255]));
    this.artworkTexture = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, this.artworkTexture);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(4));
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  }

  setArtwork(image: TexImageSource | null): void {
    const { gl } = this;
    gl.activeTexture(gl.TEXTURE0 + TEXTURE_UNITS.artwork);
    gl.bindTexture(gl.TEXTURE_2D, this.artworkTexture);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    if (image) {
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, image);
      gl.generateMipmap(gl.TEXTURE_2D);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
    } else {
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(4));
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    }
    this.artworkReady = image !== null;
  }

  get floatTargets(): boolean {
    return this.format.float;
  }

  get stats(): RendererStats {
    return {
      canvas: this.canvasDims,
      internal: this.internalDims,
      floatTargets: this.format.float,
      shapes: this.lastShapes,
      targets: this.frames.length + (this.backgroundTarget ? 1 : 0),
      presentation: this.presentation,
    };
  }

  get presentation(): Presentation {
    return presentation({
      lowPower: this.lowPower,
      post: this.config.post,
      feedback: Boolean(this.config.feedback),
      scale: this.scale,
      flashLimited: this.flashLimited,
    });
  }

  get canvasSize(): readonly [number, number] {
    return this.canvasDims;
  }

  get activeConfig(): LayerConfig {
    return this.config;
  }

  setConfig(config: LayerConfig): void {
    const next = compilePrograms(this.gl, config);
    this.disposePrograms(this.programs);
    this.programs = next;
    this.samplers = audioSamplers(next);
    this.config = config;
    if (!this.allocated) return;
    const plan = targetPlan(config, this.presentation === "direct");
    if (plan.frames !== this.plan.frames || plan.background !== this.plan.background) this.allocate();
    else this.clearTargets();
  }

  setFlashLimited(enabled: boolean): void {
    if (enabled === this.flashLimited) return;
    this.flashLimited = enabled;
    if (this.allocated) this.allocate();
  }

  setScale(scale: number): void {
    if (scale === this.scale) return;
    this.scale = scale;
    this.allocate();
  }

  resize(cssWidth: number, cssHeight: number, devicePixelRatio: number): void {
    const [width, height] = presentationSize(cssWidth, cssHeight, devicePixelRatio, this.maxPixelRatio, this.lowPower);
    const canvas = this.gl.canvas as HTMLCanvasElement;
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width;
      canvas.height = height;
    }
    if (width !== this.canvasDims[0] || height !== this.canvasDims[1] || !this.allocated) {
      this.canvasDims = [width, height];
      this.allocate();
    }
  }

  render(input: FrameInput, destination: RenderTarget | null = null): void {
    const { gl, programs } = this;
    if (!this.allocated) return;
    const [width, height] = this.internalDims;
    const mode = this.presentation;
    const target = this.frames[this.current] ?? null;
    const previous = this.frames.length === 2 ? (this.frames[1 - this.current] ?? null) : null;
    if (!target && mode !== "direct") return;

    gl.disable(gl.BLEND);
    gl.disable(gl.DEPTH_TEST);
    this.uploadAudio(input);

    if (programs.feedback && target && previous) {
      if (programs.background && this.backgroundTarget) {
        gl.bindFramebuffer(gl.FRAMEBUFFER, this.backgroundTarget.framebuffer);
        gl.viewport(0, 0, width, height);
        this.fullscreen(programs.background, input, width, height);
      }
      gl.bindFramebuffer(gl.FRAMEBUFFER, target.framebuffer);
      gl.viewport(0, 0, width, height);
      this.drawFeedback(programs.feedback, input, previous, width, height);
    } else if (target) {
      gl.bindFramebuffer(gl.FRAMEBUFFER, target.framebuffer);
      gl.viewport(0, 0, width, height);
      if (programs.background) {
        this.fullscreen(programs.background, input, width, height);
      } else {
        gl.clearColor(0, 0, 0, 1);
        gl.clear(gl.COLOR_BUFFER_BIT);
      }
    } else {
      gl.bindFramebuffer(gl.FRAMEBUFFER, destination?.framebuffer ?? null);
      gl.viewport(0, 0, width, height);
      gl.clearColor(0, 0, 0, 1);
      gl.clear(gl.COLOR_BUFFER_BIT);
      gl.colorMask(true, true, true, false);
      try {
        if (programs.background) this.fullscreen(programs.background, input, width, height);
        if (this.config.scene !== false) this.drawScene(input, width, height);
      } finally {
        gl.colorMask(true, true, true, true);
      }
      return;
    }

    if (this.config.scene !== false) this.drawScene(input, width, height);

    if (mode === "copy") {
      gl.bindFramebuffer(gl.READ_FRAMEBUFFER, target.framebuffer);
      gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, destination?.framebuffer ?? null);
      const filter = width === this.canvasDims[0] && height === this.canvasDims[1] ? gl.NEAREST : gl.LINEAR;
      gl.blitFramebuffer(0, 0, width, height, 0, 0, this.canvasDims[0], this.canvasDims[1], gl.COLOR_BUFFER_BIT, filter);
      gl.bindFramebuffer(gl.READ_FRAMEBUFFER, null);
      gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, null);
    } else {
      gl.bindFramebuffer(gl.FRAMEBUFFER, destination?.framebuffer ?? null);
      gl.viewport(0, 0, this.canvasDims[0], this.canvasDims[1]);
      gl.activeTexture(gl.TEXTURE0 + TEXTURE_UNITS.primary);
      gl.bindTexture(gl.TEXTURE_2D, target.texture);
      gl.useProgram(programs.post.program);
      programs.post.int("u_scene", TEXTURE_UNITS.primary);
      this.fullscreen(programs.post, input, this.canvasDims[0], this.canvasDims[1]);
    }
    if (this.frames.length === 2) this.current = 1 - this.current;
  }

  dispose(): void {
    const { gl } = this;
    this.disposePrograms(this.programs);
    this.scene.dispose();
    this.text?.dispose();
    this.text = null;
    gl.deleteVertexArray(this.fullscreenVao);
    gl.deleteVertexArray(this.gridVao);
    gl.deleteVertexArray(this.sceneVao);
    for (const buffer of this.buffers) gl.deleteBuffer(buffer);
    gl.deleteTexture(this.waveformTexture);
    gl.deleteTexture(this.spectrumTexture);
    gl.deleteTexture(this.spectrogramTexture);
    gl.deleteTexture(this.artworkTexture);
    gl.deleteTexture(this.blankTexture);
    this.releaseTargets();
  }

  private buffer(target: number, data: BufferSource, usage: number): WebGLBuffer {
    const buffer = this.gl.createBuffer();
    this.gl.bindBuffer(target, buffer);
    this.gl.bufferData(target, data, usage);
    this.buffers.push(buffer);
    return buffer;
  }

  private allocate(): void {
    const { gl } = this;
    const [width, height] = internalSize(this.canvasDims[0], this.canvasDims[1], this.scale);
    const plan = targetPlan(this.config, this.presentation === "direct");
    const sameSize = this.allocated && width === this.internalDims[0] && height === this.internalDims[1];
    if (sameSize && plan.frames === this.plan.frames && plan.background === this.plan.background) return;
    const next = Array.from({ length: plan.frames }, () => createTarget(gl, width, height, this.format));
    if (plan.frames === 2 && this.frames.length === 2) {
      const previous = this.frames[1 - this.current];
      const fresh = next[1 - this.current];
      if (previous && fresh) blitTarget(gl, previous, fresh);
    }
    this.releaseTargets();
    this.frames = next;
    this.backgroundTarget = plan.background ? createTarget(gl, width, height, this.format) : null;
    if (plan.frames < 2) this.current = 0;
    this.plan = plan;
    this.internalDims = [width, height];
    this.allocated = true;
  }

  private clearTargets(): void {
    const { gl } = this;
    for (const target of [...this.frames, this.backgroundTarget]) {
      if (!target) continue;
      gl.bindFramebuffer(gl.FRAMEBUFFER, target.framebuffer);
      gl.viewport(0, 0, target.width, target.height);
      gl.clearColor(0, 0, 0, 1);
      gl.clear(gl.COLOR_BUFFER_BIT);
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  }

  private releaseTargets(): void {
    for (const target of this.frames) deleteTarget(this.gl, target);
    deleteTarget(this.gl, this.backgroundTarget);
    this.frames = [];
    this.backgroundTarget = null;
    this.allocated = false;
  }

  get audioSamplers(): AudioSamplers {
    return this.samplers;
  }

  private uploadAudio(input: FrameInput): void {
    const { gl, samplers } = this;
    if (samplers.waveform) {
      gl.activeTexture(gl.TEXTURE0 + TEXTURE_UNITS.waveform);
      gl.bindTexture(gl.TEXTURE_2D, this.waveformTexture);
      if (input.waveform.length >= WAVEFORM_POINTS * 2) {
        gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, WAVEFORM_POINTS, 2, gl.RED, gl.FLOAT, input.waveform, 0);
      }
    }
    if (samplers.spectrum) {
      gl.activeTexture(gl.TEXTURE0 + TEXTURE_UNITS.spectrum);
      gl.bindTexture(gl.TEXTURE_2D, this.spectrumTexture);
      if (input.spectrum.length >= SPECTRUM_BINS) {
        gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, SPECTRUM_BINS, 1, gl.RED, gl.FLOAT, input.spectrum, 0);
      }
    }
    const rows = this.spectrogram.advance(input.timeSec);
    const spectrum = input.spectrum.length >= SPECTRUM_BINS ? input.spectrum : null;
    if (!samplers.spectrogram) {
      if (spectrum) {
        for (let i = 0; i < rows; i++) this.spectrogramRows.set(spectrum.subarray(0, SPECTRUM_BINS), this.spectrogram.next() * SPECTRUM_BINS);
        if (rows > 0) this.spectrogramStale = true;
      }
      return;
    }
    gl.activeTexture(gl.TEXTURE0 + TEXTURE_UNITS.spectrogram);
    gl.bindTexture(gl.TEXTURE_2D, this.spectrogramTexture);
    if (spectrum) {
      for (let i = 0; i < rows; i++) {
        const row = this.spectrogram.next();
        this.spectrogramRows.set(spectrum.subarray(0, SPECTRUM_BINS), row * SPECTRUM_BINS);
        if (!this.spectrogramStale) gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, row, SPECTRUM_BINS, 1, gl.RED, gl.FLOAT, spectrum, 0);
      }
    }
    if (this.spectrogramStale) {
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, SPECTRUM_BINS, SPECTROGRAM_ROWS, gl.RED, gl.FLOAT, this.spectrogramRows, 0);
      this.spectrogramStale = false;
    }
  }

  private common(pass: Pass, input: FrameInput, width: number, height: number): void {
    const { gl } = this;
    gl.useProgram(pass.program);
    pass.float("u_time", input.timeSec);
    pass.float("u_dt", input.dtSec);
    pass.float("u_frame", input.frame);
    pass.float("u_aspect", width / height);
    pass.vec2("u_resolution", width, height);
    const { levels, bands } = input.features;
    for (const name of SCALAR_FEATURES) {
      const level = levels[name];
      pass.float(`u_audio_${name}`, level.value);
      pass.float(`u_audio_${name}_fast`, level.fast);
      pass.float(`u_audio_${name}_slow`, level.slow);
    }
    const [bandValue, bandFast, bandSlow] = BAND_UNIFORMS;
    pass.floats(bandValue, bands.value);
    pass.floats(bandFast, bands.fast);
    pass.floats(bandSlow, bands.slow);
    pass.float("u_beat_pulse", input.beatPulse);
    pass.float("u_beat_downbeat", input.downbeat);
    pass.float("u_beat_source", BEAT_SOURCE_CODE[input.beatSource]);
    pass.int("u_waveform", TEXTURE_UNITS.waveform);
    pass.int("u_spectrum", TEXTURE_UNITS.spectrum);
    pass.int("u_spectrogram", TEXTURE_UNITS.spectrogram);
    pass.float("u_spectrogram_head", this.spectrogram.head(input.timeSec));
    this.bindArtwork(pass);
    if (input.q) pass.floats("u_q[0]", input.q);
    if (input.params) {
      for (const [id, value] of input.params) {
        if (typeof value === "number") pass.float(`u_param_${id}`, value);
        else pass.vec3(`u_param_${id}`, value[0] ?? 0, value[1] ?? 0, value[2] ?? 0);
      }
    }
  }

  private fullscreen(pass: Pass, input: FrameInput, width: number, height: number): void {
    const { gl } = this;
    this.common(pass, input, width, height);
    gl.bindVertexArray(this.fullscreenVao);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  private drawFeedback(pass: Pass, input: FrameInput, previous: RenderTarget, width: number, height: number): void {
    const { gl } = this;
    this.common(pass, input, width, height);
    const fb = frameFeedback(input.feedback, input.dtSec);
    pass.float("u_fb_zoom", fb.zoom);
    pass.float("u_fb_rotation", fb.rotation);
    pass.vec2("u_fb_center", fb.centerX, fb.centerY);
    pass.vec2("u_fb_translate", fb.translateX, fb.translateY);
    pass.vec2("u_fb_stretch", fb.stretchX, fb.stretchY);
    pass.float("u_fb_warp", fb.warp);
    pass.float("u_fb_warp_speed", fb.warpSpeed);
    pass.float("u_fb_warp_scale", fb.warpScale);
    pass.float("u_fb_decay", fb.decay);
    pass.float("u_fb_wrap", fb.wrap);
    pass.float("u_fb_bias", this.format.float ? 0 : 1.5 / 255);
    pass.float("u_has_background", this.programs.background ? 1 : 0);
    gl.activeTexture(gl.TEXTURE0 + TEXTURE_UNITS.primary);
    gl.bindTexture(gl.TEXTURE_2D, previous.texture);
    pass.int("u_prev", TEXTURE_UNITS.primary);
    gl.activeTexture(gl.TEXTURE0 + TEXTURE_UNITS.background);
    gl.bindTexture(gl.TEXTURE_2D, this.backgroundTarget?.texture ?? this.blankTexture);
    pass.int("u_background", TEXTURE_UNITS.background);
    gl.bindVertexArray(this.gridVao);
    if (input.feedbackOffsets && input.feedbackOffsets.length === this.gridVertexCount * 2) {
      gl.bindBuffer(gl.ARRAY_BUFFER, this.gridOffsets);
      gl.bufferSubData(gl.ARRAY_BUFFER, 0, sanitizeOffsets(input.feedbackOffsets));
      this.offsetsDirty = true;
    } else if (this.offsetsDirty) {
      gl.bindBuffer(gl.ARRAY_BUFFER, this.gridOffsets);
      gl.bufferSubData(gl.ARRAY_BUFFER, 0, new Float32Array(this.gridVertexCount * 2));
      this.offsetsDirty = false;
    }
    gl.drawElements(gl.TRIANGLES, this.gridIndexCount, gl.UNSIGNED_SHORT, 0);
  }

  private drawScene(input: FrameInput, width: number, height: number): void {
    const { gl } = this;
    const count = Math.min(input.shapes.count, LIMITS.maxShapes);
    this.lastShapes = count;
    const labels = input.labels ?? [];
    if (count === 0 && labels.length === 0) return;
    const view = viewMatrix(input.camera, { aspect: width / height, timeSec: input.timeSec, allowShake: input.allowShake });
    if (count > 0) this.drawShapes(input, view, count, height);
    if (labels.length > 0) {
      this.text ??= new TextRenderer(gl, { textureUnit: TEXT_TEXTURE_UNIT });
      this.text.draw(labels, view, pixelsPerUnit(height, input.camera.zoom));
    }
  }

  private drawShapes(input: FrameInput, view: Float32Array, count: number, height: number): void {
    const { gl } = this;
    gl.useProgram(this.scene.program);
    const location = this.scene.location("u_view");
    if (location) gl.uniformMatrix3fv(location, false, view);
    this.scene.float("u_pixel", worldUnitsPerPixel(input.camera, height));
    this.bindArtwork(this.scene);
    gl.bindVertexArray(this.sceneVao);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.instances);
    gl.bufferSubData(gl.ARRAY_BUFFER, 0, input.shapes.data, 0, count * SHAPE_FLOATS);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, count);
    gl.disable(gl.BLEND);
  }

  private bindArtwork(pass: Pass): void {
    const { gl } = this;
    gl.activeTexture(gl.TEXTURE0 + TEXTURE_UNITS.artwork);
    gl.bindTexture(gl.TEXTURE_2D, this.artworkTexture);
    pass.int("u_artwork", TEXTURE_UNITS.artwork);
    pass.float("u_artwork_ready", this.artworkReady ? 1 : 0);
  }

  private disposePrograms(programs: Programs): void {
    programs.background?.dispose();
    programs.feedback?.dispose();
    programs.post.dispose();
  }
}
