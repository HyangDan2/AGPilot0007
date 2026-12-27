/**
 * WO-HF-04.3 — semantic inference: preprocessing, group scoring, skin chroma.
 *
 * The graph is a plain ADE20K segmentation model: RGB in, 150 class logits out.
 * The mask engine does not care about the 150 classes — it asks six questions
 * ("sky? vegetation? water? skin? building? foreground?") at every mask-grid
 * cell, so this module reduces the logits to six grids and throws the 157 MB
 * logits tensor away before anything crosses the worker boundary.
 *
 * Score
 * -----
 * For one category the score is a two-way softmax margin:
 *
 *     score = sigmoid(best logit inside the category − best logit outside it)
 *
 * so 1.0 means "this class wins clearly", 0.5 means "ambiguous", 0 means "some
 * other class wins". The rasterizer turns that into coverage with the user's
 * Confidence threshold and Edge softness, which is why moving those sliders
 * never runs the model again.
 */
import { MASK_SEMANTIC_CLASSES, type MaskSemanticClass } from '../contracts/maskLayers';
import {
  SEMANTIC_MODEL,
  SEMANTIC_SCORE_GROUPS,
  classGroupTable,
  type SemanticScoreGroup,
} from './semanticModel';

export interface SemanticPixels {
  width: number;
  height: number;
  data: Uint8ClampedArray;
}

export interface SemanticGrid {
  width: number;
  height: number;
}

export type SemanticClassMaps = Record<MaskSemanticClass, Float32Array>;

export interface SemanticSolveStats {
  /** Milliseconds spent building the input tensor. */
  preprocessMs: number;
  /** Milliseconds spent running the graph. */
  inferenceMs: number;
  /** Milliseconds spent reducing logits to the six grids. */
  reduceMs: number;
  inputSize: number;
  gridWidth: number;
  gridHeight: number;
  modelId: string;
}

export type SemanticFailure = 'none' | 'no-pixels' | 'model-unavailable' | 'worker-error' | 'out-of-memory';

export interface SemanticSolveResult {
  ok: boolean;
  failure: SemanticFailure;
  maps: SemanticClassMaps | null;
  stats: SemanticSolveStats | null;
  message: string | null;
}

/** Identity of the maps themselves (photo × grid × model). */
export function semanticMapKey(photoKey: string | null, grid: SemanticGrid): string | null {
  if (!photoKey) return null;
  return `${photoKey}::${grid.width}x${grid.height}::${SEMANTIC_MODEL.id}`;
}

/**
 * Squash the working photo pixels into the model's square input, ImageNet
 * normalized, planar RGB. Bilinear so a 512 graph does not alias a 1024 working
 * copy into striped classes.
 */
export function prepareSemanticInput(
  pixels: SemanticPixels,
  size: number = SEMANTIC_MODEL.inputSize,
): Float32Array {
  if (pixels.data.length !== pixels.width * pixels.height * 4) {
    throw new Error(`Expected ${pixels.width * pixels.height * 4} RGBA bytes, got ${pixels.data.length}`);
  }
  const plane = size * size;
  const out = new Float32Array(plane * 3);
  const [mr, mg, mb] = SEMANTIC_MODEL.mean;
  const [sr, sg, sb] = SEMANTIC_MODEL.std;
  const sx = pixels.width / size;
  const sy = pixels.height / size;
  for (let y = 0; y < size; y++) {
    const fy = Math.min(pixels.height - 1, Math.max(0, (y + 0.5) * sy - 0.5));
    const y0 = Math.floor(fy);
    const y1 = Math.min(pixels.height - 1, y0 + 1);
    const wy = fy - y0;
    for (let x = 0; x < size; x++) {
      const fx = Math.min(pixels.width - 1, Math.max(0, (x + 0.5) * sx - 0.5));
      const x0 = Math.floor(fx);
      const x1 = Math.min(pixels.width - 1, x0 + 1);
      const wx = fx - x0;
      const i00 = (y0 * pixels.width + x0) * 4;
      const i10 = (y0 * pixels.width + x1) * 4;
      const i01 = (y1 * pixels.width + x0) * 4;
      const i11 = (y1 * pixels.width + x1) * 4;
      const channel = (offset: number, fallback: number): number => {
        const top = pixels.data[i00 + offset] * (1 - wx) + pixels.data[i10 + offset] * wx;
        const bottom = pixels.data[i01 + offset] * (1 - wx) + pixels.data[i11 + offset] * wx;
        return (top * (1 - wy) + bottom * wy) / 255 || fallback;
      };
      const i = y * size + x;
      out[i] = (channel(0, 0) - mr) / sr;
      out[plane + i] = (channel(1, 0) - mg) / sg;
      out[2 * plane + i] = (channel(2, 0) - mb) / sb;
    }
  }
  return out;
}

/**
 * Reduce a [1,150,S,S] logits tensor to six grid-sized class score maps.
 *
 * `logits` is the raw output; only `gridWidth × gridHeight` sample positions are
 * visited (nearest at the output resolution — the model's own decoder already
 * upsamples, so bilinear here would only smooth the same values twice).
 */
export function semanticClassMapsFromLogits(
  logits: Float32Array,
  size: number,
  grid: SemanticGrid,
  classCount: number = SEMANTIC_MODEL.classCount,
): SemanticClassMaps {
  const expected = size * size * classCount;
  if (logits.length !== expected) {
    throw new Error(`Unexpected semantic output length ${logits.length} (expected ${expected})`);
  }
  const groups = classGroupTable();
  const groupCount = SEMANTIC_SCORE_GROUPS.length;
  const cellCount = grid.width * grid.height;
  const maps = Object.fromEntries(
    MASK_SEMANTIC_CLASSES.map((id) => [id, new Float32Array(cellCount)]),
  ) as SemanticClassMaps;
  // Disjoint score groups (a class belongs to exactly one), so "the best logit
  // outside this group" is well defined.
  // Group best logit per sample, computed in one pass per class so the logits
  // are read sequentially (the tensor is class-major, pixels contiguous).
  const samples = new Int32Array(grid.width * grid.height);
  for (let gy = 0; gy < grid.height; gy++) {
    const v = Math.min(size - 1, Math.max(0, Math.floor(((gy + 0.5) / grid.height) * size)));
    for (let gx = 0; gx < grid.width; gx++) {
      const u = Math.min(size - 1, Math.max(0, Math.floor(((gx + 0.5) / grid.width) * size)));
      samples[gy * grid.width + gx] = v * size + u;
    }
  }
  const sampleCount = samples.length;
  const best = new Float32Array(sampleCount).fill(-Infinity);
  const second = new Float32Array(sampleCount).fill(-Infinity);
  const bestClass = new Uint8Array(sampleCount);
  const groupBest = Object.fromEntries(
    SEMANTIC_SCORE_GROUPS.map((id) => [id, new Float32Array(sampleCount).fill(-Infinity)]),
  ) as Record<SemanticScoreGroup, Float32Array>;
  // One pass over the tensor: top-2 for the winner/runner-up margin and the best
  // logit per score group. `logits` is class-major, so the outer loop is the
  // class and the inner loop reads one contiguous 1 MB plane.
  for (let c = 0; c < classCount; c++) {
    const offset = c * size * size;
    const group = groups[c];
    const map = group < groupCount ? groupBest[SEMANTIC_SCORE_GROUPS[group]] : null;
    for (let s = 0; s < sampleCount; s++) {
      const value = logits[offset + samples[s]];
      if (value > best[s]) {
        second[s] = best[s];
        best[s] = value;
        bestClass[s] = c;
      } else if (value > second[s]) {
        second[s] = value;
      }
      if (map && value > map[s]) map[s] = value;
    }
  }
  const groupIndex = Object.fromEntries(
    SEMANTIC_SCORE_GROUPS.map((id, index) => [id, index]),
  ) as Record<SemanticScoreGroup, number>;
  const score = (group: SemanticScoreGroup, s: number): number => {
    const own = groupBest[group][s];
    if (!Number.isFinite(own)) return 0;
    // If the winner is inside this group, the runner-up is the best opponent we
    // know of; otherwise the overall best logit is the opponent.
    const other = groups[bestClass[s]] === groupIndex[group] ? second[s] : best[s];
    const margin = Number.isFinite(other) ? own - other : 8;
    return 1 / (1 + Math.exp(-Math.max(-30, Math.min(30, margin))));
  };
  for (let s = 0; s < sampleCount; s++) {
    maps.sky[s] = score('sky', s);
    maps.vegetation[s] = score('vegetation', s);
    maps.water[s] = score('water', s);
    maps.building[s] = score('building', s);
    // Skin is the person class, gated by skin-tone chroma at raster time.
    maps.skin[s] = score('person', s);
    // Foreground falls back to person + vehicles/animals when no subject matte
    // is in memory (the rasterizer prefers the matte).
    maps.foreground[s] = Math.max(score('person', s), score('vehicle', s));
  }
  return maps;
}

/**
 * Soft skin-tone membership from YCbCr (BT.601), 0..1.
 *
 * The semantic model's `person` class includes clothes and hair, so the Skin
 * category multiplies it by this gate. The ranges are the long-standing portrait
 * skin box (Cb 77–127, Cr 133–173) with a 6-unit soft edge and a luma guard.
 */
export function skinChromaLikelihood(r: number, g: number, b: number): number {
  const R = r * 255;
  const G = g * 255;
  const B = b * 255;
  const cb = 128 - 0.168736 * R - 0.331264 * G + 0.5 * B;
  const cr = 128 + 0.5 * R - 0.418688 * G - 0.081312 * B;
  const luma = 0.299 * R + 0.587 * G + 0.114 * B;
  const band = (value: number, low: number, high: number, soft: number): number => {
    if (value <= low - soft || value >= high + soft) return 0;
    if (value >= low && value <= high) return 1;
    if (value < low) return (value - (low - soft)) / soft;
    return 1 - (value - high) / soft;
  };
  const cbScore = band(cb, 77, 127, 6);
  const crScore = band(cr, 133, 173, 6);
  // Shadow guard: very dark hair and foliage sit inside the chroma box, so the
  // low end ramps in at 55 rather than 30 (a lit face is well above it).
  const lowLight = Math.min(1, Math.max(0, (luma - 55) / 30));
  const highLight = Math.min(1, Math.max(0, (252 - luma) / 18));
  // Saturation ceiling: red hair and painted surfaces are far more saturated
  // than a lit face (0.58 → 0.80 ramp), which keeps them out.
  const max = Math.max(R, G, B);
  const min = Math.min(R, G, B);
  const saturation = max > 0 ? (max - min) / max : 0;
  const saturationScore = saturation <= 0.58 ? 1 : saturation >= 0.8 ? 0 : 1 - (saturation - 0.58) / 0.22;
  // Both chroma axes must agree; one alone selects far too much of a scene.
  return Math.min(cbScore, crScore) * Math.min(lowLight, highLight) * saturationScore;
}
