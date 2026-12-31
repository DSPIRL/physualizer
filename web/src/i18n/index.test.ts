import { describe, expect, it } from "vitest";
import source from "../../../providers/physualizer/strings.json";
import { createTranslator, flatten, format, localeCandidates, MA_LANGUAGE_KEY, pickLocale, Translator, viewerBundle } from "./index";

const storage = (value: string | null) => ({ getItem: (key: string) => (key === MA_LANGUAGE_KEY ? value : null) });

describe("flatten", () => {
  it("joins nested keys with dots and drops non-text values", () => {
    expect([...flatten({ a: { b: "x", c: { d: "y" } }, e: 3, f: ["z"] })]).toEqual([
      ["a.b", "x"],
      ["a.c.d", "y"],
    ]);
  });
});

describe("locales", () => {
  it("normalises like Music Assistant", () => {
    expect(localeCandidates("de-de")).toEqual(["de_DE", "de"]);
    expect(localeCandidates("nl")).toEqual(["nl"]);
    expect(localeCandidates(" ")).toEqual([]);
  });

  it("takes the first available locale, then the base language, then English", () => {
    const available = new Set(["en", "de", "pt_BR"]);
    expect(pickLocale(["fr", "de-AT"], available)).toBe("de");
    expect(pickLocale(["pt-BR"], available)).toBe("pt_BR");
    expect(pickLocale(["auto", null, "ja"], available)).toBe("en");
  });
});

describe("Translator", () => {
  const english = new Map([
    ["a", "Hello {0}, {1}"],
    ["b", "Only English"],
  ]);
  const german = new Map([["a", "Hallo {0}, {1}"]]);

  it("falls back per key to English", () => {
    const t = new Translator("de_AT", new Map([["de", german]]), english);
    expect(t.t("a" as never, "Welt", 2)).toBe("Hallo Welt, 2");
    expect(t.t("b" as never)).toBe("Only English");
    expect(t.t("missing" as never)).toBe("missing");
    expect(t.language).toBe("de-AT");
  });

  it("formats positional arguments the way Music Assistant does", () => {
    expect(format("{0} of {1} ({2})", ["a", 1])).toBe("a of 1 ({2})");
  });

  it("prefers the URL, then the Music Assistant frontend setting, then the browser", () => {
    expect(createTranslator({ url: "en", storage: storage("de"), languages: ["fr"] }).locale).toBe("en");
    expect(createTranslator({ url: null, storage: storage("auto"), languages: ["en-GB"] }).locale).toBe("en");
    expect(createTranslator({ url: null, storage: null, languages: [] }).t("status.waiting")).toBe("Waiting for playback");
  });

  it("ships every viewer text in English", () => {
    const bundle = viewerBundle(source);
    expect(bundle.size).toBeGreaterThan(50);
    for (const text of bundle.values()) expect(text.trim()).not.toBe("");
  });
});
