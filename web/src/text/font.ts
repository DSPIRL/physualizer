export const BUNDLED_FONT_FAMILY = "Physualizer Inter";
export const BUNDLED_FONT_FILE = "fonts/Inter-SemiBold.woff2";
export const BUNDLED_FONT_WEIGHT = 600;
export const MAX_FONT_NAME_LENGTH = 64;

const GENERIC = new Set(["serif", "sans-serif", "monospace", "cursive", "fantasy", "system-ui", "ui-sans-serif", "ui-serif", "ui-monospace", "ui-rounded"]);
const FONT_NAME = /^[A-Za-z0-9][A-Za-z0-9 _-]*$/;

export function fontFamilyName(name: unknown): string | null {
  if (typeof name !== "string") return null;
  const trimmed = name.trim().replace(/\s+/g, " ");
  if (trimmed.length === 0 || trimmed.length > MAX_FONT_NAME_LENGTH) return null;
  if (GENERIC.has(trimmed.toLowerCase())) return trimmed.toLowerCase();
  return FONT_NAME.test(trimmed) ? `"${trimmed}"` : null;
}

export function fontStack(name?: unknown): string {
  const bundled = `"${BUNDLED_FONT_FAMILY}"`;
  const named = fontFamilyName(name);
  if (named === null || named === bundled) return `${bundled}, sans-serif`;
  return `${named}, ${bundled}, sans-serif`;
}

export function cssFont(pixels: number, name?: unknown): string {
  return `${BUNDLED_FONT_WEIGHT} ${Math.max(1, Math.round(pixels))}px ${fontStack(name)}`;
}

export function bundledFontUrl(base: string = import.meta.env.BASE_URL): string {
  return `${base.endsWith("/") ? base : `${base}/`}${BUNDLED_FONT_FILE}`;
}

let loading: Promise<boolean> | null = null;

const FONT_DESCRIPTORS: FontFaceDescriptors = { weight: String(BUNDLED_FONT_WEIGHT), style: "normal", display: "swap" };

async function fetchedFace(url: string): Promise<FontFace> {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`font answered ${response.status}`);
  return new FontFace(BUNDLED_FONT_FAMILY, await response.arrayBuffer(), FONT_DESCRIPTORS).load();
}

export function loadBundledFont(fonts: FontFaceSet | undefined = globalThis.document?.fonts): Promise<boolean> {
  if (loading) return loading;
  if (!fonts || typeof FontFace === "undefined") return Promise.resolve(false);
  const url = bundledFontUrl();
  const face = new FontFace(BUNDLED_FONT_FAMILY, `url("${url}") format("woff2")`, FONT_DESCRIPTORS);
  loading = face
    .load()
    .catch(() => fetchedFace(url))
    .then(
      (loaded) => {
        fonts.add(loaded);
        return true;
      },
      () => {
        loading = null;
        return false;
      },
    );
  return loading;
}
