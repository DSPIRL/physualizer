import type { ButterchurnPreset } from "../src/legacy/preset";

const base: ButterchurnPreset = {
  baseVals: { decay: 0.97, wave_a: 0.8, wave_mode: 0, wave_r: 0.2, wave_g: 0.7, wave_b: 1, zoom: 1.002 },
  shapes: [], waves: [], init_eqs_str: "", frame_eqs_str: "", pixel_eqs_str: "", warp: "", comp: "",
};

export const REFERENCES: readonly { name: string; preset: ButterchurnPreset }[] = [
  { name: "Synthetic waveform", preset: base },
  {
    name: "Synthetic mesh warp",
    preset: { ...base, frame_eqs_str: "rot=0.002*sin(time*0.3);zoom=1.003+0.002*bass;", pixel_eqs_str: "dx=0.001*sin(y*12+time);dy=0.001*cos(x*12-time);" },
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
