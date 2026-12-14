import { normalizeMasks, validateMasks, type MaskData } from './masks';
import type { AlphaMatte } from '../optical/alphaMatte';

export interface LensBlurState {
  enabled: boolean;
  /** Normalized manual depth, 0..1. */
  focusPlane: number;
  /** In-focus band width, 0..1. */
  focusRange: number;
  /** f-number, 1..22; circle-of-confusion proxy. */
  aperture: number;
  /** Aperture blades, 5..9 (integer). */
  bladeCount: number;
  rotationDeg: number;
  quality: 'preview' | 'export';
  /** Highlight bokeh boost, 0..2. */
  highlightBoost: number;
  /** Flat mask stack from the frozen masks.ts contract; null = procedural depth. */
  depthMask: MaskData[] | null;
  /**
   * Subject-focus stack (WO-P1-CORRECTIVE): the selected subject stays sharp and
   * the background blurs. When set it is the subject guide; `depthMask` and the
   * procedural radial model stay readable for pre-corrective recipes.
   */
  subjectMask?: MaskData[] | null;
  /** Subject boundary feather, 0..1. */
  edgeFeather?: number;
  /** Halo suppression at the subject/background boundary, 0..1 (1 = CP4 guard). */
  haloSuppression?: number;
  /** Background blur multiplier on the aperture-derived CoC, 0..2 (1 = unchanged). */
  blurAmount?: number;
  /**
   * Matte refinement (WO-HF-01): brush strokes layered over the auto subject
   * matte. `matteAdd` grows the subject alpha, `matteErase` removes from it.
   * Host/inspector only — the lens planner and renderer ignore both fields.
   */
  matteAdd?: MaskData[] | null;
  matteErase?: MaskData[] | null;
  /**
   * WO-HF-02 · WO-05 — blur mode. `subject` is the shipped matte-only defocus;
   * `depth` is the hybrid optical mode (relative depth + matte). Defaults to
   * `subject`, so every existing recipe keeps its exact output.
   */
  blurMode?: LensBlurMode;
  /**
   * Depth mode focus point as relative depth (0 = nearest, 1 = farthest).
   * null/absent = derive the plane from the selected subject's own depth.
   */
  depthFocus?: number | null;
  /**
   * Depth mode in-focus band width in relative depth. null/absent = derive from
   * the subject's depth spread.
   */
  depthFocusRange?: number | null;
}

export type LensBlurMode = 'subject' | 'depth';

export interface LensBlurCapability {
  maxTextureSize: number;
  maxTaps?: number;
  supportsFloatLinear?: boolean;
}

/**
 * Frozen renderer payload (WO_CP4_MASTER §2.2a, 2026-11-28). The planner
 * returns this shape and the render stage binds it directly; `null` from the
 * planner keeps the byte-equal path.
 */
export interface LensBlurPlan {
  /** Gather dimensions after `halfRes`. */
  width: number;
  height: number;
  outputWidth: number;
  outputHeight: number;
  halfRes: boolean;
  focusPlane: number;
  focusRange: number;
  falloff: number;
  /** CoC ceiling in short-side units (`0.08 / aperture`). */
  maxCocShortSide: number;
  maxCocPx: number;
  aperture: number;
  taps: number;
  tapCount: number;
  quality: 'preview' | 'export';
  highlightBoost: number;
  guardBand: number;
  guardStrength: number;
  /** 64×1 RGBA32F texels (256 floats). */
  psf: Float32Array;
  /**
   * Rasterized manual depth at gather resolution (`width` × `height`, half
   * when `halfRes`), not output resolution; null = procedural depth.
   */
  depth: Float32Array | null;
  /** Gather-aligned normalized scene depth for occlusion, independent of packed CoC. */
  relativeDepth?: Float32Array;
  /**
   * WO-HF-01.3 subject matte driving the FG/BG separation (alpha 1 = subject).
   * Present only on the matte path; the renderer uploads it once per object.
   */
  alpha?: AlphaMatte | null;
  /** True when the gather reads the background plate and composites by alpha. */
  alphaMode?: boolean;
  /**
   * WO-HF-02 · WO-03 — whether the final colour is alpha-composited over the
   * sharp scene. Subject mode does (the whole matte stays sharp); depth mode
   * does not, because there the CoC curve decides sharpness and the alpha only
   * separates foreground colour from the bokeh.
   */
  alphaComposite?: boolean;
  /**
   * WO-HF-02 · WO-03 — whether the gather reads the background plate (subject
   * mode) or the graded scene (depth mode). Depth mode gathers the scene and
   * stops taps at the matte instead: a subject pixel with a small CoC must see
   * its own neighbourhood, not a plate where its colour was removed.
   */
  plateMode?: boolean;
  /** Frame-space UV rect (`x0,y0,x1,y1`) the gather scene covers (tiled crops). */
  alphaRect?: [number, number, number, number];
  /**
   * WO-HF-02 · WO-03 — `depth` when the plan came from the hybrid optical
   * engine. The depth channel then holds a packed CoC curve (see
   * `hybridOptics.encodeCocField`) rather than a physical depth field.
   */
  depthMode?: LensBlurMode;
  /**
   * Alpha tap-rejection strength (0..1) at the subject boundary: taps whose
   * matte coverage differs from the centre pixel stop contributing, which is
   * the halo/ghosting guard for the hybrid path.
   */
  alphaGuard?: number;
}

/** Q02 implements this in `src/engine/optical/lensBlur*`; null keeps the byte-equal path. */
export type LensBlurPlanner = (
  state: LensBlurState,
  outputSize: { width: number; height: number },
  capability: LensBlurCapability,
) => LensBlurPlan | null;

export const LENS_BLUR_LIMITS = Object.freeze({
  focusPlane: Object.freeze({ min: 0, max: 1 }),
  focusRange: Object.freeze({ min: 0, max: 1 }),
  aperture: Object.freeze({ min: 1, max: 22 }),
  bladeCount: Object.freeze({ min: 5, max: 9 }),
  rotationDeg: Object.freeze({ min: -180, max: 180 }),
  highlightBoost: Object.freeze({ min: 0, max: 2 }),
  edgeFeather: Object.freeze({ min: 0, max: 1 }),
  haloSuppression: Object.freeze({ min: 0, max: 1 }),
  blurAmount: Object.freeze({ min: 0, max: 2 }),
});
export const LENS_BLUR_DEFAULTS: Required<LensBlurState> = Object.freeze({
  enabled: false,
  focusPlane: 0.5,
  focusRange: 0.2,
  aperture: 2.8,
  bladeCount: 6,
  rotationDeg: 0,
  quality: 'preview',
  highlightBoost: 0,
  depthMask: null,
  subjectMask: null,
  edgeFeather: 0.5,
  haloSuppression: 1,
  blurAmount: 1,
  matteAdd: null,
  matteErase: null,
  blurMode: 'subject',
  depthFocus: null,
  depthFocusRange: null,
});

const clamp = (value: number, min: number, max: number): number => Math.min(max, Math.max(min, value));
const finite = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);

function normalized(value: unknown, fallback: number, min: number, max: number): number {
  return finite(value) ? clamp(value, min, max) : fallback;
}

/** Optional 0..1 field: absent/invalid stays null ("derive from the subject"). */
function normalizedNullable(value: unknown): number | null {
  return finite(value) ? clamp(value, 0, 1) : null;
}

/** Deterministic normalization; invalid/absent fields fall back to defaults. */
export function normalizeLensBlur(state: Partial<LensBlurState>): LensBlurState {
  const source = state ?? {};
  const depthMask = Array.isArray(source.depthMask) ? normalizeMasks(source.depthMask) : null;
  const subjectMask = Array.isArray(source.subjectMask) ? normalizeMasks(source.subjectMask) : null;
  const matteAdd = Array.isArray(source.matteAdd) ? normalizeMasks(source.matteAdd) : null;
  const matteErase = Array.isArray(source.matteErase) ? normalizeMasks(source.matteErase) : null;
  return {
    enabled: source.enabled === true,
    focusPlane: normalized(source.focusPlane, LENS_BLUR_DEFAULTS.focusPlane, LENS_BLUR_LIMITS.focusPlane.min, LENS_BLUR_LIMITS.focusPlane.max),
    focusRange: normalized(source.focusRange, LENS_BLUR_DEFAULTS.focusRange, LENS_BLUR_LIMITS.focusRange.min, LENS_BLUR_LIMITS.focusRange.max),
    aperture: normalized(source.aperture, LENS_BLUR_DEFAULTS.aperture, LENS_BLUR_LIMITS.aperture.min, LENS_BLUR_LIMITS.aperture.max),
    bladeCount: Math.round(
      normalized(source.bladeCount, LENS_BLUR_DEFAULTS.bladeCount, LENS_BLUR_LIMITS.bladeCount.min, LENS_BLUR_LIMITS.bladeCount.max),
    ),
    rotationDeg: normalized(source.rotationDeg, LENS_BLUR_DEFAULTS.rotationDeg, LENS_BLUR_LIMITS.rotationDeg.min, LENS_BLUR_LIMITS.rotationDeg.max),
    quality: source.quality === 'export' ? 'export' : 'preview',
    highlightBoost: normalized(source.highlightBoost, LENS_BLUR_DEFAULTS.highlightBoost, LENS_BLUR_LIMITS.highlightBoost.min, LENS_BLUR_LIMITS.highlightBoost.max),
    depthMask: depthMask && depthMask.length > 0 ? depthMask : null,
    subjectMask: subjectMask && subjectMask.length > 0 ? subjectMask : null,
    edgeFeather: normalized(source.edgeFeather, LENS_BLUR_DEFAULTS.edgeFeather, LENS_BLUR_LIMITS.edgeFeather.min, LENS_BLUR_LIMITS.edgeFeather.max),
    haloSuppression: normalized(
      source.haloSuppression,
      LENS_BLUR_DEFAULTS.haloSuppression,
      LENS_BLUR_LIMITS.haloSuppression.min,
      LENS_BLUR_LIMITS.haloSuppression.max,
    ),
    blurAmount: normalized(source.blurAmount, LENS_BLUR_DEFAULTS.blurAmount, LENS_BLUR_LIMITS.blurAmount.min, LENS_BLUR_LIMITS.blurAmount.max),
    matteAdd: matteAdd && matteAdd.length > 0 ? matteAdd : null,
    matteErase: matteErase && matteErase.length > 0 ? matteErase : null,
    blurMode: source.blurMode === 'depth' ? 'depth' : 'subject',
    depthFocus: normalizedNullable(source.depthFocus),
    depthFocusRange: normalizedNullable(source.depthFocusRange),
  };
}

export function isNeutralLensBlur(state: LensBlurState): boolean {
  return !state.enabled;
}

/** Strict recipe-boundary validation; throws instead of normalizing. */
export function validateLensBlur(value: unknown): asserts value is LensBlurState {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid lens blur');
  const blur = value as Record<string, unknown>;
  for (const key of Object.keys(blur)) {
    if (
      key !== 'enabled' &&
      key !== 'focusPlane' &&
      key !== 'focusRange' &&
      key !== 'aperture' &&
      key !== 'bladeCount' &&
      key !== 'rotationDeg' &&
      key !== 'quality' &&
      key !== 'highlightBoost' &&
      key !== 'depthMask' &&
      key !== 'subjectMask' &&
      key !== 'edgeFeather' &&
      key !== 'haloSuppression' &&
      key !== 'blurAmount' &&
      key !== 'matteAdd' &&
      key !== 'matteErase' &&
      key !== 'blurMode' &&
      key !== 'depthFocus' &&
      key !== 'depthFocusRange'
    ) {
      throw new Error(`Unknown lens blur field: ${key}`);
    }
  }
  if (typeof blur.enabled !== 'boolean') throw new Error('Invalid lens blur enabled value');
  if (blur.blurMode !== undefined && blur.blurMode !== 'subject' && blur.blurMode !== 'depth') {
    throw new Error('Invalid lens blur mode');
  }
  const checkRange = (key: string, min: number, max: number): void => {
    const raw = blur[key];
    if (!finite(raw) || raw < min || raw > max) throw new Error(`Invalid lens blur ${key}`);
  };
  if (blur.depthFocus !== undefined && blur.depthFocus !== null) {
    checkRange('depthFocus', 0, 1);
  }
  if (blur.depthFocusRange !== undefined && blur.depthFocusRange !== null) {
    checkRange('depthFocusRange', 0, 1);
  }
  checkRange('focusPlane', LENS_BLUR_LIMITS.focusPlane.min, LENS_BLUR_LIMITS.focusPlane.max);
  checkRange('focusRange', LENS_BLUR_LIMITS.focusRange.min, LENS_BLUR_LIMITS.focusRange.max);
  checkRange('aperture', LENS_BLUR_LIMITS.aperture.min, LENS_BLUR_LIMITS.aperture.max);
  checkRange('rotationDeg', LENS_BLUR_LIMITS.rotationDeg.min, LENS_BLUR_LIMITS.rotationDeg.max);
  checkRange('highlightBoost', LENS_BLUR_LIMITS.highlightBoost.min, LENS_BLUR_LIMITS.highlightBoost.max);
  const blades = blur.bladeCount;
  if (
    !finite(blades) ||
    !Number.isInteger(blades) ||
    blades < LENS_BLUR_LIMITS.bladeCount.min ||
    blades > LENS_BLUR_LIMITS.bladeCount.max
  ) {
    throw new Error('Invalid lens blur blade count');
  }
  if (blur.quality !== 'preview' && blur.quality !== 'export') throw new Error('Invalid lens blur quality');
  if (blur.depthMask !== null && blur.depthMask !== undefined) {
    if (!Array.isArray(blur.depthMask)) throw new Error('Invalid lens blur depth mask');
    validateMasks(blur.depthMask);
  }
  if (blur.subjectMask !== null && blur.subjectMask !== undefined) {
    if (!Array.isArray(blur.subjectMask)) throw new Error('Invalid lens blur subject mask');
    validateMasks(blur.subjectMask);
  }
  if (blur.edgeFeather !== undefined) {
    checkRange('edgeFeather', LENS_BLUR_LIMITS.edgeFeather.min, LENS_BLUR_LIMITS.edgeFeather.max);
  }
  if (blur.haloSuppression !== undefined) {
    checkRange('haloSuppression', LENS_BLUR_LIMITS.haloSuppression.min, LENS_BLUR_LIMITS.haloSuppression.max);
  }
  if (blur.blurAmount !== undefined) {
    checkRange('blurAmount', LENS_BLUR_LIMITS.blurAmount.min, LENS_BLUR_LIMITS.blurAmount.max);
  }
  if (blur.matteAdd !== null && blur.matteAdd !== undefined) {
    if (!Array.isArray(blur.matteAdd)) throw new Error('Invalid lens blur matte add');
    validateMasks(blur.matteAdd);
  }
  if (blur.matteErase !== null && blur.matteErase !== undefined) {
    if (!Array.isArray(blur.matteErase)) throw new Error('Invalid lens blur matte erase');
    validateMasks(blur.matteErase);
  }
}
