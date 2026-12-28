import { describe, it, expect } from 'vitest';
import {
  DEFAULT_PRO_DEVELOP,
  normalizeProDevelop,
  isNeutralProDevelop,
  validateProDevelop,
  type ColorGradingSettings,
  type PostCropVignetteSettings,
} from '../src/types/proDevelop';
import {
  applyVibranceCpu,
  applyColorGradingCpu,
  applyDehazeCpu,
  applyPostCropVignetteCpu,
  PRO_DEVELOP_SHADER,
} from '../src/engine/color/proDevelop';

function hsvSaturation(rgb: [number, number, number]): number {
  const hi = Math.max(rgb[0], rgb[1], rgb[2]);
  const lo = Math.min(rgb[0], rgb[1], rgb[2]);
  return hi > 1e-6 ? (hi - lo) / hi : 0;
}

function luma(rgb: [number, number, number]): number {
  return 0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2];
}

describe('ProDevelop types, normalization, neutrality, and validation', () => {
  it('provides neutral defaults matching spec ranges', () => {
    expect(DEFAULT_PRO_DEVELOP.presence).toEqual({
      vibrance: 0,
      texture: 0,
      clarity: 0,
      dehaze: 0,
    });
    expect(DEFAULT_PRO_DEVELOP.colorGrading).toEqual({
      shadows: { hue: 0, saturation: 0, luminance: 0 },
      midtones: { hue: 0, saturation: 0, luminance: 0 },
      highlights: { hue: 0, saturation: 0, luminance: 0 },
      blending: 50,
      balance: 0,
    });
    expect(DEFAULT_PRO_DEVELOP.denoise).toEqual({
      luminance: 0,
      color: 0,
      defringe: 0,
    });
    expect(DEFAULT_PRO_DEVELOP.postCropVignette).toEqual({
      amount: 0,
      midpoint: 50,
      roundness: 0,
      feather: 50,
    });
    expect(isNeutralProDevelop(DEFAULT_PRO_DEVELOP)).toBe(true);
  });

  it('normalizes missing, non-finite, and out-of-range values with deep cloning', () => {
    const raw = {
      presence: { vibrance: 180, texture: -250, clarity: Number.NaN, dehaze: Infinity },
      colorGrading: {
        shadows: { hue: 420, saturation: -15, luminance: 140 },
        midtones: { hue: -10, saturation: 120, luminance: -180 },
        highlights: { hue: Number.NaN, saturation: 50, luminance: 10 },
        blending: 150,
        balance: -200,
      },
      denoise: { luminance: -5, color: 130, defringe: Number.POSITIVE_INFINITY },
      postCropVignette: { amount: -150, midpoint: -10, roundness: 140, feather: 200 },
    };

    const norm = normalizeProDevelop(raw);
    expect(norm.presence).toEqual({ vibrance: 100, texture: -100, clarity: 0, dehaze: 0 });
    expect(norm.colorGrading).toEqual({
      shadows: { hue: 360, saturation: 0, luminance: 100 },
      midtones: { hue: 0, saturation: 100, luminance: -100 },
      highlights: { hue: 0, saturation: 50, luminance: 10 },
      blending: 100,
      balance: -100,
    });
    expect(norm.denoise).toEqual({ luminance: 0, color: 100, defringe: 0 });
    expect(norm.postCropVignette).toEqual({
      amount: -100,
      midpoint: 0,
      roundness: 100,
      feather: 100,
    });

    // Mutating normalized output must not affect defaults
    const fresh = normalizeProDevelop();
    fresh.presence.vibrance = 42;
    fresh.colorGrading.shadows.saturation = 30;
    expect(DEFAULT_PRO_DEVELOP.presence.vibrance).toBe(0);
    expect(DEFAULT_PRO_DEVELOP.colorGrading.shadows.saturation).toBe(0);
  });

  it('detects neutrality accurately', () => {
    const s = normalizeProDevelop({
      colorGrading: {
        shadows: { hue: 210, saturation: 0, luminance: 0 },
        blending: 90,
        balance: -40,
      },
      postCropVignette: { amount: 0, midpoint: 20, roundness: -80, feather: 10 },
    });
    expect(isNeutralProDevelop(s)).toBe(true);

    s.presence.vibrance = 1;
    expect(isNeutralProDevelop(s)).toBe(false);

    s.presence.vibrance = 0;
    s.colorGrading.highlights.luminance = -1;
    expect(isNeutralProDevelop(s)).toBe(false);

    s.colorGrading.highlights.luminance = 0;
    s.denoise.color = 5;
    expect(isNeutralProDevelop(s)).toBe(false);

    s.denoise.color = 0;
    s.postCropVignette.amount = -5;
    expect(isNeutralProDevelop(s)).toBe(false);
  });

  it('validates strict recipe schemas and rejects malformed or out-of-range inputs', () => {
    expect(() => validateProDevelop(DEFAULT_PRO_DEVELOP)).not.toThrow();
    expect(() => validateProDevelop({})).not.toThrow();
    expect(() =>
      validateProDevelop({
        presence: { vibrance: 50, dehaze: -20 },
        colorGrading: {
          shadows: { hue: 220, saturation: 40, luminance: -10 },
          blending: 60,
          balance: 15,
        },
        denoise: { luminance: 25, color: 35, defringe: 10 },
        postCropVignette: { amount: -30, midpoint: 40, roundness: 20, feather: 70 },
      }),
    ).not.toThrow();

    const invalidCases: unknown[] = [
      null,
      undefined,
      [],
      'invalid',
      42,
      { presence: null },
      { presence: [] },
      { presence: { vibrance: 101 } },
      { presence: { texture: -101 } },
      { presence: { clarity: Number.NaN } },
      { presence: { dehaze: Infinity } },
      { presence: { vibrance: '50' } },
      { colorGrading: null },
      { colorGrading: { shadows: [] } },
      { colorGrading: { shadows: { hue: 361 } } },
      { colorGrading: { shadows: { hue: -1 } } },
      { colorGrading: { midtones: { saturation: 101 } } },
      { colorGrading: { midtones: { saturation: -1 } } },
      { colorGrading: { highlights: { luminance: 101 } } },
      { colorGrading: { blending: 101 } },
      { colorGrading: { balance: -101 } },
      { denoise: null },
      { denoise: { luminance: -1 } },
      { denoise: { color: 101 } },
      { denoise: { defringe: Number.NaN } },
      { postCropVignette: null },
      { postCropVignette: { amount: 101 } },
      { postCropVignette: { midpoint: -1 } },
      { postCropVignette: { roundness: -101 } },
      { postCropVignette: { feather: 101 } },
    ];

    for (const bad of invalidCases) {
      expect(() => validateProDevelop(bad)).toThrow();
    }
  });
});

describe('ProDevelop CPU color engine', () => {
  it('is bit-exact identity when all parameters are neutral (0)', () => {
    const sample: [number, number, number] = [0.1357913, 0.4826195, 0.8642097];

    expect(applyVibranceCpu(sample[0], sample[1], sample[2], 0)).toEqual(sample);

    const neutralGrading: ColorGradingSettings = {
      shadows: { hue: 195, saturation: 0, luminance: 0 },
      midtones: { hue: 40, saturation: 0, luminance: 0 },
      highlights: { hue: 310, saturation: 0, luminance: 0 },
      blending: 80,
      balance: -50,
    };
    expect(applyColorGradingCpu(sample[0], sample[1], sample[2], neutralGrading)).toEqual(sample);

    expect(applyDehazeCpu(sample[0], sample[1], sample[2], 0, 0.35)).toEqual(sample);

    const neutralVignette: PostCropVignetteSettings = {
      amount: 0,
      midpoint: 15,
      roundness: -75,
      feather: 10,
    };
    expect(applyPostCropVignetteCpu(sample[0], sample[1], sample[2], 0.0, 0.0, neutralVignette)).toEqual(
      sample,
    );
  });

  describe('Vibrance', () => {
    it('preserves neutral gray pixels', () => {
      for (const gray of [0, 0.18, 0.5, 0.85, 1]) {
        const out = applyVibranceCpu(gray, gray, gray, 80);
        expect(out[0]).toBeCloseTo(gray, 6);
        expect(out[1]).toBeCloseTo(gray, 6);
        expect(out[2]).toBeCloseTo(gray, 6);
      }
    });

    it('boosts muted blues more than already-saturated blues and protects warm skin tones', () => {
      // Both have identical HSV saturation (~0.30) and similar brightness
      // Muted blue (~220° hue): max=0.60, min=0.42 -> sat = 0.30
      const mutedBlue: [number, number, number] = [0.42, 0.48, 0.60];
      // Already-saturated blue (~220° hue): max=0.80, min=0.10 -> sat = 0.875
      const vividBlue: [number, number, number] = [0.10, 0.33, 0.80];
      // Warm skin tone (~28° hue): max=0.60, min=0.42 -> sat = 0.30
      const warmSkin: [number, number, number] = [0.60, 0.504, 0.42];

      expect(hsvSaturation(mutedBlue)).toBeCloseTo(hsvSaturation(warmSkin), 4);

      const outMutedBlue = applyVibranceCpu(...mutedBlue, 75);
      const outVividBlue = applyVibranceCpu(...vividBlue, 75);
      const outWarmSkin = applyVibranceCpu(...warmSkin, 75);

      const mutedBlueDelta = hsvSaturation(outMutedBlue) - hsvSaturation(mutedBlue);
      const vividBlueDelta = hsvSaturation(outVividBlue) - hsvSaturation(vividBlue);
      const warmSkinDelta = hsvSaturation(outWarmSkin) - hsvSaturation(warmSkin);

      expect(mutedBlueDelta).toBeGreaterThan(0.08);
      expect(mutedBlueDelta).toBeGreaterThan(vividBlueDelta * 2);
      expect(warmSkinDelta).toBeGreaterThan(0);
      expect(mutedBlueDelta).toBeGreaterThan(warmSkinDelta * 1.8);
    });

    it('desaturates smoothly for negative vibrance', () => {
      const blue: [number, number, number] = [0.25, 0.40, 0.75];
      const out = applyVibranceCpu(...blue, -80);
      expect(hsvSaturation(out)).toBeLessThan(hsvSaturation(blue));
      expect(out.every((c) => Number.isFinite(c) && c >= 0 && c <= 1)).toBe(true);
    });
  });

  describe('3-Way Color Grading', () => {
    it('separates shadows, midtones, and highlights cleanly', () => {
      const grading: ColorGradingSettings = {
        shadows: { hue: 240, saturation: 80, luminance: 0 },    // Blue shadows
        midtones: { hue: 120, saturation: 0, luminance: 0 },
        highlights: { hue: 30, saturation: 80, luminance: 0 }, // Warm orange highlights
        blending: 20,
        balance: 0,
      };

      const darkOut = applyColorGradingCpu(0.12, 0.12, 0.12, grading);
      const brightOut = applyColorGradingCpu(0.86, 0.86, 0.86, grading);

      // Dark pixel shifts blue (B > R)
      expect(darkOut[2]).toBeGreaterThan(darkOut[0] + 0.1);
      // Bright pixel shifts warm (R > B)
      expect(brightOut[0]).toBeGreaterThan(brightOut[2] + 0.08);
    });

    it('applies midtone tinting and luminance offsets', () => {
      const grading: ColorGradingSettings = {
        shadows: { hue: 0, saturation: 0, luminance: 0 },
        midtones: { hue: 120, saturation: 60, luminance: 40 },
        highlights: { hue: 0, saturation: 0, luminance: 0 },
        blending: 50,
        balance: 0,
      };

      const midOut = applyColorGradingCpu(0.5, 0.5, 0.5, grading);
      expect(midOut[1]).toBeGreaterThan(midOut[0]);
      expect(midOut[1]).toBeGreaterThan(midOut[2]);
      expect(luma(midOut)).toBeGreaterThan(0.54);
    });

    it('shifts shadow/highlight balance on midtones', () => {
      const base: ColorGradingSettings = {
        shadows: { hue: 240, saturation: 80, luminance: 0 },   // Blue
        midtones: { hue: 0, saturation: 0, luminance: 0 },
        highlights: { hue: 0, saturation: 80, luminance: 0 }, // Red
        blending: 50,
        balance: 0,
      };

      const towardShadows = applyColorGradingCpu(0.5, 0.5, 0.5, { ...base, balance: -85 });
      const towardHighlights = applyColorGradingCpu(0.5, 0.5, 0.5, { ...base, balance: 85 });

      // Negative balance favors shadows (blue): B - R is higher
      expect(towardShadows[2] - towardShadows[0]).toBeGreaterThan(0.05);
      // Positive balance favors highlights (red): R - B is higher
      expect(towardHighlights[0] - towardHighlights[2]).toBeGreaterThan(0.05);
    });
  });

  describe('Dehaze', () => {
    it('increases contrast and deepens hazy darks for positive dehaze', () => {
      const hazyDark: [number, number, number] = [0.32, 0.34, 0.38];
      const hazyBright: [number, number, number] = [0.76, 0.78, 0.80];
      const localDark = 0.30;

      const outDark = applyDehazeCpu(...hazyDark, 70, localDark);
      const outBright = applyDehazeCpu(...hazyBright, 70, localDark);

      const beforeContrast = luma(hazyBright) - luma(hazyDark);
      const afterContrast = luma(outBright) - luma(outDark);

      expect(luma(outDark)).toBeLessThan(luma(hazyDark));
      expect(afterContrast).toBeGreaterThan(beforeContrast);
    });

    it('adds atmospheric veil and reduces contrast for negative dehaze', () => {
      const dark: [number, number, number] = [0.10, 0.12, 0.14];
      const bright: [number, number, number] = [0.80, 0.82, 0.84];

      const outDark = applyDehazeCpu(...dark, -70, 0.10);
      const outBright = applyDehazeCpu(...bright, -70, 0.10);

      const beforeContrast = luma(bright) - luma(dark);
      const afterContrast = luma(outBright) - luma(outDark);

      expect(luma(outDark)).toBeGreaterThan(luma(dark));
      expect(afterContrast).toBeLessThan(beforeContrast);
      expect(outDark.every((c) => Number.isFinite(c) && c >= 0 && c <= 1)).toBe(true);
    });
  });

  describe('Post-Crop Vignette', () => {
    it('preserves exact center invariance across negative and positive amounts', () => {
      const color: [number, number, number] = [0.45, 0.55, 0.65];

      for (const amount of [-100, -50, 50, 100]) {
        for (const midpoint of [0, 50, 100]) {
          for (const roundness of [-100, 0, 100]) {
            const out = applyPostCropVignetteCpu(...color, 0.5, 0.5, {
              amount,
              midpoint,
              roundness,
              feather: 80,
            });
            expect(out).toEqual(color);
          }
        }
      }
    });

    it('darkens corners smoothly for negative amount and brightens for positive amount', () => {
      const color: [number, number, number] = [0.6, 0.6, 0.6];

      const darkVig: PostCropVignetteSettings = {
        amount: -75,
        midpoint: 40,
        roundness: 0,
        feather: 50,
      };
      const centerDark = applyPostCropVignetteCpu(...color, 0.5, 0.5, darkVig);
      const edgeDark = applyPostCropVignetteCpu(...color, 0.0, 0.5, darkVig);
      const cornerDark = applyPostCropVignetteCpu(...color, 0.0, 0.0, darkVig);

      expect(luma(centerDark)).toBeCloseTo(0.6, 6);
      expect(luma(edgeDark)).toBeLessThan(luma(centerDark));
      expect(luma(cornerDark)).toBeLessThan(luma(edgeDark));

      const brightVig: PostCropVignetteSettings = {
        amount: 75,
        midpoint: 40,
        roundness: 0,
        feather: 50,
      };
      const cornerBright = applyPostCropVignetteCpu(...color, 1.0, 1.0, brightVig);
      expect(luma(cornerBright)).toBeGreaterThan(luma(color));
      expect(cornerBright.every((c) => c >= 0 && c <= 1)).toBe(true);
    });

    it('respects midpoint radius and roundness shape', () => {
      const color: [number, number, number] = [0.5, 0.5, 0.5];
      const tightMid = applyPostCropVignetteCpu(...color, 0.2, 0.5, {
        amount: -80,
        midpoint: 10,
        roundness: 0,
        feather: 30,
      });
      const wideMid = applyPostCropVignetteCpu(...color, 0.2, 0.5, {
        amount: -80,
        midpoint: 90,
        roundness: 0,
        feather: 30,
      });
      // Smaller midpoint pulls vignette closer to center, darkening (0.2, 0.5) more
      expect(luma(tightMid)).toBeLessThan(luma(wideMid));

      // Negative roundness (rectangular) has smaller diagonal distance at (0.15, 0.15) than elliptical
      const rectCorner = applyPostCropVignetteCpu(...color, 0.15, 0.15, {
        amount: -80,
        midpoint: 50,
        roundness: -100,
        feather: 40,
      });
      const ellipCorner = applyPostCropVignetteCpu(...color, 0.15, 0.15, {
        amount: -80,
        midpoint: 50,
        roundness: 0,
        feather: 40,
      });
      expect(luma(rectCorner)).toBeGreaterThan(luma(ellipCorner));
    });
  });

  describe('PRO_DEVELOP_SHADER GLSL ES 3.00 chunk', () => {
    it('exports all required GLSL functions and uniforms', () => {
      expect(PRO_DEVELOP_SHADER).toContain('uniform float u_pd_vibrance;');
      expect(PRO_DEVELOP_SHADER).toContain('uniform float u_pd_dehaze;');
      expect(PRO_DEVELOP_SHADER).toContain('uniform vec3 u_pd_grade_shadows;');
      expect(PRO_DEVELOP_SHADER).toContain('uniform vec4 u_pd_vignette;');
      expect(PRO_DEVELOP_SHADER).toContain('vec3 applyVibrance(vec3 rgb, float vibrance)');
      expect(PRO_DEVELOP_SHADER).toContain('vec3 applyColorGrading(');
      expect(PRO_DEVELOP_SHADER).toContain('vec3 applyDehaze(vec3 rgb, float dehaze, float localDarkChannel)');
      expect(PRO_DEVELOP_SHADER).toContain('vec3 applyPostCropVignette(vec3 rgb, vec2 uv, vec4 vignette)');
    });
  });
});
