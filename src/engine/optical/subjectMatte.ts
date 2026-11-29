import { composeMaskStack } from '../local/maskRaster';
import type { MaskData } from '../contracts/masks';

/** Working resolution of the auto alpha matte; independent of the image size. */
export const MATTE_SIZE = 512;

/**
 * WO-HF-01 Step 1 segmentation model: BiRefNet_lite (MIT) ONNX export with a
 * fixed 512x512 input. Weights are fetched lazily at first auto-segmentation
 * use and verified against this SHA-256; pixels never leave the device.
 */
export const SUBJECT_MATTE_MODEL = Object.freeze({
  id: 'birefnet-lite-512-fp16',
  source: 'https://huggingface.co/shozebDev/birefnet-lite-512-onnx',
  url: 'https://huggingface.co/shozebDev/birefnet-lite-512-onnx/resolve/main/onnx/model_fp16.onnx',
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
export function matteEdgeStrength(alpha: Uint8Array, size = MATTE_SIZE): Float32Array {
  const edges = new Float32Array(size * size);
  for (let y = 0; y < size; y++) {
    const row = y * size;
    const up = (y > 0 ? y - 1 : y) * size;
    const down = (y < size - 1 ? y + 1 : y) * size;
    for (let x = 0; x < size; x++) {
      const left = x > 0 ? x - 1 : x;
      const right = x < size - 1 ? x + 1 : x;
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