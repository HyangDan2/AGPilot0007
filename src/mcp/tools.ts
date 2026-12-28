import type {
  McpResourceContent,
  McpResourceDefinition,
  McpToolCallResult,
  McpToolDefinition,
} from './protocol';
import { useEditorStore } from '../stores/editorStore';
import { useUIStore, type StudioViewMode, type Theme } from '../stores/uiStore';
import { useWorkspaceStore } from '../stores/workspaceStore';
import { jumpToHistoryIndex, useSnapshotStore } from '../stores/snapshotStore';
import {
  shouldWriteRecipeV9,
  shouldWriteRecipeV10,
  shouldWriteRecipeV11,
  shouldWriteRecipeV12,
  validateRecipeJSON,
} from '../stores/recipeStore';
import { FILM_LIST, FILM_PROFILES } from '../films/registry';
import { MARGARINE_PRESETS, getMargarinePreset } from '../presets/margarine';
import { ADJUSTMENT_DEFINITIONS } from '../types/adjustments';
import type { AdjustmentSettings, CustomRecipe, FilmId } from '../types/film';
import {
  DEFAULT_PRO_DEVELOP,
  normalizeProDevelop,
  validateProDevelop,
  type PartialProDevelopInput,
  type ProDevelopSettings,
} from '../types/proDevelop';
import {
  normalizeGeometry,
  validateGeometry,
  type CropRect,
  type GeometryTransform,
} from '../engine/contracts/geometry';
import { normalizeCamera } from '../types/camera';
import { normalizeCurves } from '../types/curves';
import { normalizeColorMixer } from '../types/colorMixer';
import { normalizeSharpening } from '../types/sharpening';
import { normalizeOpticalTransform } from '../engine/optical/transform';
import { normalizeLocalAdjustments } from '../engine/contracts/localAdjustments';
import { normalizeLensBlur, isNeutralLensBlur } from '../engine/contracts/lensBlur';
import { normalizeDevelop, isNeutralDevelop } from '../engine/contracts/develop';
import { normalizeGuidedUpright } from '../engine/contracts/guidedUpright';
import { normalizeMaskLayerState } from '../engine/contracts/maskLayers';
import { RECIPE_SCHEMA_V8 } from '../engine/contracts/recipeV8';
import { RECIPE_SCHEMA_V9 } from '../engine/contracts/recipeV9';
import { RECIPE_SCHEMA_V10 } from '../engine/contracts/recipeV10';
import { RECIPE_SCHEMA_V11 } from '../engine/contracts/recipeV11';
import { RECIPE_SCHEMA_V12 } from '../engine/contracts/recipeV12';

export interface ProDevelopStoreAdapter {
  getProDevelop: () => ProDevelopSettings;
  setProDevelop: (next: ProDevelopSettings) => void;
  resetProDevelop?: () => void;
}

let proDevelopAdapter: ProDevelopStoreAdapter | null = null;
let fallbackProDevelop: ProDevelopSettings = normalizeProDevelop(DEFAULT_PRO_DEVELOP);

/**
 * Registers an external Pro Develop store (e.g. `useProDevelopStore`) so MCP
 * tool calls read/write directly against the live application store.
 */
export function registerProDevelopAdapter(adapter: ProDevelopStoreAdapter | null): void {
  proDevelopAdapter = adapter;
}

export function getProDevelopState(): ProDevelopSettings {
  if (proDevelopAdapter) {
    return normalizeProDevelop(proDevelopAdapter.getProDevelop());
  }
  return normalizeProDevelop(fallbackProDevelop);
}

function setProDevelopState(next: ProDevelopSettings): ProDevelopSettings {
  const normalized = normalizeProDevelop(next);
  if (proDevelopAdapter) {
    proDevelopAdapter.setProDevelop(normalized);
  } else {
    fallbackProDevelop = normalized;
  }
  return normalized;
}

function resetProDevelopState(): ProDevelopSettings {
  const reset = normalizeProDevelop(DEFAULT_PRO_DEVELOP);
  if (proDevelopAdapter?.resetProDevelop) {
    proDevelopAdapter.resetProDevelop();
  } else if (proDevelopAdapter) {
    proDevelopAdapter.setProDevelop(reset);
  } else {
    fallbackProDevelop = reset;
  }
  return reset;
}

const ALLOWED_ADJUSTMENT_KEYS = [
  'exposure',
  'contrast',
  'highlights',
  'shadows',
  'whites',
  'blacks',
  'temperature',
  'tint',
  'saturation',
  'filmStrength',
  'grain',
  'vignette',
] as const;

type AllowedAdjustmentKey = (typeof ALLOWED_ADJUSTMENT_KEYS)[number];

const ADJUSTMENT_DEF_MAP = new Map(
  ADJUSTMENT_DEFINITIONS.map((def) => [def.key, def] as const),
);

const ALLOWED_ADJUSTMENT_KEY_SET = new Set<string>(ALLOWED_ADJUSTMENT_KEYS);

const VIEW_MODES: readonly StudioViewMode[] = ['develop', 'grid', 'compare'];
const COMPARE_MODES = ['none', 'original', 'split'] as const;
const THEMES: readonly Theme[] = ['dark', 'light'];

export const FILM_STUDIO_MCP_RESOURCES: readonly McpResourceDefinition[] = [
  {
    uri: 'filmstudio://state',
    name: 'Film Studio Current State',
    description: 'Complete serializable snapshot of the current photo, adjustments, film profile, geometry, history, and UI view state.',
    mimeType: 'application/json',
  },
  {
    uri: 'filmstudio://films',
    name: 'Film Profiles & Presets Catalog',
    description: 'Catalog of all 9 core film profiles, RETRO 90 (FS-010), and Margarine preset collection summary.',
    mimeType: 'application/json',
  },
  {
    uri: 'filmstudio://recipe',
    name: 'Current Non-Destructive Recipe',
    description: 'Current Film Studio non-destructive recipe exported as schema-validated JSON.',
    mimeType: 'application/json',
  },
];

export const FILM_STUDIO_MCP_TOOLS: readonly McpToolDefinition[] = [
  {
    name: 'studio_get_state',
    description: 'Returns the current Film Studio state including photo info, active film/preset, adjustments, proDevelop, geometry, curves, colorMixer, sharpening, camera, lensBlur, maskLayers summary, history index/length, and UI viewMode/theme.',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: 'studio_list_films',
    description: 'Lists all 9 core Film Studio film profiles, RETRO 90 (FS-010), and the Margarine preset collection count.',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: 'studio_set_film',
    description: 'Sets the active film simulation profile by filmId (e.g. FS-001 through FS-010 or identity).',
    inputSchema: {
      type: 'object',
      properties: {
        filmId: {
          type: 'string',
          description: 'Film profile ID (FS-001..FS-010 or identity).',
          enum: Object.keys(FILM_PROFILES),
        },
      },
      required: ['filmId'],
      additionalProperties: false,
    },
  },
  {
    name: 'studio_set_adjustments',
    description: 'Updates one or more global adjustment sliders with strict range validation.',
    inputSchema: {
      type: 'object',
      properties: {
        exposure: { type: 'number', minimum: -3, maximum: 3, description: 'Exposure compensation in EV (-3 to +3).' },
        contrast: { type: 'number', minimum: -100, maximum: 100, description: 'Contrast (-100 to 100).' },
        highlights: { type: 'number', minimum: -100, maximum: 100, description: 'Highlights (-100 to 100).' },
        shadows: { type: 'number', minimum: -100, maximum: 100, description: 'Shadows (-100 to 100).' },
        whites: { type: 'number', minimum: -100, maximum: 100, description: 'Whites (-100 to 100).' },
        blacks: { type: 'number', minimum: -100, maximum: 100, description: 'Blacks (-100 to 100).' },
        temperature: { type: 'number', minimum: -100, maximum: 100, description: 'Color temperature (-100 to 100).' },
        tint: { type: 'number', minimum: -100, maximum: 100, description: 'Color tint (-100 to 100).' },
        saturation: { type: 'number', minimum: -100, maximum: 100, description: 'Global saturation (-100 to 100).' },
        filmStrength: { type: 'number', minimum: 0, maximum: 100, description: 'Film LUT strength (0 to 100).' },
        grain: { type: 'number', minimum: 0, maximum: 100, description: 'Film grain amount (0 to 100).' },
        vignette: { type: 'number', minimum: 0, maximum: 100, description: 'Vignette amount (0 to 100).' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'studio_set_pro_develop',
    description: 'Updates Pro Develop settings: Presence (vibrance, texture, clarity, dehaze), 3-Way Color Grading, Denoise, or Post-Crop Vignette.',
    inputSchema: {
      type: 'object',
      properties: {
        reset: { type: 'boolean', description: 'When true, resets all Pro Develop settings to neutral defaults.' },
        presence: {
          type: 'object',
          properties: {
            vibrance: { type: 'number', minimum: -100, maximum: 100 },
            texture: { type: 'number', minimum: -100, maximum: 100 },
            clarity: { type: 'number', minimum: -100, maximum: 100 },
            dehaze: { type: 'number', minimum: -100, maximum: 100 },
          },
          additionalProperties: false,
        },
        colorGrading: {
          type: 'object',
          properties: {
            shadows: {
              type: 'object',
              properties: {
                hue: { type: 'number', minimum: 0, maximum: 360 },
                saturation: { type: 'number', minimum: 0, maximum: 100 },
                luminance: { type: 'number', minimum: -100, maximum: 100 },
              },
              additionalProperties: false,
            },
            midtones: {
              type: 'object',
              properties: {
                hue: { type: 'number', minimum: 0, maximum: 360 },
                saturation: { type: 'number', minimum: 0, maximum: 100 },
                luminance: { type: 'number', minimum: -100, maximum: 100 },
              },
              additionalProperties: false,
            },
            highlights: {
              type: 'object',
              properties: {
                hue: { type: 'number', minimum: 0, maximum: 360 },
                saturation: { type: 'number', minimum: 0, maximum: 100 },
                luminance: { type: 'number', minimum: -100, maximum: 100 },
              },
              additionalProperties: false,
            },
            blending: { type: 'number', minimum: 0, maximum: 100 },
            balance: { type: 'number', minimum: -100, maximum: 100 },
          },
          additionalProperties: false,
        },
        denoise: {
          type: 'object',
          properties: {
            luminance: { type: 'number', minimum: 0, maximum: 100 },
            color: { type: 'number', minimum: 0, maximum: 100 },
            defringe: { type: 'number', minimum: 0, maximum: 100 },
          },
          additionalProperties: false,
        },
        postCropVignette: {
          type: 'object',
          properties: {
            amount: { type: 'number', minimum: -100, maximum: 100 },
            midpoint: { type: 'number', minimum: 0, maximum: 100 },
            roundness: { type: 'number', minimum: -100, maximum: 100 },
            feather: { type: 'number', minimum: 0, maximum: 100 },
          },
          additionalProperties: false,
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'studio_set_geometry',
    description: 'Sets crop, quarter-turn rotation (0/90/180/270), fine straighten (-45..45), flipHorizontal, flipVertical, or resets geometry to identity.',
    inputSchema: {
      type: 'object',
      properties: {
        reset: { type: 'boolean', description: 'When true, resets geometry to identity.' },
        rotation: { type: 'number', enum: [0, 90, 180, 270], description: 'Quarter-turn rotation in degrees.' },
        straighten: { type: 'number', minimum: -45, maximum: 45, description: 'Fine straighten angle in degrees (-45..45).' },
        flipHorizontal: { type: 'boolean', description: 'Mirror horizontally.' },
        flipVertical: { type: 'boolean', description: 'Mirror vertically.' },
        crop: {
          type: ['object', 'null'],
          description: 'Normalized crop rect { x, y, width, height } in [0..1], or null to clear crop.',
          properties: {
            x: { type: 'number', minimum: 0, maximum: 1 },
            y: { type: 'number', minimum: 0, maximum: 1 },
            width: { type: 'number', minimum: 0.01, maximum: 1 },
            height: { type: 'number', minimum: 0.01, maximum: 1 },
          },
          required: ['x', 'y', 'width', 'height'],
          additionalProperties: false,
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'studio_set_view',
    description: 'Updates UI view mode, compare mode, split position, theme, clipping overlays, or white-balance eyedropper state.',
    inputSchema: {
      type: 'object',
      properties: {
        viewMode: { type: 'string', enum: ['develop', 'grid', 'compare'] },
        compareMode: { type: 'string', enum: ['none', 'original', 'split'] },
        splitPos: { type: 'number', minimum: 0, maximum: 1 },
        theme: { type: 'string', enum: ['dark', 'light'] },
        clippingShadows: { type: 'boolean' },
        clippingHighlights: { type: 'boolean' },
        wbDropperActive: { type: 'boolean' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'studio_history',
    description: 'Controls edit history: undo, redo, jump to a specific history index, or reset_all adjustments & geometry.',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['undo', 'redo', 'jump', 'reset_all'] },
        index: { type: 'integer', minimum: 0, description: 'Target history index (required when action is "jump").' },
      },
      required: ['action'],
      additionalProperties: false,
    },
  },
  {
    name: 'studio_snapshot',
    description: 'Manages named edit snapshots (list, create, apply, delete) for the active or specified photo.',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'create', 'apply', 'delete'] },
        photoKey: { type: 'string', description: 'Optional photo key; defaults to active photo key or "default".' },
        name: { type: 'string', description: 'Optional snapshot name (used with action="create").' },
        snapshotId: { type: 'string', description: 'Target snapshot ID (required for action="apply" or "delete").' },
      },
      required: ['action'],
      additionalProperties: false,
    },
  },
  {
    name: 'studio_export_recipe',
    description: 'Exports the current non-destructive Film Studio edit state as a schema-validated recipe JSON string.',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Optional recipe name.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'studio_import_recipe',
    description: 'Validates and imports a Film Studio recipe JSON string, applying it to the current editor state by default.',
    inputSchema: {
      type: 'object',
      properties: {
        json: { type: 'string', description: 'Recipe JSON string to validate and import.' },
        apply: { type: 'boolean', description: 'Whether to apply the recipe immediately (default true).' },
      },
      required: ['json'],
      additionalProperties: false,
    },
  },
  {
    name: 'studio_list_resources',
    description: 'Lists available MCP resource URIs exposed by Film Studio (filmstudio://state, filmstudio://films, filmstudio://recipe).',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
];

function okResult(data: unknown): McpToolCallResult {
  return {
    content: [{ type: 'text', text: JSON.stringify(data) }],
    structuredContent: data,
  };
}

function errorResult(message: string): McpToolCallResult {
  return {
    content: [{ type: 'text', text: message }],
    isError: true,
  };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function buildStudioStateSummary(): Record<string, unknown> {
  const editor = useEditorStore.getState();
  const ui = useUIStore.getState();
  const workspace = useWorkspaceStore.getState();
  const maskLayers = normalizeMaskLayerState(editor.maskLayers);

  return {
    photo: editor.image
      ? {
          fileName: editor.image.name,
          width: editor.image.originalWidth,
          height: editor.image.originalHeight,
          previewWidth: editor.image.previewWidth,
          previewHeight: editor.image.previewHeight,
          workspaceKey: editor.image.workspaceKey ?? null,
          hasRawSource: editor.rawSource !== null,
        }
      : null,
    activeFilmId: editor.activeFilmId,
    activePresetId: editor.activePresetId,
    adjustments: { ...editor.adjustments },
    proDevelop: getProDevelopState(),
    geometry: normalizeGeometry(editor.geometry),
    curves: normalizeCurves(editor.curves),
    colorMixer: normalizeColorMixer(editor.colorMixer),
    sharpening: normalizeSharpening(editor.sharpening),
    camera: normalizeCamera(editor.camera),
    lensBlur: normalizeLensBlur(editor.lensBlur),
    maskLayers: {
      enabled: maskLayers.enabled,
      layerCount: maskLayers.layers.length,
      layers: maskLayers.layers.map((layer) => ({
        id: layer.id,
        name: layer.name,
        enabled: layer.enabled,
        sourceCount: layer.sources.length,
      })),
    },
    history: {
      index: editor.historyIndex,
      length: editor.history.length,
      canUndo: editor.canUndo,
      canRedo: editor.canRedo,
    },
    ui: {
      currentView: editor.currentView,
      viewMode: ui.viewMode,
      compareMode: editor.compareMode,
      splitPos: editor.splitPos,
      theme: ui.theme,
      clippingShadows: ui.clippingShadows,
      clippingHighlights: ui.clippingHighlights,
      wbDropperActive: ui.wbDropperActive,
      zoom: editor.zoom,
      pan: { ...editor.pan },
    },
    workspace: {
      name: workspace.name,
      entryCount: workspace.entries.length,
      activeId: workspace.activeId,
    },
  };
}

export function buildFilmsCatalog(): Record<string, unknown> {
  const toSummary = (profile: (typeof FILM_PROFILES)[FilmId]) => ({
    id: profile.id,
    code: profile.code,
    name: profile.name,
    style: profile.style,
    description: profile.description,
    version: profile.version,
  });

  const retro90 = FILM_PROFILES['FS-010'];

  return {
    films: FILM_LIST.map(toSummary),
    retro90: toSummary(retro90),
    margarinePresetCount: MARGARINE_PRESETS.length,
    totalFilmProfiles: FILM_LIST.length + 1,
  };
}

export function buildCurrentRecipeObject(name?: string): CustomRecipe {
  const state = useEditorStore.getState();
  const writeV12 = shouldWriteRecipeV12(state);
  const writeV11 = writeV12 || shouldWriteRecipeV11(state);
  const writeV10 = shouldWriteRecipeV10(state);
  const writeV9 = writeV10 || shouldWriteRecipeV9(state);
  const optical = state.optical ? normalizeOpticalTransform(state.optical) : null;
  const localAdjustments = normalizeLocalAdjustments(state.localAdjustments);
  const lensBlur = normalizeLensBlur(state.lensBlur);
  const develop = state.develop ? normalizeDevelop(state.develop) : null;
  const now = Date.now();

  return {
    id: `rcp-${now}-mcp`,
    name: name?.trim() || 'Film Studio Recipe',
    baseFilmId: state.activeFilmId,
    ...(state.activePresetId
      ? {
          presetId: state.activePresetId,
          presetVersion: getMargarinePreset(state.activePresetId)?.version,
        }
      : {}),
    profileVersion: FILM_PROFILES[state.activeFilmId]?.version || '1.0.0',
    adjustments: { ...state.adjustments },
    createdAt: now,
    updatedAt: now,
    schemaVersion: writeV12
      ? RECIPE_SCHEMA_V12
      : writeV11
        ? RECIPE_SCHEMA_V11
        : writeV10
          ? RECIPE_SCHEMA_V10
          : writeV9
            ? RECIPE_SCHEMA_V9
            : RECIPE_SCHEMA_V8,
    geometry: normalizeGeometry(state.geometry),
    ...(writeV9 && optical ? { optical } : {}),
    ...(writeV9 && localAdjustments.groups.length > 0 ? { localAdjustments } : {}),
    ...(writeV10 && !isNeutralLensBlur(lensBlur) ? { lensBlur } : {}),
    ...(writeV10 && develop && !isNeutralDevelop(develop) ? { develop } : {}),
    ...(writeV11 ? { guidedUpright: normalizeGuidedUpright(state.guidedUpright) } : {}),
    ...(writeV12 ? { maskLayers: normalizeMaskLayerState(state.maskLayers) } : {}),
    sharpening: normalizeSharpening(state.sharpening),
    colorMixer: normalizeColorMixer(state.colorMixer),
    curves: normalizeCurves(state.curves),
    camera: normalizeCamera(state.camera),
  };
}

export function readMcpResource(uri: string): McpResourceContent | null {
  if (uri === 'filmstudio://state') {
    return {
      uri,
      mimeType: 'application/json',
      text: JSON.stringify(buildStudioStateSummary(), null, 2),
    };
  }
  if (uri === 'filmstudio://films') {
    return {
      uri,
      mimeType: 'application/json',
      text: JSON.stringify(buildFilmsCatalog(), null, 2),
    };
  }
  if (uri === 'filmstudio://recipe') {
    return {
      uri,
      mimeType: 'application/json',
      text: JSON.stringify(buildCurrentRecipeObject(), null, 2),
    };
  }
  return null;
}

function resolvePhotoKey(explicitKey: unknown): string {
  if (typeof explicitKey === 'string' && explicitKey.trim().length > 0) {
    return explicitKey.trim();
  }
  const editor = useEditorStore.getState();
  return editor.image?.workspaceKey ?? editor.image?.sourceUrl ?? 'default';
}

function handleSetFilm(args: Record<string, unknown>): McpToolCallResult {
  const { filmId } = args;
  if (typeof filmId !== 'string' || !Object.hasOwn(FILM_PROFILES, filmId)) {
    return errorResult(
      `Invalid filmId "${String(filmId)}". Expected one of: ${Object.keys(FILM_PROFILES).join(', ')}.`,
    );
  }
  const typedId = filmId as FilmId;
  useEditorStore.getState().setFilm(typedId);
  const profile = FILM_PROFILES[typedId];
  return okResult({
    activeFilmId: useEditorStore.getState().activeFilmId,
    film: {
      id: profile.id,
      code: profile.code,
      name: profile.name,
      style: profile.style,
    },
  });
}

function handleSetAdjustments(args: Record<string, unknown>): McpToolCallResult {
  const keys = Object.keys(args);
  if (keys.length === 0) {
    return errorResult(
      `At least one adjustment parameter is required. Allowed keys: ${ALLOWED_ADJUSTMENT_KEYS.join(', ')}.`,
    );
  }

  const validatedEntries: Array<[AllowedAdjustmentKey, number]> = [];
  for (const key of keys) {
    if (!ALLOWED_ADJUSTMENT_KEY_SET.has(key)) {
      return errorResult(
        `Unknown adjustment key "${key}". Allowed keys: ${ALLOWED_ADJUSTMENT_KEYS.join(', ')}.`,
      );
    }
    const rawVal = args[key];
    const def = ADJUSTMENT_DEF_MAP.get(key as keyof AdjustmentSettings);
    if (typeof rawVal !== 'number' || !Number.isFinite(rawVal)) {
      return errorResult(`Invalid value for "${key}": expected a finite number.`);
    }
    if (def && (rawVal < def.min || rawVal > def.max)) {
      return errorResult(
        `Value for "${key}" (${rawVal}) is out of range [${def.min}, ${def.max}].`,
      );
    }
    validatedEntries.push([key as AllowedAdjustmentKey, rawVal]);
  }

  const editor = useEditorStore.getState();
  for (const [key, val] of validatedEntries) {
    editor.setAdjustment(key, val);
  }

  return okResult({
    updated: Object.fromEntries(validatedEntries),
    adjustments: { ...useEditorStore.getState().adjustments },
  });
}

function handleSetProDevelop(args: Record<string, unknown>): McpToolCallResult {
  const allowedTopKeys = new Set(['reset', 'presence', 'colorGrading', 'denoise', 'postCropVignette']);
  const keys = Object.keys(args);
  if (keys.length === 0) {
    return errorResult('Provide at least one Pro Develop section (presence, colorGrading, denoise, postCropVignette) or reset: true.');
  }
  for (const key of keys) {
    if (!allowedTopKeys.has(key)) {
      return errorResult(`Unknown proDevelop parameter "${key}".`);
    }
  }

  if (args.reset !== undefined) {
    if (typeof args.reset !== 'boolean') {
      return errorResult('Invalid "reset" parameter: expected boolean.');
    }
    if (args.reset) {
      const resetState = resetProDevelopState();
      return okResult({ proDevelop: resetState });
    }
  }

  const patch: PartialProDevelopInput = {};
  if (args.presence !== undefined) patch.presence = args.presence as PartialProDevelopInput extends null ? never : NonNullable<PartialProDevelopInput>['presence'];
  if (args.colorGrading !== undefined) patch.colorGrading = args.colorGrading as NonNullable<PartialProDevelopInput>['colorGrading'];
  if (args.denoise !== undefined) patch.denoise = args.denoise as NonNullable<PartialProDevelopInput>['denoise'];
  if (args.postCropVignette !== undefined) patch.postCropVignette = args.postCropVignette as NonNullable<PartialProDevelopInput>['postCropVignette'];

  try {
    validateProDevelop(patch);
  } catch (err) {
    return errorResult(err instanceof Error ? err.message : 'Invalid proDevelop parameters.');
  }

  const current = getProDevelopState();
  const merged: ProDevelopSettings = normalizeProDevelop({
    presence: {
      ...current.presence,
      ...(patch.presence ?? {}),
    },
    colorGrading: {
      shadows: {
        ...current.colorGrading.shadows,
        ...(patch.colorGrading?.shadows ?? {}),
      },
      midtones: {
        ...current.colorGrading.midtones,
        ...(patch.colorGrading?.midtones ?? {}),
      },
      highlights: {
        ...current.colorGrading.highlights,
        ...(patch.colorGrading?.highlights ?? {}),
      },
      blending: patch.colorGrading?.blending ?? current.colorGrading.blending,
      balance: patch.colorGrading?.balance ?? current.colorGrading.balance,
    },
    denoise: {
      ...current.denoise,
      ...(patch.denoise ?? {}),
    },
    postCropVignette: {
      ...current.postCropVignette,
      ...(patch.postCropVignette ?? {}),
    },
  });

  const saved = setProDevelopState(merged);
  return okResult({ proDevelop: saved });
}

function handleSetGeometry(args: Record<string, unknown>): McpToolCallResult {
  const allowedKeys = new Set(['reset', 'rotation', 'straighten', 'flipHorizontal', 'flipVertical', 'crop']);
  const keys = Object.keys(args);
  if (keys.length === 0) {
    return errorResult('Provide at least one geometry parameter (crop, rotation, straighten, flipHorizontal, flipVertical) or reset: true.');
  }
  for (const key of keys) {
    if (!allowedKeys.has(key)) {
      return errorResult(`Unknown geometry parameter "${key}".`);
    }
  }

  if (args.reset !== undefined) {
    if (typeof args.reset !== 'boolean') {
      return errorResult('Invalid "reset" parameter: expected boolean.');
    }
    if (args.reset) {
      useEditorStore.getState().resetGeometry();
      return okResult({ geometry: normalizeGeometry(useEditorStore.getState().geometry) });
    }
  }

  const patch: Partial<GeometryTransform> = {};
  if ('rotation' in args) patch.rotation = args.rotation as GeometryTransform['rotation'];
  if ('straighten' in args) patch.straighten = args.straighten as number;
  if ('flipHorizontal' in args) patch.flipHorizontal = args.flipHorizontal as boolean;
  if ('flipVertical' in args) patch.flipVertical = args.flipVertical as boolean;
  if ('crop' in args) patch.crop = args.crop as CropRect | null;

  try {
    validateGeometry(patch);
  } catch (err) {
    return errorResult(err instanceof Error ? err.message : 'Invalid geometry parameters.');
  }

  const current = normalizeGeometry(useEditorStore.getState().geometry);
  const next: GeometryTransform = {
    rotation: patch.rotation !== undefined ? patch.rotation : current.rotation,
    straighten: patch.straighten !== undefined ? patch.straighten : current.straighten,
    flipHorizontal: patch.flipHorizontal !== undefined ? patch.flipHorizontal : current.flipHorizontal,
    flipVertical: patch.flipVertical !== undefined ? patch.flipVertical : current.flipVertical,
    crop: 'crop' in patch ? (patch.crop ?? null) : current.crop,
  };

  useEditorStore.getState().setGeometry(next, true);
  return okResult({ geometry: normalizeGeometry(useEditorStore.getState().geometry) });
}

function handleSetView(args: Record<string, unknown>): McpToolCallResult {
  const allowedKeys = new Set([
    'viewMode',
    'compareMode',
    'splitPos',
    'theme',
    'clippingShadows',
    'clippingHighlights',
    'wbDropperActive',
  ]);
  const keys = Object.keys(args);
  if (keys.length === 0) {
    return errorResult('Provide at least one view parameter (viewMode, compareMode, splitPos, theme, clippingShadows, clippingHighlights, wbDropperActive).');
  }
  for (const key of keys) {
    if (!allowedKeys.has(key)) {
      return errorResult(`Unknown view parameter "${key}".`);
    }
  }

  if (args.viewMode !== undefined) {
    if (typeof args.viewMode !== 'string' || !VIEW_MODES.includes(args.viewMode as StudioViewMode)) {
      return errorResult(`Invalid viewMode "${String(args.viewMode)}". Expected one of: ${VIEW_MODES.join(', ')}.`);
    }
  }
  if (args.compareMode !== undefined) {
    if (
      typeof args.compareMode !== 'string' ||
      !(COMPARE_MODES as readonly string[]).includes(args.compareMode)
    ) {
      return errorResult(`Invalid compareMode "${String(args.compareMode)}". Expected one of: ${COMPARE_MODES.join(', ')}.`);
    }
  }
  if (args.splitPos !== undefined) {
    if (typeof args.splitPos !== 'number' || !Number.isFinite(args.splitPos) || args.splitPos < 0 || args.splitPos > 1) {
      return errorResult('Invalid splitPos: expected a finite number between 0 and 1.');
    }
  }
  if (args.theme !== undefined) {
    if (typeof args.theme !== 'string' || !THEMES.includes(args.theme as Theme)) {
      return errorResult(`Invalid theme "${String(args.theme)}". Expected "dark" or "light".`);
    }
  }
  if (args.clippingShadows !== undefined && typeof args.clippingShadows !== 'boolean') {
    return errorResult('Invalid clippingShadows: expected boolean.');
  }
  if (args.clippingHighlights !== undefined && typeof args.clippingHighlights !== 'boolean') {
    return errorResult('Invalid clippingHighlights: expected boolean.');
  }
  if (args.wbDropperActive !== undefined && typeof args.wbDropperActive !== 'boolean') {
    return errorResult('Invalid wbDropperActive: expected boolean.');
  }

  const ui = useUIStore.getState();
  const editor = useEditorStore.getState();

  if (args.viewMode !== undefined) ui.setViewMode(args.viewMode as StudioViewMode);
  if (args.compareMode !== undefined) editor.setCompareMode(args.compareMode as 'none' | 'original' | 'split');
  if (args.splitPos !== undefined) editor.setSplitPos(args.splitPos as number);
  if (args.theme !== undefined) {
    const theme = args.theme as Theme;
    if (typeof document !== 'undefined') {
      ui.setTheme(theme);
    } else {
      useUIStore.setState({ theme });
    }
  }
  if (args.clippingShadows !== undefined) {
    useUIStore.setState({ clippingShadows: args.clippingShadows as boolean });
  }
  if (args.clippingHighlights !== undefined) {
    useUIStore.setState({ clippingHighlights: args.clippingHighlights as boolean });
  }
  if (args.wbDropperActive !== undefined) {
    ui.setWbDropperActive(args.wbDropperActive as boolean);
  }

  const nextUi = useUIStore.getState();
  const nextEditor = useEditorStore.getState();
  return okResult({
    viewMode: nextUi.viewMode,
    compareMode: nextEditor.compareMode,
    splitPos: nextEditor.splitPos,
    theme: nextUi.theme,
    clippingShadows: nextUi.clippingShadows,
    clippingHighlights: nextUi.clippingHighlights,
    wbDropperActive: nextUi.wbDropperActive,
  });
}

function handleHistory(args: Record<string, unknown>): McpToolCallResult {
  const action = args.action;
  if (action !== 'undo' && action !== 'redo' && action !== 'jump' && action !== 'reset_all') {
    return errorResult(`Invalid history action "${String(action)}". Expected: undo, redo, jump, or reset_all.`);
  }

  const editor = useEditorStore.getState();

  if (action === 'undo') {
    editor.undo();
  } else if (action === 'redo') {
    editor.redo();
  } else if (action === 'jump') {
    const index = args.index;
    if (typeof index !== 'number' || !Number.isInteger(index)) {
      return errorResult('History action "jump" requires an integer "index" parameter.');
    }
    if (index < 0 || index >= editor.history.length) {
      return errorResult(
        `History index ${index} is out of bounds [0, ${Math.max(0, editor.history.length - 1)}].`,
      );
    }
    jumpToHistoryIndex(index);
  } else {
    editor.resetAdjustments();
    editor.resetGeometry();
    editor.resetOptical();
    editor.resetLocalAdjustments();
    editor.resetMaskLayers();
    editor.resetGuidedUpright();
    resetProDevelopState();
  }

  const after = useEditorStore.getState();
  return okResult({
    action,
    historyIndex: after.historyIndex,
    historyLength: after.history.length,
    canUndo: after.canUndo,
    canRedo: after.canRedo,
  });
}

function handleSnapshot(args: Record<string, unknown>): McpToolCallResult {
  const action = args.action;
  if (action !== 'list' && action !== 'create' && action !== 'apply' && action !== 'delete') {
    return errorResult(`Invalid snapshot action "${String(action)}". Expected: list, create, apply, or delete.`);
  }

  const photoKey = resolvePhotoKey(args.photoKey);
  const store = useSnapshotStore.getState();

  if (action === 'list') {
    const snapshots = (store.byPhoto[photoKey] ?? []).map((snap) => ({
      id: snap.id,
      name: snap.name,
      createdAt: snap.createdAt,
      photoKey: snap.photoKey,
    }));
    return okResult({ photoKey, snapshots });
  }

  if (action === 'create') {
    if (args.name !== undefined && typeof args.name !== 'string') {
      return errorResult('Invalid snapshot "name": expected string.');
    }
    const created = store.createSnapshot(photoKey, args.name as string | undefined);
    return okResult({
      photoKey,
      snapshot: {
        id: created.id,
        name: created.name,
        createdAt: created.createdAt,
        photoKey: created.photoKey,
      },
    });
  }

  const snapshotId = args.snapshotId;
  if (typeof snapshotId !== 'string' || snapshotId.trim().length === 0) {
    return errorResult(`Snapshot action "${action}" requires a non-empty "snapshotId".`);
  }

  const list = store.byPhoto[photoKey] ?? [];
  const target = list.find((s) => s.id === snapshotId);
  if (!target) {
    return errorResult(`Snapshot "${snapshotId}" not found for photoKey "${photoKey}".`);
  }

  if (action === 'apply') {
    store.applySnapshot(photoKey, snapshotId);
    return okResult({
      applied: true,
      photoKey,
      snapshotId,
      name: target.name,
    });
  }

  store.deleteSnapshot(photoKey, snapshotId);
  return okResult({
    deleted: true,
    photoKey,
    snapshotId,
    remainingCount: (useSnapshotStore.getState().byPhoto[photoKey] ?? []).length,
  });
}

function handleExportRecipe(args: Record<string, unknown>): McpToolCallResult {
  if (args.name !== undefined && typeof args.name !== 'string') {
    return errorResult('Invalid recipe "name": expected string.');
  }
  const recipe = buildCurrentRecipeObject(args.name as string | undefined);
  const json = JSON.stringify(recipe, null, 2);
  return okResult({
    name: recipe.name,
    schemaVersion: recipe.schemaVersion,
    baseFilmId: recipe.baseFilmId,
    json,
  });
}

function handleImportRecipe(args: Record<string, unknown>): McpToolCallResult {
  if (typeof args.json !== 'string' || args.json.trim().length === 0) {
    return errorResult('Invalid "json" parameter: expected a non-empty recipe JSON string.');
  }
  if (args.apply !== undefined && typeof args.apply !== 'boolean') {
    return errorResult('Invalid "apply" parameter: expected boolean.');
  }

  let validated: CustomRecipe;
  try {
    validated = validateRecipeJSON(args.json);
  } catch (err) {
    return errorResult(
      `Recipe validation failed: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  const shouldApply = args.apply !== false;
  if (shouldApply) {
    useEditorStore.getState().applyRecipe(validated);
  }

  return okResult({
    imported: true,
    applied: shouldApply,
    recipe: {
      id: validated.id,
      name: validated.name,
      baseFilmId: validated.baseFilmId,
      schemaVersion: validated.schemaVersion,
    },
  });
}

export async function executeMcpTool(
  name: string,
  args: Record<string, unknown> = {},
): Promise<McpToolCallResult> {
  if (!isPlainObject(args)) {
    return errorResult('Tool arguments must be a JSON object.');
  }

  switch (name) {
    case 'studio_get_state':
      return okResult(buildStudioStateSummary());
    case 'studio_list_films':
      return okResult(buildFilmsCatalog());
    case 'studio_set_film':
      return handleSetFilm(args);
    case 'studio_set_adjustments':
      return handleSetAdjustments(args);
    case 'studio_set_pro_develop':
      return handleSetProDevelop(args);
    case 'studio_set_geometry':
      return handleSetGeometry(args);
    case 'studio_set_view':
      return handleSetView(args);
    case 'studio_history':
      return handleHistory(args);
    case 'studio_snapshot':
      return handleSnapshot(args);
    case 'studio_export_recipe':
      return handleExportRecipe(args);
    case 'studio_import_recipe':
      return handleImportRecipe(args);
    case 'studio_list_resources':
      return okResult({ resources: FILM_STUDIO_MCP_RESOURCES });
    default:
      return errorResult(`Unknown MCP tool: "${name}".`);
  }
}
