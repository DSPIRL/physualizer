import source from "../../../providers/physualizer/strings.json";

export const SOURCE_LANGUAGE = "en";
export const MA_LANGUAGE_KEY = "frontend.settings.language";

type Leaves<T, P extends string = ""> = {
  [K in keyof T & string]: T[K] extends string ? `${P}${K}` : Leaves<T[K], `${P}${K}.`>;
}[keyof T & string];

export type MessageKey = Leaves<(typeof source)["viewer"]>;
export type PluralKey = { [K in MessageKey]: K extends `${infer B}_other` ? B : never }[MessageKey];
export type MessageArg = string | number;
export type Bundle = ReadonlyMap<string, string>;

const files = import.meta.glob<unknown>("../../../providers/physualizer/translations/*.json", { eager: true, import: "default" });

export function flatten(data: unknown, prefix = ""): Map<string, string> {
  const out = new Map<string, string>();
  if (typeof data !== "object" || data === null || Array.isArray(data)) return out;
  for (const [key, value] of Object.entries(data)) {
    if (typeof value === "string") out.set(`${prefix}${key}`, value);
    else for (const [inner, text] of flatten(value, `${prefix}${key}.`)) out.set(inner, text);
  }
  return out;
}

export function viewerBundle(strings: unknown): Map<string, string> {
  const viewer = typeof strings === "object" && strings !== null ? (strings as Record<string, unknown>)["viewer"] : undefined;
  return flatten(viewer);
}

export function localeCandidates(locale: string): string[] {
  const normalized = locale.trim().replace(/-/g, "_");
  if (!normalized) return [];
  const [language = "", region] = normalized.split("_", 2);
  const full = region ? `${language.toLowerCase()}_${region.toUpperCase()}` : language.toLowerCase();
  return [...new Set([full, language.toLowerCase()])];
}

export function pickLocale(requested: readonly (string | null | undefined)[], available: ReadonlySet<string>): string {
  for (const locale of requested) {
    if (!locale || locale === "auto") continue;
    for (const candidate of localeCandidates(locale)) if (available.has(candidate)) return candidate;
  }
  return SOURCE_LANGUAGE;
}

export function format(template: string, args: readonly MessageArg[]): string {
  return template.replace(/\{(\d+)\}/g, (match, index: string) => {
    const value = args[Number(index)];
    return value === undefined ? match : String(value);
  });
}

export class Translator {
  private readonly chain: readonly Bundle[];

  constructor(
    readonly locale: string,
    bundles: ReadonlyMap<string, Bundle>,
    fallback: Bundle,
  ) {
    const chain: Bundle[] = [];
    for (const candidate of localeCandidates(locale)) {
      const bundle = bundles.get(candidate);
      if (bundle) chain.push(bundle);
    }
    chain.push(fallback);
    this.chain = chain;
  }

  get language(): string {
    return this.locale.replace(/_/g, "-");
  }

  t(key: MessageKey, ...args: MessageArg[]): string {
    for (const bundle of this.chain) {
      const text = bundle.get(key);
      if (text !== undefined) return format(text, args);
    }
    return key;
  }

  plural(key: PluralKey, count: number): string {
    let category = "other";
    try {
      category = new Intl.PluralRules(this.language).select(count);
    } catch {
      category = count === 1 ? "one" : "other";
    }
    const exact = `${key}_${category}` as MessageKey;
    return this.chain.some((b) => b.has(exact)) ? this.t(exact, count) : this.t(`${key}_other` as MessageKey, count);
  }
}

export function loadedBundles(): Map<string, Bundle> {
  const bundles = new Map<string, Bundle>();
  for (const [path, value] of Object.entries(files)) {
    const locale = path.replace(/^.*\//, "").replace(/\.json$/, "");
    if (locale !== SOURCE_LANGUAGE) bundles.set(locale, viewerBundle(value));
  }
  return bundles;
}

export interface LocaleSources {
  readonly url: string | null;
  readonly storage: Pick<Storage, "getItem"> | null;
  readonly languages: readonly string[];
}

export function requestedLocales(sources: LocaleSources): (string | null)[] {
  let stored: string | null = null;
  try {
    stored = sources.storage?.getItem(MA_LANGUAGE_KEY) ?? null;
  } catch {
    stored = null;
  }
  return [sources.url, stored, ...sources.languages];
}

export function createTranslator(sources: LocaleSources): Translator {
  const bundles = loadedBundles();
  const available = new Set([SOURCE_LANGUAGE, ...bundles.keys()]);
  return new Translator(pickLocale(requestedLocales(sources), available), bundles, viewerBundle(source));
}
