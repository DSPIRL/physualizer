export interface ContextSource {
  getContext(id: "webgl2", options?: WebGLContextAttributes): WebGL2RenderingContext | null;
}

export function createContext(canvas: ContextSource, options: { readonly opaque?: boolean } = {}): WebGL2RenderingContext | null {
  return canvas.getContext("webgl2", { alpha: !options.opaque, antialias: false, premultipliedAlpha: true });
}
