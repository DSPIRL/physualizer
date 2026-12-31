import type { Program } from "../expr";
import { drawSpectrumBars, drawWave } from "../engine/lines";
import type { Rgba, ShapeBatch } from "../engine/shapes";
import { type Outputs, qualified } from "./bindings";
import type { SceneElement, ShapesElement } from "./format";
import type { SceneSim } from "./simulation";

const rgba = (rgb: readonly [number, number, number], alpha: number): Rgba => [rgb[0], rgb[1], rgb[2], alpha];

const shapeStyle = { color: [0, 0, 0, 0] as [number, number, number, number], glow: 0, stroke: 0, additive: false, artwork: false };
const barStyle = { color: [0, 0, 0, 0] as [number, number, number, number], glow: 0, additive: false };

function column(program: Program | null, element: ShapesElement, name: string): Float64Array | undefined {
  return program?.elementOutput(element.id, qualified(element, name));
}

function drawShapes(batch: ShapeBatch, element: ShapesElement, outputs: Outputs, program: Program | null): void {
  const active = Math.max(0, Math.min(element.count, Math.round(outputs.float(qualified(element, "active"), element.count))));
  const pos = column(program, element, "pos");
  const end = column(program, element, "end");
  const radius = column(program, element, "radius");
  const size = column(program, element, "size");
  const angle = column(program, element, "angle");
  const color = column(program, element, "color");
  const alpha = column(program, element, "alpha");
  const glow = column(program, element, "glow");
  const stroke = column(program, element, "stroke");
  const baseColor = element.color ?? [1, 1, 1];
  const baseSize = element.size ?? [0.05, 0.05];
  for (let i = 0; i < active; i++) {
    const a = alpha?.[i] ?? element.alpha ?? 1;
    if (!(a > 0)) continue;
    const style = shapeStyle;
    style.color[0] = color?.[i * 3] ?? baseColor[0];
    style.color[1] = color?.[i * 3 + 1] ?? baseColor[1];
    style.color[2] = color?.[i * 3 + 2] ?? baseColor[2];
    style.color[3] = a;
    style.glow = glow?.[i] ?? element.glow ?? 0;
    style.stroke = stroke?.[i] ?? element.stroke ?? 0;
    style.additive = element.additive ?? false;
    style.artwork = element.fill === "artwork";
    const x = pos?.[i * 2] ?? 0;
    const y = pos?.[i * 2 + 1] ?? 0;
    const r = radius?.[i] ?? element.radius ?? 0.05;
    if (element.shape === "circle") batch.circle(x, y, r, style, angle?.[i] ?? 0);
    else if (element.shape === "capsule") batch.capsule(x, y, end?.[i * 2] ?? x, end?.[i * 2 + 1] ?? y, r, style);
    else {
      batch.box(x, y, size?.[i * 2] ?? baseSize[0], size?.[i * 2 + 1] ?? baseSize[1], angle?.[i] ?? 0, r, style);
    }
  }
}

export function drawScene(
  batch: ShapeBatch,
  elements: readonly SceneElement[],
  outputs: Outputs,
  program: Program | null,
  waveform: Float32Array,
  spectrum: Float32Array,
  sim: SceneSim | null = null,
): void {
  batch.clear();
  for (const element of elements) {
    const id = element.id;
    const style = {
      color: rgba(outputs.colour(qualified(element, "color"), element.color ?? [1, 1, 1]), outputs.float(qualified(element, "alpha"), element.alpha ?? 1)),
      glow: outputs.float(qualified(element, "glow"), element.glow ?? 0),
      additive: element.additive ?? false,
    };
    switch (element.type) {
      case "wave": {
        const [x, y] = outputs.vec2(qualified(element, "pos"), [element.x ?? 0, element.y ?? 0]);
        const [x0, x1] = outputs.vec2(qualified(element, "span"), [element.x0 ?? -1, element.x1 ?? 1]);
        const common = {
          points: element.points ?? 128,
          channel: element.channel ?? 0,
          amplitude: outputs.float(qualified(element, "amplitude"), element.amplitude ?? 0.2),
          radius: outputs.float(qualified(element, "thickness"), element.thickness ?? 0.004),
          style,
        };
        if ((element.mode ?? "ring") === "ring") {
          drawWave(batch, waveform, {
            ...common,
            mode: "ring",
            x,
            y,
            ringRadius: outputs.float(qualified(element, "ring_radius"), element.ring_radius ?? 0.4),
            rotation: outputs.float(qualified(element, "rotation"), element.rotation ?? 0),
          });
        } else drawWave(batch, waveform, { ...common, mode: "line", x0, x1, y });
        break;
      }
      case "spectrum": {
        const [x0, x1] = outputs.vec2(qualified(element, "span"), [element.x0 ?? -1, element.x1 ?? 1]);
        drawSpectrumBars(batch, spectrum, {
          bars: element.bars ?? 32,
          x0,
          x1,
          y: outputs.float(qualified(element, "y"), element.y ?? -0.95),
          height: outputs.float(qualified(element, "height"), element.height ?? 0.3),
          gap: element.gap ?? 0.25,
          corner: element.corner ?? 0,
          style: (_, level) => {
            barStyle.color[0] = style.color[0];
            barStyle.color[1] = style.color[1];
            barStyle.color[2] = style.color[2];
            barStyle.color[3] = style.color[3] * (0.35 + 0.65 * level);
            barStyle.glow = style.glow;
            barStyle.additive = style.additive;
            return barStyle;
          },
        });
        break;
      }
      case "shapes":
        drawShapes(batch, element, outputs, program);
        break;
      case "chain":
      case "particles":
        sim?.drawElement(batch, id, outputs);
        break;
      case "text":
        break;
    }
  }
}
