import type { ReportValue } from "./protocol";

export interface ReportEnvironment {
  readonly userAgent: string;
  readonly mode: string;
  readonly reducedMotion: boolean;
}

export function capabilityReport(
  gl: WebGL2RenderingContext | null,
  environment: ReportEnvironment,
  error?: string,
): Record<string, ReportValue> {
  const report: Record<string, ReportValue> = {
    kind: error ? "error" : "capability",
    webgl2: gl !== null,
    mode: environment.mode,
    user_agent: environment.userAgent,
    reduced_motion: environment.reducedMotion,
  };
  if (gl) {
    const debug = gl.getExtension("WEBGL_debug_renderer_info");
    report["renderer"] = String(gl.getParameter(gl.RENDERER) ?? "");
    report["gpu"] = debug ? String(gl.getParameter(debug.UNMASKED_RENDERER_WEBGL) ?? "") : null;
    report["max_texture_size"] = Number(gl.getParameter(gl.MAX_TEXTURE_SIZE) ?? 0);
    report["float_textures"] = gl.getExtension("EXT_color_buffer_float") !== null;
  }
  if (error) report["error"] = error;
  return report;
}
