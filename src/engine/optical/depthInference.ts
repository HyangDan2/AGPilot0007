/**
 * WO-HF-02 · WO-03 — depth inference helpers (pure, unit-testable).
 *
 * The depth graph is a monocular *relative* depth model: its output has no
 * metric meaning and its scale drifts per frame. WO-03 therefore never converts
 * it to metres or uses it as an absolute distance. What the optical engine needs
 * is ordering and separation, so the output is normalised per photo into
 * `0 = nearest .. 1 = farthest` and that is all it is used for.
 *
 * Normalisation is percentile-based (2 %–98 % by default) instead of min/max so
 * a single specular highlight or a near-black corner cannot compress the whole
 * scene into a sliver of the range — the failure mode that makes a depth-driven
 * CoC collapse to "everything sharp" or "everything blurred".
 */
import { prepareInput } from './matteInference';
import type { DepthModelSpec } from './depthModels';

/** Row-major relative depth: 0 = nearest, 1 = farthest. No metric meaning. */
export interface DepthField {
  width: number;
  height: number;
  data: Float32Array;
}

export interface DepthNormalization {
  /** Output value that mapped to "nearest" (after the inverse-depth flip). */
  near: number;
  /** Output value that mapped to "farthest". */
  far: number;
  /** True when the raw output was inverted (DA V2: larger = nearer). */
  inverted: boolean;
}

const clamp01 = (value: number): number => (value < 0 ? 0 : value > 1 ? 1 : value);

/**
 * Feed for the graph: RGB pixels already squashed to `size`², NCHW float32
 * with the model's ImageNet normalization. Reuses the matte pipeline's
 * `prepareInput` so both models preprocess identically.
 */
export function prepareDepthInput(
  pixels: Uint8ClampedArray,
  spec: Pick<DepthModelSpec, 'mean' | 'std'>,
  size: number,
): Float32Array {
  return prepareInput(pixels, size, { mean: spec.mean, std: spec.std });
}

/**
 * Output dimensions of the depth graph. DA V2 exports `[1, h, w]` and the
 * dynamic grid is floored to a multiple of 14 internally, so the caller reads
 * the real output size instead of assuming the input grid.
 */
export function depthOutputSize(dims: readonly number[] | undefined, fallback: number): { width: number; height: number } {
  if (!dims || dims.length < 2) return { width: fallback, height: fallback };
  const height = Math.max(1, Math.floor(Number(dims[dims.length - 2]) || fallback));
  const width = Math.max(1, Math.floor(Number(dims[dims.length - 1]) || fallback));
  return { width, height };
}

/** Percentile of a value list using a fixed 1024-bin histogram (O(n) memory). */
function percentileFromHistogram(bins: Uint32Array, total: number, fraction: number, lo: number, hi: number): number {
  if (total <= 0 || hi <= lo) return lo;
  const target = Math.max(0, Math.min(total - 1, Math.round((total - 1) * fraction)));
  let seen = 0;
  for (let index = 0; index < bins.length; index++) {
    seen += bins[index];
    if (seen > target) return lo + ((index + 0.5) / bins.length) * (hi - lo);
  }
  return hi;
}

/**
 * Turns raw graph output into a relative depth field with `0 = nearest`.
 *
 * `inverted` describes the graph's convention (DA V2 emits inverse depth, so
 * larger values are nearer). Percentile clipping keeps one outlier from
 * flattening the scene; an all-equal frame (a blank wall) collapses to a flat
 * field, which the planner reads as "no depth separation" and leaves sharp
 * rather than blurring at random.
 */
export function normalizeDepthField(
  values: ArrayLike<number>,
  width: number,
  height: number,
  options: { inverted?: boolean; lowPercentile?: number; highPercentile?: number } = {},
): { field: DepthField; normalization: DepthNormalization } {
  const inverted = options.inverted ?? true;
  const lowPercentile = Math.max(0, Math.min(0.5, options.lowPercentile ?? 0.02));
  const highPercentile = Math.max(0.5, Math.min(1, options.highPercentile ?? 0.98));
  const count = width * height;
  if (values.length < count) throw new Error(`Depth output has ${values.length} values, expected ${count}`);

  let lo = Infinity;
  let hi = -Infinity;
  let finite = 0;
  for (let index = 0; index < count; index++) {
    const value = values[index];
    if (!Number.isFinite(value)) continue;
    finite += 1;
    if (value < lo) lo = value;
    if (value > hi) hi = value;
  }

  const data = new Float32Array(count);
  if (finite === 0 || !(hi > lo)) {
    // No usable signal: a flat mid field means "no depth structure", never a
    // guess. The planner reads it as "nothing to separate" and leaves the frame
    // sharp instead of blurring at random.
    data.fill(0.5);
    return { field: { width, height, data }, normalization: { near: 0, far: 0, inverted } };
  }

  const binCount = 1024;
  const bins = new Uint32Array(binCount);
  const span = hi - lo;
  for (let index = 0; index < count; index++) {
    const value = values[index];
    if (!Number.isFinite(value)) continue;
    const bin = Math.min(binCount - 1, Math.max(0, Math.floor(((value - lo) / span) * binCount)));
    bins[bin] += 1;
  }
  const lowValue = percentileFromHistogram(bins, finite, lowPercentile, lo, hi);
  const highValue = percentileFromHistogram(bins, finite, highPercentile, lo, hi);
  const range = highValue - lowValue;

  for (let index = 0; index < count; index++) {
    const value = values[index];
    if (!Number.isFinite(value) || !(range > 1e-6)) {
      data[index] = 0.5;
      continue;
    }
    const unit = clamp01((value - lowValue) / range);
    // `inverted` (DA V2): the largest raw value is the nearest surface, and the
    // field's contract is 0 = nearest.
    data[index] = inverted ? 1 - unit : unit;
  }

  return {
    field: { width, height, data },
    normalization: { near: inverted ? highValue : lowValue, far: inverted ? lowValue : highValue, inverted },
  };
}

/** Bilinear resample of a relative depth field (edge-clamped). */
export function resampleDepthField(
  field: DepthField,
  width: number,
  height: number,
  out?: Float32Array,
): Float32Array {
  const count = width * height;
  const result = out && out.length === count ? out : new Float32Array(count);
  const { data, width: sourceWidth, height: sourceHeight } = field;
  if (sourceWidth <= 0 || sourceHeight <= 0) {
    result.fill(0.5);
    return result;
  }
  for (let y = 0; y < height; y++) {
    const sy = Math.max(0, Math.min(sourceHeight - 1, ((y + 0.5) * sourceHeight) / height - 0.5));
    const y0 = Math.floor(sy);
    const y1 = Math.min(sourceHeight - 1, y0 + 1);
    const fy = sy - y0;
    for (let x = 0; x < width; x++) {
      const sx = Math.max(0, Math.min(sourceWidth - 1, ((x + 0.5) * sourceWidth) / width - 0.5));
      const x0 = Math.floor(sx);
      const x1 = Math.min(sourceWidth - 1, x0 + 1);
      const fx = sx - x0;
      const top = data[y0 * sourceWidth + x0] * (1 - fx) + data[y0 * sourceWidth + x1] * fx;
      const bottom = data[y1 * sourceWidth + x0] * (1 - fx) + data[y1 * sourceWidth + x1] * fx;
      result[y * width + x] = top * (1 - fy) + bottom * fy;
    }
  }
  return result;
}

/** Resample a sub-rectangle of a depth field, in full-frame normalised coords. */
export function resampleDepthRegion(
  field: DepthField,
  region: { x: number; y: number; width: number; height: number },
  frameWidth: number,
  frameHeight: number,
  out?: Float32Array,
): Float32Array {
  const count = region.width * region.height;
  const result = out && out.length === count ? out : new Float32Array(count);
  const { data, width: sourceWidth, height: sourceHeight } = field;
  for (let y = 0; y < region.height; y++) {
    const v = (region.y + y + 0.5) / frameHeight;
    const sy = Math.max(0, Math.min(sourceHeight - 1, v * sourceHeight - 0.5));
    const y0 = Math.floor(sy);
    const y1 = Math.min(sourceHeight - 1, y0 + 1);
    const fy = sy - y0;
    for (let x = 0; x < region.width; x++) {
      const u = (region.x + x + 0.5) / frameWidth;
      const sx = Math.max(0, Math.min(sourceWidth - 1, u * sourceWidth - 0.5));
      const x0 = Math.floor(sx);
      const x1 = Math.min(sourceWidth - 1, x0 + 1);
      const fx = sx - x0;
      const top = data[y0 * sourceWidth + x0] * (1 - fx) + data[y0 * sourceWidth + x1] * fx;
      const bottom = data[y1 * sourceWidth + x0] * (1 - fx) + data[y1 * sourceWidth + x1] * fx;
      result[y * region.width + x] = top * (1 - fy) + bottom * fy;
    }
  }
  return result;
}

/** Min/mean/max of a depth field, for diagnostics and QA documents. */
export function depthFieldStats(field: DepthField): { min: number; max: number; mean: number } {
  let min = Infinity;
  let max = -Infinity;
  let sum = 0;
  for (let index = 0; index < field.data.length; index++) {
    const value = field.data[index];
    if (!Number.isFinite(value)) continue;
    if (value < min) min = value;
    if (value > max) max = value;
    sum += value;
  }
  const count = field.data.length || 1;
  return { min: Number.isFinite(min) ? min : 0, max: Number.isFinite(max) ? max : 0, mean: sum / count };
}

export interface DepthRefineOptions {
  radius?: number;
  sigmaSpatial?: number;
  sigmaRange?: number;
}

/**
 * Edge-preserving Joint Bilateral filter over a normalized depth field,
 * guided by Rec.709 luminance of `guideRgba`.
 * Smooths noisy depth patches on uniform regions while preserving crisp
 * boundaries where image luminance has a real edge.
 */
export function refineDepthFieldEdgeAware(
  field: DepthField,
  guideRgba: Uint8ClampedArray | Uint8Array,
  guideWidth: number,
  guideHeight: number,
  options: DepthRefineOptions = {},
): DepthField {
  const width = Math.max(0, Math.floor(field.width));
  const height = Math.max(0, Math.floor(field.height));
  const count = width * height;
  if (width === 0 || height === 0 || field.data.length === 0) {
    return { width: field.width, height: field.height, data: new Float32Array(field.data.length) };
  }

  const out = new Float32Array(count);
  if (field.data.length < count || guideWidth <= 0 || guideHeight <= 0 || guideRgba.length < guideWidth * guideHeight * 4) {
    for (let i = 0; i < count; i++) {
      const value = i < field.data.length ? field.data[i] : 0.5;
      out[i] = Number.isFinite(value) ? clamp01(value) : 0.5;
    }
    return { width, height, data: out };
  }

  const radius = Math.max(0, Math.floor(Number.isFinite(options.radius) ? options.radius! : 2));
  if (radius === 0) {
    for (let i = 0; i < count; i++) {
      const value = field.data[i];
      out[i] = Number.isFinite(value) ? clamp01(value) : 0.5;
    }
    return { width, height, data: out };
  }

  const sigmaSpatial = Math.max(1e-4, Number.isFinite(options.sigmaSpatial) ? options.sigmaSpatial! : 1.6);
  const sigmaRange = Math.max(1e-4, Number.isFinite(options.sigmaRange) ? options.sigmaRange! : 0.08);

  const luma = new Float32Array(count);
  if (guideWidth === width && guideHeight === height) {
    for (let i = 0; i < count; i++) {
      const offset = i * 4;
      luma[i] = (0.2126 * guideRgba[offset] + 0.7152 * guideRgba[offset + 1] + 0.0722 * guideRgba[offset + 2]) / 255;
    }
  } else {
    for (let y = 0; y < height; y++) {
      const sy = Math.max(0, Math.min(guideHeight - 1, ((y + 0.5) * guideHeight) / height - 0.5));
      const y0 = Math.floor(sy);
      const y1 = Math.min(guideHeight - 1, y0 + 1);
      const fy = sy - y0;
      for (let x = 0; x < width; x++) {
        const sx = Math.max(0, Math.min(guideWidth - 1, ((x + 0.5) * guideWidth) / width - 0.5));
        const x0 = Math.floor(sx);
        const x1 = Math.min(guideWidth - 1, x0 + 1);
        const fx = sx - x0;
        const i00 = (y0 * guideWidth + x0) * 4;
        const i10 = (y0 * guideWidth + x1) * 4;
        const i01 = (y1 * guideWidth + x0) * 4;
        const i11 = (y1 * guideWidth + x1) * 4;
        const l00 = 0.2126 * guideRgba[i00] + 0.7152 * guideRgba[i00 + 1] + 0.0722 * guideRgba[i00 + 2];
        const l10 = 0.2126 * guideRgba[i10] + 0.7152 * guideRgba[i10 + 1] + 0.0722 * guideRgba[i10 + 2];
        const l01 = 0.2126 * guideRgba[i01] + 0.7152 * guideRgba[i01 + 1] + 0.0722 * guideRgba[i01 + 2];
        const l11 = 0.2126 * guideRgba[i11] + 0.7152 * guideRgba[i11 + 1] + 0.0722 * guideRgba[i11 + 2];
        const top = l00 * (1 - fx) + l10 * fx;
        const bottom = l01 * (1 - fx) + l11 * fx;
        luma[y * width + x] = (top * (1 - fy) + bottom * fy) / 255;
      }
    }
  }

  const kernelSpan = radius * 2 + 1;
  const spatialWeights = new Float32Array(kernelSpan * kernelSpan);
  const invTwoSigmaSpatialSq = -0.5 / (sigmaSpatial * sigmaSpatial);
  for (let dy = -radius; dy <= radius; dy++) {
    for (let dx = -radius; dx <= radius; dx++) {
      spatialWeights[(dy + radius) * kernelSpan + (dx + radius)] = Math.exp(
        (dx * dx + dy * dy) * invTwoSigmaSpatialSq,
      );
    }
  }

  const invTwoSigmaRangeSq = -0.5 / (sigmaRange * sigmaRange);
  for (let y = 0; y < height; y++) {
    const rowOffset = y * width;
    for (let x = 0; x < width; x++) {
      const centerIdx = rowOffset + x;
      const centerLuma = luma[centerIdx];
      let weightedSum = 0;
      let weightSum = 0;
      for (let dy = -radius; dy <= radius; dy++) {
        const ny = y + dy;
        if (ny < 0 || ny >= height) continue;
        const nRow = ny * width;
        const kRow = (dy + radius) * kernelSpan;
        for (let dx = -radius; dx <= radius; dx++) {
          const nx = x + dx;
          if (nx < 0 || nx >= width) continue;
          const nIdx = nRow + nx;
          const value = field.data[nIdx];
          if (!Number.isFinite(value)) continue;
          const dl = luma[nIdx] - centerLuma;
          const rangeArg = dl * dl * invTwoSigmaRangeSq;
          if (rangeArg < -14) continue;
          const weight = spatialWeights[kRow + dx + radius] * Math.exp(rangeArg);
          weightedSum += weight * value;
          weightSum += weight;
        }
      }
      if (weightSum > 0) {
        out[centerIdx] = clamp01(weightedSum / weightSum);
      } else {
        const centerValue = field.data[centerIdx];
        out[centerIdx] = Number.isFinite(centerValue) ? clamp01(centerValue) : 0.5;
      }
    }
  }

  return { width, height, data: out };
}
