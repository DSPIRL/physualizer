export const SHADERTOY_PRELUDE = `
#define iTime u_time
#define iTimeDelta u_dt
#define iFrame int(u_frame)
#define iResolution vec3(u_resolution, 1.0)
#define iMouse vec4(0.0)
#define iChannel0 u_spectrum
#define iChannel1 u_waveform
`;

export function wrapShadertoy(source: string): string {
  return `${SHADERTOY_PRELUDE}${source}
void main() {
  vec4 color = vec4(0.0, 0.0, 0.0, 1.0);
  mainImage(color, v_uv * u_resolution);
  fragColor = vec4(color.rgb, 1.0);
}
`;
}

export function paramUniformSource(names: readonly { readonly id: string; readonly colour: boolean }[]): string {
  return names.map((p) => `uniform ${p.colour ? "vec3" : "float"} u_param_${p.id};`).join("\n") + (names.length ? "\n" : "");
}
