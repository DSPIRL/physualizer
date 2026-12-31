import type { LegacyFactory } from "../preset/stage";
import type { LegacyAudio } from "./audio";
import { normaliseButterchurn } from "./preset";
import { LegacyRenderer, type LegacyRendererOptions } from "./renderer";

export { LegacyAudio } from "./audio";
export { importPanel } from "./importer";

export function legacyFactory(audio: LegacyAudio, options: Omit<LegacyRendererOptions, "audio"> = {}): LegacyFactory {
  return (gl, entry, settings) => {
    const preset = normaliseButterchurn(entry.preset.milkdrop?.preset);
    if (!preset) throw new Error("not a MilkDrop preset");
    return new LegacyRenderer(gl, preset, { ...options, ...settings, audio });
  };
}
