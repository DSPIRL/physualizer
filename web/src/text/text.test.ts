import { describe, expect, it } from "vitest";
import { applyView, viewMatrix } from "../engine/camera";
import { LIMITS } from "../engine/limits";
import {
  BUNDLED_FONT_FAMILY,
  bundledFontUrl,
  cssFont,
  ELLIPSIS,
  fontStack,
  labelKey,
  labelQuad,
  LabelRasterizer,
  layoutText,
  measureLabel,
  pixelBucket,
  pixelsPerUnit,
  sanitizeLabel,
  sanitizeLabels,
  sanitizeText,
  TextRenderer,
  type CanvasFactory,
  type TextLabel,
} from "./index";

const mono = (text: string) => Array.from(text).length * 10;

function label(overrides: Partial<TextLabel> = {}): TextLabel {
  const base = sanitizeLabel({ text: "Hello" });
  if (!base) throw new Error();
  return { ...base, ...overrides };
}

describe("sanitizeText", () => {
  it("returns plain text and never interprets markup", () => {
    expect(sanitizeText("<b>Bold</b> &amp; <script>x</script>")).toBe("<b>Bold</b> &amp; <script>x</script>");
  });

  it("strips control, bidi override and zero-width formatting characters", () => {
    expect(sanitizeText("a\u0000b\u0007c\u001bd\u009be")).toBe("abcde");
    expect(sanitizeText("\u202eevil\u202c \u2066x\u2069")).toBe("evil x");
    expect(sanitizeText("zero\u200bwidth\ufeff")).toBe("zerowidth");
  });

  it("turns line breaks and tabs into single spaces and trims", () => {
    expect(sanitizeText("  Track\n\tTitle\r\n\u2028Here  ")).toBe("Track Title Here");
  });

  it("normalises to NFC and repairs lone surrogates", () => {
    expect(sanitizeText("e\u0301")).toBe("\u00e9");
    expect(sanitizeText("a\ud800b")).toBe("a\ufffdb");
  });

  it("keeps emoji sequences intact and truncates by grapheme", () => {
    const family = "\u{1f468}\u200d\u{1f469}\u200d\u{1f467}";
    expect(sanitizeText(family)).toBe(family);
    expect(sanitizeText(`${family}${family}${family}`, 2)).toBe(`${family}${ELLIPSIS}`);
    expect(sanitizeText("abcdef", 4)).toBe(`abc${ELLIPSIS}`);
  });

  it("enforces the engine maximum length", () => {
    const long = "x".repeat(100_000);
    const out = sanitizeText(long, 1e9);
    expect(Array.from(out)).toHaveLength(LIMITS.maxTextLength);
    expect(out.endsWith(ELLIPSIS)).toBe(true);
  });

  it("accepts finite numbers and rejects other types", () => {
    expect(sanitizeText(42)).toBe("42");
    expect(sanitizeText(Number.NaN)).toBe("");
    expect(sanitizeText(null)).toBe("");
    expect(sanitizeText({ toString: () => "x" })).toBe("");
    expect(sanitizeText(["a"])).toBe("");
  });
});

describe("fonts", () => {
  it("falls back to the bundled font for missing or invalid names", () => {
    expect(fontStack()).toBe(`"${BUNDLED_FONT_FAMILY}", sans-serif`);
    expect(fontStack("Helvetica Neue")).toBe(`"Helvetica Neue", "${BUNDLED_FONT_FAMILY}", sans-serif`);
    expect(fontStack("monospace")).toBe(`monospace, "${BUNDLED_FONT_FAMILY}", sans-serif`);
    expect(fontStack('Evil"; font: 99px x')).toBe(`"${BUNDLED_FONT_FAMILY}", sans-serif`);
    expect(fontStack("url(x)")).toBe(`"${BUNDLED_FONT_FAMILY}", sans-serif`);
    expect(fontStack("a".repeat(65))).toBe(`"${BUNDLED_FONT_FAMILY}", sans-serif`);
    expect(fontStack(7)).toBe(`"${BUNDLED_FONT_FAMILY}", sans-serif`);
  });

  it("builds a canvas font string and a relative bundled font URL", () => {
    expect(cssFont(23.6, "Arial")).toBe(`600 24px "Arial", "${BUNDLED_FONT_FAMILY}", sans-serif`);
    expect(bundledFontUrl("./")).toBe("./fonts/Inter-SemiBold.woff2");
    expect(bundledFontUrl("/app")).toBe("/app/fonts/Inter-SemiBold.woff2");
  });
});

describe("labels", () => {
  it("sanitises and clamps every field", () => {
    const out = sanitizeLabel({
      text: " Artist\n",
      x: 1e9,
      y: Number.NaN,
      size: 1e9,
      color: [2, -1, Number.NaN, 0.5],
      font: "Bad;Font",
      align: "justify" as never,
      baseline: "top",
      maxWidth: -1,
      maxLines: 99,
      rotation: Number.POSITIVE_INFINITY,
    });
    expect(out).toEqual({
      text: "Artist",
      x: 100,
      y: 0,
      size: 2,
      color: [1, 0, 1, 0.5],
      font: null,
      align: "center",
      baseline: "top",
      maxWidth: 0,
      maxLines: LIMITS.maxTextLines,
      rotation: 0,
    });
  });

  it("drops empty or invisible labels", () => {
    expect(sanitizeLabel({ text: "  \u200b " })).toBeNull();
    expect(sanitizeLabel({ text: "x", color: [1, 1, 1, 0] })).toBeNull();
  });

  it("caps the label count", () => {
    const specs = Array.from({ length: 100 }, (_, i) => ({ text: `L${i}` }));
    const out = sanitizeLabels(specs);
    expect(out).toHaveLength(LIMITS.maxTextLabels);
    expect(sanitizeLabels([null as never, { text: "" }, { text: "ok" }])).toHaveLength(1);
    expect(sanitizeLabels("nope" as never)).toEqual([]);
  });
});

describe("layoutText", () => {
  it("keeps a single line without a width limit", () => {
    expect(layoutText("hello world", mono, 0, 1)).toEqual({ lines: ["hello world"], widths: [110], width: 110, truncated: false });
  });

  it("wraps words and limits lines with an ellipsis", () => {
    const layout = layoutText("one two three four five", mono, 90, 2);
    expect(layout.lines).toEqual(["one two", `three${ELLIPSIS}`]);
    expect(layout.truncated).toBe(true);
    expect(layout.width).toBe(70);
  });

  it("breaks words that are longer than the width", () => {
    expect(layoutText("abcdefghij", mono, 40, 4).lines).toEqual(["abcd", "efgh", "ij"]);
  });

  it("truncates a single overlong line with an ellipsis", () => {
    const layout = layoutText("abcdefghij", mono, 50, 1);
    expect(layout.lines).toEqual([`abcd${ELLIPSIS}`]);
    expect(layout.widths[0]).toBeLessThanOrEqual(50);
  });

  it("never exceeds the engine line limit", () => {
    expect(layoutText("a b c d e f g h", mono, 10, 99).lines).toHaveLength(LIMITS.maxTextLines);
  });
});

describe("metrics and quads", () => {
  it("quantises pixel sizes to limit re-rasterisation", () => {
    const sizes = new Set<number>();
    for (let px = 4; px <= 256; px += 0.25) sizes.add(pixelBucket(px));
    expect(sizes.size).toBeLessThan(25);
    expect(pixelBucket(1e9)).toBeLessThanOrEqual(256);
    expect(pixelBucket(Number.NaN)).toBe(pixelBucket(16));
  });

  it("caps texture size and wraps to maxWidth in world units", () => {
    const wide = measureLabel(label({ text: "x".repeat(256), size: 2 }), 256, mono);
    expect(wide.widthPx).toBeLessThanOrEqual(LIMITS.maxTextTexturePx);
    expect(wide.heightPx).toBeLessThanOrEqual(LIMITS.maxTextTexturePx);
    const wrapped = measureLabel(label({ text: "aaaa bbbb", size: 0.125, maxWidth: 0.06, maxLines: 2 }), 80, mono);
    expect(wrapped.lineHeightPx).toBe(100);
    expect(wrapped.layout.lines).toEqual(["aaaa", "bbbb"]);
  });

  it("anchors quads in world units by alignment and baseline", () => {
    const metrics = { widthPx: 104, heightPx: 54, unitsPerPixel: 0.01 };
    expect(labelQuad(label({ x: 1, y: 2 }), metrics)).toEqual({ centerX: 1, centerY: 2, halfWidth: 0.52, halfHeight: 0.27 });
    const left = labelQuad(label({ x: 0, y: 0, align: "left", baseline: "top" }), metrics);
    expect(left.centerX).toBeCloseTo(0.5, 9);
    expect(left.centerY).toBeCloseTo(-0.25, 9);
    const rotated = labelQuad(label({ align: "left", rotation: Math.PI / 2 }), metrics);
    expect(rotated.centerX).toBeCloseTo(0, 9);
    expect(rotated.centerY).toBeCloseTo(0.5, 9);
  });

  it("matches the scene view scale", () => {
    const view = viewMatrix({ x: 0, y: 0, zoom: 2, rotation: 0, shake: 0 }, { aspect: 1, timeSec: 0, allowShake: false });
    const [, y] = applyView(view, 0, 1 / pixelsPerUnit(400, 2));
    expect(y * 200).toBeCloseTo(1, 9);
  });
});

interface FakeContext {
  font: string;
  fillStyle: string;
  textBaseline: string;
  textAlign: string;
  calls: string[];
  measureText(text: string): { width: number };
  fillText(text: string, x: number, y: number): void;
  clearRect(): void;
}

function fakeCanvasFactory(log: FakeContext[]): CanvasFactory {
  return (width, height) => {
    const ctx: FakeContext = {
      font: "",
      fillStyle: "",
      textBaseline: "",
      textAlign: "",
      calls: [],
      measureText: (text) => ({ width: mono(text) }),
      fillText(text, x, y) {
        this.calls.push(`${text}@${x},${y}`);
      },
      clearRect() {},
    };
    log.push(ctx);
    return { width, height, getContext: () => ctx } as unknown as OffscreenCanvas;
  };
}

describe("LabelRasterizer", () => {
  it("draws each line with the resolved font", () => {
    const contexts: FakeContext[] = [];
    const rasterizer = new LabelRasterizer(fakeCanvasFactory(contexts));
    const raster = rasterizer.rasterize(label({ text: "hi there", font: "Arial", maxWidth: 0.2, maxLines: 2, align: "left" }), 200);
    expect(raster).not.toBeNull();
    const ctx = contexts[1];
    expect(ctx?.font).toContain('"Arial"');
    expect(ctx?.calls).toHaveLength(2);
    expect(ctx?.calls[0]).toMatch(/^hi@2,/);
  });

  it("returns null without a canvas", () => {
    expect(new LabelRasterizer(() => null).rasterize(label(), 100)).toBeNull();
  });
});

function fakeGl() {
  const calls: string[] = [];
  let textures = 0;
  const gl = new Proxy(
    {
      VERTEX_SHADER: 1,
      FRAGMENT_SHADER: 2,
      TEXTURE_2D: 3,
      TEXTURE0: 100,
      COMPILE_STATUS: 4,
      LINK_STATUS: 5,
      createShader: () => ({}),
      getShaderParameter: () => true,
      getProgramParameter: () => true,
      createProgram: () => ({}),
      createVertexArray: () => ({}),
      getUniformLocation: (_: unknown, name: string) => ({ name }),
      createTexture: () => {
        textures++;
        return { id: textures };
      },
      deleteTexture: () => {
        textures--;
      },
    } as Record<string, unknown>,
    {
      get(target, prop: string) {
        if (prop in target) return target[prop];
        return (...args: unknown[]) => {
          calls.push(`${prop}:${args.length}`);
        };
      },
    },
  );
  return { gl: gl as unknown as WebGL2RenderingContext, calls, textures: () => textures };
}

describe("TextRenderer", () => {
  it("draws one quad per label and caches textures", () => {
    const { gl, calls, textures } = fakeGl();
    const renderer = new TextRenderer(gl, { createCanvas: fakeCanvasFactory([]) });
    const view = viewMatrix({ x: 0, y: 0, zoom: 1, rotation: 0, shake: 0 }, { aspect: 1, timeSec: 0, allowShake: false });
    const specs = [{ text: "Title" }, { text: "Artist", y: -0.2 }, { text: "" }];
    expect(renderer.draw(specs, view, 300)).toBe(2);
    expect(calls.filter((c) => c.startsWith("drawArrays"))).toHaveLength(2);
    expect(calls.filter((c) => c.startsWith("texImage2D"))).toHaveLength(2);
    renderer.draw(specs, view, 300);
    expect(calls.filter((c) => c.startsWith("texImage2D"))).toHaveLength(2);
    expect(textures()).toBe(2);
    renderer.dispose();
    expect(textures()).toBe(0);
  });

  it("caps labels per frame and evicts stale textures", () => {
    const { gl, textures } = fakeGl();
    const renderer = new TextRenderer(gl, { createCanvas: fakeCanvasFactory([]) });
    const view = new Float32Array([1, 0, 0, 0, 1, 0, 0, 0, 1]);
    for (let frame = 0; frame < 10; frame++) {
      const specs = Array.from({ length: 50 }, (_, i) => ({ text: `f${frame} l${i}` }));
      expect(renderer.draw(specs, view, 300)).toBe(LIMITS.maxTextLabels);
    }
    expect(textures()).toBeLessThanOrEqual(LIMITS.maxTextLabels * 2);
    expect(renderer.cachedTextures).toBe(textures());
    renderer.invalidate();
    expect(labelKey(label(), 10, 1)).not.toBe(labelKey(label(), 10, 2));
  });

  it("keys wrapped labels on their width in lines, not their size alone", () => {
    expect(labelKey({ ...label(), size: 1, maxWidth: 0 }, 10, 1)).toBe(labelKey({ ...label(), size: 1.1, maxWidth: 0 }, 10, 1));
    expect(labelKey({ ...label(), size: 1, maxWidth: 4 }, 10, 1)).toBe(labelKey({ ...label(), size: 2, maxWidth: 8 }, 10, 1));
    expect(labelKey({ ...label(), size: 1, maxWidth: 4 }, 10, 1)).not.toBe(labelKey({ ...label(), size: 1.1, maxWidth: 4 }, 10, 1));
  });
});
