import type { CustomRecipe } from '../../types/film';
import { validateOpticalTransform, type OpticalTransform } from './optical';
import { validateLocalAdjustments, type LocalAdjustmentState } from './localAdjustments';
import { validateRecipeV8Geometry } from './recipeV8';
import type { GeometryTransform } from './geometry';
import { validateLensBlur, type LensBlurState } from './lensBlur';
import { validateDevelop, type RawDevelopState } from './develop';
import { validateGuidedUpright, type GuidedUprightState } from './guidedUpright';

export const RECIPE_SCHEMA_V11 = 11;

/**
 * v11 adds the Guided Upright provenance on top of v10: the guide lines the user
 * drew, the axis they describe and the crop policy. The correction itself is
 * already carried by `optical` (the projective matrix) and `geometry.crop`; this
 * group is what lets the photo reopen with its lines on the same edges, which is
 * what "per-photo guide lines and transform" means once the app is closed.
 *
 * Like v9 and v10 it is written only when the feature is actually used, so a
 * photo without guides keeps writing v8/v9/v10 and older readers keep opening it.
 */
export interface RecipeV11 extends CustomRecipe {
  schemaVersion: 11;
  geometry: GeometryTransform;
  optical?: OpticalTransform;
  localAdjustments?: LocalAdjustmentState;
  lensBlur?: LensBlurState;
  develop?: RawDevelopState;
  guidedUpright?: GuidedUprightState;
}

const RECIPE_V11_KEYS = new Set([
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
]);

export function hasRecipeV11Fields(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  return Object.prototype.hasOwnProperty.call(value, 'guidedUpright');
}

export function validateRecipeV11(value: unknown): asserts value is RecipeV11 {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Invalid recipe v11 payload');
  }
  if ((value as { schemaVersion?: unknown }).schemaVersion !== RECIPE_SCHEMA_V11) {
    throw new Error('Invalid recipe v11 schema version');
  }
  for (const key of Object.keys(value)) {
    if (!RECIPE_V11_KEYS.has(key)) throw new Error(`Unknown recipe v11 field: ${key}`);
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
  };
  if (Object.prototype.hasOwnProperty.call(recipe, 'optical')) validateOpticalTransform(recipe.optical);
  if (Object.prototype.hasOwnProperty.call(recipe, 'localAdjustments')) validateLocalAdjustments(recipe.localAdjustments);
  if (Object.prototype.hasOwnProperty.call(recipe, 'lensBlur')) validateLensBlur(recipe.lensBlur);
  if (Object.prototype.hasOwnProperty.call(recipe, 'develop')) validateDevelop(recipe.develop);
  if (Object.prototype.hasOwnProperty.call(recipe, 'guidedUpright')) validateGuidedUpright(recipe.guidedUpright);
}
