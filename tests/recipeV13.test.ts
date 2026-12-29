import { describe, it, expect } from 'vitest';
import {
  applyTextureClarityCpu,
  applyDenoiseDefringeCpu,
  PRO_DEVELOP_SHADER,
  type RGB,
} from '../src/engine/color/proDevelop';
import {
  DEFAULT_PRO_DEVELOP,
  normalizeProDevelop,
} from '../src/types/proDevelop';
import { EMPTY_SPOT_HEAL_STATE, type SpotHealState } from '../src/engine/local/spotHeal';
import {
  RECIPE_SCHEMA_V13,
  hasRecipeV13Fields,
  shouldWriteRecipeV13,
  normalizeRecipeV13Fields,
  validateRecipeV13Fields,
  type RecipeV13Fields,
} from '../src/engine/contracts/recipeV13';

function luma(rgb: RGB): number {
  return 0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2];
}

function chromaDist(a: RGB, b: RGB): number {
  const la = luma(a);
  const lb = luma(b);
  return Math.hypot(
    a[0] - la - (b[0] - lb),
    a[1] - la - (b[1] - lb),
    a[2] - la - (b[2] - lb),
  );
}

function hsvSaturation(rgb: RGB): number {
  const hi = Math.max(rgb[0], rgb[1], rgb[2]);
  const lo = Math.min(rgb[0], rgb[1], rgb[2]);
  return hi > 1e-6 ? (hi - lo) / hi : 0;
}

describe('ProDevelop Spatial CPU & GLSL (Texture, Clarity, Denoise, Defringe)', () => {
  describe('applyTextureClarityCpu', () => {
    it('is bit-exact identity when texture === 0 and clarity === 0', () => {
      const sample: RGB = [0.234567, 0.567891, 0.812345];
      expect(applyTextureClarityCpu(...sample, 0.4, 0.45, 0.5, 0, 0)).toEqual(sample);
    });

    it('keeps flat areas unchanged even with strong texture and clarity', () => {
      const flat: RGB = [0.48, 0.52, 0.56];
      const out = applyTextureClarityCpu(...flat, ...flat, 100, 100);
      expect(out[0]).toBeCloseTo(flat[0], 6);
      expect(out[1]).toBeCloseTo(flat[1], 6);
      expect(out[2]).toBeCloseTo(flat[2], 6);
    });

    it('increases local contrast for positive clarity and softens for negative clarity', () => {
      const brightMid: RGB = [0.60, 0.60, 0.60];
      const darkMid: RGB = [0.35, 0.35, 0.35];
      const mean: RGB = [0.48, 0.48, 0.48];

      const boostedBright = applyTextureClarityCpu(...brightMid, ...mean, 0, 75);
      const boostedDark = applyTextureClarityCpu(...darkMid, ...mean, 0, 75);
      expect(boostedBright[0]).toBeGreaterThan(brightMid[0]);
      expect(boostedDark[0]).toBeLessThan(darkMid[0]);

      const softBright = applyTextureClarityCpu(...brightMid, ...mean, 0, -75);
      const softDark = applyTextureClarityCpu(...darkMid, ...mean, 0, -75);
      expect(softBright[0]).toBeLessThan(brightMid[0]);
      expect(softBright[0]).toBeGreaterThan(mean[0]);
      expect(softDark[0]).toBeGreaterThan(darkMid[0]);
      expect(softDark[0]).toBeLessThan(mean[0]);
    });

    it('applies midtone clarity more strongly than highlights/shadows (halo guard)', () => {
      const midDelta =
        applyTextureClarityCpu(0.55, 0.55, 0.55, 0.45, 0.45, 0.45, 0, 80)[0] - 0.55;
      const highDelta =
        applyTextureClarityCpu(0.95, 0.95, 0.95, 0.85, 0.85, 0.85, 0, 80)[0] - 0.95;
      const shadowDelta =
        applyTextureClarityCpu(0.15, 0.15, 0.15, 0.05, 0.05, 0.05, 0, 80)[0] - 0.15;

      expect(midDelta).toBeGreaterThan(highDelta);
      expect(midDelta).toBeGreaterThan(shadowDelta);
    });

    it('boosts fine texture without overshooting when softening with combined negative values', () => {
      const pixel: RGB = [0.56, 0.54, 0.52];
      const mean: RGB = [0.50, 0.50, 0.50];

      const sharpened = applyTextureClarityCpu(...pixel, ...mean, 80, 0);
      expect(luma(sharpened)).toBeGreaterThan(luma(pixel));

      const softened = applyTextureClarityCpu(...pixel, ...mean, -100, -100);
      expect(luma(softened)).toBeLessThan(luma(pixel));
      expect(luma(softened)).toBeGreaterThanOrEqual(luma(mean) - 1e-6);
      expect(softened.every((c) => Number.isFinite(c) && c >= 0 && c <= 1)).toBe(true);
    });
  });

  describe('applyDenoiseDefringeCpu', () => {
    it('is bit-exact identity when all denoise/defringe parameters are 0', () => {
      const sample: RGB = [0.192837, 0.647382, 0.415263];
      expect(
        applyDenoiseDefringeCpu(...sample, 0.5, 0.5, 0.5, {
          luminance: 0,
          color: 0,
          defringe: 0,
        }),
      ).toEqual(sample);
    });

    it('smooths chroma toward local mean while preserving luminance', () => {
      // Same luminance (~0.4638) as neutral gray blur, strong red chroma noise
      const noisy: RGB = [0.70, 0.40, 0.40];
      const lum = luma(noisy);
      const blur: RGB = [lum, lum, lum];

      const out = applyDenoiseDefringeCpu(...noisy, ...blur, {
        luminance: 0,
        color: 80,
        defringe: 0,
      });

      expect(luma(out)).toBeCloseTo(lum, 5);
      expect(chromaDist(out, blur)).toBeLessThan(chromaDist(noisy, blur));
    });

    it('smooths subtle luminance grain while protecting sharp edges', () => {
      const grainPixel: RGB = [0.53, 0.53, 0.53];
      const grainBlur: RGB = [0.50, 0.50, 0.50];
      const outGrain = applyDenoiseDefringeCpu(...grainPixel, ...grainBlur, {
        luminance: 85,
        color: 0,
        defringe: 0,
      });
      expect(outGrain[0]).toBeLessThan(0.52);
      expect(outGrain[0]).toBeGreaterThan(0.50);

      const edgePixel: RGB = [0.90, 0.90, 0.90];
      const edgeBlur: RGB = [0.20, 0.20, 0.20];
      const outEdge = applyDenoiseDefringeCpu(...edgePixel, ...edgeBlur, {
        luminance: 85,
        color: 0,
        defringe: 0,
      });
      expect(outEdge[0]).toBeGreaterThan(0.89);
    });

    it('suppresses purple and green chromatic aberration fringes while preserving skin and pure primaries', () => {
      const purpleFringe: RGB = [0.78, 0.22, 0.82];
      const greenFringe: RGB = [0.25, 0.82, 0.28];
      const warmSkin: RGB = [0.76, 0.58, 0.44];
      const pureRed: RGB = [0.80, 0.20, 0.20];

      const outPurple = applyDenoiseDefringeCpu(...purpleFringe, 0.5, 0.5, 0.5, {
        luminance: 0,
        color: 0,
        defringe: 90,
      });
      const outGreen = applyDenoiseDefringeCpu(...greenFringe, 0.5, 0.5, 0.5, {
        luminance: 0,
        color: 0,
        defringe: 90,
      });
      const outSkin = applyDenoiseDefringeCpu(...warmSkin, ...warmSkin, {
        luminance: 0,
        color: 0,
        defringe: 90,
      });
      const outRed = applyDenoiseDefringeCpu(...pureRed, ...pureRed, {
        luminance: 0,
        color: 0,
        defringe: 90,
      });

      expect(hsvSaturation(outPurple)).toBeLessThan(hsvSaturation(purpleFringe) * 0.5);
      expect(hsvSaturation(outGreen)).toBeLessThan(hsvSaturation(greenFringe) * 0.5);
      expect(outSkin).toEqual(warmSkin);
      expect(outRed).toEqual(pureRed);
    });
  });

  describe('PRO_DEVELOP_SHADER spatial GLSL extension', () => {
    it('exports u_pd_texture, u_pd_clarity, u_pd_denoise and applyProDevelopSpatial', () => {
      expect(PRO_DEVELOP_SHADER).toContain('uniform float u_pd_texture;');
      expect(PRO_DEVELOP_SHADER).toContain('uniform float u_pd_clarity;');
      expect(PRO_DEVELOP_SHADER).toContain('uniform vec3 u_pd_denoise;');
      expect(PRO_DEVELOP_SHADER).toContain('vec3 applyProDevelopSpatial(');
      expect(PRO_DEVELOP_SHADER).toContain('float textureAmt');
      expect(PRO_DEVELOP_SHADER).toContain('float clarityAmt');
      expect(PRO_DEVELOP_SHADER).toContain('vec3 denoiseParams');
      expect(PRO_DEVELOP_SHADER).toContain('return color;');
    });
  });
});

describe('Recipe Schema v13 contracts (ProDevelop + SpotHeal)', () => {
  const sampleSpotState: SpotHealState = {
    enabled: true,
    spots: [
      {
        id: 'spot-1',
        mode: 'heal',
        target: { x: 0.4, y: 0.5 },
        source: { x: 0.45, y: 0.5 },
        radius: 0.04,
        feather: 0.5,
        opacity: 1,
        enabled: true,
      },
    ],
  };

  it('exports RECIPE_SCHEMA_V13 = 13', () => {
    expect(RECIPE_SCHEMA_V13).toBe(13);
  });

  it('shouldWriteRecipeV13 returns false when neutral/inactive and true when active', () => {
    expect(shouldWriteRecipeV13({})).toBe(false);
    expect(shouldWriteRecipeV13({ proDevelop: null, spotHeal: null })).toBe(false);
    expect(
      shouldWriteRecipeV13({
        proDevelop: DEFAULT_PRO_DEVELOP,
        spotHeal: EMPTY_SPOT_HEAL_STATE,
      }),
    ).toBe(false);
    expect(
      shouldWriteRecipeV13({
        spotHeal: {
          enabled: true,
          spots: [{ ...sampleSpotState.spots[0], enabled: false }],
        },
      }),
    ).toBe(false);

    const withClarity = normalizeProDevelop({ presence: { clarity: 25 } });
    expect(shouldWriteRecipeV13({ proDevelop: withClarity })).toBe(true);

    const withDenoise = normalizeProDevelop({ denoise: { defringe: 15 } });
    expect(shouldWriteRecipeV13({ proDevelop: withDenoise })).toBe(true);

    expect(shouldWriteRecipeV13({ spotHeal: sampleSpotState })).toBe(true);
  });

  it('hasRecipeV13Fields detects presence of v13 keys', () => {
    expect(hasRecipeV13Fields(null)).toBe(false);
    expect(hasRecipeV13Fields({})).toBe(false);
    expect(hasRecipeV13Fields({ proDevelop: DEFAULT_PRO_DEVELOP })).toBe(true);
    expect(hasRecipeV13Fields({ spotHeal: EMPTY_SPOT_HEAL_STATE })).toBe(true);
  });

  it('normalizeRecipeV13Fields normalizes present fields and omits absent ones', () => {
    expect(normalizeRecipeV13Fields(null)).toEqual({});
    expect(normalizeRecipeV13Fields(undefined)).toEqual({});
    expect(normalizeRecipeV13Fields({})).toEqual({});

    const normalized = normalizeRecipeV13Fields({
      proDevelop: {
        presence: { texture: 150, clarity: -150, vibrance: Number.NaN },
        denoise: { luminance: 120, color: -10, defringe: 40 },
      },
      spotHeal: {
        enabled: true,
        spots: [
          {
            id: '  spot-a  ',
            mode: 'clone',
            target: { x: 1.5, y: -0.2 },
            source: { x: 0.2, y: 0.3 },
            radius: 0.8,
            feather: 2,
            opacity: 0.75,
            enabled: true,
          },
        ],
      },
    });

    expect(normalized.proDevelop?.presence).toEqual({
      vibrance: 0,
      texture: 100,
      clarity: -100,
      dehaze: 0,
    });
    expect(normalized.proDevelop?.denoise).toEqual({
      luminance: 100,
      color: 0,
      defringe: 40,
    });
    expect(normalized.spotHeal?.enabled).toBe(true);
    expect(normalized.spotHeal?.spots[0]).toEqual({
      id: 'spot-a',
      mode: 'clone',
      target: { x: 1, y: 0 },
      source: { x: 0.2, y: 0.3 },
      radius: 0.25,
      feather: 1,
      opacity: 0.75,
      enabled: true,
    });

    // Only proDevelop provided -> spotHeal remains omitted
    const onlyProDevelop: RecipeV13Fields = normalizeRecipeV13Fields({
      proDevelop: { presence: { clarity: 10 } },
    });
    expect(onlyProDevelop.proDevelop?.presence.clarity).toBe(10);
    expect('spotHeal' in onlyProDevelop).toBe(false);
  });

  it('validateRecipeV13Fields accepts valid fields and rejects malformed payloads', () => {
    expect(() => validateRecipeV13Fields({})).not.toThrow();
    expect(() =>
      validateRecipeV13Fields({
        proDevelop: normalizeProDevelop({ presence: { texture: 20, clarity: -15 } }),
        spotHeal: sampleSpotState,
      }),
    ).not.toThrow();

    const invalidPayloads: unknown[] = [
      null,
      undefined,
      [],
      'bad',
      { proDevelop: null },
      { proDevelop: { presence: { texture: 101 } } },
      { proDevelop: { denoise: { defringe: -1 } } },
      { spotHeal: null },
      { spotHeal: { enabled: 'yes', spots: [] } },
      {
        spotHeal: {
          enabled: true,
          spots: [{ ...sampleSpotState.spots[0], radius: 0.9 }],
        },
      },
      {
        spotHeal: {
          enabled: true,
          spots: [
            sampleSpotState.spots[0],
            sampleSpotState.spots[0], // duplicate id
          ],
        },
      },
    ];

    for (const bad of invalidPayloads) {
      expect(() => validateRecipeV13Fields(bad)).toThrow();
    }
  });
});
