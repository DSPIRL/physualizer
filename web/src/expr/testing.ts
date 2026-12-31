import { compile, type CompileOptions, type Program, type Schema, type Value } from "./index";

export function build(source: string, schema: Schema = {}, options: CompileOptions = {}): Program {
  const result = compile(source, schema, options);
  if (!result.ok) throw new Error(result.errors.map((e) => `${e.line}:${e.column} ${e.message}`).join("\n"));
  return result.program;
}

export function errorsOf(source: string, schema: Schema = {}, options: CompileOptions = {}): string[] {
  const result = compile(source, schema, options);
  if (result.ok) return [];
  return result.errors.map((e) => e.message);
}

export function firstError(source: string, schema: Schema = {}, options: CompileOptions = {}) {
  const result = compile(source, schema, options);
  if (result.ok) throw new Error("expected a compile error");
  const first = result.errors[0];
  if (first === undefined) throw new Error("no diagnostics");
  return first;
}

export function evaluate(expression: string, schema: Schema = {}, options: CompileOptions = {}): Value {
  const program = build(`frame {\n  result = ${expression}\n}`, { ...schema, outputs: { ...schema.outputs, result: "float" } }, options);
  const run = program.runFrame();
  if (!run.ok) throw new Error(`run failed: ${run.reason}`);
  return program.output("result") ?? NaN;
}

export function evaluateAs(type: "float" | "vec2" | "vec3" | "colour", expression: string, schema: Schema = {}): Value {
  const program = build(`frame {\n  result = ${expression}\n}`, { ...schema, outputs: { ...schema.outputs, result: type } });
  const run = program.runFrame();
  if (!run.ok) throw new Error(`run failed: ${run.reason}`);
  return program.output("result") ?? NaN;
}
