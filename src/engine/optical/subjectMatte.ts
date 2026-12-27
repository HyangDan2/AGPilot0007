import { composeMaskStack } from '../local/maskRaster';
import type { MaskData } from '../contracts/masks';

/** Working resolution of the auto alpha matte; independent of the image size. */
export const MATTE_SIZE = 512;

/**
 * WO-HF-01 Step 1 segmentation model: BiRefNet_lite (MIT) ONNX export with a
 * fixed 512x512 input. Weights are served same-origin from public/models (not
 * precached, fetched only when the Lens Blur panel warms up) and verified
 * against this SHA-256 before the session is created; pixels never leave the
 * device.
 *
 * Upstream provenance, pinned revision a1ef059c... (2026-10-22): an ONNX
 * export of ZhengPeng7/BiRefNet_lite for transformers.js with a squashed
 * 512x512 input; the exporter reports fp16/fp32 outputs matching the PyTorch
 * model within 3e-6, and the graph emits logits (sigmoid applied here).
 */
export const SUBJECT_MATTE_MODEL = Object.freeze({
  id: 'birefnet-lite-512-fp16',
  source: 'https://huggingface.co/shozebDev/birefnet-lite-512-onnx',
  revision: 'a1ef059c89d8982b4b5f801915024d8e2d55ea87',
  /** Same-origin path, resolved against document.baseURI by the client. */
  sameOrigin: 'models/birefnet-lite-512-fp16.onnx',
  /** Pinned upstream URL, provenance only; the app fetches the same-origin copy. */
  url: 'https://huggingface.co/shozebDev/birefnet-lite-512-onnx/resolve/a1ef059c89d8982b4b5f801915024d8e2d55ea87/onnx/model_fp16.onnx',
  upstream: 'https://huggingface.co/ZhengPeng7/BiRefNet_lite',
  license: 'MIT',
  licenseSource: 'https://huggingface.co/shozebDev/birefnet-lite-512-onnx (card: license: mit; upstream card: license: mit)',
  quantization: 'fp16 weights, fp32 input/output',
  bytes: 98_451_949,
  sha256: 'cdcc278ab17011c8507c83f368935527a7cde826dec4dff7f3dc6e18474f4a81',
  runtime: 'onnxruntime-web 1.31.1 (WebGPU EP)',
  inputName: 'input_image',
  outputName: 'output_image',
  inputSize: 512,
  /** BiRefNet emits logits; the exported graph applies none. */
  logits: true,
  mean: [0.485, 0.456, 0.406] as const,
  std: [0.229, 0.224, 0.225] as const,
});

export type SubjectMatteModel = typeof SUBJECT_MATTE_MODEL;

const clamp01 = (value: number): number => (value < 0 ? 0 : value > 1 ? 1 : value);

export function sigmoid(value: number): number {
  return 1 / (1 + Math.exp(-value));
}

/**
 * 8-bit soft alpha from the model output. Deterministic: identical logits give
 * identical bytes (fixed rounding, no data-dependent normalization).
 */
export function alphaFromLogits(values: ArrayLike<number>, logits = true): Uint8Array {
  const alpha = new Uint8Array(values.length);
  for (let index = 0; index < values.length; index++) {
    const probability = logits ? sigmoid(values[index]) : values[index];
    alpha[index] = Math.round(clamp01(probability) * 255);
  }
  return alpha;
}

/**
 * Composed alpha: the auto matte is the base layer, brush strokes add or erase
 * coverage. `add`/`erase` are coverage rasters in 0..1 at matte resolution.
 */
export function composeMatteAlpha(
  base: Uint8Array | null,
  add: Float32Array | null,
  erase: Float32Array | null,
): Uint8Array {
  const size = base ? base.length : Math.max(add?.length ?? 0, erase?.length ?? 0);
  const composed = new Uint8Array(size);
  for (let index = 0; index < size; index++) {
    const baseValue = base ? base[index] : 0;
    const added = (add ? add[index] : 0) * 255;
    const erased = (erase ? erase[index] : 0) * 255;
    const value = baseValue + added - erased;
    composed[index] = Math.round(value < 0 ? 0 : value > 255 ? 255 : value);
  }
  return composed;
}

/** Rasterized union of the refinement stroke stacks at matte resolution. */
export function strokeCoverage(masks: MaskData[] | null | undefined, size = MATTE_SIZE): Float32Array | null {
  if (!masks || masks.length === 0) return null;
  return composeMaskStack(masks, size, size);
}

/**
 * Edge strength (0..1) of the composed alpha, used by the inspection overlay to
 * show hair/fur detail. Central difference on the 8-bit alpha.
 */
export function matteEdgeStrength(
  alpha: Uint8Array,
  width = MATTE_SIZE,
  height = width,
): Float32Array {
  const edges = new Float32Array(width * height);
  for (let y = 0; y < height; y++) {
    const row = y * width;
    const up = (y > 0 ? y - 1 : y) * width;
    const down = (y < height - 1 ? y + 1 : y) * width;
    for (let x = 0; x < width; x++) {
      const left = x > 0 ? x - 1 : x;
      const right = x < width - 1 ? x + 1 : x;
      const dx = (alpha[row + right] - alpha[row + left]) / 255;
      const dy = (alpha[down + x] - alpha[up + x]) / 255;
      const magnitude = Math.sqrt(dx * dx + dy * dy);
      edges[row + x] = magnitude > 1 ? 1 : magnitude;
    }
  }
  return edges;
}

/** Fraction of pixels whose alpha is inside a soft (non-binary) band. */
export function softEdgeRatio(alpha: Uint8Array, lo = 16, hi = 239): number {
  if (alpha.length === 0) return 0;
  let soft = 0;
  for (let index = 0; index < alpha.length; index++) {
    const value = alpha[index];
    if (value > lo && value < hi) soft += 1;
  }
  return soft / alpha.length;
}
/**
 * Fraction of the model alpha that reads as subject (alpha > 127). Used to spot
 * a degenerate matte: a frame where a subject exists but the model returns an
 * empty (or near-empty) alpha.
 */
export function matteCoverage(alpha: Uint8Array, threshold = 127): number {
  if (alpha.length === 0) return 0;
  let covered = 0;
  for (let index = 0; index < alpha.length; index++) if (alpha[index] > threshold) covered += 1;
  return covered / alpha.length;
}

/** A matte is degenerate when it finds (almost) no subject at all. */
export function isDegenerateMatte(alpha: Uint8Array, minCoverage = 0.004): boolean {
  return matteCoverage(alpha) < minCoverage;
}

export interface MatteRetryCrop {
  /** Centre of the crop in normalised image coordinates (0..1). */
  cx: number;
  cy: number;
  /** Long-edge fraction covered by the crop. */
  size: number;
}

/**
 * Subject-focused retry plan for degenerate results (WO-HF-01.1-A).
 *
 * The 512 squash maps a thin, small subject (a delicate plant against a bright
 * window, for example) onto too few pixels and BiRefNet returns an empty mask.
 * Re-running on a tighter crop of the same frame restores the subject; the
 * first entry alone is tried first and usually enough, the four offset crops
 * cover subjects that do not sit in the middle.
 */
export const MATTE_RETRY_CROPS: readonly MatteRetryCrop[] = Object.freeze([
  Object.freeze({ cx: 0.5, cy: 0.5, size: 0.6 }),
  Object.freeze({ cx: 0.32, cy: 0.32, size: 0.6 }),
  Object.freeze({ cx: 0.68, cy: 0.32, size: 0.6 }),
  Object.freeze({ cx: 0.32, cy: 0.68, size: 0.6 }),
  Object.freeze({ cx: 0.68, cy: 0.68, size: 0.6 }),
]);
