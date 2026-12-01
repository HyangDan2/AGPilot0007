/**
 * WO-HF-02 · WO-03 — Hybrid Optical Engine.
 *
 * WO-01/O.3 lens blur takes its depth from the subject matte alone: coverage 0
 * is sharp, coverage 1 blurs. That cannot tell a chair beside the person (same
 * focal plane, not in the matte) from the building behind it, and it cannot blur
 * a plant that sits between the camera and the face.
 *
 * This module fuses the two signals the product already has:
 *
 *   Original → Subject Matte → Relative Depth Map → Focus Depth Selection →
 *   Circle of Confusion Map → Spatially Varying PSF → Alpha-aware Compositing →
 *   Final
 *
 *  - the **subject matte** (alpha, edge-refined by the existing pipeline) is the
 *    precise subject boundary. It selects the focus plane (the subject's own
 *    median depth), protects subject pixels from defocus, and drives the
 *    existing background-plate composite so no subject colour enters the bokeh;
 *  - the **relative depth map** (Depth Anything V2 Small, WO-02) is only an
 *    ordering signal: the per-pixel amount of defocus is derived from how far a
 *    pixel sits from the subject's focal plane, with different near/far slopes.
 *    It is never converted to metres;
 *  - the frozen thin-lens gather and the aperture PSF/bokeh kernel are reused
 *    unchanged. The CoC map is packed into the plan's depth channel as the exact
 *    inverse of the shader's `smoothstep` CoC curve, so the shipped renderer
 *    (WebGL) and the CPU reference (`blurRgbaReference`) reproduce the same
 *    spatially varying PSF without a second code path.
 *
 * Halo / ghosting / colour contamination are addressed on three levels:
 *  1. the background plate (existing) keeps subject colour out of the gather;
 *  2. alpha-aware tap rejection (`alphaGuard`) stops taps from straddling the
 *     subject boundary;
 *  3. subject-protected CoC keeps the matte's own pixels sharp even where the
 *     depth model disagrees by a few pixels at the silhouette.
 */
import {
  MAX_COC_AT_F1,
  apertureFromState,
  apertureTapWeights,
  lensBlurMaxCoc,
  psfTextureData,
  suggestTaps,
} from './lensBlur';
import { LENS_BLUR_DEFAULTS, normalizeLensBlur } from '../contracts/lensBlur';
import type { LensBlurCapability, LensBlurPlan, LensBlurState } from '../contracts/lensBlur';
import { normalizeAlphaMatte, resampleAlpha, sampleAlpha, type AlphaMatte } from './alphaMatte';
import { resampleDepthField, resampleDepthRegion, type DepthField } from './depthInference';

const clamp = (value: number, min: number, max: number): number => Math.min(max, Math.max(min, value));
const finite = (value: unknown, fallback: number): number =>
  typeof value === 'number' && Number.isFinite(value) ? value : fallback;

function smoothstep(edge0: number, edge1: number, value: number): number {
  if (edge1 - edge0 <= 1e-6) return value >= edge1 ? 1 : 0;
  const t = clamp((value - edge0) / (edge1 - edge0), 0, 1);
  return t * t * (3 - 2 * t);
}

/** Inverse of smoothstep(0,1,·): maps a CoC fraction back to its curve position. */
export function inverseSmoothstep(value: number): number {
  const c = clamp(value, 0, 1);
  return 0.5 - Math.sin(Math.asin(1 - 2 * c) / 3);
}

export const HYBRID_DEFAULTS = Object.freeze({
  /** Subject pixels at or above this coverage vote for the focus plane. */
  subjectThreshold: 0.6,
  /** Padding added on both sides of the subject's depth cluster, in relative depth. */
  subjectBandPadding: 0.03,
  /** A neighbouring bin joins the subject band while it holds this share of the peak. */
  clusterShare: 0.05,
  /** Narrowest in-focus band (a subject with no depth spread still gets a band). */
  minFocusRange: 0.04,
  /**
   * Widest automatic in-focus band. Kept tight on purpose: a matte that also
   * covers a foreground object (a plant in front of a face) has a huge depth
   * spread, and a band that followed it would put the whole scene in focus. The
   * robust MAD estimate below already ignores that tail; the cap is the belt.
   */
  maxFocusRange: 0.35,
  /** Band used when the matte found no subject (broad scene focus). */
  fallbackFocusRange: 0.2,
  /**
   * Slopes of the defocus ramp per side of the focus band. The near side ramps
   * faster: a foreground object is physically closer to the lens and separates
   * from the focus plane faster than a distant background does in a monocular
   * relative-depth field. This is what keeps FG and BG defocus visually distinct.
   */
  nearGain: 1.6,
  farGain: 1.0,
  /**
   * Relative-depth distance over which the CoC reaches its ceiling, as a share
   * of the scene's own span behind/ahead of the band. A fixed falloff saturates
   * a normal scene (everything past 0.2 depth is "maximum blur"), so the ramp is
   * fitted per photo to the p5/p95 of the relative depth field.
   */
  falloffScale: 0.6,
  /** Smallest/largest fitted ramp (relative depth units). */
  minFalloff: 0.05,
  maxFalloff: 0.4,
  /** How strongly the matte protects its own pixels from defocus (0..1). */
  subjectProtection: 0.9,
  /** Alpha-guard strength for tap rejection across the subject boundary. */
  alphaGuard: 0.85,
  /** Smoothing passes applied to the relative depth field (noise, speckle). */
  smoothingPasses: 1,
});

export interface FocusSelection {
  /** Relative depth of the focus plane: 0 = nearest, 1 = farthest. */
  depth: number;
  /** Full width of the in-focus band in relative depth units. */
  range: number;
  /** 10th / 90th percentile of the selected subject's depth. */
  subjectNear: number;
  subjectFar: number;
  /** 5th / 95th percentile of the whole field (the scene's own depth span). */
  sceneNear: number;
  sceneFar: number;
  /** Fitted defocus ramps for the near and far sides of the band. */
  nearFalloff: number;
  farFalloff: number;
  /** Share of the frame the matte covers (subject pixels that voted). */
  subjectCoverage: number;
  /** Where the focus plane came from: the subject, a manual slider, or a fallback. */
  source: 'subject' | 'manual' | 'fallback';
}

export interface FocusOptions {
  /** Manual focus point (relative depth); null/undefined = use the subject. */
  manualDepth?: number | null;
  /** Manual band width; null/undefined = derive from the subject's depth spread. */
  manualRange?: number | null;
  threshold?: number;
}

/** 256-bin histogram of a depth slice; enough for stable percentiles. */
const HISTOGRAM_BINS = 256;

function histogramPercentile(bins: Uint32Array, total: number, fraction: number): number {
  if (total <= 0) return 0;
  const target = Math.max(0, Math.min(total - 1, Math.round((total - 1) * fraction)));
  let seen = 0;
  for (let index = 0; index < bins.length; index++) {
    seen += bins[index];
    if (seen > target) return (index + 0.5) / bins.length;
  }
  return 1;
}

function collectHistogram(
  depth: DepthField,
  alpha: AlphaMatte | null,
  threshold: number,
): { bins: Uint32Array; total: number } {
  const bins = new Uint32Array(HISTOGRAM_BINS);
  const { width, height, data } = depth;
  let total = 0;
  for (let y = 0; y < height; y++) {
    const v = (y + 0.5) / height;
    for (let x = 0; x < width; x++) {
      const value = data[y * width + x];
      if (!Number.isFinite(value)) continue;
      if (alpha) {
        const coverage = sampleAlpha(alpha, (x + 0.5) / width, v);
        if (coverage < threshold) continue;
      }
      const bin = Math.min(HISTOGRAM_BINS - 1, Math.max(0, Math.floor(clamp(value, 0, 1) * HISTOGRAM_BINS)));
      bins[bin] += 1;
      total += 1;
    }
  }
  return { bins, total };
}

/**
 * Width of the densest contiguous depth cluster around the subject's peak.
 *
 * A percentile spread is the wrong tool here: a matte often includes a
 * foreground object (a plant in front of a face), and p10–p90 then stretches
 * across the whole frame, putting everything in focus. The band instead follows
 * the cluster the subject's own pixels form, expanding from the densest bin
 * while neighbouring bins still carry at least `minShare` of that peak. A plant
 * that reads as a separate cluster simply stays out of the band.
 */
function histogramClusterWidth(bins: Uint32Array, minShare: number): number {
  let peak = 0;
  let peakIndex = -1;
  for (let index = 0; index < bins.length; index++) {
    if (bins[index] > peak) {
      peak = bins[index];
      peakIndex = index;
    }
  }
  if (peakIndex < 0 || peak === 0) return 0;
  const floor = peak * minShare;
  let lo = peakIndex;
  let hi = peakIndex;
  while (lo > 0 && bins[lo - 1] >= floor) lo -= 1;
  while (hi < bins.length - 1 && bins[hi + 1] >= floor) hi += 1;
  return (hi - lo + 1) / bins.length;
}

/**
 * Selects the focus plane from the subject's own depth distribution.
 *
 * The median of the matte's pixels is the focus plane; the in-focus band is a
 * robust spread of those pixels (4×MAD + padding). That keeps a chair at the
 * person's plane and a cup held in front of the body inside the band, while a
 * foreground object the matte mistakenly swallowed lands outside it and still
 * blurs. The near/far defocus ramps are fitted to the scene's own p5/p95, so the
 * bokeh gradient follows the photo instead of saturating at a fixed distance.
 * A manual focus point overrides the plane; a frame where the matte found
 * nothing falls back to a broad scene focus and says so.
 */
export function selectFocusPlane(
  depth: DepthField,
  alpha: AlphaMatte | null,
  options: FocusOptions = {},
): FocusSelection {
  const threshold = clamp(finite(options.threshold, HYBRID_DEFAULTS.subjectThreshold), 0.05, 1);
  const matte = normalizeAlphaMatte(alpha);
  const pixels = depth.width * depth.height;
  let { bins, total } = matte
    ? collectHistogram(depth, matte, threshold)
    : { bins: new Uint32Array(HISTOGRAM_BINS), total: 0 };
  const coverage = pixels > 0 ? total / pixels : 0;
  let source: FocusSelection['source'] = 'subject';
  if (total < pixels * 0.01) {
    // No usable subject mask (the matte missed, or the frame has no subject):
    // use the near quarter of the whole frame instead of inventing a plane.
    const all = collectHistogram(depth, null, 0);
    bins = all.bins;
    total = all.total;
    source = 'fallback';
  }
  const derivedNear = histogramPercentile(bins, total, 0.1);
  const median = total > 0 ? histogramPercentile(bins, total, 0.5) : 0.5;
  const derivedFar = histogramPercentile(bins, total, 0.9);
  const cluster = histogramClusterWidth(bins, HYBRID_DEFAULTS.clusterShare);
  const spread = cluster + HYBRID_DEFAULTS.subjectBandPadding * 2;
  // Without a subject there is no plane to protect: centre the band on the
  // scene's median depth and widen it, so a frame the matte missed degrades to a
  // broad scene focus instead of "the nearest thing wins".
  const autoRange =
    source === 'fallback'
      ? clamp(spread, HYBRID_DEFAULTS.fallbackFocusRange, HYBRID_DEFAULTS.maxFocusRange)
      : clamp(spread, HYBRID_DEFAULTS.minFocusRange, HYBRID_DEFAULTS.maxFocusRange);

  const manualDepth = options.manualDepth;
  const manualRange = options.manualRange;
  const hasManualDepth = typeof manualDepth === 'number' && Number.isFinite(manualDepth);
  const hasManualRange = typeof manualRange === 'number' && Number.isFinite(manualRange);
  const focusDepth = hasManualDepth ? clamp(manualDepth, 0, 1) : clamp(median, 0, 1);
  const range = hasManualRange
    ? clamp(manualRange, HYBRID_DEFAULTS.minFocusRange, 1)
    : autoRange;

  // The scene's own depth span decides how fast defocus ramps on each side: a
  // corridor with a far wall should blur gradually, a shallow studio scene
  // quickly. Fitted from the whole field, not from the subject.
  const all = collectHistogram(depth, null, 0);
  const sceneNear = histogramPercentile(all.bins, all.total, 0.05);
  const sceneFar = histogramPercentile(all.bins, all.total, 0.95);
  const nearEdge = focusDepth - range / 2;
  const farEdge = focusDepth + range / 2;
  const nearFalloff = clamp(
    (nearEdge - sceneNear) * HYBRID_DEFAULTS.falloffScale,
    HYBRID_DEFAULTS.minFalloff,
    HYBRID_DEFAULTS.maxFalloff,
  );
  const farFalloff = clamp(
    (sceneFar - farEdge) * HYBRID_DEFAULTS.falloffScale,
    HYBRID_DEFAULTS.minFalloff,
    HYBRID_DEFAULTS.maxFalloff,
  );

  return {
    depth: focusDepth,
    range,
    subjectNear: derivedNear,
    subjectFar: derivedFar,
    sceneNear,
    sceneFar,
    nearFalloff,
    farFalloff,
    subjectCoverage: coverage,
    source: hasManualDepth ? 'manual' : source,
  };
}

/**
 * Light edge-preserving smoothing of the relative depth field: one separable
 * [1 2 1] pass. Removes the speckle the q4f16 graph leaves on flat surfaces
 * without moving real edges (a 3×3 support cannot shift a step by more than a
 * pixel), which keeps the CoC map free of salt-and-pepper bokeh.
 */
export function smoothDepthField(depth: DepthField, passes = HYBRID_DEFAULTS.smoothingPasses): DepthField {
  const { width, height } = depth;
  if (passes <= 0 || width < 3 || height < 3) return depth;
  const count = width * height;
  let current = Float32Array.from(depth.data);
  const scratch = new Float32Array(count);
  for (let pass = 0; pass < passes; pass++) {
    // Horizontal [1 2 1] / 4
    for (let y = 0; y < height; y++) {
      const row = y * width;
      for (let x = 0; x < width; x++) {
        const left = current[row + (x > 0 ? x - 1 : x)];
        const center = current[row + x];
        const right = current[row + (x < width - 1 ? x + 1 : x)];
        scratch[row + x] = (left + 2 * center + right) / 4;
      }
    }
    // Vertical [1 2 1] / 4, reading the horizontal pass and writing back into
    // the working buffer (a second scratch array would double plan memory).
    for (let y = 0; y < height; y++) {
      const row = y * width;
      const up = (y > 0 ? y - 1 : y) * width;
      const down = (y < height - 1 ? y + 1 : y) * width;
      for (let x = 0; x < width; x++) {
        current[row + x] = (scratch[up + x] + 2 * scratch[row + x] + scratch[down + x]) / 4;
      }
    }
  }
  return { width, height, data: current };
}

export interface CoCParams {
  /** CoC ceiling in short-side units (aperture × blur amount, f/1 proxy). */
  maxCoc: number;
  focusDepth: number;
  focusRange: number;
  nearGain: number;
  farGain: number;
  /** Fitted defocus ramps per side (relative depth units). */
  nearFalloff: number;
  farFalloff: number;
  subjectProtection: number;
}

export function cocParamsFor(
  focus: FocusSelection,
  options: {
    maxCoc: number;
    nearGain?: number;
    farGain?: number;
    nearFalloff?: number;
    farFalloff?: number;
    subjectProtection?: number;
  },
): CoCParams {
  return {
    maxCoc: Math.max(0, options.maxCoc),
    focusDepth: focus.depth,
    focusRange: focus.range,
    nearGain: Math.max(0.1, finite(options.nearGain, HYBRID_DEFAULTS.nearGain)),
    farGain: Math.max(0.1, finite(options.farGain, HYBRID_DEFAULTS.farGain)),
    nearFalloff: clamp(
      finite(options.nearFalloff, focus.nearFalloff),
      HYBRID_DEFAULTS.minFalloff / 2,
      HYBRID_DEFAULTS.maxFalloff * 2,
    ),
    farFalloff: clamp(
      finite(options.farFalloff, focus.farFalloff),
      HYBRID_DEFAULTS.minFalloff / 2,
      HYBRID_DEFAULTS.maxFalloff * 2,
    ),
    subjectProtection: clamp(finite(options.subjectProtection, HYBRID_DEFAULTS.subjectProtection), 0, 1),
  };
}

/** Signed defocus ramp position: 0 inside the band, 1+ at the ramp's ceiling. */
export function cocRamp(depth: number, params: CoCParams): { side: -1 | 0 | 1; amount: number } {
  const half = Math.max(0, params.focusRange) / 2;
  const nearEdge = params.focusDepth - half;
  const farEdge = params.focusDepth + half;
  if (depth < nearEdge) {
    return { side: -1, amount: ((nearEdge - depth) * params.nearGain) / params.nearFalloff };
  }
  if (depth > farEdge) {
    return { side: 1, amount: ((depth - farEdge) * params.farGain) / params.farFalloff };
  }
  return { side: 0, amount: 0 };
}

/** Defocus amount (0..1) for one relative depth, before the aperture scale. */
export function cocCurve(depth: number, params: CoCParams): number {
  return smoothstep(0, 1, cocRamp(depth, params).amount);
}

/**
 * Spatially varying CoC map. `alphaAt` (0..1 coverage at the same grid) protects
 * the subject: the matte's own pixels keep (almost) no defocus even where the
 * depth model disagrees by a few pixels at the silhouette, and the transition is
 * smooth because alpha itself is feathered by the matte refinement.
 */
export function buildCocField(
  depth: Float32Array,
  width: number,
  height: number,
  params: CoCParams,
  alphaAt?: Float32Array | null,
): Float32Array {
  const coc = new Float32Array(width * height);
  for (let index = 0; index < coc.length; index++) {
    const value = depth[index];
    if (!Number.isFinite(value)) continue;
    const ramp = cocRamp(value, params);
    let amount = smoothstep(0, 1, ramp.amount);
    if (alphaAt) {
      const coverage = alphaAt[index];
      // The matte protects the subject's *boundary* and its own focal plane:
      //  - a silhouette pixel (semi-transparent coverage) is always protected,
      //    because that is where a 1–3 px depth disagreement would show as halo;
      //  - a fully covered pixel is protected while it sits near the focus band,
      //    and left to the CoC curve once it is far from it — a plant in front
      //    of a face is in the matte but is not the subject plane, so it blurs.
      const edgeFactor = 4 * coverage * (1 - coverage);
      const proximity = 1 - smoothstep(0.6, 1.6, ramp.amount);
      const boundary = Math.max(edgeFactor, proximity * smoothstep(0.2, 0.9, coverage));
      if (coverage > 0) amount *= 1 - params.subjectProtection * clamp(boundary, 0, 1);
    }
    coc[index] = amount * params.maxCoc;
  }
  return coc;
}

/**
 * Packs a CoC map into the plan's depth channel.
 *
 * The frozen shader computes `coc = maxCoc * smoothstep(0, 1, (|d - focus| -
 * range/2) / falloff)`. Choosing focus = 0.5, range = 0, falloff = 0.5 gives
 * `coc = maxCoc * smoothstep(0, 1, 2|d - 0.5|)`, so storing
 * `d = 0.5 + 0.5 · smoothstep⁻¹(coc / maxCoc)` makes that same shader reproduce
 * any per-pixel CoC we want — the PSF gather, the tap table and the CPU reference
 * all stay exactly what they were. Values live in [0.5, 1], i.e. one side of the
 * focus plane, so LINEAR sampling of the depth texture interpolates monotonically.
 */
export function encodeCocField(coc: Float32Array, maxCoc: number): Float32Array {
  const encoded = new Float32Array(coc.length);
  if (!(maxCoc > 0)) {
    encoded.fill(0.5);
    return encoded;
  }
  for (let index = 0; index < coc.length; index++) {
    const amount = coc[index];
    encoded[index] = 0.5 + 0.5 * inverseSmoothstep(Number.isFinite(amount) ? amount / maxCoc : 0);
  }
  return encoded;
}

/** Decodes the packed channel back to CoC, exactly as the shader would read it. */
export function decodeCocField(encoded: Float32Array, maxCoc: number): Float32Array {
  const coc = new Float32Array(encoded.length);
  for (let index = 0; index < coc.length; index++) {
    coc[index] = maxCoc * smoothstep(0, 1, 2 * Math.abs(encoded[index] - 0.5));
  }
  return coc;
}

/** Plan-time CoC ceiling: aperture × blur amount, clamped to the f/1 proxy. */
export function hybridMaxCoc(state: LensBlurState): number {
  const blurAmount = clamp(finite(state.blurAmount, LENS_BLUR_DEFAULTS.blurAmount), 0, 2);
  return clamp(lensBlurMaxCoc(state.aperture) * blurAmount, 0, MAX_COC_AT_F1);
}

function gatherSize(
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

export interface HybridBlurOptions {
  /** Reusable scratch for the resampled depth (plan-time allocation guard). */
  depthBuffer?: Float32Array;
  /** Reusable scratch for the resampled alpha. */
  alphaBuffer?: Float32Array;
  focus?: FocusOptions;
}

export interface HybridBlurResult {
  plan: LensBlurPlan;
  focus: FocusSelection;
  /** CoC at gather resolution, short-side units. */
  coc: Float32Array;
  /** The packed channel uploaded as the depth texture (`plan.depth`). */
  encoded: Float32Array;
  /** Largest CoC actually reached (0 = the frame is fully in focus). */
  maxCocActual: number;
}

/**
 * Builds the depth-aware lens plan. Returns null when the hybrid stage cannot
 * say anything useful (no depth field, no defocus anywhere), so the caller can
 * fall back to the existing subject-matte plan instead of rendering a guess.
 */
export function planHybridLensBlur(
  state: LensBlurState,
  outputSize: { width: number; height: number },
  capability: LensBlurCapability,
  depth: DepthField | null | undefined,
  alpha?: AlphaMatte | null,
  options: HybridBlurOptions = {},
): HybridBlurResult | null {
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
  if (!depth || depth.data.length !== depth.width * depth.height || depth.width <= 0) return null;

  const normalized = normalizeLensBlur(state);
  if (!normalized.enabled) return null;
  const matte = normalizeAlphaMatte(alpha);
  const focus = selectFocusPlane(depth, matte, {
    manualDepth: options.focus?.manualDepth ?? normalized.depthFocus,
    manualRange: options.focus?.manualRange ?? normalized.depthFocusRange,
    threshold: options.focus?.threshold,
  });

  const halfRes = normalized.quality === 'preview';
  const { width, height } = gatherSize(outputWidth, outputHeight, halfRes, maxTextureSize);
  const shortSidePx = Math.min(width, height);
  const maxCocShortSide = hybridMaxCoc(normalized);
  if (!(maxCocShortSide > 0)) return null;

  const pixels = width * height;
  const depthBuffer =
    options.depthBuffer && options.depthBuffer.length >= pixels
      ? options.depthBuffer.subarray(0, pixels)
      : new Float32Array(pixels);
  // Resample straight to the gather grid: a single bilinear pass keeps the plan
  // O(pixels) and reuses the caller's scratch buffer across slider drags.
  const resampled = resampleDepthField(depth, width, height, depthBuffer);
  const alphaAt = matte
    ? resampleAlpha(
        matte,
        width,
        height,
        options.alphaBuffer && options.alphaBuffer.length >= pixels
          ? options.alphaBuffer.subarray(0, pixels)
          : undefined,
      )
    : null;

  const params = cocParamsFor(focus, { maxCoc: maxCocShortSide });
  const coc = buildCocField(resampled, width, height, params, alphaAt);
  let maxCocActual = 0;
  for (let index = 0; index < coc.length; index++) if (coc[index] > maxCocActual) maxCocActual = coc[index];
  // 0.5 px is the CoC below which a gather is indistinguishable from identity;
  // an all-in-focus frame keeps the untouched path instead of paying for taps.
  if (maxCocActual * shortSidePx < 0.5) return null;

  let budget = suggestTaps(maxCocShortSide, shortSidePx, normalized.quality);
  if (capability.maxTaps !== undefined) {
    budget = Math.min(budget, Math.max(0, Math.floor(finite(capability.maxTaps, 0))));
  }
  if (budget < 2) return null;
  const aperture = apertureFromState(normalized);
  const taps = apertureTapWeights(aperture, budget);
  if (taps.length < 2) return null;

  const encoded = encodeCocField(coc, maxCocShortSide);
  const plan: LensBlurPlan = {
    quality: normalized.quality,
    outputWidth,
    outputHeight,
    width,
    height,
    halfRes,
    aperture: normalized.aperture,
    // The packed channel carries the whole CoC curve; these three values are
    // the exact inverse used to pack it (see encodeCocField).
    focusPlane: 0.5,
    focusRange: 0,
    falloff: 0.5,
    maxCocShortSide,
    maxCocPx: maxCocShortSide * shortSidePx,
    taps: taps.length,
    tapCount: taps.length,
    psf: psfTextureData(taps),
    depth: encoded,
    guardBand: 0.08,
    // The packed field is a CoC curve, not a physical depth field: a depth
    // discontinuity guard would read noise. Boundary hygiene comes from the
    // alpha plate, the alpha tap guard and the subject-protected CoC.
    guardStrength: 0,
    highlightBoost: normalized.highlightBoost,
    alpha: matte,
    alphaMode: !!matte,
    // Depth mode uses the matte for the plate, the tap guard and the CoC
    // protection — not for a final "everything under the matte is sharp" mix.
    alphaComposite: false,
    plateMode: false,
    alphaRect: [0, 0, 1, 1],
    depthMode: 'depth',
    alphaGuard: matte ? clamp(finite(normalized.haloSuppression, 1), 0, 1) * HYBRID_DEFAULTS.alphaGuard : 0,
  };

  return { plan, focus, coc, encoded, maxCocActual };
}

export interface HybridTileOptions {
  frameWidth: number;
  frameHeight: number;
  region: { x: number; y: number; width: number; height: number };
  /** Reusable output buffer. */
  out?: Float32Array;
}

/**
 * Depth-aware CoC for one export tile. The tiled exporter builds a frame-global
 * template once; this resamples the (grid-resolution) relative depth straight
 * into the tile and packs it, so a tiled export never allocates a frame-sized
 * float map.
 */
export function hybridTileCoc(
  depth: DepthField,
  focus: FocusSelection,
  maxCoc: number,
  options: HybridTileOptions,
  alpha?: AlphaMatte | null,
): { coc: Float32Array; encoded: Float32Array; maxCocActual: number } {
  const { region, frameWidth, frameHeight } = options;
  const depthSlice = resampleDepthRegion(depth, region, frameWidth, frameHeight);
  const matte = normalizeAlphaMatte(alpha);
  let alphaSlice: Float32Array | null = null;
  if (matte) {
    alphaSlice = new Float32Array(region.width * region.height);
    const spanU = matte.width;
    const spanV = matte.height;
    for (let y = 0; y < region.height; y++) {
      const v = 1 - (region.y + y + 0.5) / frameHeight;
      for (let x = 0; x < region.width; x++) {
        const u = (region.x + x + 0.5) / frameWidth;
        const px = Math.min(spanU - 1, Math.max(0, Math.round(u * spanU - 0.5)));
        const py = Math.min(spanV - 1, Math.max(0, Math.round(v * spanV - 0.5)));
        alphaSlice[y * region.width + x] = matte.data[py * spanU + px] / 255;
      }
    }
  }
  const params = cocParamsFor(focus, { maxCoc });
  const coc = buildCocField(depthSlice, region.width, region.height, params, alphaSlice);
  if (options.out && options.out.length >= coc.length) options.out.set(coc);
  let maxCocActual = 0;
  for (let index = 0; index < coc.length; index++) if (coc[index] > maxCocActual) maxCocActual = coc[index];
  return { coc, encoded: encodeCocField(coc, maxCoc), maxCocActual };
}
