import {
  ColorGradingSettings,
  ColorWheelSettings,
  PostCropVignetteSettings,
  isNeutralColorGrading,
} from '../../types/proDevelop';

export type RGB = [number, number, number];

const REC709_R = 0.2126;
const REC709_G = 0.7152;
const REC709_B = 0.0722;

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function clamp01(value: number): number {
  return clamp(value, 0, 1);
}

function smoothstep(edge0: number, edge1: number, x: number): number {
  const denom = Math.max(1e-7, edge1 - edge0);
  const t = clamp01((x - edge0) / denom);
  return t * t * (3 - 2 * t);
}

/**
 * Vibrance: boosts low-saturation pixels more than already-saturated pixels
 * and protects warm skin hues (~15°–50°). Bit-exact identity at vibrance === 0.
 */
export function applyVibranceCpu(
  r: number,
  g: number,
  b: number,
  vibrance: number,
): RGB {
  if (vibrance === 0) return [r, g, b];

  const v = clamp(vibrance, -100, 100) / 100;
  const lum = REC709_R * r + REC709_G * g + REC709_B * b;
  const maxC = Math.max(r, g, b);
  const minC = Math.min(r, g, b);
  const chroma = maxC - minC;
  const sat = maxC > 1e-6 ? chroma / maxC : 0;

  let hueDeg = 0;
  if (chroma > 1e-6) {
    const h =
      maxC === r
        ? (g - b) / chroma
        : maxC === g
          ? (b - r) / chroma + 2
          : (r - g) / chroma + 4;
    hueDeg = (((h * 60) % 360) + 360) % 360;
  }

  // Smooth protection bell centered around warm skin hues (~15°–50°, peak 32.5°)
  const rawDiff = Math.abs(hueDeg - 32.5);
  const dHue = Math.min(rawDiff, 360 - rawDiff);
  const skinWeight = 1 - smoothstep(12, 34, dHue);
  const skinProtect = v >= 0 ? 1 - 0.65 * skinWeight : 1 - 0.35 * skinWeight;

  // Favor muted pixels when boosting; desaturate smoothly when negative
  const satWeight = v >= 0 ? (1 - sat) * (1 - 0.35 * sat) : 0.5 + 0.5 * sat;
  const factor = 1 + v * satWeight * skinProtect * (v >= 0 ? 1.1 : 0.85);

  return [
    clamp01(lum + (r - lum) * factor),
    clamp01(lum + (g - lum) * factor),
    clamp01(lum + (b - lum) * factor),
  ];
}

function wheelToTintAndLum(wheel: ColorWheelSettings): { tint: RGB; lum: number } {
  const h = (((wheel.hue / 360) % 1) + 1) % 1;
  const tR = clamp01(Math.abs(((h + 0) % 1) * 6 - 3) - 1);
  const tG = clamp01(Math.abs(((h + 2 / 3) % 1) * 6 - 3) - 1);
  const tB = clamp01(Math.abs(((h + 1 / 3) % 1) * 6 - 3) - 1);
  const tLum = REC709_R * tR + REC709_G * tG + REC709_B * tB;

  const satScale = (clamp(wheel.saturation, 0, 100) / 100) * 0.35;
  const lum = (clamp(wheel.luminance, -100, 100) / 100) * 0.25;

  return {
    tint: [(tR - tLum) * satScale, (tG - tLum) * satScale, (tB - tLum) * satScale],
    lum,
  };
}

/**
 * 3-Way Color Grading: Shadows, Midtones, and Highlights color wheel tinting
 * plus luminance offset controlled by blending (zone overlap) and balance (pivot shift).
 * Bit-exact identity when all wheel saturations and luminances are 0.
 */
export function applyColorGradingCpu(
  r: number,
  g: number,
  b: number,
  grading: ColorGradingSettings,
): RGB {
  if (isNeutralColorGrading(grading)) return [r, g, b];

  const lum = clamp01(REC709_R * r + REC709_G * g + REC709_B * b);
  const bal = clamp(grading.balance, -100, 100) / 100;
  const blend = clamp(grading.blending, 0, 100) / 100;

  // Positive balance shifts pivot down (more highlights); negative shifts pivot up (more shadows)
  const pivot = clamp(0.5 - bal * 0.25, 0.15, 0.85);
  const spread = 0.12 + blend * 0.38;

  const sRaw = 1 - smoothstep(pivot - spread, pivot + spread * 0.25, lum);
  const hRaw = smoothstep(pivot - spread * 0.25, pivot + spread, lum);
  const mRaw = 1 - smoothstep(0, Math.max(0.18, spread * 1.15), Math.abs(lum - pivot));

  const wSum = Math.max(1e-6, sRaw + mRaw + hRaw);
  const wS = sRaw / wSum;
  const wM = mRaw / wSum;
  const wH = hRaw / wSum;

  const s = wheelToTintAndLum(grading.shadows);
  const m = wheelToTintAndLum(grading.midtones);
  const h = wheelToTintAndLum(grading.highlights);

  const lumOff = wS * s.lum + wM * m.lum + wH * h.lum;

  return [
    clamp01(r + wS * s.tint[0] + wM * m.tint[0] + wH * h.tint[0] + lumOff),
    clamp01(g + wS * s.tint[1] + wM * m.tint[1] + wH * h.tint[1] + lumOff),
    clamp01(b + wS * s.tint[2] + wM * m.tint[2] + wH * h.tint[2] + lumOff),
  ];
}

/**
 * Dehaze: dark-channel atmospheric transmission adjustment.
 * Positive dehaze removes atmospheric veil and restores contrast;
 * negative dehaze adds smooth atmospheric haze.
 * Bit-exact identity at dehaze === 0.
 */
export function applyDehazeCpu(
  r: number,
  g: number,
  b: number,
  dehaze: number,
  localDarkChannel: number,
): RGB {
  if (dehaze === 0) return [r, g, b];

  const d = clamp(dehaze, -100, 100) / 100;
  const dark = clamp01(localDarkChannel);
  const airlight = 0.92;

  if (d > 0) {
    const t = Math.max(0.22, 1.0 - 0.72 * d * (dark / airlight));
    const veil = airlight * (1.0 - t);
    return [
      clamp01((r - veil) / t),
      clamp01((g - veil) / t),
      clamp01((b - veil) / t),
    ];
  }

  const t = 1.0 - -d * 0.55;
  const veil = airlight * (1.0 - t);
  return [
    clamp01(r * t + veil),
    clamp01(g * t + veil),
    clamp01(b * t + veil),
  ];
}

/**
 * Post-Crop Vignette: smooth rounded-rectangle / elliptical vignette in normalized
 * post-crop coordinates (u, v in 0..1). Supports negative (darken) and positive (brighten)
 * amounts with exact center invariance and bit-exact identity when amount === 0.
 */
export function applyPostCropVignetteCpu(
  r: number,
  g: number,
  b: number,
  u: number,
  v: number,
  vignette: PostCropVignetteSettings,
): RGB {
  if (vignette.amount === 0) return [r, g, b];

  const amount = clamp(vignette.amount, -100, 100) / 100;
  const midpoint = clamp(vignette.midpoint, 0, 100) / 100;
  const roundness = clamp(vignette.roundness, -100, 100) / 100;
  const feather = clamp(vignette.feather, 0, 100) / 100;

  const dx = Math.abs(u - 0.5) * 2.0;
  const dy = Math.abs(v - 0.5) * 2.0;
  const p = roundness < 0 ? 2.0 + -roundness * 6.0 : 2.0 - roundness * 0.4;
  const dist =
    dx === 0 && dy === 0 ? 0.0 : Math.pow(Math.pow(dx, p) + Math.pow(dy, p), 1.0 / p);

  const rMid = 0.2 + midpoint * 0.9;
  const fw = 0.02 + feather * 0.95;
  const edge0 = Math.max(0.0, rMid - fw * 0.5);
  const edge1 = Math.max(edge0 + 0.01, rMid + fw * 1.15);
  const mask = smoothstep(edge0, edge1, dist);

  if (amount < 0) {
    const gain = Math.max(0.0, 1.0 + amount * mask);
    return [clamp01(r * gain), clamp01(g * gain), clamp01(b * gain)];
  }

  const lift = amount * mask;
  return [
    clamp01(r + (1.0 - r) * lift),
    clamp01(g + (1.0 - g) * lift),
    clamp01(b + (1.0 - b) * lift),
  ];
}

/**
 * GLSL ES 3.00 helper chunk mirroring the CPU reference functions above.
 * Ready to be registered in `src/engine/pipeline/shaderChunks.ts`.
 */
export const PRO_DEVELOP_SHADER = /* glsl */ `
// Pro Develop uniforms
uniform float u_pd_vibrance;        // -1.0 .. 1.0
uniform float u_pd_dehaze;          // -1.0 .. 1.0
uniform bool u_pd_grading_enabled;
uniform vec3 u_pd_grade_shadows;    // (hueDeg 0..360, sat 0..1, lum -1..1)
uniform vec3 u_pd_grade_midtones;   // (hueDeg 0..360, sat 0..1, lum -1..1)
uniform vec3 u_pd_grade_highlights; // (hueDeg 0..360, sat 0..1, lum -1..1)
uniform float u_pd_grade_blending;  // 0.0 .. 1.0
uniform float u_pd_grade_balance;   // -1.0 .. 1.0
uniform vec4 u_pd_vignette;         // (amount -1..1, midpoint 0..1, roundness -1..1, feather 0..1)

const vec3 PD_REC709 = vec3(0.2126, 0.7152, 0.0722);

vec3 applyVibrance(vec3 rgb, float vibrance) {
  if (vibrance == 0.0) return rgb;
  float v = clamp(vibrance, -1.0, 1.0);
  float lum = dot(rgb, PD_REC709);
  float maxC = max(rgb.r, max(rgb.g, rgb.b));
  float minC = min(rgb.r, min(rgb.g, rgb.b));
  float chroma = maxC - minC;
  float sat = maxC > 0.000001 ? chroma / maxC : 0.0;

  float hueDeg = 0.0;
  if (chroma > 0.000001) {
    float h = maxC == rgb.r
      ? (rgb.g - rgb.b) / chroma
      : (maxC == rgb.g ? (rgb.b - rgb.r) / chroma + 2.0 : (rgb.r - rgb.g) / chroma + 4.0);
    hueDeg = mod(h * 60.0 + 360.0, 360.0);
  }

  float rawDiff = abs(hueDeg - 32.5);
  float dHue = min(rawDiff, 360.0 - rawDiff);
  float skinWeight = 1.0 - smoothstep(12.0, 34.0, dHue);
  float skinProtect = v >= 0.0 ? (1.0 - 0.65 * skinWeight) : (1.0 - 0.35 * skinWeight);

  float satWeight = v >= 0.0 ? (1.0 - sat) * (1.0 - 0.35 * sat) : (0.5 + 0.5 * sat);
  float factor = 1.0 + v * satWeight * skinProtect * (v >= 0.0 ? 1.1 : 0.85);
  return clamp(vec3(lum) + (rgb - vec3(lum)) * factor, 0.0, 1.0);
}

vec4 pdWheelTintAndLum(vec3 wheel) {
  float h = fract(wheel.x / 360.0 + 1.0);
  vec3 tRgb = clamp(abs(fract(vec3(h) + vec3(0.0, 2.0 / 3.0, 1.0 / 3.0)) * 6.0 - 3.0) - 1.0, 0.0, 1.0);
  float tLum = dot(tRgb, PD_REC709);
  float satScale = clamp(wheel.y, 0.0, 1.0) * 0.35;
  float lumOff = clamp(wheel.z, -1.0, 1.0) * 0.25;
  return vec4((tRgb - vec3(tLum)) * satScale, lumOff);
}

vec3 applyColorGrading(
  vec3 rgb,
  vec3 shadowsWheel,
  vec3 midtonesWheel,
  vec3 highlightsWheel,
  float blending,
  float balance
) {
  if (
    shadowsWheel.y == 0.0 && shadowsWheel.z == 0.0 &&
    midtonesWheel.y == 0.0 && midtonesWheel.z == 0.0 &&
    highlightsWheel.y == 0.0 && highlightsWheel.z == 0.0
  ) {
    return rgb;
  }

  float lum = clamp(dot(rgb, PD_REC709), 0.0, 1.0);
  float bal = clamp(balance, -1.0, 1.0);
  float blend = clamp(blending, 0.0, 1.0);

  float pivot = clamp(0.5 - bal * 0.25, 0.15, 0.85);
  float spread = 0.12 + blend * 0.38;

  float sRaw = 1.0 - smoothstep(pivot - spread, pivot + spread * 0.25, lum);
  float hRaw = smoothstep(pivot - spread * 0.25, pivot + spread, lum);
  float mRaw = 1.0 - smoothstep(0.0, max(0.18, spread * 1.15), abs(lum - pivot));

  float wSum = max(0.000001, sRaw + mRaw + hRaw);
  float wS = sRaw / wSum;
  float wM = mRaw / wSum;
  float wH = hRaw / wSum;

  vec4 s = pdWheelTintAndLum(shadowsWheel);
  vec4 m = pdWheelTintAndLum(midtonesWheel);
  vec4 h = pdWheelTintAndLum(highlightsWheel);

  vec3 totalTint = wS * s.rgb + wM * m.rgb + wH * h.rgb;
  float totalLum = wS * s.a + wM * m.a + wH * h.a;
  return clamp(rgb + totalTint + vec3(totalLum), 0.0, 1.0);
}

vec3 applyDehaze(vec3 rgb, float dehaze, float localDarkChannel) {
  if (dehaze == 0.0) return rgb;
  float d = clamp(dehaze, -1.0, 1.0);
  float dark = clamp(localDarkChannel, 0.0, 1.0);
  float airlight = 0.92;

  if (d > 0.0) {
    float t = max(0.22, 1.0 - 0.72 * d * (dark / airlight));
    float veil = airlight * (1.0 - t);
    return clamp((rgb - vec3(veil)) / t, 0.0, 1.0);
  }

  float t = 1.0 - (-d) * 0.55;
  float veil = airlight * (1.0 - t);
  return clamp(rgb * t + vec3(veil), 0.0, 1.0);
}

vec3 applyPostCropVignette(vec3 rgb, vec2 uv, vec4 vignette) {
  if (vignette.x == 0.0) return rgb;
  float amount = clamp(vignette.x, -1.0, 1.0);
  float midpoint = clamp(vignette.y, 0.0, 1.0);
  float roundness = clamp(vignette.z, -1.0, 1.0);
  float feather = clamp(vignette.w, 0.0, 1.0);

  vec2 d = abs(uv - vec2(0.5)) * 2.0;
  float p = roundness < 0.0 ? (2.0 + (-roundness) * 6.0) : (2.0 - roundness * 0.4);
  float dist = (d.x == 0.0 && d.y == 0.0)
    ? 0.0
    : pow(pow(max(d.x, 0.0), p) + pow(max(d.y, 0.0), p), 1.0 / p);

  float rMid = 0.2 + midpoint * 0.9;
  float fw = 0.02 + feather * 0.95;
  float edge0 = max(0.0, rMid - fw * 0.5);
  float edge1 = max(edge0 + 0.01, rMid + fw * 1.15);
  float mask = smoothstep(edge0, edge1, dist);

  if (amount < 0.0) {
    float gain = max(0.0, 1.0 + amount * mask);
    return clamp(rgb * gain, 0.0, 1.0);
  }

  float lift = amount * mask;
  return clamp(rgb + (vec3(1.0) - rgb) * lift, 0.0, 1.0);
}
`;
