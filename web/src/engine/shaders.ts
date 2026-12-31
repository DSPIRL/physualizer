import { BAND_COUNT, SCALAR_FEATURES } from "../analysis/features";
import { SPECTROGRAM_ROWS } from "./spectrogram";

export const FULLSCREEN_VERTEX = `#version 300 es
out vec2 v_uv;
void main() {
  vec2 p = vec2((gl_VertexID << 1) & 2, gl_VertexID & 2);
  v_uv = p;
  gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
}
`;

export const FLOAT_UNIFORMS = [
  "u_time",
  "u_dt",
  "u_frame",
  "u_aspect",
  ...SCALAR_FEATURES.flatMap((name) => [`u_audio_${name}`, `u_audio_${name}_fast`, `u_audio_${name}_slow`]),
  "u_beat_pulse",
  "u_beat_downbeat",
  "u_beat_source",
] as const;

export const BAND_UNIFORMS = ["u_audio_bands", "u_audio_bands_fast", "u_audio_bands_slow"] as const;

export const TEXTURE_UNITS = Object.freeze({
  primary: 0,
  background: 1,
  waveform: 2,
  spectrum: 3,
  artwork: 5,
  spectrogram: 6,
});

export const FRAGMENT_PRELUDE = `#version 300 es
precision highp float;
in vec2 v_uv;
out vec4 fragColor;
uniform vec2 u_resolution;
${FLOAT_UNIFORMS.map((name) => `uniform float ${name};`).join("\n")}
${BAND_UNIFORMS.map((name) => `uniform float ${name}[${BAND_COUNT}];`).join("\n")}
uniform float u_q[8];
uniform sampler2D u_waveform;
uniform sampler2D u_spectrum;
uniform sampler2D u_spectrogram;
uniform float u_spectrogram_head;
uniform sampler2D u_artwork;
uniform float u_artwork_ready;
vec4 artwork(vec2 uv) { return u_artwork_ready > 0.5 ? texture(u_artwork, vec2(clamp(uv.x, 0.0, 1.0), 1.0 - clamp(uv.y, 0.0, 1.0))) : vec4(0.0); }
float spectrum(float x) { return texture(u_spectrum, vec2(clamp(x, 0.0, 1.0), 0.5)).r; }
float spectrogram(float x, float age) { return texture(u_spectrogram, vec2(clamp(x, 0.0, 1.0), (u_spectrogram_head - 1.5 - clamp(age, 0.0, 1.0) * ${SPECTROGRAM_ROWS - 4}.0) / ${SPECTROGRAM_ROWS}.0)).r; }
float spectrogramLine(float index, float lines) { float k = max(1.0, floor(${SPECTROGRAM_ROWS - 4}.0 / max(lines, 1.0) + 0.5)); float now = u_spectrogram_head - 1.5; return (now - (floor(now / k) - index) * k) / ${SPECTROGRAM_ROWS - 4}.0; }
float waveform(float x, float channel) { return texture(u_waveform, vec2(clamp(x, 0.0, 1.0), channel > 0.5 ? 0.75 : 0.25)).r; }
`;

export const PRELUDE_LINES = FRAGMENT_PRELUDE.split("\n").length - 1;

export const PULSE_BACKGROUND = `
vec3 palette(float t) {
  return 0.5 + 0.5 * cos(6.28318 * (vec3(0.0, 0.33, 0.67) + t));
}

void main() {
  vec2 p = (v_uv - 0.5) * u_resolution / min(u_resolution.x, u_resolution.y);
  float r = length(p);
  float a = atan(p.y, p.x);
  float bass = u_audio_bass_fast;
  float wobble = 0.04 * u_audio_treb_fast * sin(a * 9.0 + u_time * 4.0);
  float rings = sin((r + wobble) * (18.0 + 6.0 * u_audio_mid_slow) - u_time * 2.5 - bass * 2.0);
  float glow = smoothstep(0.55, 1.0, rings) * (0.35 + 0.65 * clamp(bass, 0.0, 2.0));
  float core = exp(-r * (6.0 - 3.0 * clamp(bass, 0.0, 1.5)));
  vec3 color = palette(r * 0.6 - u_time * 0.05 + u_audio_mid_slow * 0.2) * glow;
  color += vec3(1.0, 0.85, 0.6) * core * (0.4 + u_beat_pulse);
  color += u_beat_downbeat * 0.15 * palette(u_time * 0.1);
  fragColor = vec4(color, 1.0);
}
`;

export const DEFAULT_POST = `
uniform sampler2D u_scene;
void main() {
  vec3 color = texture(u_scene, v_uv).rgb;
  vec2 c = v_uv - 0.5;
  color *= 1.0 - dot(c, c) * 0.9;
  fragColor = vec4(pow(color, vec3(0.95)), 1.0);
}
`;

export const FEEDBACK_VERTEX = `#version 300 es
layout(location = 0) in vec2 a_uv;
layout(location = 1) in vec2 a_offset;
uniform float u_aspect;
uniform float u_time;
uniform float u_fb_zoom;
uniform float u_fb_rotation;
uniform vec2 u_fb_center;
uniform vec2 u_fb_translate;
uniform vec2 u_fb_stretch;
uniform float u_fb_warp;
uniform float u_fb_warp_speed;
uniform float u_fb_warp_scale;
out vec2 v_uv;
out vec2 v_src;
void main() {
  vec2 aspect = vec2(u_aspect, 1.0);
  vec2 p = (a_uv - u_fb_center) * aspect;
  p /= max(u_fb_stretch, vec2(0.01));
  p /= max(u_fb_zoom, 0.01);
  float c = cos(u_fb_rotation);
  float s = sin(u_fb_rotation);
  p = mat2(c, -s, s, c) * p;
  vec2 src = p / aspect + u_fb_center - u_fb_translate;
  float t = u_time * u_fb_warp_speed;
  float k = u_fb_warp_scale;
  src += u_fb_warp * 0.01 * vec2(
    sin(a_uv.y * k * 6.1 + t * 1.13) + sin(a_uv.x * k * 3.7 - t * 0.71),
    cos(a_uv.x * k * 5.3 + t * 0.97) + cos(a_uv.y * k * 4.1 - t * 1.31));
  v_src = src + a_offset;
  v_uv = a_uv;
  gl_Position = vec4(a_uv * 2.0 - 1.0, 0.0, 1.0);
}
`;

export const FEEDBACK_UNIFORMS = `
in vec2 v_src;
uniform sampler2D u_prev;
uniform sampler2D u_background;
uniform float u_has_background;
uniform float u_fb_decay;
uniform float u_fb_bias;
uniform float u_fb_wrap;
`;

export const DEFAULT_FEEDBACK = `
vec3 feedback(vec3 previous, vec3 background, vec2 uv, vec2 src) {
  return mix(background, previous, u_fb_decay);
}
`;

export const FEEDBACK_MAIN = `
void main() {
  vec2 src = mix(v_src, fract(v_src), u_fb_wrap);
  vec3 previous = texture(u_prev, src).rgb;
  vec3 background = u_has_background > 0.5 ? texture(u_background, v_uv).rgb : vec3(0.0);
  vec3 color = feedback(previous, background, v_uv, src);
  color = max(color - vec3(u_fb_bias), vec3(0.0));
  fragColor = vec4(clamp(color, 0.0, 1.0), 1.0);
}
`;

export const BLEND_FRAGMENT = `#version 300 es
precision highp float;
in vec2 v_uv;
out vec4 fragColor;
uniform sampler2D u_from;
uniform sampler2D u_to;
uniform float u_mix;
void main() {
  vec3 a = texture(u_from, v_uv).rgb;
  vec3 b = texture(u_to, v_uv).rgb;
  float t = u_mix * u_mix * (3.0 - 2.0 * u_mix);
  fragColor = vec4(mix(a, b, t), 1.0);
}
`;

export const SCENE_VERTEX = `#version 300 es
layout(location = 0) in vec4 i_a;
layout(location = 1) in vec4 i_b;
layout(location = 2) in vec4 i_c;
layout(location = 3) in vec4 i_color;
uniform mat3 u_view;
uniform float u_pixel;
out vec2 v_world;
flat out vec4 v_a;
flat out vec4 v_b;
flat out vec4 v_c;
flat out vec4 v_color;
flat out vec2 v_rotation;
void main() {
  vec2 corner = vec2(float(gl_VertexID & 1), float(gl_VertexID >> 1));
  float kind = mod(i_a.x, 4.0);
  vec2 a = i_a.yz;
  vec2 b = vec2(i_a.w, i_b.x);
  float radius = i_b.y;
  vec2 halfSize = i_b.zw;
  vec2 rotation = vec2(cos(i_c.x), sin(i_c.x));
  float pad = i_c.y + 3.0 * i_c.z + 2.0 * u_pixel;
  vec2 lo;
  vec2 hi;
  if (kind < 0.5) {
    lo = a - vec2(radius + pad);
    hi = a + vec2(radius + pad);
  } else if (kind < 1.5) {
    lo = min(a, b) - vec2(radius + pad);
    hi = max(a, b) + vec2(radius + pad);
  } else {
    float c = abs(rotation.x);
    float s = abs(rotation.y);
    vec2 extent = vec2(c * halfSize.x + s * halfSize.y, s * halfSize.x + c * halfSize.y) + vec2(pad);
    lo = a - extent;
    hi = a + extent;
  }
  vec2 world = mix(lo, hi, corner);
  v_world = world;
  v_a = i_a;
  v_b = i_b;
  v_c = i_c;
  v_color = i_color;
  v_rotation = rotation;
  gl_Position = vec4((u_view * vec3(world, 1.0)).xy, 0.0, 1.0);
}
`;

export const SCENE_FRAGMENT = `#version 300 es
precision highp float;
in vec2 v_world;
flat in vec4 v_a;
flat in vec4 v_b;
flat in vec4 v_c;
flat in vec4 v_color;
flat in vec2 v_rotation;
uniform float u_pixel;
uniform sampler2D u_artwork;
uniform float u_artwork_ready;
out vec4 fragColor;
float sdCapsule(vec2 p, vec2 a, vec2 b, float r) {
  vec2 pa = p - a;
  vec2 ba = b - a;
  float h = clamp(dot(pa, ba) / max(dot(ba, ba), 1e-12), 0.0, 1.0);
  return length(pa - ba * h) - r;
}
float sdRoundBox(vec2 p, vec2 halfSize, float r) {
  float corner = min(r, min(halfSize.x, halfSize.y));
  vec2 q = abs(p) - halfSize + vec2(corner);
  return length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - corner;
}
void main() {
  float kind = mod(v_a.x, 4.0);
  vec2 a = v_a.yz;
  vec2 b = vec2(v_a.w, v_b.x);
  float radius = v_b.y;
  vec2 p = mat2(v_rotation.x, -v_rotation.y, v_rotation.y, v_rotation.x) * (v_world - a);
  vec2 uv = vec2(0.5);
  float d;
  if (kind < 0.5) {
    d = length(v_world - a) - radius;
    uv = p / max(2.0 * radius, 1e-6) + 0.5;
  } else if (kind < 1.5) {
    d = sdCapsule(v_world, a, b, radius);
  } else {
    d = sdRoundBox(p, v_b.zw, radius);
    uv = p / max(2.0 * v_b.zw, vec2(1e-6)) + 0.5;
  }
  vec3 fill = v_color.rgb;
  if (v_a.x > 3.5 && u_artwork_ready > 0.5) fill *= texture(u_artwork, vec2(uv.x, 1.0 - uv.y)).rgb;
  float stroke = v_c.y;
  if (stroke > 0.0) d = abs(d) - stroke * 0.5;
  float aa = u_pixel;
  float coverage = 1.0 - smoothstep(-aa, aa, d);
  float glow = v_c.z > 0.0 ? exp(-max(d, 0.0) / v_c.z) * 0.6 : 0.0;
  float alpha = max(coverage, glow) * v_color.a;
  if (alpha < 0.002) discard;
  fragColor = vec4(fill * alpha, alpha * (1.0 - v_c.w));
}
`;
