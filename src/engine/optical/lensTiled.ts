import {
  isNeutralLensBlur,
  normalizeLensBlur,
  type LensBlurCapability,
  type LensBlurPlan,
  type LensBlurState,
} from '../contracts/lensBlur';
import type { MaskData } from '../contracts/masks';
import {
  DEPTH_GUARD_BAND,
  DEPTH_GUARD_STRENGTH,
  MAX_TAPS,
  apertureFromState,
  apertureTapWeights,
  focusFalloff,
  lensBlurMaxCoc,
  psfTextureData,
  psfPrefilterLevel,
  PSF_PREFILTER_MAX_LEVEL,
  rasterizeDepthMaskRegion,
  rasterizeSubjectDepthRegion,
  subjectBlurMapping,
  subjectMasksOf,
  suggestTaps,
  type PsfTap,
  type SubjectBlurMapping,
} from './lensBlur';
import { alphaDepthField, normalizeAlphaMatte, plateRadiusPx, PLATE_REFINE_PASSES, type AlphaMatte } from './alphaMatte';
import type { DepthField } from './depthInference';
import { hybridMaxCoc, hybridTileCoc, selectFocusPlane, type FocusSelection } from './hybridOptics';

/** Preferred lens tile core edge; halo grows the rendered crop around it. */
export const LENS_TILE_CORE_EDGE = 4096;
export const MIN_LENS_TILE_EDGE = 256;
/** Source, float scene pyramid, plate, RG32F depth, boundary and mip scratch. */
export const GPU_BYTES_PER_TILE_PIXEL = 32;

export interface LensTileRegion {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface LensTile {
  /** Non-overlapping output rect. */
  core: LensTileRegion;
  /** Core plus gather halo, clamped to the frame. */
  crop: LensTileRegion;
}

export interface LensTileGrid {
  columns: number;
  rows: number;
  coreEdge: number;
  halo: number;
  tiles: LensTile[];
}

/** Full-frame lens inputs shared by every tile; no depth array is allocated. */
export interface LensTileTemplate {
  state: LensBlurState;
  aperture: number;
  focusPlane: number;
  focusRange: number;
  falloff: number;
  maxCocShortSide: number;
  /** Maximum gather radius in full-frame pixels. */
  maxCocPx: number;
  taps: PsfTap[];
  psf: Float32Array;
  halo: number;
  /** Full-frame mip lattice spacing in source pixels. */
  mipAlignment: number;
  /** False when the single-pass plan would run the unguarded procedural field. */
  paintedDepth: boolean;
  /** Enabled subject stack when the frame uses the subject-focus model. */
  subjectMask: MaskData[] | null;
  /** WO-HF-01.3 subject matte when the frame composites through alpha. */
  alpha: AlphaMatte | null;
  guardBand: number;
  guardStrength: number;
  /**
   * WO-HF-02 · WO-03 — hybrid depth mode. Present when the frame uses the
   * depth-aware engine; each tile then packs its own CoC slice from the
   * grid-resolution relative depth field, so a tiled export never allocates a
   * frame-sized float map.
   */
  hybrid: {
    depth: DepthField;
    focus: FocusSelection;
    /** CoC ceiling in short-side units before the per-tile rescale. */
    maxCoc: number;
    alphaGuard: number;
  } | null;
}

function assertDimension(value: number, label: string): void {
  if (!Number.isInteger(value) || value <= 0) throw new Error(`Invalid ${label} dimensions`);
}

/**
 * Tiles a frame into non-overlapping cores, each rendered with a crop grown by
 * the gather halo so a core pixel never samples outside its crop.
 */
export function planLensTiles(
  frameWidth: number,
  frameHeight: number,
  coreEdge: number,
  halo: number,
  mipAlignment = 1,
): LensTileGrid {
  assertDimension(frameWidth, 'lens tile frame');
  assertDimension(frameHeight, 'lens tile frame');
  assertDimension(mipAlignment, 'lens tile mip alignment');
  const edge = Math.max(MIN_LENS_TILE_EDGE, Math.floor(coreEdge));
  const pad = Math.max(0, Math.ceil(halo));
  const down = (value: number) => Math.floor(value / mipAlignment) * mipAlignment;
  const up = (value: number) => Math.ceil(value / mipAlignment) * mipAlignment;
  const xStarts: number[] = [];
  for (let x = 0; x < frameWidth; x += edge) xStarts.push(x);
  const yStarts: number[] = [];
  for (let y = 0; y < frameHeight; y += edge) yStarts.push(y);
  const tiles: LensTile[] = [];
  for (const y of yStarts) {
    for (const x of xStarts) {
      const width = Math.min(edge, frameWidth - x);
      const height = Math.min(edge, frameHeight - y);
      const cropX = Math.max(0, down(x - pad));
      const cropY = Math.max(0, down(y - pad));
      const cropRight = Math.min(frameWidth, up(x + width + pad));
      const cropBottom = Math.min(frameHeight, up(y + height + pad));
      tiles.push({
        core: { x, y, width, height },
        crop: { x: cropX, y: cropY, width: cropRight - cropX, height: cropBottom - cropY },
      });
    }
  }
  return {
    columns: xStarts.length,
    rows: yStarts.length,
    coreEdge: edge,
    halo: pad,
    tiles,
  };
}

function lensTileSupport(radius: number, maxTapRadius: number, taps: number, plate: boolean) {
  const sourceScale = plate ? 0.5 : 1;
  const lod = Math.ceil(psfPrefilterLevel(radius * sourceScale, taps, PSF_PREFILTER_MAX_LEVEL));
  const mipAlignment = 2 ** lod / sourceScale;
  const filterSupport = 2 * mipAlignment;
  const plateSupport = plate ? plateRadiusPx(radius) * (1 + PLATE_REFINE_PASSES * (PLATE_REFINE_PASSES + 1) / 2) : 0;
  return { halo: Math.ceil(radius * maxTapRadius + filterSupport + plateSupport), mipAlignment };
}

/**
 * Builds the frame-global tap/CoC template. Mirrors `planLensBlur` policy at
 * export quality but never rasterizes the frame; null when the blur is inert.
 */
export function createLensTileTemplate(
  state: LensBlurState,
  frameSize: { width: number; height: number },
  capability: LensBlurCapability,
  alpha?: AlphaMatte | null,
  depth?: DepthField | null,
): LensTileTemplate | null {
  const { width, height } = frameSize;
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
    throw new Error('Invalid lens blur output size');
  }
  const maxTextureSize = Math.floor(capability?.maxTextureSize ?? 0);
  if (!(maxTextureSize > 0)) throw new Error('Invalid lens blur capability');
  const normalized = normalizeLensBlur({ ...state, quality: 'export' });
  if (isNeutralLensBlur(normalized)) return null;
  const matte = normalizeAlphaMatte(alpha);

  // WO-HF-02 · WO-03: depth mode exports through the same hybrid engine as the
  // preview. Without a depth field the subject plan runs (WO-04 fallback).
  if (normalized.blurMode === 'depth' && depth && depth.data.length === depth.width * depth.height) {
    const focus = selectFocusPlane(depth, matte, {
      manualDepth: normalized.depthFocus,
      manualRange: normalized.depthFocusRange,
    });
    const maxCocShortSide = hybridMaxCoc(normalized);
    if (!(maxCocShortSide > 0)) return null;
    const shortSidePx = Math.min(width, height);
    let budget = suggestTaps(maxCocShortSide, shortSidePx, 'export');
    if (capability.maxTaps !== undefined) {
      budget = Math.min(budget, Math.max(0, Math.floor(Number.isFinite(capability.maxTaps) ? capability.maxTaps : 0)));
    }
    if (budget < 2) return null;
    const taps = apertureTapWeights(apertureFromState(normalized), budget);
    if (taps.length < 2) return null;
    let maxTapRadius = 0;
    for (const tap of taps) maxTapRadius = Math.max(maxTapRadius, Math.hypot(tap.offset.x, tap.offset.y));
    const maxCocPx = maxCocShortSide * shortSidePx;
    return {
      state: normalized,
      aperture: normalized.aperture,
      // The packed CoC curve uses the frozen shader's inverse form.
      focusPlane: 0.5,
      focusRange: 0,
      falloff: 0.5,
      maxCocShortSide,
      maxCocPx,
      taps,
      psf: psfTextureData(taps),
      ...lensTileSupport(maxCocPx, maxTapRadius, taps.length, false),
      paintedDepth: false,
      subjectMask: null,
      alpha: matte,
      guardBand: 0.08,
      guardStrength: normalized.haloSuppression ?? 1,
      hybrid: {
        depth,
        focus,
        maxCoc: maxCocShortSide,
        alphaGuard: matte ? Math.min(1, Math.max(0, normalized.haloSuppression ?? 1)) * 0.85 : 0,
      },
    };
  }
  const subjectMask = matte ? null : subjectMasksOf(normalized);
  const hasLegacyDepth =
    !!normalized.depthMask && normalized.depthMask.some((mask) => mask.enabled);
  if (!matte && !subjectMask && !hasLegacyDepth) return null;
  const subject: SubjectBlurMapping | null = matte
    ? subjectBlurMapping(normalized)
    : subjectMask
      ? subjectBlurMapping(normalized)
      : null;
  const aperture = apertureFromState(normalized);
  const maxCocShortSide = subject ? subject.maxCocShortSide : lensBlurMaxCoc(normalized.aperture);
  if (!subject) {
    const maxDepthDelta = Math.max(normalized.focusPlane, 1 - normalized.focusPlane) - normalized.focusRange / 2;
    if (maxDepthDelta <= 0) return null;
  }
  const shortSidePx = Math.min(width, height);
  let budget = suggestTaps(maxCocShortSide, shortSidePx, 'export');
  if (capability.maxTaps !== undefined) {
    budget = Math.min(budget, Math.max(0, Math.floor(Number.isFinite(capability.maxTaps) ? capability.maxTaps : 0)));
  }
  if (budget < 2) return null;
  const taps = apertureTapWeights(aperture, budget);
  if (taps.length < 2) return null;
  let maxTapRadius = 0;
  for (const tap of taps) maxTapRadius = Math.max(maxTapRadius, Math.hypot(tap.offset.x, tap.offset.y));
  const maxCocPx = maxCocShortSide * shortSidePx;
  const paintedDepth = subject
    ? true
    : !!normalized.depthMask && normalized.depthMask.some((mask) => mask.enabled);
  return {
    state: normalized,
    aperture: normalized.aperture,
    focusPlane: subject ? subject.focusPlane : normalized.focusPlane,
    focusRange: subject ? subject.focusRange : normalized.focusRange,
    falloff: subject ? subject.falloff : focusFalloff(normalized.focusRange),
    maxCocShortSide,
    maxCocPx,
    taps,
    psf: psfTextureData(taps),
    ...lensTileSupport(maxCocPx, maxTapRadius, taps.length, !!matte),
    paintedDepth,
    subjectMask,
    alpha: matte,
    guardBand: subject ? subject.guardBand : DEPTH_GUARD_BAND,
    guardStrength: matte ? 0 : subject ? subject.guardStrength : DEPTH_GUARD_STRENGTH,
    hybrid: null,
  };
}

/**
 * Plans one crop. The CoC fraction is rescaled so the gather radius stays the
 * full-frame pixel radius; depth is rasterized in global coordinates.
 */
export function planLensTileStage(
  template: LensTileTemplate,
  frameSize: { width: number; height: number },
  crop: LensTileRegion,
  depthOut?: Float32Array,
): LensBlurPlan {
  const { width, height } = crop;
  const count = width * height;
  const out = depthOut && depthOut.length >= count ? depthOut.subarray(0, count) : undefined;
  const hybrid = template.hybrid
    ? hybridTileCoc(template.hybrid.depth, template.hybrid.focus, template.maxCocPx / Math.min(width, height), {
        frameWidth: frameSize.width,
        frameHeight: frameSize.height,
        region: crop,
      }, template.state.depthMask)
    : null;
  const depth = hybrid?.encoded ?? (template.alpha
      ? alphaDepthField(template.alpha, width, height, out, {
          x: crop.x, y: crop.y, frameWidth: frameSize.width, frameHeight: frameSize.height,
        })
      : template.subjectMask
        ? rasterizeSubjectDepthRegion(template.subjectMask, frameSize.width, frameSize.height, crop, out)
        : rasterizeDepthMaskRegion(template.state.depthMask, frameSize.width, frameSize.height, crop, out));
  const alphaRect: [number, number, number, number] | undefined = template.alpha
    ? [
        crop.x / frameSize.width,
        1 - (crop.y + crop.height) / frameSize.height,
        (crop.x + crop.width) / frameSize.width,
        1 - crop.y / frameSize.height,
      ]
    : undefined;
  return {
    quality: 'export',
    outputWidth: frameSize.width,
    outputHeight: frameSize.height,
    width,
    height,
    halfRes: false,
    aperture: template.aperture,
    focusPlane: template.focusPlane,
    focusRange: template.focusRange,
    falloff: template.falloff,
    maxCocShortSide: template.maxCocPx / Math.min(width, height),
    maxCocPx: template.maxCocPx,
    taps: template.taps.length,
    tapCount: template.taps.length,
    psf: template.psf,
    depth,
    relativeDepth: hybrid?.relativeDepth,
    guardBand: template.guardBand,
    guardStrength: hybrid || template.paintedDepth ? template.guardStrength : 0,
    highlightBoost: template.state.highlightBoost,
    alpha: template.alpha,
    alphaMode: !!template.alpha,
    alphaComposite: !template.hybrid,
    plateMode: !template.hybrid,
    alphaRect,
    depthMode: template.hybrid ? 'depth' : 'subject',
    alphaGuard: template.hybrid?.alphaGuard ?? 0,
  };
}

/**
 * True only when a lens export cannot fit a single GPU upload. Frames inside
 * the texture limit keep the single pass: it is faster and parity-equal.
 */
export function shouldTileLensExport(
  output: { width: number; height: number },
  maxTextureSize: number,
): boolean {
  return Math.max(output.width, output.height) > maxTextureSize;
}

export { MAX_TAPS };
