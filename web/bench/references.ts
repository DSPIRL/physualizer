import { nameFromFile, normaliseButterchurn, type ButterchurnPreset } from "../src/legacy/preset";

export const PRESET_PACK = { name: "butterchurn-presets", version: "2.4.7" } as const;

const base: ButterchurnPreset = {
  baseVals: { decay: 0.97, wave_a: 0.8, wave_mode: 0, wave_r: 0.2, wave_g: 0.7, wave_b: 1, zoom: 1.002 },
  shapes: [], waves: [], init_eqs_str: "", frame_eqs_str: "", pixel_eqs_str: "", warp: "", comp: "",
};

const synthetic: { name: string; preset: ButterchurnPreset }[] = [
  { name: "Synthetic waveform", preset: base },
  {
    name: "Synthetic mesh warp",
    preset: {
      ...base,
      frame_eqs_str: "a.rot=0.002*Math.sin(a.time*0.3);a.zoom=1.003+0.002*a.bass;",
      pixel_eqs_str: "a.dx=0.001*Math.sin(a.y*12+a.time);a.dy=0.001*Math.cos(a.x*12-a.time);",
    },
  },
  {
    name: "Synthetic blur",
    preset: {
      ...base,
      warp: "shader_body { ret = texture2D(sampler_main, uv).rgb * 0.97; }",
      comp: "shader_body { ret = texture2D(sampler_main, uv).rgb + texture2D(sampler_blur1, uv).rgb * 0.15; }",
    },
  },
];

const files = import.meta.glob<unknown>("./presets/*.json", { eager: true, import: "default" });

export const VENDORED: readonly { name: string; preset: ButterchurnPreset }[] = Object.entries(files)
  .sort(([a], [b]) => a.localeCompare(b))
  .map(([path, value]) => {
    const preset = normaliseButterchurn(value);
    if (!preset) throw new Error(`${path} is not a Butterchurn preset`);
    return { name: nameFromFile(path), preset };
  });

export const REFERENCES: readonly { name: string; preset: ButterchurnPreset }[] = [...synthetic, ...VENDORED];
