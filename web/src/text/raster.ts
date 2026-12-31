import { LIMITS } from "../engine/limits";
import { cssFont } from "./font";
import { layoutText, pixelBucket, type TextLabel, type TextLayout } from "./layout";

export type LabelCanvas = OffscreenCanvas | HTMLCanvasElement;
export type CanvasFactory = (width: number, height: number) => LabelCanvas | null;
type Context2D = OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D;

export const TEXT_PADDING_PX = 2;
export const LINE_HEIGHT = 1.25;

export interface LabelMetrics {
  readonly fontPx: number;
  readonly lineHeightPx: number;
  readonly unitsPerPixel: number;
  readonly widthPx: number;
  readonly heightPx: number;
  readonly layout: TextLayout;
}

export interface RasterizedLabel extends LabelMetrics {
  readonly canvas: LabelCanvas;
}

export const defaultCanvasFactory: CanvasFactory = (width, height) => {
  if (typeof OffscreenCanvas !== "undefined") return new OffscreenCanvas(width, height);
  if (typeof document === "undefined") return null;
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  return canvas;
};

function context(canvas: LabelCanvas): Context2D | null {
  return canvas.getContext("2d") as Context2D | null;
}

export function fontPixels(label: TextLabel, pixelsPerUnit: number): number {
  const ppu = Number.isFinite(pixelsPerUnit) && pixelsPerUnit > 0 ? pixelsPerUnit : 1;
  return pixelBucket((label.size * ppu) / LINE_HEIGHT);
}

export function measureLabel(label: TextLabel, fontPx: number, measure: (text: string) => number): LabelMetrics {
  const lineHeightPx = Math.ceil(fontPx * LINE_HEIGHT);
  const unitsPerPixel = label.size / lineHeightPx;
  const maxTexture = LIMITS.maxTextTexturePx - TEXT_PADDING_PX * 2;
  const wrap = label.maxWidth > 0 ? Math.min(maxTexture, label.maxWidth / unitsPerPixel) : maxTexture;
  const layout = layoutText(label.text, measure, wrap, label.maxLines);
  const widthPx = Math.min(LIMITS.maxTextTexturePx, Math.ceil(layout.width) + TEXT_PADDING_PX * 2);
  const heightPx = Math.min(LIMITS.maxTextTexturePx, layout.lines.length * lineHeightPx + TEXT_PADDING_PX * 2);
  return { fontPx, lineHeightPx, unitsPerPixel, widthPx, heightPx, layout };
}

export class LabelRasterizer {
  private measureContext: Context2D | null | undefined;

  constructor(private readonly createCanvas: CanvasFactory = defaultCanvasFactory) {}

  private measurer(): Context2D | null {
    if (this.measureContext === undefined) {
      const canvas = this.createCanvas(1, 1);
      this.measureContext = canvas ? context(canvas) : null;
    }
    return this.measureContext;
  }

  rasterize(label: TextLabel, pixelsPerUnit: number): RasterizedLabel | null {
    const measureCtx = this.measurer();
    if (!measureCtx) return null;
    const fontPx = fontPixels(label, pixelsPerUnit);
    const font = cssFont(fontPx, label.font);
    measureCtx.font = font;
    const metrics = measureLabel(label, fontPx, (text) => measureCtx.measureText(text).width);
    const canvas = this.createCanvas(metrics.widthPx, metrics.heightPx);
    const ctx = canvas ? context(canvas) : null;
    if (!canvas || !ctx) return null;
    ctx.clearRect(0, 0, metrics.widthPx, metrics.heightPx);
    ctx.font = font;
    ctx.fillStyle = "#ffffff";
    ctx.textBaseline = "middle";
    ctx.textAlign = label.align;
    const inner = metrics.widthPx - TEXT_PADDING_PX * 2;
    const x = label.align === "left" ? TEXT_PADDING_PX : label.align === "right" ? TEXT_PADDING_PX + inner : TEXT_PADDING_PX + inner / 2;
    metrics.layout.lines.forEach((line, i) => {
      ctx.fillText(line, x, TEXT_PADDING_PX + (i + 0.5) * metrics.lineHeightPx);
    });
    return { ...metrics, canvas };
  }
}

export interface LabelQuad {
  readonly centerX: number;
  readonly centerY: number;
  readonly halfWidth: number;
  readonly halfHeight: number;
}

export function labelQuad(label: TextLabel, metrics: Pick<LabelMetrics, "widthPx" | "heightPx" | "unitsPerPixel">): LabelQuad {
  const halfWidth = (metrics.widthPx * metrics.unitsPerPixel) / 2;
  const halfHeight = (metrics.heightPx * metrics.unitsPerPixel) / 2;
  const pad = TEXT_PADDING_PX * metrics.unitsPerPixel;
  const dx = label.align === "left" ? halfWidth - pad : label.align === "right" ? pad - halfWidth : 0;
  const dy = label.baseline === "top" ? pad - halfHeight : label.baseline === "bottom" ? halfHeight - pad : 0;
  const cos = Math.cos(label.rotation);
  const sin = Math.sin(label.rotation);
  return {
    centerX: label.x + dx * cos - dy * sin,
    centerY: label.y + dx * sin + dy * cos,
    halfWidth,
    halfHeight,
  };
}
