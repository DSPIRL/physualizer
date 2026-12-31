import { DEFAULT_PALETTE, type PaletteColours } from "./bindings";
import type { Rgb } from "./format";

type Rgb255 = readonly [number, number, number] | null | undefined;

const channel = (c: number) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);

export function luminance([r, g, b]: Rgb): number {
  return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
}

export function contrast(a: Rgb, b: Rgb): number {
  const la = luminance(a);
  const lb = luminance(b);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

function toUnit(value: Rgb255): Rgb | null {
  if (!value || value.length !== 3 || !value.every((v) => Number.isFinite(v))) return null;
  return [value[0], value[1], value[2]].map((v) => Math.min(1, Math.max(0, v / 255))) as unknown as Rgb;
}

function towards(colour: Rgb, target: Rgb, t: number): Rgb {
  return [
    colour[0] + (target[0] - colour[0]) * t,
    colour[1] + (target[1] - colour[1]) * t,
    colour[2] + (target[2] - colour[2]) * t,
  ];
}

export function ensureContrast(colour: Rgb, background: Rgb, minimum: number): Rgb {
  if (contrast(colour, background) >= minimum) return colour;
  const target: Rgb = luminance(background) > 0.18 ? [0, 0, 0] : [1, 1, 1];
  for (let step = 1; step <= 20; step++) {
    const candidate = towards(colour, target, step / 20);
    if (contrast(candidate, background) >= minimum) return candidate;
  }
  return target;
}

export function paletteFromServer(colors: Readonly<Record<string, Rgb255>> | null): PaletteColours {
  const background = toUnit(colors?.background_dark) ?? DEFAULT_PALETTE.background;
  const primary = toUnit(colors?.primary) ?? DEFAULT_PALETTE.primary;
  const secondary = toUnit(colors?.accent) ?? toUnit(colors?.background_light) ?? DEFAULT_PALETTE.secondary;
  const foreground = toUnit(colors?.on_dark) ?? DEFAULT_PALETTE.foreground;
  return {
    background,
    primary: ensureContrast(primary, background, 3),
    secondary: ensureContrast(secondary, background, 3),
    foreground: ensureContrast(foreground, background, 4.5),
  };
}
