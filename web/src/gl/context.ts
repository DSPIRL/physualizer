export interface ContextSource {
  getContext(id: "webgl2", options?: WebGLContextAttributes): WebGL2RenderingContext | null;
}

export function createContext(canvas: ContextSource): WebGL2RenderingContext | null {
  return canvas.getContext("webgl2", { alpha: true, antialias: false, premultipliedAlpha: true });
}
