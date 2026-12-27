import type { LensBlurPlan } from '../contracts/lensBlur';
import { blurRgbaReference } from './lensBlur';
import { buildBackgroundPlate, plateRadiusPx, sampleAlpha, type AlphaMatte } from './alphaMatte';

/**
 * CPU reference of the WO-HF-01.3 alpha × PSF composite, matching the GPU
 * passes: build the background plate, PSF-gather the plate (not the frame),
 * then alpha-composite the sharp scene over the blurred background.
 *
 * Used by tests and QA tooling; the shipped path is `WebGL2FilmRenderer`.
 */
export function compositeAlphaPsf(
  scene: Float32Array,
  alpha: AlphaMatte,
  width: number,
  height: number,
  plan: LensBlurPlan,
  options: { plateRadius?: number } = {},
): Float32Array {
  if (scene.length !== width * height * 4) throw new Error('Alpha PSF composite: RGBA buffer size mismatch');
  const radius = options.plateRadius ?? plateRadiusPx(plan.maxCocPx);
  const plate = buildBackgroundPlate(scene, alpha, width, height, radius);
  // Empty plate texels fall back to the scene colour, exactly like the shader's
  // `plate.a > 0.001` branch, so an unguarded area never goes black.
  const plateRgba = new Float32Array(scene.length);
  for (let index = 0; index < width * height; index++) {
    const known = plate.weight[index] > 0;
    plateRgba[index * 4] = known ? plate.rgb[index * 3] : scene[index * 4];
    plateRgba[index * 4 + 1] = known ? plate.rgb[index * 3 + 1] : scene[index * 4 + 1];
    plateRgba[index * 4 + 2] = known ? plate.rgb[index * 3 + 2] : scene[index * 4 + 2];
    plateRgba[index * 4 + 3] = 1;
  }
  const blurred = blurRgbaReference(plateRgba, width, height, { ...plan, guardStrength: 0 }, { guard: false });
  const out = new Float32Array(scene.length);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const index = (y * width + x) * 4;
      const coverage = sampleAlpha(alpha, (x + 0.5) / width, (y + 0.5) / height);
      for (let channel = 0; channel < 3; channel++) {
        out[index + channel] = blurred[index + channel] * (1 - coverage) + scene[index + channel] * coverage;
      }
      out[index + 3] = scene[index + 3];
    }
  }
  return out;
}

/** Naive "blur the whole frame, then paste the subject" for A/B comparisons. */
export function compositeNaivePsf(
  scene: Float32Array,
  alpha: AlphaMatte,
  width: number,
  height: number,
  plan: LensBlurPlan,
): Float32Array {
  const blurred = blurRgbaReference(scene, width, height, { ...plan, guardStrength: 0 }, { guard: false });
  const out = new Float32Array(scene.length);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const index = (y * width + x) * 4;
      const coverage = sampleAlpha(alpha, (x + 0.5) / width, (y + 0.5) / height);
      for (let channel = 0; channel < 3; channel++) {
        out[index + channel] = blurred[index + channel] * (1 - coverage) + scene[index + channel] * coverage;
      }
      out[index + 3] = scene[index + 3];
    }
  }
  return out;
}
