/**
 * Alpha cleanup for the auto subject matte (WO-HF-01.1).
 *
 * The 512 model alpha carries two kinds of low-confidence residue that the
 * previous edge-aware upsample turned into a visible halo:
 *
 * - a smooth "veil" of background-coloured semi-transparency around hair, fur
 *   and thin structures (the model is unsure over background pixels and sits
 *   near 0.1-0.4 instead of 0), and
 * - background showing through the subject (gaps between curls, between
 *   spokes) where the model fills the gap with the same veil.
 *
 * Both are *suppressions*: this pass never invents coverage, so a correct matte
 * is left alone and manual additions are never eaten by it. It runs at the
 * 512 model grid, before upsampling, so the correction is smooth instead of
 * producing per-pixel speckle at the working resolution.
 *
 * Pure integer/float reads with a fixed operation order: identical input gives
 * identical output.
 */

export interface MatteCleanupOptions {
  /** Radius (model-grid pixels) of the normalised convolution that estimates the backdrop colour. */
  backdropRadius?: number;
  /** Euclidean RGB distance (0..1) below which a pixel counts as backdrop-coloured. */
  colorTolerance?: number;
  /** Long-edge gradient (0..1 per pixel) below which a pixel counts as structureless. */
  gradientCutoff?: number;
  /** Alpha at or above this value is never suppressed (confident subject). */
  protectAlpha?: number;
  /** Veil suppression strength applied where every test agrees (0..1). */
  strength?: number;
  /** Multiplicative deadzone: alpha at or below floorLow goes to 0 ... */
  floorLow?: number;
  /** ... and alpha at or above floorHigh is untouched. */
  floorHigh?: number;
}

const DEFAULTS: Required<MatteCleanupOptions> = {
  backdropRadius: 24,
  colorTolerance: 0.055,
  gradientCutoff: 0.035,
  protectAlpha: 0.9,
  strength: 0.92,
  floorLow: 0.04,
  floorHigh: 0.16,
};

const clamp01 = (value: number): number => (value < 0 ? 0 : value > 1 ? 1 : value);

/** Separable box mean over `radius`, clamped at the borders. */
function boxMean(
  values: Float32Array,
  width: number,
  height: number,
  radius: number,
): Float32Array {
  const horizontal = new Float32Array(values.length);
  for (let y = 0; y < height; y++) {
    const row = y * width;
    let sum = 0;
    for (let x = -radius; x <= radius; x++) sum += values[row + Math.min(width - 1, Math.max(0, x))];
    const span = 2 * radius + 1;
    for (let x = 0; x < width; x++) {
      horizontal[row + x] = sum / span;
      const remove = values[row + Math.min(width - 1, Math.max(0, x - radius))];
      const add = values[row + Math.min(width - 1, Math.max(0, x + radius + 1))];
      sum += add - remove;
    }
  }
  const out = new Float32Array(values.length);
  const span = 2 * radius + 1;
  for (let x = 0; x < width; x++) {
    let sum = 0;
    for (let y = -radius; y <= radius; y++) sum += horizontal[Math.min(height - 1, Math.max(0, y)) * width + x];
    for (let y = 0; y < height; y++) {
      out[y * width + x] = sum / span;
      const remove = horizontal[Math.min(height - 1, Math.max(0, y - radius)) * width + x];
      const add = horizontal[Math.min(height - 1, Math.max(0, y + radius + 1)) * width + x];
      sum += add - remove;
    }
  }
  return out;
}

/**
 * Removes background-coloured, structureless veil residue from a model alpha
 * and applies a soft floor so sub-threshold haze reads as true background.
 */
export function cleanMatteAlpha(
  lowAlpha: Uint8Array,
  lowGuide: Uint8ClampedArray,
  lowSize: number,
  options: MatteCleanupOptions = {},
): Uint8Array {
  const opts = { ...DEFAULTS, ...options };
  const count = lowSize * lowSize;
  if (lowAlpha.length !== count) throw new Error(`Alpha does not match ${lowSize}x${lowSize}`);
  if (lowGuide.length !== count * 4) throw new Error(`Guide does not match ${lowSize}x${lowSize}`);
  const out = new Uint8Array(count);

  // 1. Backdrop colour: normalised convolution over background-weighted pixels
  //    with a wide radius, so a gap inside the subject sees the surrounding
  //    backdrop instead of the subject's own colour.
  const weights = new Float32Array(count);
  const channels = [new Float32Array(count), new Float32Array(count), new Float32Array(count)];
  const luma = new Float32Array(count);
  const alpha = new Float32Array(count);
  for (let index = 0; index < count; index++) {
    const offset = index * 4;
    const a = lowAlpha[index] / 255;
    alpha[index] = a;
    const inv = 1 - a;
    weights[index] = inv * inv * inv * inv;
    const r = lowGuide[offset] / 255;
    const g = lowGuide[offset + 1] / 255;
    const b = lowGuide[offset + 2] / 255;
    channels[0][index] = r;
    channels[1][index] = g;
    channels[2][index] = b;
    luma[index] = 0.299 * r + 0.587 * g + 0.114 * b;
  }
  // Sum of weights times a constant reference (1) and each colour channel.
  const weightMean = boxMean(weights, lowSize, lowSize, opts.backdropRadius);
  const backdrop = channels.map((channel) => {
    const weighted = new Float32Array(count);
    for (let index = 0; index < count; index++) weighted[index] = channel[index] * weights[index];
    const mean = boxMean(weighted, lowSize, lowSize, opts.backdropRadius);
    for (let index = 0; index < count; index++) {
      const denom = weightMean[index];
      mean[index] = denom > 1e-9 ? mean[index] / denom : channel[index];
    }
    return mean;
  });

  // 2. Per-pixel tests: backdrop colour, lack of structure, model uncertainty.
  for (let y = 0; y < lowSize; y++) {
    for (let x = 0; x < lowSize; x++) {
      const index = y * lowSize + x;
      const a = alpha[index];
      if (a <= 0) {
        out[index] = 0;
        continue;
      }
      const offset = index * 4;
      const dr = lowGuide[offset] / 255 - backdrop[0][index];
      const dg = lowGuide[offset + 1] / 255 - backdrop[1][index];
      const db = lowGuide[offset + 2] / 255 - backdrop[2][index];
      const distance = Math.sqrt(dr * dr + dg * dg + db * db);
      const colorConfidence = clamp01(1 - distance / opts.colorTolerance);

      const left = x > 0 ? index - 1 : index;
      const right = x < lowSize - 1 ? index + 1 : index;
      const up = y > 0 ? index - lowSize : index;
      const down = y < lowSize - 1 ? index + lowSize : index;
      const gx = (luma[right] - luma[left]) * 0.5;
      const gy = (luma[down] - luma[up]) * 0.5;
      const gradient = Math.sqrt(gx * gx + gy * gy);
      const structureConfidence = clamp01(1 - gradient / opts.gradientCutoff);

      const protect = clamp01((opts.protectAlpha - a) / 0.1);
      const confidence = colorConfidence * structureConfidence * protect;
      let value = a * (1 - opts.strength * confidence);

      // 3. Soft floor: sub-threshold residue becomes true background while
      //    everything at or above floorHigh keeps its value.
      const span = Math.max(1e-6, opts.floorHigh - opts.floorLow);
      const ramp = clamp01((value - opts.floorLow) / span);
      value *= ramp * ramp * (3 - 2 * ramp);

      out[index] = Math.round(clamp01(value) * 255);
    }
  }
  return out;
}
