import { FORMAT_MAJOR } from "./format";

export type Migration = (preset: Record<string, unknown>) => Record<string, unknown>;

export const MIGRATIONS: ReadonlyMap<number, Migration> = new Map();

export type MigrationResult =
  | { readonly ok: true; readonly value: unknown; readonly migratedFrom: number | null }
  | { readonly ok: false; readonly message: string };

export function migrate(
  value: unknown,
  registry: ReadonlyMap<number, Migration> = MIGRATIONS,
  target: number = FORMAT_MAJOR,
): MigrationResult {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return { ok: true, value, migratedFrom: null };
  const original = value as Record<string, unknown>;
  const format = original.format;
  if (typeof format !== "number" || !Number.isInteger(format) || format >= target) {
    return { ok: true, value, migratedFrom: null };
  }
  let current: Record<string, unknown> = structuredClone(original);
  for (let version = format; version < target; version++) {
    const step = registry.get(version);
    if (!step) return { ok: false, message: `no migration from format ${version} to ${version + 1}` };
    current = { ...step(current), format: version + 1 };
  }
  return { ok: true, value: current, migratedFrom: format };
}
