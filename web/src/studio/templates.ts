import type { MessageKey } from "../i18n";

export interface StudioTemplate {
  readonly id: string;
  readonly name: MessageKey;
  readonly description: MessageKey;
  readonly build: (name: string, description: string, text: (key: MessageKey) => string) => Record<string, unknown>;
}

const meta = (name: string, description: string, intensity: string, tags: readonly string[]) => ({
  name,
  author: "",
  intensity,
  tags: [...tags],
  description,
});

export const TEMPLATES: readonly StudioTemplate[] = [
  {
    id: "spectrum_bars",
    name: "studio.template_bars",
    description: "studio.template_bars_description",
    build: (name, description, text) => ({
      format: 1,
      meta: meta(name, description, "chill", ["spectrum"]),
      requires: ["scene", "expressions", "params"],
      params: {
        hue: { type: "number", default: 0.55, min: 0, max: 1, step: 0.01, label: text("studio.template_label_hue") },
      },
      code: "frame {\n  let shift = 0.15 * audio.centroid_slow\n  bars.color = hsv(params.hue + shift, 0.7, 0.9)\n  bars.height = 0.5 + 0.4 * min(1.5, audio.rms_slow)\n}\n",
      layers: {
        scene: {
          elements: [{ type: "spectrum", id: "bars", bars: 32, x0: -0.9, x1: 0.9, y: -0.8, height: 0.7, gap: 0.7, alpha: 0.9 }],
        },
      },
    }),
  },
  {
    id: "beat_shape",
    name: "studio.template_pulse",
    description: "studio.template_pulse_description",
    build: (name, description, text) => ({
      format: 1,
      meta: meta(name, description, "energetic", ["beat"]),
      requires: ["scene", "expressions", "params"],
      params: {
        colour: { type: "colour", default: [1, 0.45, 0.6], label: text("studio.template_label_colour") },
        size: { type: "number", default: 0.15, min: 0.05, max: 0.4, step: 0.01, label: text("studio.template_label_size") },
      },
      code: "each dot {\n  dot.radius = params.size * (1 + 0.8 * beat.pulse)\n  dot.color = params.colour\n  dot.glow = 0.03 + 0.12 * beat.pulse\n}\n",
      layers: {
        scene: {
          elements: [{ type: "shapes", id: "dot", shape: "circle", count: 1 }],
        },
      },
    }),
  },
  {
    id: "feedback_trails",
    name: "studio.template_trails",
    description: "studio.template_trails_description",
    build: (name, description, text) => ({
      format: 1,
      meta: meta(name, description, "chill", ["feedback", "waveform"]),
      requires: ["feedback", "scene", "expressions", "params"],
      params: {
        spin: { type: "number", default: 0.3, min: -1, max: 1, step: 0.05, label: text("studio.template_label_spin") },
        trails: { type: "boolean", default: true, label: text("studio.template_label_trails") },
      },
      code: "frame {\n  feedback.zoom = 1.01 + 0.02 * min(2, audio.bass_fast)\n  feedback.rotation = 0.01 * params.spin\n  feedback.decay = if(params.trails, 0.94, 0.8)\n  ring.color = hsv(time.t * 0.05, 0.8, 0.9)\n}\n",
      layers: {
        feedback: { defaults: { decay: 0.9 } },
        scene: {
          elements: [{ type: "wave", id: "ring", mode: "ring", points: 128, ring_radius: 0.3, amplitude: 0.15, thickness: 0.005 }],
        },
      },
    }),
  },
];
