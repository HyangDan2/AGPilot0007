/**
 * WO-HF-04 · WO-02 — Unified Mask Engine contract (Phase 1).
 * WO-HF-04.2 — Object Selection source added (rect + GrabCut + +/- hints).
 *
 * One contract describes every local mask the product can create. A *layer* is
 * what the user sees in the Mask Layer Manager and owns its own adjustment
 * parameters; its coverage is folded from one or more *sources* (Select Subject,
 * Select Background, Object Selection, Color Range, Luminance Range, Brush),
 * each with an Add/Subtract/Intersect mode. That is the whole vocabulary the
 * work order asks for: Add, Subtract, Intersect, Invert, Feather, Duplicate,
 * Rename, Delete.
 *
 * Coordinates
 * -----------
 * Everything a source stores lives in **source NIS** — normalized image
 * coordinates of the photo as captured. The rasterizer reads them through the
 * same output→source projection the pixel pipeline uses (frameProjection), so a
 * mask keeps covering the same content when Guided Upright, crop, zoom or pan
 * moves the frame. Mask grids are stored independently of the render size
 * (WO-07), and preview/export read the same grid, which is what makes WO-08
 * parity possible.
 *
 * Persistence
 * -----------
 * The alpha buffer is *derived*: it is rasterized from these fields on demand
 * and never serialized (recipe schema 12 stores this type up to the sources).
 * The runtime layer contract adds `resolution` and `alpha` in
 * `engine/local/maskLayerRaster.ts` (`CompiledMaskLayer`).
 */
import { ADJUSTMENT_DEFINITIONS } from '../../types/adjustments';
import type { AdjustmentSettings } from '../../types/film';

export const MASK_LAYER_STATE_VERSION = 1 as const;

/** Layers per photo. The renderer binds one mask texture per layer from unit 5. */
export const MAX_MASK_LAYERS = 8;
/** Sources folded into one layer (a colour range plus a brush fix-up, …). */
export const MAX_SOURCES_PER_LAYER = 8;
export const MAX_LAYER_STROKES = 64;
export const MAX_LAYER_STROKE_POINTS = 512;
export const MAX_COLOR_SAMPLES = 8;
/** + or − refinement strokes one Object source may carry, per hint class. */
export const MAX_OBJECT_HINT_STROKES = 24;
/** GrabCut refinement passes an Object source may ask for. */
export const MAX_OBJECT_ITERATIONS = 5;
/** GMM components per class in the GrabCut model. */
export const OBJECT_GMM_COMPONENTS = 5;

export const MASK_LAYER_LIMITS = {
  layers: MAX_MASK_LAYERS,
  sources: MAX_SOURCES_PER_LAYER,
  strokes: MAX_LAYER_STROKES,
  points: MAX_LAYER_STROKE_POINTS,
  samples: MAX_COLOR_SAMPLES,
  objectHints: MAX_OBJECT_HINT_STROKES,
} as const;

/**
 * The six Phase-1/HF-04.2 generators. Semantic segmentation (HF-04.3) stays out.
 *
 * `object` is the rectangle-driven GrabCut selection: the user drags a box and
 * the engine splits foreground from background inside it, then the user paints
 * +/− hints on the boundary. It is a source like any other, so it folds into a
 * layer with the same Add/Subtract/Intersect modes and the same and revision
 * rules.
 */
export type MaskSourceType = 'subject' | 'background' | 'object' | 'color' | 'luminance' | 'brush';
export type MaskSourceMode = 'add' | 'subtract' | 'intersect';
export type MaskColorSpace = 'hsv' | 'lab';

export interface MaskLayerColorSample {
  /** Original sRGB, 0..1. The same value used for eyedropper sampling. */
  r: number;
  g: number;
  b: number;
}

export interface MaskPoint {
  x: number;
  y: number;
}

/** A brush stroke in source NIS; `size` is a fraction of the source short side. */
export interface MaskBrushStroke {
  points: MaskPoint[];
  size: number;
  feather: number;
  flow: number;
}

/** Bounding box in source NIS; `width`/`height` are positive by construction. */
export interface MaskObjectRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

interface MaskSourceBase {
  mode: MaskSourceMode;
}

export interface MaskSubjectSource extends MaskSourceBase {
  type: 'subject';
}

export interface MaskBackgroundSource extends MaskSourceBase {
  type: 'background';
}

export interface MaskColorSource extends MaskSourceBase {
  type: 'color';
  samples: MaskLayerColorSample[];
  space: MaskColorSpace;
  /** 0..1 — how far from a sample still counts as the selection. */
  tolerance: number;
  /** 0..1 — fraction of the tolerance spent on the soft transition. */
  softness: number;
}

export interface MaskLuminanceSource extends MaskSourceBase {
  type: 'luminance';
  min: number;
  max: number;
  /** 0..1 — edge softness of both bounds. */
  softness: number;
}

export interface MaskBrushSource extends MaskSourceBase {
  type: 'brush';
  strokes: MaskBrushStroke[];
}

/**
 * Object Selection — rectangle + GrabCut, refined with ± strokes.
 *
 * Everything here is stored in source NIS, so the selection follows Guided
 * Upright, crop, zoom and pan exactly like a brush stroke does. The rasterizer
 * re-solves the cut from the original photo pixels on every alpha revision; no
 * solved alpha is ever serialized, which keeps recipes small and lets a recipe
 * be replayed at any grid size.
 */
export interface MaskObjectSource extends MaskSourceBase {
  type: 'object';
  /** Only GrabCut today; named so a future engine cannot be misread as one. */
  algorithm: 'grabcut';
  /** The box the user dragged. A zero-area rect means "not drawn yet". */
  rect: MaskObjectRect;
  /** GMM components per class (1..8). */
  components: number;
  /** GrabCut refinement passes (1..MAX_OBJECT_ITERATIONS). */
  iterations: number;
  /** 0..1 — how strongly the cut follows colour edges (γ of the smoothness term). */
  edgeSensitivity: number;
  /** Sure-foreground hints: keep this inside the object. */
  foregroundStrokes: MaskBrushStroke[];
  /** Sure-background hints: take this out of the object. */
  backgroundStrokes: MaskBrushStroke[];
}

export type MaskLayerSource =
  | MaskSubjectSource
  | MaskBackgroundSource
  | MaskObjectSource
  | MaskColorSource
  | MaskLuminanceSource
  | MaskBrushSource;

/** WO-04 — the local adjustment set, with the global meanings and directions. */
export const MASK_LAYER_ADJUSTMENT_KEYS = [
  'exposure',
  'contrast',
  'highlights',
  'shadows',
  'temperature',
  'tint',
  'saturation',
] as const satisfies readonly (keyof AdjustmentSettings)[];

export type MaskLayerAdjustmentKey = (typeof MASK_LAYER_ADJUSTMENT_KEYS)[number];
export type MaskLayerAdjustment = Partial<Pick<AdjustmentSettings, MaskLayerAdjustmentKey>>;

/**
 * One mask layer.
 *
 * WO-HF-04.1 · FIX-02 splits the cache identity into three revisions so an
 * expensive stage is never re-run for a change that cannot affect it:
 *
 *  - `revision` — **alpha revision**: selection geometry. Bumped by sources,
 *    invert and feather. This is what the alpha compiler key uses.
 *  - projection — geometry/crop identity. Global, not per layer; the runtime
 *    derives a `projectionRevision` from `frameProjection().key`.
 *  - `adjustmentRevision` — colour/brightness parameters. Bumped by the local
 *    sliders (and opacity, which is a render parameter). The renderer plan key
 *    uses it, the alpha compiler never does.
 *
 * A slider move therefore rebuilds uniforms only: no alpha compile, no mask
 * canvas, no texture upload (FIX-03).
 */
export interface MaskLayer {
  id: string;
  name: string;
  /** Identity of the photo the sources were picked on (`workspaceKey`/`sourceUrl`). */
  sourceImageId: string;
  sources: MaskLayerSource[];
  enabled: boolean;
  inverted: boolean;
  /** 0..1 blur radius of the coverage edge, in short-side fractions (≤ 0.08). */
  feather: number;
  opacity: number;
  adjustment: MaskLayerAdjustment;
  /** Alpha revision: selection coverage changes only (FIX-02). */
  revision: number;
  /** Adjustment revision: colour/brightness/opacity changes only (FIX-02). */
  adjustmentRevision: number;
}

export interface MaskLayerState {
  version: typeof MASK_LAYER_STATE_VERSION;
  enabled: boolean;
  layers: MaskLayer[];
}

/** Preset ranges for the Luminance Range generator. */
export const LUMINANCE_PRESETS = {
  shadows: { min: 0, max: 0.35, softness: 0.5 },
  midtones: { min: 0.3, max: 0.7, softness: 0.5 },
  highlights: { min: 0.65, max: 1, softness: 0.5 },
} as const;

export type LuminancePreset = keyof typeof LUMINANCE_PRESETS;

const DEFINITIONS = new Map(ADJUSTMENT_DEFINITIONS.map((definition) => [definition.key, definition]));
const ADJUSTMENT_KEY_SET = new Set<string>(MASK_LAYER_ADJUSTMENT_KEYS);

const clamp = (value: number, min: number, max: number): number => Math.min(max, Math.max(min, value));
const finite = (value: unknown, fallback: number): number =>
  typeof value === 'number' && Number.isFinite(value) ? value : fallback;
const unit = (value: unknown, fallback: number): number => clamp(finite(value, fallback), 0, 1);
const isObject = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);

export function emptyMaskLayerState(): MaskLayerState {
  return { version: MASK_LAYER_STATE_VERSION, enabled: false, layers: [] };
}

function normalizePoint(value: unknown): MaskPoint | null {
  if (!isObject(value)) return null;
  return { x: unit(value.x, 0.5), y: unit(value.y, 0.5) };
}

function normalizeStroke(value: unknown): MaskBrushStroke | null {
  if (!isObject(value)) return null;
  const rawPoints = Array.isArray(value.points) ? value.points : [];
  const points = rawPoints
    .slice(0, MAX_LAYER_STROKE_POINTS)
    .map(normalizePoint)
    .filter((point): point is MaskPoint => point !== null);
  if (points.length === 0) return null;
  return {
    points,
    size: clamp(finite(value.size, 0.08), 0.002, 1),
    feather: unit(value.feather, 0.5),
    flow: unit(value.flow, 1),
  };
}

function normalizeSample(value: unknown): MaskLayerColorSample | null {
  if (!isObject(value)) return null;
  return { r: unit(value.r, 0), g: unit(value.g, 0), b: unit(value.b, 0) };
}

/** Rect stays inside the frame; a drag from any corner ends up as x/y + w/h. */
function normalizeObjectRect(value: unknown): MaskObjectRect {
  if (!isObject(value)) return { x: 0, y: 0, width: 0, height: 0 };
  const x = unit(value.x, 0);
  const y = unit(value.y, 0);
  const width = Math.min(unit(value.width, 0), 1 - x);
  const height = Math.min(unit(value.height, 0), 1 - y);
  return { x, y, width, height };
}

function normalizeStrokeList(value: unknown): MaskBrushStroke[] {
  const raw = Array.isArray(value) ? value : [];
  return raw
    .slice(0, MAX_OBJECT_HINT_STROKES)
    .map(normalizeStroke)
    .filter((stroke): stroke is MaskBrushStroke => stroke !== null);
}

function normalizeMode(value: unknown): MaskSourceMode {
  return value === 'subtract' || value === 'intersect' ? value : 'add';
}

function normalizeSource(value: unknown): MaskLayerSource | null {
  if (!isObject(value)) return null;
  const mode = normalizeMode(value.mode);
  switch (value.type) {
    case 'subject':
      return { mode, type: 'subject' };
    case 'background':
      return { mode, type: 'background' };
    case 'color': {
      const raw = Array.isArray(value.samples) ? value.samples : [];
      // An empty selection is valid: it is a Color Range mask the user has not
      // sampled yet, and it must survive a reload so the sample can be added.
      const samples = raw
        .slice(0, MAX_COLOR_SAMPLES)
        .map(normalizeSample)
        .filter((sample): sample is MaskLayerColorSample => sample !== null);
      return {
        mode,
        type: 'color',
        samples,
        space: value.space === 'lab' ? 'lab' : 'hsv',
        tolerance: unit(value.tolerance, 0.25),
        softness: unit(value.softness, 0.6),
      };
    }
    case 'luminance': {
      const a = unit(value.min, 0);
      const b = unit(value.max, 1);
      return {
        mode,
        type: 'luminance',
        min: Math.min(a, b),
        max: Math.max(a, b),
        softness: unit(value.softness, 0.5),
      };
    }
    case 'brush': {
      const raw = Array.isArray(value.strokes) ? value.strokes : [];
      const strokes =
        raw
          .slice(0, MAX_LAYER_STROKES)
          .map(normalizeStroke)
          .filter((stroke): stroke is MaskBrushStroke => stroke !== null) ?? [];
      return { mode, type: 'brush', strokes };
    }
    case 'object':
      return {
        mode,
        type: 'object',
        algorithm: 'grabcut',
        rect: normalizeObjectRect(value.rect),
        components: Math.round(clamp(finite(value.components, OBJECT_GMM_COMPONENTS), 1, 8)),
        iterations: Math.round(clamp(finite(value.iterations, 3), 1, MAX_OBJECT_ITERATIONS)),
        edgeSensitivity: unit(value.edgeSensitivity, 0.55),
        foregroundStrokes: normalizeStrokeList(value.foregroundStrokes),
        backgroundStrokes: normalizeStrokeList(value.backgroundStrokes),
      };
    default:
      return null;
  }
}

export function normalizeMaskLayerAdjustment(value: unknown): MaskLayerAdjustment {
  if (!isObject(value)) return {};
  const out: MaskLayerAdjustment = {};
  for (const key of MASK_LAYER_ADJUSTMENT_KEYS) {
    const raw = value[key];
    if (typeof raw !== 'number' || !Number.isFinite(raw)) continue;
    const definition = DEFINITIONS.get(key);
    if (!definition) continue;
    out[key] = clamp(raw, definition.min, definition.max);
  }
  return out;
}

function normalizeLayer(value: unknown, index: number): MaskLayer | null {
  if (!isObject(value)) return null;
  const rawSources = Array.isArray(value.sources) ? value.sources : [];
  const sources = rawSources
    .slice(0, MAX_SOURCES_PER_LAYER)
    .map(normalizeSource)
    .filter((source): source is MaskLayerSource => source !== null);
  if (sources.length === 0) return null;
  return {
    id: typeof value.id === 'string' && value.id.length > 0 ? value.id.slice(0, 100) : `layer-${index + 1}`,
    name: typeof value.name === 'string' && value.name.length > 0 ? value.name.slice(0, 40) : `Mask ${index + 1}`,
    sourceImageId: typeof value.sourceImageId === 'string' ? value.sourceImageId.slice(0, 512) : '',
    sources,
    enabled: value.enabled !== false,
    inverted: value.inverted === true,
    feather: clamp(finite(value.feather, 0), 0, 0.08),
    opacity: unit(value.opacity, 1),
    adjustment: normalizeMaskLayerAdjustment(value.adjustment),
    revision: Math.max(1, Math.floor(finite(value.revision, 1))),
    // Recipes written before FIX-02 carry no adjustment revision; 1 is the
    // neutral value and keeps their cached plan valid.
    adjustmentRevision: Math.max(1, Math.floor(finite(value.adjustmentRevision, 1))),
  };
}

/** Drops invalid entries and duplicate layer ids; never throws. */
export function normalizeMaskLayerState(value: unknown): MaskLayerState {
  if (!isObject(value) || !Array.isArray(value.layers)) return emptyMaskLayerState();
  const layers: MaskLayer[] = [];
  const ids = new Set<string>();
  for (const [index, raw] of value.layers.slice(0, MAX_MASK_LAYERS).entries()) {
    const layer = normalizeLayer(raw, index);
    if (!layer || ids.has(layer.id)) continue;
    ids.add(layer.id);
    layers.push(layer);
  }
  return {
    version: MASK_LAYER_STATE_VERSION,
    enabled: value.enabled !== false && layers.length > 0,
    layers,
  };
}

function validateSource(value: unknown): void {
  if (!isObject(value)) throw new Error('Invalid mask source');
  if (value.mode !== undefined && value.mode !== 'add' && value.mode !== 'subtract' && value.mode !== 'intersect') {
    throw new Error('Invalid mask source mode');
  }
  switch (value.type) {
    case 'subject':
    case 'background':
      return;
    case 'color': {
      if (!Array.isArray(value.samples) || value.samples.length > MAX_COLOR_SAMPLES) {
        throw new Error('Invalid mask colour samples');
      }
      for (const sample of value.samples) {
        if (!isObject(sample) || !finiteUnit(sample.r) || !finiteUnit(sample.g) || !finiteUnit(sample.b)) {
          throw new Error('Invalid mask colour sample');
        }
      }
      if (value.space !== undefined && value.space !== 'hsv' && value.space !== 'lab') {
        throw new Error('Invalid mask colour space');
      }
      if (!finiteUnit(value.tolerance) || !finiteUnit(value.softness)) {
        throw new Error('Invalid mask colour range');
      }
      return;
    }
    case 'luminance': {
      if (!finiteUnit(value.min) || !finiteUnit(value.max) || (value.min as number) > (value.max as number)) {
        throw new Error('Invalid mask luminance range');
      }
      if (!finiteUnit(value.softness)) throw new Error('Invalid mask luminance softness');
      return;
    }
    case 'brush': {
      if (!Array.isArray(value.strokes) || value.strokes.length > MAX_LAYER_STROKES) {
        throw new Error('Invalid mask brush');
      }
      for (const stroke of value.strokes) {
        if (!isObject(stroke)) throw new Error('Invalid mask brush stroke');
        if (
          !Array.isArray(stroke.points) ||
          stroke.points.length === 0 ||
          stroke.points.length > MAX_LAYER_STROKE_POINTS
        ) {
          throw new Error('Invalid mask brush stroke');
        }
        for (const point of stroke.points) {
          if (!isObject(point) || !finiteUnit(point.x) || !finiteUnit(point.y)) {
            throw new Error('Invalid mask brush point');
          }
        }
        if (
          typeof stroke.size !== 'number' ||
          !Number.isFinite(stroke.size) ||
          stroke.size <= 0 ||
          stroke.size > 1 ||
          !finiteUnit(stroke.feather) ||
          !finiteUnit(stroke.flow)
        ) {
          throw new Error('Invalid mask brush stroke');
        }
      }
      return;
    }
    case 'object': {
      if (value.algorithm !== undefined && value.algorithm !== 'grabcut') {
        throw new Error('Invalid mask object algorithm');
      }
      const rect = value.rect;
      if (!isObject(rect)) throw new Error('Invalid mask object rect');
      for (const key of ['x', 'y', 'width', 'height'] as const) {
        if (!finiteUnit(rect[key])) throw new Error('Invalid mask object rect');
      }
      if ((rect.x as number) + (rect.width as number) > 1 + 1e-6) {
        throw new Error('Invalid mask object rect');
      }
      if ((rect.y as number) + (rect.height as number) > 1 + 1e-6) {
        throw new Error('Invalid mask object rect');
      }
      if (
        value.components !== undefined &&
        (typeof value.components !== 'number' ||
          !Number.isInteger(value.components) ||
          value.components < 1 ||
          value.components > 8)
      ) {
        throw new Error('Invalid mask object components');
      }
      if (
        value.iterations !== undefined &&
        (typeof value.iterations !== 'number' ||
          !Number.isInteger(value.iterations) ||
          value.iterations < 1 ||
          value.iterations > MAX_OBJECT_ITERATIONS)
      ) {
        throw new Error('Invalid mask object iterations');
      }
      if (!finiteUnit(value.edgeSensitivity)) throw new Error('Invalid mask object edge sensitivity');
      for (const key of ['foregroundStrokes', 'backgroundStrokes'] as const) {
        const strokes = value[key];
        if (!Array.isArray(strokes) || strokes.length > MAX_OBJECT_HINT_STROKES) {
          throw new Error('Invalid mask object hints');
        }
        for (const stroke of strokes) {
          if (!isObject(stroke)) throw new Error('Invalid mask object hint stroke');
          if (
            !Array.isArray(stroke.points) ||
            stroke.points.length === 0 ||
            stroke.points.length > MAX_LAYER_STROKE_POINTS
          ) {
            throw new Error('Invalid mask object hint stroke');
          }
          for (const point of stroke.points) {
            if (!isObject(point) || !finiteUnit(point.x) || !finiteUnit(point.y)) {
              throw new Error('Invalid mask object hint point');
            }
          }
          if (
            typeof stroke.size !== 'number' ||
            !Number.isFinite(stroke.size) ||
            stroke.size <= 0 ||
            stroke.size > 1 ||
            !finiteUnit(stroke.feather) ||
            !finiteUnit(stroke.flow)
          ) {
            throw new Error('Invalid mask object hint stroke');
          }
        }
      }
      return;
    }
    default:
      throw new Error('Invalid mask source type');
  }
}

const finiteUnit = (value: unknown): boolean =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1;

/** Strict check for the import/recipe path; normalization is the lenient path. */
export function validateMaskLayerState(value: unknown): asserts value is MaskLayerState {
  if (value === undefined || value === null) return;
  if (!isObject(value)) throw new Error('Invalid mask layers');
  if (value.version !== undefined && value.version !== MASK_LAYER_STATE_VERSION) {
    throw new Error('Invalid mask layer state version');
  }
  if (value.enabled !== undefined && typeof value.enabled !== 'boolean') {
    throw new Error('Invalid mask layer enabled value');
  }
  if (!Array.isArray(value.layers) || value.layers.length > MAX_MASK_LAYERS) {
    throw new Error('Invalid mask layer count');
  }
  const ids = new Set<string>();
  for (const layer of value.layers) {
    if (!isObject(layer)) throw new Error('Invalid mask layer');
    if (
      typeof layer.id !== 'string' ||
      layer.id.length === 0 ||
      layer.id.length > 100 ||
      ids.has(layer.id)
    ) {
      throw new Error('Invalid mask layer identity');
    }
    ids.add(layer.id);
    if (typeof layer.name !== 'string' || layer.name.length === 0 || layer.name.length > 40) {
      throw new Error('Invalid mask layer name');
    }
    if (layer.sourceImageId !== undefined && typeof layer.sourceImageId !== 'string') {
      throw new Error('Invalid mask source image id');
    }
    if (layer.enabled !== undefined && typeof layer.enabled !== 'boolean') {
      throw new Error('Invalid mask layer enabled value');
    }
    if (layer.inverted !== undefined && typeof layer.inverted !== 'boolean') {
      throw new Error('Invalid mask layer inverted value');
    }
    if (
      typeof layer.feather !== 'number' ||
      !Number.isFinite(layer.feather) ||
      layer.feather < 0 ||
      layer.feather > 0.08
    ) {
      throw new Error('Invalid mask layer feather');
    }
    if (!finiteUnit(layer.opacity)) throw new Error('Invalid mask layer opacity');
    if (
      layer.adjustmentRevision !== undefined &&
      (typeof layer.adjustmentRevision !== 'number' ||
        !Number.isFinite(layer.adjustmentRevision) ||
        layer.adjustmentRevision < 1)
    ) {
      throw new Error('Invalid mask layer adjustment revision');
    }
    if (!Array.isArray(layer.sources) || layer.sources.length === 0 || layer.sources.length > MAX_SOURCES_PER_LAYER) {
      throw new Error('Invalid mask layer sources');
    }
    for (const source of layer.sources) validateSource(source);
    if (!isObject(layer.adjustment)) throw new Error('Invalid mask layer adjustment');
    for (const [key, raw] of Object.entries(layer.adjustment)) {
      if (!ADJUSTMENT_KEY_SET.has(key)) throw new Error(`Invalid mask layer parameter: ${key}`);
      const definition = DEFINITIONS.get(key as MaskLayerAdjustmentKey);
      if (typeof raw !== 'number' || !Number.isFinite(raw) || !definition || raw < definition.min || raw > definition.max) {
        throw new Error(`Invalid mask layer value: ${key}`);
      }
    }
  }
}

/** True when at least one enabled layer carries an actual adjustment. */
export function maskLayersActive(value: MaskLayerState | null | undefined): boolean {
  if (!value || value.enabled === false) return false;
  return value.layers.some(
    (layer) => layer.enabled && Object.keys(layer.adjustment).length > 0,
  );
}

/** True when at least one enabled layer can be rasterized at all. */
export function maskLayersRenderable(value: MaskLayerState | null | undefined): boolean {
  if (!value || value.enabled === false) return false;
  return value.layers.some((layer) => layer.enabled && layer.sources.length > 0);
}

export function maskLayerSourceLabel(source: MaskLayerSource): string {
  switch (source.type) {
    case 'subject':
      return 'Subject';
    case 'background':
      return 'Background';
    case 'object':
      return 'Object';
    case 'color':
      return 'Color range';
    case 'luminance':
      return 'Luminance range';
    case 'brush':
      return 'Brush';
    default:
      return 'Mask';
  }
}
