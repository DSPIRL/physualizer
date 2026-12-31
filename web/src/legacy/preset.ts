export interface ButterchurnShape {
  readonly baseVals: Readonly<Record<string, number>>;
  readonly init_eqs_str: string;
  readonly frame_eqs_str: string;
}

export interface ButterchurnWave {
  readonly baseVals: Readonly<Record<string, number>>;
  readonly init_eqs_str: string;
  readonly frame_eqs_str: string;
  readonly point_eqs_str: string;
}

export interface ButterchurnPreset {
  readonly version?: number;
  readonly baseVals: Readonly<Record<string, number>>;
  readonly shapes: readonly ButterchurnShape[];
  readonly waves: readonly ButterchurnWave[];
  readonly init_eqs_str: string;
  readonly frame_eqs_str: string;
  readonly pixel_eqs_str: string;
  readonly warp: string;
  readonly comp: string;
}

export interface MilkdropSection {
  readonly preset: Readonly<Record<string, unknown>>;
}

export const MILKDROP_LIMITS = Object.freeze({
  maxEquationLength: 32 * 1024,
  maxShaderLength: 32 * 1024,
  maxBaseVals: 128,
  maxShapes: 4,
  maxWaves: 4,
  maxBaseValue: 1e9,
});

export type Fail = (path: string, message: string) => void;

const KEY = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const PRESET_KEYS = ["version", "baseVals", "shapes", "waves", "init_eqs_str", "frame_eqs_str", "pixel_eqs_str", "warp", "comp"] as const;
const SHAPE_KEYS = ["baseVals", "init_eqs_str", "frame_eqs_str"] as const;
const WAVE_KEYS = ["baseVals", "init_eqs_str", "frame_eqs_str", "point_eqs_str"] as const;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function known(record: Record<string, unknown>, path: string, keys: readonly string[], fail: Fail): void {
  for (const key of Object.keys(record)) if (!keys.includes(key)) fail(`${path}.${key}`, "is not a known field");
}

function text(value: unknown, path: string, max: number, fail: Fail): void {
  if (value === undefined) return;
  if (typeof value !== "string") fail(path, "must be text");
  else if (value.length > max) fail(path, `must be at most ${max} characters`);
}

function baseVals(value: unknown, path: string, fail: Fail): void {
  if (!isRecord(value)) {
    fail(path, "must be an object");
    return;
  }
  const keys = Object.keys(value);
  if (keys.length > MILKDROP_LIMITS.maxBaseVals) fail(path, `must have at most ${MILKDROP_LIMITS.maxBaseVals} values`);
  for (const key of keys) {
    if (!KEY.test(key) || FORBIDDEN_KEYS.has(key)) {
      fail(`${path}.${key}`, "is not a valid name");
      continue;
    }
    const v = value[key];
    if (typeof v !== "number" || !Number.isFinite(v) || Math.abs(v) > MILKDROP_LIMITS.maxBaseValue) {
      fail(`${path}.${key}`, "must be a finite number");
    }
  }
}

function list(
  value: unknown,
  path: string,
  max: number,
  keys: readonly string[],
  equations: readonly string[],
  fail: Fail,
): void {
  if (!Array.isArray(value) || value.length > max) {
    fail(path, `must be a list of at most ${max} items`);
    return;
  }
  value.forEach((item, i) => {
    const ipath = `${path}[${i}]`;
    if (!isRecord(item)) {
      fail(ipath, "must be an object");
      return;
    }
    known(item, ipath, keys, fail);
    baseVals(item["baseVals"], `${ipath}.baseVals`, fail);
    for (const key of equations) text(item[key], `${ipath}.${key}`, MILKDROP_LIMITS.maxEquationLength, fail);
  });
}

export function checkButterchurn(value: unknown, path: string, fail: Fail): void {
  if (!isRecord(value)) {
    fail(path, "must be an object");
    return;
  }
  known(value, path, PRESET_KEYS, fail);
  if (value["version"] !== undefined && (typeof value["version"] !== "number" || !Number.isFinite(value["version"]))) {
    fail(`${path}.version`, "must be a number");
  }
  baseVals(value["baseVals"], `${path}.baseVals`, fail);
  list(value["shapes"], `${path}.shapes`, MILKDROP_LIMITS.maxShapes, SHAPE_KEYS, ["init_eqs_str", "frame_eqs_str"], fail);
  list(value["waves"], `${path}.waves`, MILKDROP_LIMITS.maxWaves, WAVE_KEYS, ["init_eqs_str", "frame_eqs_str", "point_eqs_str"], fail);
  for (const key of ["init_eqs_str", "frame_eqs_str", "pixel_eqs_str"]) {
    text(value[key], `${path}.${key}`, MILKDROP_LIMITS.maxEquationLength, fail);
  }
  for (const key of ["warp", "comp"]) text(value[key], `${path}.${key}`, MILKDROP_LIMITS.maxShaderLength, fail);
}

export function checkMilkdropSection(value: unknown, fail: Fail): void {
  if (!isRecord(value)) {
    fail("milkdrop", "must be an object");
    return;
  }
  known(value, "milkdrop", ["preset"], fail);
  checkButterchurn(value["preset"], "milkdrop.preset", fail);
}

function pickNumbers(value: unknown): Record<string, number> {
  const out: Record<string, number> = {};
  if (!isRecord(value)) return out;
  for (const [key, v] of Object.entries(value)) {
    if (KEY.test(key) && !FORBIDDEN_KEYS.has(key) && typeof v === "number" && Number.isFinite(v)) out[key] = v;
  }
  return out;
}

const str = (value: unknown): string => (typeof value === "string" ? value : "");

export function normaliseButterchurn(value: unknown): ButterchurnPreset | null {
  if (!isRecord(value) || !isRecord(value["baseVals"])) return null;
  const items = (key: string): Record<string, unknown>[] => {
    const raw = value[key];
    return Array.isArray(raw) ? raw.filter(isRecord) : [];
  };
  const version = value["version"];
  return {
    ...(typeof version === "number" && Number.isFinite(version) ? { version } : {}),
    baseVals: pickNumbers(value["baseVals"]),
    shapes: items("shapes").map((s) => ({
      baseVals: pickNumbers(s["baseVals"]),
      init_eqs_str: str(s["init_eqs_str"]),
      frame_eqs_str: str(s["frame_eqs_str"]),
    })),
    waves: items("waves").map((w) => ({
      baseVals: pickNumbers(w["baseVals"]),
      init_eqs_str: str(w["init_eqs_str"]),
      frame_eqs_str: str(w["frame_eqs_str"]),
      point_eqs_str: str(w["point_eqs_str"]),
    })),
    init_eqs_str: str(value["init_eqs_str"]),
    frame_eqs_str: str(value["frame_eqs_str"]),
    pixel_eqs_str: str(value["pixel_eqs_str"]),
    warp: str(value["warp"]),
    comp: str(value["comp"]),
  };
}

export function looksLikeButterchurn(value: unknown): boolean {
  return isRecord(value) && isRecord(value["baseVals"]) && ("frame_eqs_str" in value || "warp" in value || "comp" in value);
}

export function nameFromFile(filename: string): string {
  const base = filename.replace(/^.*[\\/]/, "").replace(/\.(json|milk)$/i, "").trim();
  return base.slice(0, 120) || "MilkDrop preset";
}
