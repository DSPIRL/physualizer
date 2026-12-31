import { createProgram } from "./gl";
import { BLEND_FRAGMENT, FULLSCREEN_VERTEX } from "./shaders";
import { createTarget, deleteTarget, type RenderTarget, type TargetFormat } from "./targets";

export class Compositor {
  private readonly program: WebGLProgram;
  private readonly vao: WebGLVertexArrayObject;
  private readonly locations: { from: WebGLUniformLocation | null; to: WebGLUniformLocation | null; mix: WebGLUniformLocation | null };
  private targets: [RenderTarget, RenderTarget] | null = null;
  private readonly format: TargetFormat;

  constructor(private readonly gl: WebGL2RenderingContext) {
    this.program = createProgram(gl, FULLSCREEN_VERTEX, BLEND_FRAGMENT);
    this.vao = gl.createVertexArray();
    this.locations = {
      from: gl.getUniformLocation(this.program, "u_from"),
      to: gl.getUniformLocation(this.program, "u_to"),
      mix: gl.getUniformLocation(this.program, "u_mix"),
    };
    this.format = { internalFormat: gl.RGBA8, type: gl.UNSIGNED_BYTE, float: false };
  }

  layers(width: number, height: number): [RenderTarget, RenderTarget] {
    const current = this.targets;
    if (current && current[0].width === width && current[0].height === height) return current;
    this.release();
    this.targets = [createTarget(this.gl, width, height, this.format), createTarget(this.gl, width, height, this.format)];
    return this.targets;
  }

  blend(mix: number, destination: RenderTarget | null = null): void {
    const { gl } = this;
    if (!this.targets) return;
    const [from, to] = this.targets;
    gl.bindFramebuffer(gl.FRAMEBUFFER, destination?.framebuffer ?? null);
    gl.viewport(0, 0, from.width, from.height);
    gl.disable(gl.BLEND);
    gl.useProgram(this.program);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, from.texture);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, to.texture);
    gl.uniform1i(this.locations.from, 0);
    gl.uniform1i(this.locations.to, 1);
    gl.uniform1f(this.locations.mix, Math.max(0, Math.min(1, Number.isFinite(mix) ? mix : 1)));
    gl.bindVertexArray(this.vao);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  release(): void {
    for (const target of this.targets ?? []) deleteTarget(this.gl, target);
    this.targets = null;
  }

  dispose(): void {
    this.release();
    this.gl.deleteProgram(this.program);
    this.gl.deleteVertexArray(this.vao);
  }
}
