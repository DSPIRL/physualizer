import { Compiler, errorDiagnostic } from "./compiler";
import { ExprError } from "./lexer";
import { parse } from "./parser";
import { Program, type ProgramOptions } from "./program";
import { normalizeSchema } from "./schema";
import { DEFAULT_LIMITS, type Diagnostic, type Limits, type Schema } from "./types";

export { Program } from "./program";
export type { ElementColumns, ElementInfo, InputHandle, InputInfo, OutputInfo, ProgramOptions, ProgramStatus } from "./program";
export { SchemaError } from "./schema";
export { DEFAULT_BUDGET, DEFAULT_LIMITS } from "./types";
export type {
  Budget,
  Diagnostic,
  ElementDecl,
  InputDecl,
  Limits,
  OutputDecl,
  PassName,
  RunResult,
  RuntimeDiagnostic,
  Schema,
  Value,
  ValueType,
} from "./types";

export interface CompileOptions extends ProgramOptions {
  readonly limits?: Partial<Limits>;
}

export type CompileResult =
  | { readonly ok: true; readonly program: Program }
  | { readonly ok: false; readonly errors: readonly Diagnostic[] };

function mergeLimits(overrides: Partial<Limits> | undefined): Limits {
  const merged: Record<string, number> = { ...DEFAULT_LIMITS };
  for (const key of Object.keys(DEFAULT_LIMITS) as (keyof Limits)[]) {
    const value = overrides?.[key];
    if (value !== undefined && Number.isInteger(value) && value >= 1) {
      merged[key] = Math.min(value, DEFAULT_LIMITS[key]);
    }
  }
  return merged as unknown as Limits;
}

export function compile(source: string, schema: Schema = {}, options: CompileOptions = {}): CompileResult {
  const limits = mergeLimits(options.limits);
  const normal = normalizeSchema(schema, limits);
  if (typeof source !== "string") {
    return { ok: false, errors: [{ message: "source must be text", offset: 0, length: 1, line: 1, column: 1 }] };
  }
  let ast;
  try {
    ast = parse(source, limits);
  } catch (error) {
    if (error instanceof ExprError) return { ok: false, errors: [errorDiagnostic(source, error)] };
    throw error;
  }
  const compiler = new Compiler(source, normal, limits);
  const plan = compiler.compile(ast);
  if (plan === null || compiler.errors.length > 0) return { ok: false, errors: compiler.errors };
  return { ok: true, program: new Program(plan, options) };
}
