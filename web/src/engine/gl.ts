export interface ShaderDiagnostic {
  readonly stage: "vertex" | "fragment" | "link";
  readonly line: number | null;
  readonly message: string;
}

export class ShaderError extends Error {
  constructor(readonly diagnostics: readonly ShaderDiagnostic[]) {
    super(diagnostics.map((d) => `${d.stage}${d.line ? `:${d.line}` : ""} ${d.message}`).join("\n"));
  }
}

export function parseShaderLog(
  log: string,
  stage: ShaderDiagnostic["stage"],
  lineOffset = 0,
): ShaderDiagnostic[] {
  return log
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const match = /^(?:ERROR|WARNING):\s*\d+:(\d+):\s*(.*)$/.exec(line);
      if (!match) return { stage, line: null, message: line };
      return { stage, line: Number(match[1]) - lineOffset, message: match[2] ?? "" };
    });
}

function compile(
  gl: WebGL2RenderingContext,
  type: number,
  source: string,
  stage: "vertex" | "fragment",
  lineOffset: number,
): WebGLShader {
  const shader = gl.createShader(type);
  if (!shader) throw new ShaderError([{ stage, line: null, message: "createShader failed" }]);
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    const log = gl.getShaderInfoLog(shader) ?? "";
    gl.deleteShader(shader);
    throw new ShaderError(parseShaderLog(log, stage, lineOffset));
  }
  return shader;
}

export function createProgram(
  gl: WebGL2RenderingContext,
  vertexSource: string,
  fragmentSource: string,
  fragmentLineOffset = 0,
): WebGLProgram {
  const vertex = compile(gl, gl.VERTEX_SHADER, vertexSource, "vertex", 0);
  let fragment: WebGLShader;
  try {
    fragment = compile(gl, gl.FRAGMENT_SHADER, fragmentSource, "fragment", fragmentLineOffset);
  } catch (error) {
    gl.deleteShader(vertex);
    throw error;
  }
  const program = gl.createProgram();
  gl.attachShader(program, vertex);
  gl.attachShader(program, fragment);
  gl.linkProgram(program);
  gl.deleteShader(vertex);
  gl.deleteShader(fragment);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    const log = gl.getProgramInfoLog(program) ?? "";
    gl.deleteProgram(program);
    throw new ShaderError(parseShaderLog(log, "link"));
  }
  return program;
}
