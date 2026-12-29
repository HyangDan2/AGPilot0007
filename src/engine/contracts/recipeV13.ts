import {
  isNeutralProDevelop,
  normalizeProDevelop,
  validateProDevelop,
  type PartialProDevelopInput,
  type ProDevelopSettings,
} from '../../types/proDevelop';
import {
  isSpotHealActive,
  normalizeSpotHealState,
  validateSpotHealState,
  type SpotHealState,
} from '../local/spotHeal';

export const RECIPE_SCHEMA_V13 = 13 as const;

/**
 * v13 adds Pro Develop (`proDevelop`) and Spot Heal & Clone (`spotHeal`)
 * fields on top of v12. Like v9–v12, v13 is written only when at least one
 * v13 feature is non-neutral/active so older recipes keep their compact schema.
 */
export interface RecipeV13Fields {
  proDevelop?: ProDevelopSettings;
  spotHeal?: SpotHealState;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

export function hasRecipeV13Fields(value: unknown): boolean {
  if (!isPlainObject(value)) return false;
  return (
    Object.prototype.hasOwnProperty.call(value, 'proDevelop') ||
    Object.prototype.hasOwnProperty.call(value, 'spotHeal')
  );
}

export function shouldWriteRecipeV13(state: {
  proDevelop?: ProDevelopSettings | null;
  spotHeal?: SpotHealState | null;
}): boolean {
  const hasProDevelop =
    state.proDevelop != null && !isNeutralProDevelop(state.proDevelop);
  const hasSpotHeal = isSpotHealActive(state.spotHeal);
  return hasProDevelop || hasSpotHeal;
}

export function normalizeRecipeV13Fields(
  input?: {
    proDevelop?: PartialProDevelopInput;
    spotHeal?: Partial<SpotHealState> | null;
  } | null,
): RecipeV13Fields;
export function normalizeRecipeV13Fields(input: unknown): RecipeV13Fields;
export function normalizeRecipeV13Fields(input: unknown): RecipeV13Fields {
  if (!isPlainObject(input)) {
    return {};
  }

  const out: RecipeV13Fields = {};

  if (input.proDevelop !== undefined && input.proDevelop !== null) {
    out.proDevelop = normalizeProDevelop(
      isPlainObject(input.proDevelop) ? (input.proDevelop as PartialProDevelopInput) : null,
    );
  }

  if (input.spotHeal !== undefined && input.spotHeal !== null) {
    out.spotHeal = normalizeSpotHealState(
      isPlainObject(input.spotHeal) ? (input.spotHeal as Partial<SpotHealState>) : null,
    );
  }

  return out;
}

export function validateRecipeV13Fields(input: unknown): asserts input is RecipeV13Fields {
  if (!isPlainObject(input)) {
    throw new Error('Invalid recipe v13 fields');
  }

  if (input.proDevelop !== undefined) {
    validateProDevelop(input.proDevelop);
  }

  if (input.spotHeal !== undefined) {
    validateSpotHealState(input.spotHeal);
  }
}
