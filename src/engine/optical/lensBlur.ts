import {
  isNeutralLensBlur,
  normalizeLensBlur,
  LENS_BLUR_DEFAULTS,
  LENS_BLUR_LIMITS,
  type LensBlurCapability,
  type LensBlurPlan,
  type LensBlurState,
} from '../contracts/lensBlur';
import type { MaskData } from '../contracts/masks';
import { composeMaskStack, composeMaskStackRegion, type MaskRegion } from '../local/maskRaster';
import { alphaDepthField, normalizeAlphaMatte, sampleAlpha, type AlphaMatte } from './alphaMatte';

/**
 * Lens blur engine (CP4-02 + WO-HF-01.3). The depth model is an
 * artist-controlled thin-lens approximation, not a physical lens simulation:
 * the subject matte (alpha) is the depth source — subject 0 (in focus),
 * background 1 — and the aperture f-number drives the circle of confusion.
 * No depth estimation model is used, and there is no procedural radial
 * fallback: without a subject matte or an explicit legacy depth guide the
 * stage stays inert, so enabling the panel can never blur an arbitrary frame.
 */

// Contract LensBlurState/Capability live in contracts/lensBlur.ts (Q01-owned).
// Note: normalization clamps rotationDeg instead of wrapping it and nulls an
// empty depthMask; this engine reuses that behavior verbatim.
export type LensBlurQuality = LensBlurState['quality'];

export interface ApertureShape {
  blades: number;
  rotation: number;
  roundness: number;
}

export interface PsfTap {
  offset: { x: number; y: number };
  weight: number;
}

// f/1 defocus proxy in short-side units. CoC falls as 1/N, so wide apertures
// blur strongly and f/22 is nearly sharp without a physical sensor model.
export const MAX_COC_AT_F1 = 0.08;
export const PSF_TEXTURE_WIDTH = 64;
export const MAX_TAPS = 64;
export const DEPTH_GUARD_BAND = 0.08;
export const DEPTH_GUARD_STRENGTH = 1;

/**
 * WO-HF-06.1 — CoC-aware prefilter contract.
 *
 * A finite tap set turns the aperture integral into a quadrature on a lattice of
 * spacing `cell = maxCocPx * sqrt(pi / taps)`. Source detail finer than that
 * spacing aliases into a repeating grid, so each tap reads a prefiltered copy of
 * the scene (mip level chosen per pixel) whose footprint is a fixed fraction of
 * the cell. Half a cell keeps the extra blur inside the aperture PSF while
 * removing the frequencies the gather cannot resolve. Below ~1 texel the level is
 * 0 and the gather is byte-identical to the HF-05 baseline.
 */
export const PSF_PREFILTER_FOOTPRINT = 0.5;
export const PSF_PREFILTER_MAX_LEVEL = 4;

const GOLDEN_ANGLE = Math.PI * (3 - Math.sqrt(5));
const EPSILON = 1e-6;

const clamp = (value: number, min: number, max: number): number => Math.min(max, Math.max(min, value));
const finite = (value: unknown, fallback: number): number =>
  typeof value === 'number' && Number.isFinite(value) ? value : fallback;

function smoothstep(edge0: number, edge1: number, value: number): number {
  if (edge1 - edge0 <= EPSILON) return value >= edge1 ? 1 : 0;
  const t = clamp((value - edge0) / (edge1 - edge0), 0, 1);
  return t * t * (3 - 2 * t);
}

export function apertureFromState(state: LensBlurState): ApertureShape {
  return {
    blades: Math.round(clamp(state.bladeCount, LENS_BLUR_LIMITS.bladeCount.min, LENS_BLUR_LIMITS.bladeCount.max)),
    rotation: (state.rotationDeg * Math.PI) / 180,
    roundness: 0,
  };
}

export function lensBlurMaxCoc(aperture: number): number {
  return MAX_COC_AT_F1 / clamp(aperture, LENS_BLUR_LIMITS.aperture.min, LENS_BLUR_LIMITS.aperture.max);
}

export function focusFalloff(focusRange: number): number {
  return Math.max(0.05, (1 - clamp(focusRange, LENS_BLUR_LIMITS.focusRange.min, LENS_BLUR_LIMITS.focusRange.max)) / 2);
}

function polygonRadius(theta: number, blades: number, rotation: number): number {
  if (blades < 3) return 1;
  const sector = (2 * Math.PI) / blades;
  let local = (theta - rotation) % sector;
  if (local < 0) local += sector;
  return Math.cos(Math.PI / blades) / Math.cos(local - Math.PI / blades);
}

function insideAperture(theta: number, radius: number, aperture: ApertureShape): boolean {
  const roundness = clamp(aperture.roundness, 0, 1);
  const limit = roundness + (1 - roundness) * polygonRadius(theta, aperture.blades, aperture.rotation);
  return radius <= limit;
}

/**
 * Tap cell radius in pixels for a CoC radius: an area-uniform aperture PSF with
 * `taps` samples has one sample per `pi * R^2 / taps` px^2, i.e. a cell radius of
 * `R * sqrt(pi / taps)`. This is the gather's effective sample spacing, and the
 * footprint the prefilter has to cover.
 */
export function psfCellPx(cocPx: number, taps: number): number {
  return Math.max(0, finite(cocPx, 0)) * Math.sqrt(Math.PI / Math.max(1, Math.floor(finite(taps, 1))));
}

/**
 * Mip level for the CoC-aware source prefilter (fractional: GPUs sample two
 * levels trilinearly). 0 means "no prefilter" and is returned for every CoC
 * whose scaled footprint is at most one texel, so small-CoC frames keep the
 * baseline gather exactly.
 */
export function psfPrefilterLevel(
  cocPx: number,
  taps: number,
  maxLevel = PSF_PREFILTER_MAX_LEVEL,
): number {
  const cell = psfCellPx(cocPx, taps) * PSF_PREFILTER_FOOTPRINT;
  if (!(cell > 1)) return 0;
  return Math.min(Math.max(0, maxLevel), Math.log2(cell));
}

/** LOD in the actual source texel grid (scene, plate or tile crop). */
export function planPrefilterLevel(
  source: { width: number; height: number },
  cocShortSide: number,
  tapCount: number,
  maxLevel = PSF_PREFILTER_MAX_LEVEL,
): number {
  const shortSide = Math.min(source.width, source.height);
  const usable = Math.max(0, Math.min(maxLevel, Math.floor(Math.log2(Math.max(1, shortSide)))));
  return psfPrefilterLevel(cocShortSide * shortSide, tapCount, usable);
}

/**
 * Deterministic area-uniform golden-angle samples filtered by the aperture
 * polygon. Offsets are in unit CoC radius; the surviving weights sum to one.
 */
export function apertureTapWeights(aperture: ApertureShape, taps = MAX_TAPS): PsfTap[] {
  const count = Math.max(1, Math.min(MAX_TAPS, Math.floor(taps)));
  const offsets: PsfTap[] = [];
  for (let index = 0; index < count; index++) {
    const radius = Math.sqrt((index + 0.5) / count);
    const theta = index * GOLDEN_ANGLE;
    if (!insideAperture(theta, radius, aperture)) continue;
    offsets.push({ offset: { x: radius * Math.cos(theta), y: radius * Math.sin(theta) }, weight: 1 });
  }
  if (offsets.length === 0) return [{ offset: { x: 0, y: 0 }, weight: 1 }];
  const norm = 1 / offsets.length;
  for (const tap of offsets) tap.weight = norm;
  return offsets;
}

/** Packs taps into the 64x1 RGBA32F texture consumed by the gather shader. */
export function psfTextureData(taps: readonly PsfTap[]): Float32Array {
  if (taps.length > PSF_TEXTURE_WIDTH) {
    throw new Error(`Lens blur PSF supports at most ${PSF_TEXTURE_WIDTH} taps`);
  }
  const data = new Float32Array(PSF_TEXTURE_WIDTH * 4);
  taps.forEach((tap, index) => {
    data[index * 4] = tap.offset.x;
    data[index * 4 + 1] = tap.offset.y;
    data[index * 4 + 2] = tap.weight;
  });
  return data;
}

/** Short-side normalized radial depth: 0 at center, 1 at the farthest corner. */
export function proceduralDepth(x: number, y: number, width: number, height: number): number {
  const shortSide = Math.min(width, height);
  if (shortSide <= 0) return 0;
  const sx = (x - 0.5) * (width / shortSide);
  const sy = (y - 0.5) * (height / shortSide);
  const maxRadius = 0.5 * Math.hypot(width / shortSide, height / shortSide);
  return clamp(Math.hypot(sx, sy) / maxRadius, 0, 1);
}

export function circleOfConfusion(depth: number, state: LensBlurState): number {
  const range = clamp(state.focusRange, 0, 1);
  const delta = Math.abs(depth - clamp(state.focusPlane, 0, 1)) - range / 2;
  const t = smoothstep(0, 1, delta / focusFalloff(range));
  return lensBlurMaxCoc(state.aperture) * t;
}

export type BokehQuality = LensBlurQuality;

/**
 * Tap budget policy ported from the PoC: circles of confusion cross
 * domain-equivalent pixel radii, so the tier follows CoC pixels at the gather
 * resolution rather than output size. CoC < 0.75px is an exact identity.
 */
export function suggestTaps(
  maxCocShortSide: number,
  shortSidePx: number,
  quality: BokehQuality = 'export',
): number {
  const cocPx = Math.max(0, maxCocShortSide) * Math.max(1, shortSidePx);
  if (!(cocPx >= 0.75)) return 0;
  const preview = quality === 'preview';
  if (cocPx < 6) return preview ? 12 : 24;
  if (cocPx < 20) return preview ? 20 : 40;
  return preview ? 32 : 64;
}

function isGeometricMask(mask: MaskData): boolean {
  return mask.kind === 'brush' || mask.kind === 'linear' || mask.kind === 'radial';
}

/**
 * Enabled subject masks, or null when the state still uses the pre-corrective
 * depth model. Subject coverage is painted as 1 = subject (in focus).
 */
export function subjectMasksOf(state: LensBlurState): MaskData[] | null {
  const masks = Array.isArray(state.subjectMask) ? state.subjectMask : null;
  if (!masks || !masks.some((mask) => mask.enabled)) return null;
  for (const mask of masks) {
    if (mask.enabled && !isGeometricMask(mask)) {
      throw new Error('Depth masks support brush, linear and radial masks only');
    }
  }
  return masks;
}

export interface SubjectBlurMapping {
  /** Subject depth is 0; background depth is 1. */
  focusPlane: number;
  focusRange: number;
  falloff: number;
  maxCocShortSide: number;
  guardBand: number;
  guardStrength: number;
}

/**
 * Subject-focus mapping onto the frozen thin-lens model. Coverage c becomes
 * depth 1-c, the focus plane sits at the subject, and edgeFeather widens the
 * transition band (0 = crisp cut, 1 = soft). blurAmount scales the CoC but is
 * clamped to the frozen f/1 ceiling; haloSuppression scales the CP4 guard
 * strength (1 = CP4 behavior, 0 = guard off).
 */
export function subjectBlurMapping(state: LensBlurState): SubjectBlurMapping {
  const edgeFeather = finite(state.edgeFeather, LENS_BLUR_DEFAULTS.edgeFeather ?? 0.5);
  const haloSuppression = finite(state.haloSuppression, LENS_BLUR_DEFAULTS.haloSuppression ?? 1);
  const blurAmount = finite(state.blurAmount, LENS_BLUR_DEFAULTS.blurAmount ?? 1);
  const focusRange = 1 - clamp(edgeFeather, LENS_BLUR_LIMITS.edgeFeather.min, LENS_BLUR_LIMITS.edgeFeather.max);
  const maxCocShortSide = clamp(
    lensBlurMaxCoc(state.aperture) * clamp(blurAmount, 0, 2),
    0,
    MAX_COC_AT_F1,
  );
  return {
    focusPlane: 0,
    focusRange,
    falloff: focusFalloff(focusRange),
    maxCocShortSide,
    guardBand: DEPTH_GUARD_BAND,
    guardStrength: clamp(haloSuppression, LENS_BLUR_LIMITS.haloSuppression.min, LENS_BLUR_LIMITS.haloSuppression.max),
  };
}

/** Subject coverage (1 = in focus) inverted into the shader's depth field. */
export function rasterizeSubjectDepth(
  masks: readonly MaskData[] | null,
  width: number,
  height: number,
): Float32Array | null {
  if (!masks || !masks.some((mask) => mask.enabled)) return null;
  for (const mask of masks) {
    if (mask.enabled && !isGeometricMask(mask)) {
      throw new Error('Depth masks support brush, linear and radial masks only');
    }
  }
  const coverage = composeMaskStack(masks, width, height);
  for (let i = 0; i < coverage.length; i++) coverage[i] = 1 - coverage[i];
  return coverage;
}

/** Region slice of the subject depth field, evaluated in full-frame coordinates. */
export function rasterizeSubjectDepthRegion(
  masks: readonly MaskData[],
  frameWidth: number,
  frameHeight: number,
  region: MaskRegion,
  out?: Float32Array,
): Float32Array {
  const coverage = composeMaskStackRegion(masks, frameWidth, frameHeight, region, out);
  for (let i = 0; i < coverage.length; i++) coverage[i] = 1 - coverage[i];
  return coverage;
}

/**
 * Depth mask coverage is the depth field itself (0 near, 1 far). The frozen
 * flat stack composes with per-mask blend/opacity/invert. Luminance/color masks
 * need corrected pixels and are rejected here; depth masks use geometric masks.
 */
export function rasterizeDepthMask(
  masks: readonly MaskData[] | null,
  width: number,
  height: number,
): Float32Array | null {
  if (!masks || !masks.some((mask) => mask.enabled)) return null;
  for (const mask of masks) {
    if (mask.enabled && !isGeometricMask(mask)) {
      throw new Error('Depth masks support brush, linear and radial masks only');
    }
  }
  return composeMaskStack(masks, width, height);
}

/**
 * Procedural depth for a pixel sub-rect evaluated in full-frame coordinates, so
 * a tile's depth slice matches the same rows of the full-frame raster.
 */
export function proceduralDepthRegion(
  frameWidth: number,
  frameHeight: number,
  region: MaskRegion,
  out?: Float32Array,
): Float32Array {
  const count = region.width * region.height;
  const result = out && out.length === count ? out : new Float32Array(count);
  for (let y = 0; y < region.height; y++) {
    const v = (region.y + y + 0.5) / frameHeight;
    for (let x = 0; x < region.width; x++) {
      const u = (region.x + x + 0.5) / frameWidth;
      result[y * region.width + x] = proceduralDepth(u, v, frameWidth, frameHeight);
    }
  }
  return result;
}

/**
 * Per-tile depth: the mask stack rasterized in global coordinates, or the
 * procedural field when no geometric mask is enabled. Painted depth cannot be
 * null for a tile because the shader's procedural branch works in tile UVs.
 */
export function rasterizeDepthMaskRegion(
  masks: readonly MaskData[] | null,
  frameWidth: number,
  frameHeight: number,
  region: MaskRegion,
  out?: Float32Array,
): Float32Array {
  if (!masks || !masks.some((mask) => mask.enabled)) {
    return proceduralDepthRegion(frameWidth, frameHeight, region, out);
  }
  for (const mask of masks) {
    if (mask.enabled && !isGeometricMask(mask)) {
      throw new Error('Depth masks support brush, linear and radial masks only');
    }
  }
  return composeMaskStackRegion(masks, frameWidth, frameHeight, region, out);
}

function renderSize(
  outputWidth: number,
  outputHeight: number,
  halfRes: boolean,
  maxTextureSize: number,
): { width: number; height: number } {
  const scale = halfRes ? 0.5 : 1;
  let width = Math.max(1, Math.round(outputWidth * scale));
  let height = Math.max(1, Math.round(outputHeight * scale));
  if (width > maxTextureSize || height > maxTextureSize) {
    const fit = Math.min(maxTextureSize / width, maxTextureSize / height);
    width = Math.max(1, Math.floor(width * fit));
    height = Math.max(1, Math.floor(height * fit));
  }
  return { width, height };
}

export interface LensBlurPlanOptions {
  /**
   * Reusable depth-field buffer for the matte path. A slider drag re-plans on
   * every pointer event at the same size; handing in the previous buffer keeps
   * the plan from allocating a fresh Float32Array (canvas-sized, ~4 MB at
   * 1024²) per event, which on iOS is itself a crash pressure source.
   */
  depthBuffer?: Float32Array;
}

/**
 * Frozen CP4-02 seam: returns null when the stage is inert (disabled, exact
 * identity CoC, or a budget clamped to zero), so the renderer keeps the
 * unmodified path and neutral output stays byte-equal.
 *
 * WO-HF-01.3: `alpha` is the subject matte. When present it replaces the depth
 * field and turns on the FG/BG separation + composite path. Without a matte the
 * only depth sources are the legacy subject guide / depth mask carried by old
 * recipes; a frame with neither stays inert (no procedural radial fallback).
 */
export function planLensBlur(
  state: LensBlurState,
  outputSize: { width: number; height: number },
  capability: LensBlurCapability,
  alpha?: AlphaMatte | null,
  options: LensBlurPlanOptions = {},
): LensBlurPlan | null {
  const { width: outputWidth, height: outputHeight } = outputSize;
  if (
    !Number.isInteger(outputWidth) ||
    !Number.isInteger(outputHeight) ||
    outputWidth <= 0 ||
    outputHeight <= 0
  ) {
    throw new Error('Invalid lens blur output size');
  }
  const maxTextureSize = Math.floor(finite(capability?.maxTextureSize, 0));
  if (maxTextureSize <= 0) throw new Error('Invalid lens blur capability');
  if (isNeutralLensBlur(state)) return null;

  const normalized = normalizeLensBlur(state);
  const matte = normalizeAlphaMatte(alpha);
  const subjectMask = matte ? null : subjectMasksOf(normalized);
  const hasLegacyDepth =
    !!normalized.depthMask && normalized.depthMask.some((mask) => mask.enabled);
  if (!matte && !subjectMask && !hasLegacyDepth) return null;
  const subject = subjectMask ? subjectBlurMapping(normalized) : null;
  const aperture = apertureFromState(normalized);
  const mapped = matte ? subjectBlurMapping(normalized) : subject;
  const maxCocShortSide = mapped ? mapped.maxCocShortSide : lensBlurMaxCoc(normalized.aperture);
  const focusPlane = mapped ? mapped.focusPlane : normalized.focusPlane;
  const focusRange = mapped ? mapped.focusRange : normalized.focusRange;
  const falloff = mapped ? mapped.falloff : focusFalloff(normalized.focusRange);
  if (!mapped) {
    const maxDepthDelta = Math.max(normalized.focusPlane, 1 - normalized.focusPlane) - normalized.focusRange / 2;
    if (maxDepthDelta <= 0) return null;
  }
  const halfRes = normalized.quality === 'preview';
  const { width, height } = renderSize(outputWidth, outputHeight, halfRes, maxTextureSize);
  const shortSidePx = Math.min(width, height);
  const maxCocPx = maxCocShortSide * shortSidePx;

  let budget = suggestTaps(maxCocShortSide, shortSidePx, normalized.quality);
  if (capability.maxTaps !== undefined) {
    budget = Math.min(budget, Math.max(0, Math.floor(finite(capability.maxTaps, 0))));
  }
  if (budget < 2) return null;

  const taps = apertureTapWeights(aperture, budget);
  if (taps.length < 2) return null;

  // Reuse the caller's depth scratch when it is large enough: a preview plan is
  // half-resolution, so the viewport keeps one canvas-sized buffer and hands in a
  // slice of exactly this plan's grid.
  const gridPixels = width * height;
  const depthBuffer =
    options.depthBuffer && options.depthBuffer.length >= gridPixels
      ? options.depthBuffer.subarray(0, gridPixels)
      : undefined;
  const depth = matte
    ? alphaDepthField(matte, width, height, depthBuffer)
    : subjectMask
      ? rasterizeSubjectDepth(subjectMask, width, height)
      : rasterizeDepthMask(normalized.depthMask, width, height);

  return {
    quality: normalized.quality,
    outputWidth,
    outputHeight,
    width,
    height,
    halfRes,
    aperture: normalized.aperture,
    focusPlane,
    focusRange,
    falloff,
    maxCocShortSide,
    maxCocPx,
    taps: taps.length,
    tapCount: taps.length,
    psf: psfTextureData(taps),
    depth,
    // The plate already excludes foreground colour, so the CP4 depth guard is
    // redundant on the matte path; legacy depth guides keep it.
    guardBand: mapped ? mapped.guardBand : DEPTH_GUARD_BAND,
    guardStrength: matte ? 0 : mapped ? mapped.guardStrength : DEPTH_GUARD_STRENGTH,
    highlightBoost: normalized.highlightBoost,
    alpha: matte,
    alphaMode: !!matte,
    alphaRect: [0, 0, 1, 1],
  };
}

function sampleBilinear(
  src: Float32Array,
  width: number,
  height: number,
  u: number,
  v: number,
  out: number[],
): void {
  const x = clamp(u * width - 0.5, 0, width - 1);
  const y = clamp(v * height - 0.5, 0, height - 1);
  const x0 = Math.floor(x);
  const y0 = Math.floor(y);
  const x1 = Math.min(width - 1, x0 + 1);
  const y1 = Math.min(height - 1, y0 + 1);
  const fx = x - x0;
  const fy = y - y0;
  const i00 = (y0 * width + x0) * 4;
  const i10 = (y0 * width + x1) * 4;
  const i01 = (y1 * width + x0) * 4;
  const i11 = (y1 * width + x1) * 4;
  for (let c = 0; c < 4; c++) {
    const top = src[i00 + c] * (1 - fx) + src[i10 + c] * fx;
    const bottom = src[i01 + c] * (1 - fx) + src[i11 + c] * fx;
    out[c] = top * (1 - fy) + bottom * fy;
  }
}

interface MipLevel {
  data: Float32Array;
  width: number;
  height: number;
}

/** Box-filtered 2x2 mip chain, mirroring `GL_LINEAR_MIPMAP_LINEAR` generation. */
function buildMipChain(src: Float32Array, width: number, height: number, levels: number): MipLevel[] {
  const mips: MipLevel[] = [{ data: src, width, height }];
  for (let level = 1; level <= levels; level++) {
    const previous = mips[level - 1];
    const w = Math.max(1, previous.width >> 1);
    const h = Math.max(1, previous.height >> 1);
    const data = new Float32Array(w * h * 4);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const x0 = Math.min(previous.width - 1, x * 2);
        const x1 = Math.min(previous.width - 1, x * 2 + 1);
        const y0 = Math.min(previous.height - 1, y * 2);
        const y1 = Math.min(previous.height - 1, y * 2 + 1);
        const i00 = (y0 * previous.width + x0) * 4;
        const i10 = (y0 * previous.width + x1) * 4;
        const i01 = (y1 * previous.width + x0) * 4;
        const i11 = (y1 * previous.width + x1) * 4;
        for (let c = 0; c < 4; c++) {
          data[(y * w + x) * 4 + c] =
            (previous.data[i00 + c] + previous.data[i10 + c] + previous.data[i01 + c] + previous.data[i11 + c]) * 0.25;
        }
      }
    }
    mips.push({ data, width: w, height: h });
  }
  return mips;
}

/** Trilinear fetch across the prefilter chain (`level` may be fractional). */
function sampleMip(
  mips: readonly MipLevel[],
  level: number,
  u: number,
  v: number,
  out: number[],
): void {
  const clamped = Math.max(0, Math.min(mips.length - 1, level));
  const low = Math.floor(clamped);
  const high = Math.min(mips.length - 1, low + 1);
  const frac = clamped - low;
  sampleBilinear(mips[low].data, mips[low].width, mips[low].height, u, v, out);
  if (frac <= 1e-4 || high === low) return;
  const other = [0, 0, 0, 0];
  sampleBilinear(mips[high].data, mips[high].width, mips[high].height, u, v, other);
  for (let c = 0; c < 4; c++) out[c] = out[c] * (1 - frac) + other[c] * frac;
}

function depthAt(
  depth: Float32Array,
  width: number,
  height: number,
  u: number,
  v: number,
): number {
  const x = clamp(u * width - 0.5, 0, width - 1);
  const y = clamp(v * height - 0.5, 0, height - 1);
  const x0 = Math.floor(x);
  const y0 = Math.floor(y);
  const x1 = Math.min(width - 1, x0 + 1);
  const y1 = Math.min(height - 1, y0 + 1);
  const fx = x - x0;
  const fy = y - y0;
  const top = depth[y0 * width + x0] * (1 - fx) + depth[y0 * width + x1] * fx;
  const bottom = depth[y1 * width + x0] * (1 - fx) + depth[y1 * width + x1] * fx;
  return top * (1 - fy) + bottom * fy;
}

/** Decode the packed PSF so the CPU reference uses the exact texels the GPU uploads. */
function tapsFromPsf(plan: LensBlurPlan): PsfTap[] {
  const count = Math.min(plan.tapCount, plan.taps, PSF_TEXTURE_WIDTH);
  const taps: PsfTap[] = [];
  for (let i = 0; i < count; i++) {
    taps.push({
      offset: { x: plan.psf[i * 4], y: plan.psf[i * 4 + 1] },
      weight: plan.psf[i * 4 + 2],
    });
  }
  return taps;
}

/**
 * CPU reference gather. Pixels with effectively zero CoC are copied exactly so
 * the identity path is bit-stable. The depth-discontinuity guard down-weights
 * taps whose depth differs from the center pixel, which suppresses the colored
 * halos a plain gather produces across foreground/background edges.
 */
export function blurRgbaReference(
  src: Float32Array,
  width: number,
  height: number,
  plan: LensBlurPlan,
  options: { guard?: boolean; prefilter?: boolean } = {},
): Float32Array {
  if (src.length !== width * height * 4) throw new Error('RGBA buffer size mismatch');
  if (width !== plan.width || height !== plan.height) throw new Error('Lens plan size mismatch');
  const useGuard = options.guard !== false && plan.guardStrength > 0;
  const aspect = width / height;
  const scaleU = Math.max(1, aspect);
  const scaleV = Math.max(1, 1 / aspect);
  const guardBand = Math.max(plan.guardBand, 1e-4);
  const boost = plan.highlightBoost;
  const guardDepth = plan.relativeDepth ?? plan.depth;
  const alphaGuard = plan.alphaMode && plan.alpha ? clamp(finite(plan.alphaGuard, 0), 0, 1) : 0;
  const taps = tapsFromPsf(plan);
  const out = new Float32Array(src.length);
  const sample = [0, 0, 0, 0];
  // The reference consumes linear-light RGB. Prefilter uses this array's grid.
  const shortSide = Math.min(width, height);
  const maxLevel = Math.max(
    0,
    Math.min(PSF_PREFILTER_MAX_LEVEL, Math.floor(Math.log2(Math.max(1, shortSide)))),
  );
  const mips =
    options.prefilter !== false &&
    maxLevel > 0 &&
    psfPrefilterLevel(plan.maxCocShortSide * shortSide, plan.tapCount, maxLevel) > 0
      ? buildMipChain(src, width, height, maxLevel)
      : null;

  for (let y = 0; y < height; y++) {
    const v = (y + 0.5) / height;
    for (let x = 0; x < width; x++) {
      const u = (x + 0.5) / width;
      const index = (y * width + x) * 4;
      const centerDepth = plan.depth
        ? plan.depth[y * width + x]
        : proceduralDepth(u, v, width, height);
      const coc = focusCoc(centerDepth, plan);
      if (coc < 1e-5) {
        out[index] = src[index];
        out[index + 1] = src[index + 1];
        out[index + 2] = src[index + 2];
        out[index + 3] = src[index + 3];
        continue;
      }
      const du = coc / scaleU;
      const dv = coc / scaleV;
      const prefilterLevel = mips ? planPrefilterLevel({ width, height }, coc, plan.tapCount, maxLevel) : 0;
      const centerAlpha = alphaGuard > 0 && plan.alpha ? sampleAlpha(plan.alpha, u, v) : 0;
      let r = 0;
      let g = 0;
      let b = 0;
      let total = 0;
      for (const tap of taps) {
        const su = u + tap.offset.x * du;
        const sv = v + tap.offset.y * dv;
        if (mips && prefilterLevel > 0) sampleMip(mips, prefilterLevel, su, sv, sample);
        else sampleBilinear(src, width, height, su, sv, sample);
        let weight = tap.weight;
        if (useGuard && guardDepth) {
          const tapDepth = depthAt(guardDepth, width, height, su, sv);
          const centerGuardDepth = guardDepth[y * width + x];
          const separation = plan.relativeDepth ? centerGuardDepth - tapDepth : Math.abs(centerGuardDepth - tapDepth);
          weight *= 1 - plan.guardStrength * smoothstep(guardBand * 0.5, guardBand, separation);
        }
        // WO-HF-02 · WO-03 alpha tap guard — mirrors the shader branch exactly,
        // so the CPU reference and the WebGL gather stay the same curve.
        if (alphaGuard > 0 && plan.alpha) {
          const tapAlpha = sampleAlpha(plan.alpha, su, sv);
          weight *= 1 - alphaGuard * smoothstep(0.2, 0.8, Math.abs(tapAlpha - centerAlpha));
        }
        if (boost > 0) {
          const luma = 0.2126 * sample[0] + 0.7152 * sample[1] + 0.0722 * sample[2];
          weight *= 1 + boost * luma * luma * luma * luma;
        }
        r += sample[0] * weight;
        g += sample[1] * weight;
        b += sample[2] * weight;
        total += weight;
      }
      if (total <= EPSILON) {
        out[index] = src[index];
        out[index + 1] = src[index + 1];
        out[index + 2] = src[index + 2];
      } else {
        out[index] = r / total;
        out[index + 1] = g / total;
        out[index + 2] = b / total;
      }
      out[index + 3] = src[index + 3];
    }
  }
  return out;
}

function focusCoc(depth: number, plan: LensBlurPlan): number {
  const delta = Math.abs(depth - plan.focusPlane) - plan.focusRange / 2;
  return plan.maxCocShortSide * smoothstep(0, 1, delta / plan.falloff);
}

/**
 * GLSL ES 3.00 gather. Bind u_q02_lens_scene to the graded corrected image,
 * u_q02_lens_psf to the plan.psf 64x1 RGBA32F texture and (when the plan has a
 * depth map) u_q02_lens_depth to an R32F/FLOAT texture of plan.depth; set
 * u_q02_lens_use_depth = 1 in that case, 0 for the legacy radial field.
 * UVs are in the scene texture's space (no y flip inside the chunk).
 *
 * WO-HF-01.3 alpha mode (u_q02_lens_alpha_mode = 1): taps read the background
 * plate (u_q02_lens_plate, rgb = background estimate, a = evidence weight) so
 * subject colour is never gathered into the bokeh, and the final colour is
 * alpha-composited over the sharp scene with the matte sampled through
 * u_q02_lens_alpha_rect (frame-space UV rect for tiled crops).
 */
export const LENS_BLUR_FRAGMENT = /* glsl */ `
uniform sampler2D u_q02_lens_scene;
uniform sampler2D u_q02_lens_psf;
uniform sampler2D u_q02_lens_depth;
uniform sampler2D u_q02_lens_plate;
uniform sampler2D u_q02_lens_alpha;
uniform vec4 u_q02_lens_alpha_rect;
uniform int u_q02_lens_alpha_mode;
uniform int u_q02_lens_alpha_composite;
uniform int u_q02_lens_plate_mode;
uniform int u_q02_lens_taps;
uniform int u_q02_lens_use_depth;
uniform bool u_q02_lens_guard_relative_depth;
uniform float u_q02_lens_aspect;
uniform float u_q02_lens_focus_plane;
uniform float u_q02_lens_focus_range;
uniform float u_q02_lens_falloff;
uniform float u_q02_lens_max_coc;
uniform vec4 u_q02_lens_guard;
uniform float u_q02_lens_highlight_boost;
uniform float u_q02_lens_alpha_guard;
// WO-HF-06.1 — CoC-aware source prefilter: x = tap cell radius per unit CoC at
// source texels, y = highest valid mip, z = source short side in texels.
uniform vec3 u_q02_lens_prefilter;
uniform vec3 u_q02_lens_plate_prefilter;
uniform sampler2D u_q02_lens_boundary;
uniform float u_q02_lens_boundary_scale;
uniform int u_q02_lens_mode;
uniform sampler2D u_stamp;
uniform bool u_stamp_enabled;
uniform vec4 u_stamp_rect;
uniform vec2 u_frame_size;
uniform vec2 u_tile_origin;
uniform vec2 u_tile_size;
uniform bool u_tile_enabled;

vec2 q02_lens_depth(vec2 uv) {
  if (u_q02_lens_use_depth == 1) return texture(u_q02_lens_depth, uv).rg;
  vec2 scale = vec2(max(1.0, u_q02_lens_aspect), max(1.0, 1.0 / u_q02_lens_aspect));
  vec2 p = (uv - 0.5) * scale;
  float maxRadius = 0.5 * length(scale);
  return vec2(clamp(length(p) / maxRadius, 0.0, 1.0));
}

float q02_lens_alpha(vec2 uv) {
  vec2 frame = mix(u_q02_lens_alpha_rect.xy, u_q02_lens_alpha_rect.zw, clamp(uv, 0.0, 1.0));
  return texture(u_q02_lens_alpha, frame).r;
}

// The plate stores (linear RGB * validity, validity) at every level.
vec3 q02_lens_source(vec3 fallback, vec2 uv, float lod) {
  vec4 plate = textureLod(u_q02_lens_plate, uv, lod);
  if (plate.a <= 0.001 && lod > 0.0) plate = textureLod(u_q02_lens_plate, uv, 0.0);
  return plate.a > 0.001 ? plate.rgb / plate.a : fallback;
}

float q02_lens_lod(float coc, vec3 prefilter) {
  if (prefilter.y <= 0.0) return 0.0;
  float footprint = coc * prefilter.z * prefilter.x;
  return clamp(log2(max(footprint, 1e-4)), 0.0, prefilter.y);
}

float q02_lens_scene_lod(vec2 uv, float lod) {
  if (lod <= 0.0 || u_q02_lens_boundary_scale <= 0.0) return lod;
  float distance = textureLod(u_q02_lens_boundary, uv, 0.0).r * 255.0;
  // Include bilinear support at both trilinear levels. Round the limit down
  // so the wider level cannot pull in texels across the guide boundary.
  float support = (distance - 1.5) * u_q02_lens_boundary_scale * 0.5;
  return min(lod, floor(log2(max(support, 1.0))));
}

float q02_lens_coc(float depth) {
  float delta = abs(depth - u_q02_lens_focus_plane) - u_q02_lens_focus_range * 0.5;
  return u_q02_lens_max_coc * smoothstep(0.0, 1.0, delta / u_q02_lens_falloff);
}

vec3 q02_lens_blur(vec3 color, vec2 uv) {
  if (u_q02_lens_taps < 2) return color;
  vec2 centerDepth = q02_lens_depth(uv);
  float coc = q02_lens_coc(centerDepth.r);
  float centerGuardDepth = u_q02_lens_guard_relative_depth ? centerDepth.g : centerDepth.r;
  if (coc < 1e-5) return color;
  vec2 scale = vec2(max(1.0, u_q02_lens_aspect), max(1.0, 1.0 / u_q02_lens_aspect));
  vec2 step_uv = coc / scale;
  float band = max(u_q02_lens_guard.x, 1e-4);
  float centerAlpha = u_q02_lens_alpha_mode == 1 ? q02_lens_alpha(uv) : 0.0;
  bool usePlate = u_q02_lens_alpha_mode == 1 && u_q02_lens_plate_mode == 1 &&
    (u_q02_lens_alpha_composite == 1 || centerAlpha < 0.25);
  vec3 activePrefilter = usePlate ? u_q02_lens_plate_prefilter : u_q02_lens_prefilter;
  float lod = q02_lens_lod(coc, activePrefilter);
  if (u_q02_lens_mode == 2 && u_q02_lens_prefilter.y > 0.0) {
    float cocPx = coc * u_q02_lens_prefilter.z;
    if (cocPx > 10.0) {
      float floorLod = min(u_q02_lens_prefilter.y, log2(max(1.0, cocPx * 0.16)));
      lod = max(lod, min(activePrefilter.y, floorLod));
    }
  }
  bool checkBoundary = !usePlate && lod > 0.0 && u_q02_lens_boundary_scale > 0.0;
  bool checkAlpha = u_q02_lens_alpha_mode == 1 && u_q02_lens_alpha_guard > 0.0;
  if ((checkBoundary || checkAlpha) && u_q02_lens_boundary_scale > 0.0) {
    float distance = textureLod(u_q02_lens_boundary, uv, 0.0).r * 255.0;
    float radius = coc * u_q02_lens_prefilter.z;
    float safeRadius = (distance - 1.5) * u_q02_lens_boundary_scale;
    checkBoundary = checkBoundary && safeRadius <= radius + 2.0 * exp2(ceil(lod));
    // The distance map marks every intermediate alpha (6..249), and both
    // sides of any binary jump. Keep a further texel of margin for matte
    // bilinear sampling. On either certified plateau the alpha weight is one.
    bool plateau = u_q02_lens_guard.w > 0.0 &&
      (centerAlpha <= 5.0 / 255.0 || centerAlpha >= 250.0 / 255.0);
    checkAlpha = checkAlpha && (!plateau || safeRadius - u_q02_lens_boundary_scale <= radius);
  }
  vec3 sum = vec3(0.0);
  float total = 0.0;
  for (int i = 0; i < 64; i++) {
    if (i >= u_q02_lens_taps) break;
    vec4 tap = texelFetch(u_q02_lens_psf, ivec2(i, 0), 0);
    vec2 suv = uv + tap.xy * step_uv;
    vec3 sampled = usePlate
      ? q02_lens_source(color, suv, lod)
      : textureLod(u_q02_lens_scene, suv, checkBoundary ? q02_lens_scene_lod(suv, lod) : lod).rgb;
    float weight = tap.z;
    if (u_q02_lens_guard.y > 0.0 && u_q02_lens_use_depth == 1) {
      vec2 tapDepth = texture(u_q02_lens_depth, suv).rg;
      float tapGuardDepth = u_q02_lens_guard_relative_depth ? tapDepth.g : tapDepth.r;
      // Prevent foreground leaking into farther pixels. A defocused near edge
      // can still gather the farther scene instead of keeping a hard cut-out.
      float separation = centerGuardDepth - tapGuardDepth;
      if (!u_q02_lens_guard_relative_depth) separation = abs(separation);
      weight *= 1.0 - u_q02_lens_guard.y * smoothstep(band * 0.5, band, separation);
    }
    // WO-HF-02 · WO-03: alpha tap rejection. A tap that lands on the other
    // side of the subject boundary contributes nothing, so the gather cannot
    // smear subject colour outward (halo, ghosting) or background colour
    // inward.
    if (checkAlpha) {
      float tapAlpha = q02_lens_alpha(suv);
      weight *= 1.0 - u_q02_lens_alpha_guard * smoothstep(0.2, 0.8, abs(tapAlpha - centerAlpha));
    }
    if (u_q02_lens_highlight_boost > 0.0) {
      float luma = dot(sampled, vec3(0.2126, 0.7152, 0.0722));
      float boosted = luma * luma;
      weight *= 1.0 + u_q02_lens_highlight_boost * boosted * boosted;
    }
    sum += sampled * weight;
    total += weight;
  }
  return total > 0.0 ? sum / total : color;
}

vec3 q02_lens_composite(vec3 scene, vec2 uv) {
  // Subject mode composites the sharp scene back under the matte; depth mode
  // leaves the CoC curve in charge of sharpness (WO-HF-02 · WO-03).
  if (u_q02_lens_alpha_mode == 1 && u_q02_lens_alpha_composite == 1) {
    float a = clamp(q02_lens_alpha(uv), 0.0, 1.0);
    if (a >= 1.0) return scene;
    return mix(q02_lens_blur(scene, uv), scene, a);
  }
  return q02_lens_blur(scene, uv);
}

vec4 q02_lens_stamp(vec4 rgba, vec2 frameCoordUv) {
  if (u_stamp_enabled) {
    vec2 framePx = u_tile_enabled ? (u_tile_origin + frameCoordUv * u_tile_size) : (frameCoordUv * u_frame_size);
    vec2 stampUV = (framePx - u_stamp_rect.xy) / u_stamp_rect.zw;
    if (all(greaterThanEqual(stampUV, vec2(0.0))) && all(lessThanEqual(stampUV, vec2(1.0)))) {
      vec4 stamp = texture(u_stamp, stampUV);
      rgba.rgb = mix(clamp(rgba.rgb, 0.0, 1.0), stamp.rgb, stamp.a);
      rgba.a = stamp.a + rgba.a * (1.0 - stamp.a);
    }
  }
  return rgba;
}
`;

/**
 * GLSL ES 3.00 seed/refine pass for the background plate. The scene and alpha
 * textures are sampled in the gather's scene space (v flipped once by the
 * caller), and the output target keeps that same orientation so the gather can
 * sample it with the same uv. Mode 2 reduces validity-weighted scene texels
 * to plate resolution. Mode 1 builds a background neighborhood, and mode 0
 * propagates that estimate inward so regions without evidence are filled
 * from its surroundings instead of borrowing foreground colour.
 */
export const LENS_PLATE_FRAGMENT = /* glsl */ `
uniform sampler2D u_q02_plate_scene;
uniform sampler2D u_q02_plate_alpha;
uniform sampler2D u_q02_plate_prev;
uniform vec4 u_q02_plate_alpha_rect;
uniform vec2 u_q02_plate_texel;
uniform float u_q02_plate_radius;
uniform int u_q02_plate_seed;

float q02_plate_alpha(vec2 uv) {
  vec2 frame = mix(u_q02_plate_alpha_rect.xy, u_q02_plate_alpha_rect.zw, clamp(uv, 0.0, 1.0));
  return texture(u_q02_plate_alpha, frame).r;
}

vec4 q02_plate_texel(ivec2 texel, ivec2 size) {
  vec2 uv = (vec2(texel) + 0.5) / vec2(size);
  // Weight each scene texel before interpolation can import foreground color.
  float validity = clamp((0.25 - q02_plate_alpha(uv)) / 0.25, 0.0, 1.0);
  if (validity <= 0.004) return vec4(0.0);
  return vec4(texelFetch(u_q02_plate_scene, texel, 0).rgb * validity, validity);
}

vec4 q02_plate_downsample() {
  ivec2 size = textureSize(u_q02_plate_scene, 0);
  vec2 scale = vec2(size) * u_q02_plate_texel;
  vec2 lo = floor(gl_FragCoord.xy) * scale;
  vec2 hi = (floor(gl_FragCoord.xy) + 1.0) * scale;
  ivec2 start = ivec2(floor(lo));
  vec4 sum = vec4(0.0);
  // Plate dimensions are ceil(scene / 2). A footprint spans at most three texels.
  for (int y = 0; y < 3; y++) {
    for (int x = 0; x < 3; x++) {
      ivec2 texel = start + ivec2(x, y);
      vec2 weight = max(vec2(0.0), min(hi, vec2(texel + 1)) - max(lo, vec2(texel)));
      if (weight.x * weight.y > 0.0) {
        sum += q02_plate_texel(min(texel, size - 1), size) * weight.x * weight.y;
      }
    }
  }
  return sum / (scale.x * scale.y);
}

vec4 q02_plate_build(vec2 uv) {
  if (u_q02_plate_seed == 2) return q02_plate_downsample();
  if (u_q02_plate_seed == 1) {
    vec2 step_uv = u_q02_plate_radius * u_q02_plate_texel;
    vec3 sum = vec3(0.0);
    float total = 0.0;
    for (int i = 0; i < 16; i++) {
      float r = sqrt((float(i) + 0.5) / 16.0);
      float theta = float(i) * ${GOLDEN_ANGLE.toFixed(8)};
      vec2 offset = vec2(cos(theta), sin(theta)) * r * step_uv;
      vec4 offsetSample = textureLod(u_q02_plate_prev, uv + offset, 0.0);
      sum += offsetSample.rgb;
      total += offsetSample.a;
    }
    if (total <= 1e-6) return vec4(0.0);
    return vec4(sum, total) / 16.0;
  }
  vec4 current = texture(u_q02_plate_prev, uv);
  if (current.a > 0.0) return current;
  vec2 step_uv = max(1.0, u_q02_plate_radius) * u_q02_plate_texel;
  vec3 sum = vec3(0.0);
  float total = 0.0;
  for (int i = 0; i < 8; i++) {
    float theta = (float(i) / 8.0) * 6.28318530718;
    vec2 offset = vec2(cos(theta), sin(theta)) * step_uv;
    vec4 neighbour = texture(u_q02_plate_prev, clamp(uv + offset, vec2(0.0), vec2(1.0)));
    sum += neighbour.rgb;
    total += neighbour.a;
  }
  if (total <= 1e-6) return vec4(0.0);
  return vec4(sum, total) / 16.0;
}
`;
