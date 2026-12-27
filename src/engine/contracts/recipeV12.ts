import type { CustomRecipe } from '../../types/film';
import { validateOpticalTransform, type OpticalTransform } from './optical';
import { validateLocalAdjustments, type LocalAdjustmentState } from './localAdjustments';
import { validateRecipeV8Geometry } from './recipeV8';
import type { GeometryTransform } from './geometry';
import { validateLensBlur, type LensBlurState } from './lensBlur';
import { validateDevelop, type RawDevelopState } from './develop';
import { validateGuidedUpright, type GuidedUprightState } from './guidedUpright';
import { validateMaskLayerState, type MaskLayerState } from './maskLayers';

export const RECIPE_SCHEMA_V12 = 12;

/**
 * v12 adds the WO-HF-04 mask layers on top of v11.
 *
 * Only the *sources* are stored — the layer's alpha buffer is derived from them
 * (subject matte reference, colour samples, luminance band, brush strokes), so a
 * recipe stays small and reopening it on another photo re-rasterizes the same
 * coverage instead of trusting a stale pixel dump. Like v9–v11 it is written
 * only when the feature is actually used, so a photo without local masks keeps
 * writing an older version and older readers keep opening it.
 */
export interface RecipeV12 extends CustomRecipe {
  schemaVersion: 12;
  geometry: GeometryTransform;
  optical?: OpticalTransform;
  localAdjustments?: LocalAdjustmentState;
  lensBlur?: LensBlurState;
  develop?: RawDevelopState;
  guidedUpright?: GuidedUprightState;
  maskLayers?: MaskLayerState;
}

const RECIPE_V12_KEYS = new Set([
  'id',
  'name',
  'baseFilmId',
  'profileVersion',
  'adjustments',
  'createdAt',
  'updatedAt',
  'schemaVersion',
  'presetId',
  'presetVersion',
  'sharpening',
  'colorMixer',
  'curves',
  'camera',
  'geometry',
  'optical',
  'localAdjustments',
  'lensBlur',
  'develop',
  'guidedUpright',
  'maskLayers',
]);

export function hasRecipeV12Fields(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  return Object.prototype.hasOwnProperty.call(value, 'maskLayers');
}

export function validateRecipeV12(value: unknown): asserts value is RecipeV12 {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Invalid recipe v12 payload');
  }
  if ((value as { schemaVersion?: unknown }).schemaVersion !== RECIPE_SCHEMA_V12) {
    throw new Error('Invalid recipe v12 schema version');
  }
  for (const key of Object.keys(value)) {
    if (!RECIPE_V12_KEYS.has(key)) throw new Error(`Unknown recipe v12 field: ${key}`);
  }
  if (!Object.prototype.hasOwnProperty.call(value, 'geometry')) {
    throw new Error('Invalid recipe geometry wrapper');
  }
  validateRecipeV8Geometry(value);
  const recipe = value as {
    optical?: unknown;
    localAdjustments?: unknown;
    lensBlur?: unknown;
    develop?: unknown;
    guidedUpright?: unknown;
    maskLayers?: unknown;
  };
  if (Object.prototype.hasOwnProperty.call(recipe, 'optical')) validateOpticalTransform(recipe.optical);
  if (Object.prototype.hasOwnProperty.call(recipe, 'localAdjustments')) validateLocalAdjustments(recipe.localAdjustments);
  if (Object.prototype.hasOwnProperty.call(recipe, 'lensBlur')) validateLensBlur(recipe.lensBlur);
  if (Object.prototype.hasOwnProperty.call(recipe, 'develop')) validateDevelop(recipe.develop);
  if (Object.prototype.hasOwnProperty.call(recipe, 'guidedUpright')) validateGuidedUpright(recipe.guidedUpright);
  if (Object.prototype.hasOwnProperty.call(recipe, 'maskLayers')) validateMaskLayerState(recipe.maskLayers);
}
