import { get, set } from 'idb-keyval';
import { CustomRecipe, FilmId, DEFAULT_ADJUSTMENTS } from '../types/film';
import { normalizeRecipeFeatures, validateRecipeFeatures } from '../engine/pipeline/recipeFeatures';
import {
  assertRecipePersistable,
  assertRecipeVersionSupported,
  detectRecipeSchemaVersion,
  resolveRecipeStorageKey,
} from '../engine/contracts/recipeValidation';
import { IDENTITY_GEOMETRY } from '../engine/contracts/geometry';
import {
  RECIPE_SCHEMA_V8,
  normalizeRecipeV8Geometry,
  validateRecipeV8Geometry,
} from '../engine/contracts/recipeV8';
import {
  RECIPE_SCHEMA_V9,
  hasRecipeV9Fields,
  validateRecipeV9,
} from '../engine/contracts/recipeV9';
import {
  RECIPE_SCHEMA_V10,
  hasRecipeV10Fields,
  validateRecipeV10,
} from '../engine/contracts/recipeV10';
import {
  RECIPE_SCHEMA_V11,
  hasRecipeV11Fields,
  validateRecipeV11,
} from '../engine/contracts/recipeV11';
import {
  RECIPE_SCHEMA_V12,
  hasRecipeV12Fields,
  validateRecipeV12,
} from '../engine/contracts/recipeV12';
import { normalizeMaskLayerState, maskLayersActive, type MaskLayerState } from '../engine/contracts/maskLayers';
import {
  guidedUprightIsNeutral,
  normalizeGuidedUpright,
  type GuidedUprightState,
} from '../engine/contracts/guidedUpright';
import { normalizeDevelop, isNeutralDevelop, type RawDevelopState } from '../engine/contracts/develop';
import { normalizeLensBlur, isNeutralLensBlur, type LensBlurState } from '../engine/contracts/lensBlur';
import { normalizeLocalAdjustments, localAdjustmentsActive, type LocalAdjustmentState } from '../engine/contracts/localAdjustments';
import { normalizeOpticalTransform, opticalIsIdentity } from '../engine/optical/transform';
import type { OpticalTransform } from '../engine/contracts/optical';

import { FILM_PROFILES } from '../films/registry';
import { ADJUSTMENT_DEFINITIONS } from '../types/adjustments';
import { getMargarinePreset } from '../presets/margarine';

const RECIPES_IDB_KEY = resolveRecipeStorageKey((import.meta as any).env?.BASE_URL || '');
/** Highest version the app can write; each feature group upgrades the record it needs. */
export const CURRENT_SCHEMA_VERSION = RECIPE_SCHEMA_V12;

/** v12 is written when the photo carries local mask layers. */
export function shouldWriteRecipeV12(state: { maskLayers?: MaskLayerState | null }): boolean {
  return !!state.maskLayers && maskLayersActive(state.maskLayers);
}

/** v11 is written when the photo carries Guided Upright guide lines. */
export function shouldWriteRecipeV11(state: {
  guidedUpright?: GuidedUprightState | null;
}): boolean {
  return !!state.guidedUpright && !guidedUprightIsNeutral(state.guidedUpright);
}

/** v9 is written when optical or local adjustments are active (and no v10 feature is). */
export function shouldWriteRecipeV9(state: {
  optical?: OpticalTransform | null;
  localAdjustments?: LocalAdjustmentState | null;
}): boolean {
  return localAdjustmentsActive(state.localAdjustments) || (!!state.optical && !opticalIsIdentity(state.optical));
}

/** v10 is written when lens blur or a non-neutral RAW develop is active. */
export function shouldWriteRecipeV10(state: {
  lensBlur?: LensBlurState | null;
  develop?: RawDevelopState | null;
}): boolean {
  return (!!state.lensBlur && !isNeutralLensBlur(state.lensBlur)) || (!!state.develop && !isNeutralDevelop(state.develop));
}

export async function loadSavedRecipes(): Promise<CustomRecipe[]> {
  try {
    const data = await get<CustomRecipe[]>(RECIPES_IDB_KEY);
    if (!Array.isArray(data)) return [];
    // Migrate in memory only; stored v1-v7 records stay untouched until an
    // explicit persistence action rewrites them as v8.
    const migrated: CustomRecipe[] = [];
    for (const entry of data) {
      try {
        migrated.push(migrateRecipe(entry));
      } catch (err) {
        console.error('Skipped invalid stored recipe:', err);
      }
    }
    return migrated;
  } catch (err) {
    console.error('Failed to load recipes from IndexedDB:', err);
    return [];
  }
}

export async function persistRecipes(recipes: CustomRecipe[]): Promise<void> {
  try {
    for (const recipe of recipes) assertRecipePersistable(recipe, RECIPES_IDB_KEY);
    await set(RECIPES_IDB_KEY, recipes);
  } catch (err) {
    console.error('Failed to persist recipes to IndexedDB:', err);
  }
}

function migrateRecipe(recipe: any): CustomRecipe {
  const declaredVersion = detectRecipeSchemaVersion(recipe);
  const hasGeometry = !!recipe && typeof recipe === 'object' && Object.prototype.hasOwnProperty.call(recipe, 'geometry');
  const hasV10Fields = hasRecipeV10Fields(recipe);
  const hasV9Fields = hasRecipeV9Fields(recipe);
  if (hasV10Fields && (declaredVersion === null || declaredVersion < RECIPE_SCHEMA_V10)) {
    throw new Error('Unexpected v10 field in recipe');
  }
  if (hasV9Fields && (declaredVersion === null || declaredVersion < RECIPE_SCHEMA_V9)) {
    throw new Error('Unexpected v9 field in recipe');
  }
  const hasV11Fields = hasRecipeV11Fields(recipe);
  if (hasV11Fields && (declaredVersion === null || declaredVersion < RECIPE_SCHEMA_V11)) {
    throw new Error('Unexpected v11 field in recipe');
  }
  const hasV12Fields = hasRecipeV12Fields(recipe);
  if (hasV12Fields && (declaredVersion === null || declaredVersion < RECIPE_SCHEMA_V12)) {
    throw new Error('Unexpected v12 field in recipe');
  }
  if (declaredVersion !== null && declaredVersion >= RECIPE_SCHEMA_V12) {
    validateRecipeV12(recipe);
  } else if (declaredVersion !== null && declaredVersion >= RECIPE_SCHEMA_V11) {
    validateRecipeV11(recipe);
  } else if (declaredVersion !== null && declaredVersion >= RECIPE_SCHEMA_V10) {
    validateRecipeV10(recipe);
  } else if (declaredVersion !== null && declaredVersion >= RECIPE_SCHEMA_V9) {
    validateRecipeV9(recipe);
  } else if (hasGeometry || (declaredVersion !== null && declaredVersion >= RECIPE_SCHEMA_V8)) {
    validateRecipeV8Geometry(recipe);
  }
  const keepsV12 = declaredVersion !== null && declaredVersion >= RECIPE_SCHEMA_V12;
  const keepsV11 = declaredVersion !== null && declaredVersion >= RECIPE_SCHEMA_V11;
  const keepsV10 = declaredVersion !== null && declaredVersion >= RECIPE_SCHEMA_V10;
  const keepsV9 = !keepsV10 && declaredVersion !== null && declaredVersion >= RECIPE_SCHEMA_V9 && hasV9Fields;
  const baseFilmId: FilmId = Object.hasOwn(FILM_PROFILES, recipe.baseFilmId) ? recipe.baseFilmId : 'FS-001';
  const adjustments = { ...DEFAULT_ADJUSTMENTS };
  for (const def of ADJUSTMENT_DEFINITIONS) {
    const value = recipe.adjustments?.[def.key];
    if (typeof value === 'number' && Number.isFinite(value)) adjustments[def.key] = Math.min(def.max, Math.max(def.min, value));
  }
  return {
    ...(getMargarinePreset(recipe.presetId)?.baseFilmId === recipe.baseFilmId ? { presetId: recipe.presetId, presetVersion: typeof recipe.presetVersion === 'string' ? recipe.presetVersion : getMargarinePreset(recipe.presetId)?.version } : {}),
    id: String(recipe.id || `recipe-${Date.now()}`),
    name: String(recipe.name || 'Untitled Recipe'),
    baseFilmId,
    profileVersion: String(recipe.profileVersion || '1.0.0'),
    adjustments,
    createdAt: typeof recipe.createdAt === 'number' ? recipe.createdAt : Date.now(),
    updatedAt: typeof recipe.updatedAt === 'number' ? recipe.updatedAt : Date.now(),
    schemaVersion: keepsV12 ? RECIPE_SCHEMA_V12 : keepsV11 ? RECIPE_SCHEMA_V11 : keepsV10 ? RECIPE_SCHEMA_V10 : keepsV9 ? RECIPE_SCHEMA_V9 : RECIPE_SCHEMA_V8,
    geometry: hasGeometry ? normalizeRecipeV8Geometry(recipe) : IDENTITY_GEOMETRY,
    ...((keepsV9 || keepsV10) && Object.prototype.hasOwnProperty.call(recipe, 'optical')
      ? { optical: normalizeOpticalTransform(recipe.optical) }
      : {}),
    ...((keepsV9 || keepsV10) && Object.prototype.hasOwnProperty.call(recipe, 'localAdjustments')
      ? { localAdjustments: normalizeLocalAdjustments(recipe.localAdjustments) }
      : {}),
    ...(keepsV10 && Object.prototype.hasOwnProperty.call(recipe, 'lensBlur')
      ? { lensBlur: normalizeLensBlur(recipe.lensBlur) }
      : {}),
    ...(keepsV10 && Object.prototype.hasOwnProperty.call(recipe, 'develop')
      ? { develop: normalizeDevelop(recipe.develop) }
      : {}),
    ...(keepsV11 && Object.prototype.hasOwnProperty.call(recipe, 'guidedUpright')
      ? { guidedUpright: normalizeGuidedUpright(recipe.guidedUpright) }
      : {}),
    ...(keepsV12 && Object.prototype.hasOwnProperty.call(recipe, 'maskLayers')
      ? { maskLayers: normalizeMaskLayerState(recipe.maskLayers) }
      : {}),
    ...normalizeRecipeFeatures(recipe, adjustments),
  };
}

export function validateRecipeJSON(jsonStr: string): CustomRecipe {
  let parsed: any;
  try {
    parsed = JSON.parse(jsonStr);
  } catch {
    throw new Error('Invalid JSON format');
  }

  if (!parsed || typeof parsed !== 'object') {
    throw new Error('Recipe JSON must be a valid JSON object');
  }

  if (!parsed.name || typeof parsed.name !== 'string') {
    throw new Error('Recipe missing valid "name" property');
  }

  if (!parsed.baseFilmId || typeof parsed.baseFilmId !== 'string') {
    throw new Error('Recipe missing valid "baseFilmId" property');
  }

  assertRecipeVersionSupported(parsed.schemaVersion);
  if (!Object.hasOwn(FILM_PROFILES, parsed.baseFilmId)) throw new Error('Unknown base film');
  if (parsed.presetId && getMargarinePreset(parsed.presetId)?.baseFilmId !== parsed.baseFilmId) {
    throw new Error('Unknown or incompatible preset');
  }
  validateRecipeFeatures(parsed);
  return migrateRecipe(parsed);
}
