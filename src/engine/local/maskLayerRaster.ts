/**
 * WO-HF-04 · WO-02/WO-03 — mask rasterizer (pure, no DOM).
 *
 * Mask layers are rasterized onto their own square-ish grid (WO-07: the mask
 * grid is independent of the image and preview resolution) and only then
 * upscaled to whatever the renderer asks for. The rasterizer is deliberately
 * DOM-free so the same code path can be exercised in unit tests, in the preview
 * and in the full-resolution export.
 *
 * Source semantics
 * ----------------
 *  - Subject / Background: reuse the auto subject matte already in memory. No
 *    inference happens here; the alpha arrives projected into the output frame.
 *  - Color Range: evaluated against the **original** photo pixels through the
 *    output→source projection, so a later global/local adjustment can never
 *    cascade into the selection.
 *  - Luminance Range: same original-pixel basis, one Rec.709 luma per sample.
 *  - Brush: strokes are stored in source NIS and read through the same
 *    projection, so a Guided Upright warp keeps the painted area on the same
 *    content.
 *  - Object (HF-04.2): the rectangle and the ± hints are source NIS, so the
 *    GrabCut solve that `objectSelection.ts` runs sees the same content after a
 *    warp as before it. The solve is cached by the layer's alpha revision, so a
 *    slider move never re-cuts.
 *  - Semantic (HF-04.3): the worker labels the photo once per photo + grid and
 *    returns six class-probability maps in source NIS. This source picks the
 *    categories, applies Confidence / Edge softness and folds them as a union;
 *    changing those values re-thresholds, it never re-runs the model.
 */
import {
  MAX_MASK_LAYERS,
  maskLayersRenderable,
  type MaskBrushSource,
  type MaskBrushStroke,
  type MaskColorSource,
  type MaskLayer,
  type MaskLayerColorSample,
  type MaskLayerSource,
  type MaskLayerState,
  type MaskLinearGradientSource,
  type MaskLuminanceSource,
  type MaskObjectSource,
  type MaskPoint,
  type MaskRadialGradientSource,
  type MaskSemanticClass,
  type MaskSemanticSource,
  type MaskSourceMode,
} from '../contracts/maskLayers';
import { recordAlphaCompiles } from './maskStageMetrics';
import { EPSILON, clamp01, smoothstep, strokesCoverage } from './maskStroke';
import type { ObjectFailure, ObjectProjectionPayload } from './objectSelection';
import { objectCoverageForSource } from './objectSelectionAsync';
import { skinChromaLikelihood, type SemanticFailure } from './semanticInference';
import { semanticMapsForSource } from './semanticSolveAsync';

/** Short side of the mask grid, in mask pixels. */
export const MASK_GRID_SHORT_SIDE = 384;

export interface MaskGrid {
  width: number;
  height: number;
}

/** Original photo pixels at a working resolution, sRGB bytes. */
export interface MaskSourcePixels {
  width: number;
  height: number;
  data: Uint8ClampedArray;
}

/** Subject alpha in the output frame (normalized sampling, 0..255). */
export interface MaskSubjectAlpha {
  width: number;
  height: number;
  data: Uint8Array;
}

export interface MaskSourceContext {
  grid: MaskGrid;
  /** Corrected (output) NIS → source NIS. Identity when nothing is warped. */
  map: (point: MaskPoint) => MaskPoint;
  /** Widest aspect of the photo (W/H), used to keep brush radii round. */
  sourceAspect: number;
  subjectAlpha: MaskSubjectAlpha | null;
  pixels: MaskSourcePixels | null;
  /** Photo the compile belongs to, for the object worker's last-good rule. */
  photoKey?: string | null;
  /** WO-HF-04.2.1 — the same projection as plain numbers, for the worker. */
  projection?: ObjectProjectionPayload | null;
  /** WO-HF-04.2.1 — node ceiling for an object cut (mobile passes the lower one). */
  nodeBudget?: number;
}

export interface CompiledMaskLayerAlpha {
  width: number;
  height: number;
  /** Coverage 0..1 after invert and feather, row-major. */
  data: Float32Array;
}

export interface CompiledMaskLayer {
  id: string;
  /** Layer name at compile time (export gate messages / future UI). */
  name: string;
  revision: number;
  adjustmentRevision: number;
  opacity: number;
  enabled: boolean;
  /** Same meaning/direction as the global sliders (WO-04). */
  adjustment: MaskLayer['adjustment'];
  alpha: CompiledMaskLayerAlpha;
  /** Fraction of the grid the layer covers (UI thumbnail caption). */
  coverage: number;
  /**
   * FIX-02 — identity of this layer's coverage buffer (selection content,
   * layer revision, grid). Unlike the revision counter it cannot collide after
   * an undo-then-different-edit, so a cached canvas or texture is only reused
   * for byte-equivalent coverage.
   */
  alphaKey: string;
  /**
   * FIX-01 — a Subject/Background source arrived but no matte was available
   * (still inferring, failed, or belonging to another photo). The layer is kept
   * in the list but its alpha is empty and Invert is *not* applied: inverting a
   * mask that does not exist yet selected the whole image, which is exactly the
   * failure the correction removes.
   */
  matteMissing: boolean;
  /**
   * WO-HF-04.2.1 (FIX-04) — an Object source is being solved in the worker. The
   * layer keeps its last good coverage (if any) and the panel says it is working.
   */
  objectPending: boolean;
  /** WO-HF-04.2.1 (FIX-05) — the last Object solve failed; Retry is offered. */
  objectFailed: boolean;
  objectFailure: ObjectFailure;
  /** Identity of the object solve this layer's coverage came from, if any. */
  objectKey: string | null;
  /** WO-HF-04.3 — the scene labels for this photo are still being computed. */
  semanticPending: boolean;
  semanticFailed: boolean;
  semanticFailure: SemanticFailure;
  /** Identity of the class-map solve this coverage came from, if any. */
  semanticKey: string | null;
}

export interface CompiledMaskLayerState {
  enabled: boolean;
  layers: CompiledMaskLayer[];
  grid: MaskGrid;
  /** FIX-02 — photo and projection the buffers were compiled for. */
  photoKey: string | null;
  projectionKey: string;
  matteVersion: number;
  /** Identity of everything that determines the alpha buffers (FIX-02). */
  alphaIdentity: string;
}

/** Mask grid for an aspect ratio: the short side is fixed at MASK_GRID_SHORT_SIDE. */
export function maskGridFor(aspect: number, shortSide = MASK_GRID_SHORT_SIDE): MaskGrid {
  const safe = Number.isFinite(aspect) && aspect > 0 ? aspect : 1;
  const side = Math.max(32, Math.round(shortSide));
  return safe >= 1
    ? { width: Math.round(side * safe), height: side }
    : { width: side, height: Math.round(side / safe) };
}

/** Precomputed source coordinate for every grid cell (one pass per compile). */
export interface SourceCoordinateGrid {
  grid: MaskGrid;
  /** u,v in source NIS, two floats per cell. */
  coords: Float32Array;
  /** True when every source coordinate is inside [0,1] (no warp, no padding). */
  identityInside: boolean;
}

export function createSourceCoordinateGrid(ctx: MaskSourceContext): SourceCoordinateGrid {
  const { width, height } = ctx.grid;
  const coords = new Float32Array(width * height * 2);
  let identityInside = true;
  for (let y = 0; y < height; y++) {
    const v = (y + 0.5) / height;
    for (let x = 0; x < width; x++) {
      const u = (x + 0.5) / width;
      const point = ctx.map({ x: u, y: v });
      const index = (y * width + x) * 2;
      coords[index] = point.x;
      coords[index + 1] = point.y;
      if (identityInside && (point.x < 0 || point.x > 1 || point.y < 0 || point.y > 1)) identityInside = false;
    }
  }
  return { grid: ctx.grid, coords, identityInside };
}

function sampleBilinearPixels(pixels: MaskSourcePixels, u: number, v: number): [number, number, number] {
  const { width, height, data } = pixels;
  const x = Math.min(width - 1, Math.max(0, u * width - 0.5));
  const y = Math.min(height - 1, Math.max(0, v * height - 0.5));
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
  const channel = (offset: number): number => {
    const top = data[i00 + offset] * (1 - fx) + data[i10 + offset] * fx;
    const bottom = data[i01 + offset] * (1 - fx) + data[i11 + offset] * fx;
    return (top * (1 - fy) + bottom * fy) / 255;
  };
  return [channel(0), channel(1), channel(2)];
}

function sampleAlpha(alpha: MaskSubjectAlpha, u: number, v: number): number {
  const { width, height, data } = alpha;
  const x = Math.min(width - 1, Math.max(0, u * width - 0.5));
  const y = Math.min(height - 1, Math.max(0, v * height - 0.5));
  const x0 = Math.floor(x);
  const y0 = Math.floor(y);
  const x1 = Math.min(width - 1, x0 + 1);
  const y1 = Math.min(height - 1, y0 + 1);
  const fx = x - x0;
  const fy = y - y0;
  const top = data[y0 * width + x0] * (1 - fx) + data[y0 * width + x1] * fx;
  const bottom = data[y1 * width + x0] * (1 - fx) + data[y1 * width + x1] * fx;
  return (top * (1 - fy) + bottom * fy) / 255;
}

function rgbToHsv(r: number, g: number, b: number): [number, number, number] {
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const delta = max - min;
  let h = 0;
  if (delta > EPSILON) {
    if (max === r) h = 60 * (((g - b) / delta) % 6);
    else if (max === g) h = 60 * ((b - r) / delta + 2);
    else h = 60 * ((r - g) / delta + 4);
  }
  if (h < 0) h += 360;
  return [h / 360, max <= EPSILON ? 0 : delta / max, max];
}

const srgbToLinear = (value: number): number =>
  value <= 0.04045 ? value / 12.92 : Math.pow((value + 0.055) / 1.055, 2.4);

/** CIE76 Lab (D65). Only distances matter here. */
function rgbToLab(r: number, g: number, b: number): [number, number, number] {
  const lr = srgbToLinear(r);
  const lg = srgbToLinear(g);
  const lb = srgbToLinear(b);
  const x = (lr * 0.4124564 + lg * 0.3575761 + lb * 0.1804375) / 0.95047;
  const y = lr * 0.2126729 + lg * 0.7151522 + lb * 0.072175;
  const z = (lr * 0.0193339 + lg * 0.119192 + lb * 0.9503041) / 1.08883;
  const f = (t: number): number => (t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 16 / 116);
  const fx = f(x);
  const fy = f(y);
  const fz = f(z);
  return [116 * fy - 16, 500 * (fx - fy), 200 * (fy - fz)];
}

/** Normalized 0..1 colour distance; the same scale for every sample. */
function colorDistance(
  space: 'hsv' | 'lab',
  pixel: [number, number, number],
  sample: MaskLayerColorSample,
): number {
  if (space === 'lab') {
    const a = rgbToLab(pixel[0], pixel[1], pixel[2]);
    const b = rgbToLab(sample.r, sample.g, sample.b);
    const dl = (a[0] - b[0]) / 100;
    const da = (a[1] - b[1]) / 128;
    const db = (a[2] - b[2]) / 128;
    return Math.sqrt(0.5 * dl * dl + 0.25 * da * da + 0.25 * db * db);
  }
  const a = rgbToHsv(pixel[0], pixel[1], pixel[2]);
  const b = rgbToHsv(sample.r, sample.g, sample.b);
  const rawHue = Math.abs(a[0] - b[0]);
  const dh = Math.min(rawHue, 1 - rawHue) * 2;
  const ds = Math.abs(a[1] - b[1]);
  const dv = Math.abs(a[2] - b[2]);
  return Math.sqrt(0.5 * dh * dh + 0.25 * ds * ds + 0.25 * dv * dv);
}

function rangeBand(distance: number, tolerance: number, softness: number): number {
  const limit = Math.max(EPSILON, tolerance);
  const inner = limit * (1 - clamp01(softness));
  if (inner <= EPSILON) return distance <= limit ? 1 : 0;
  return 1 - smoothstep(inner, limit, distance);
}

function blendInto(result: Float32Array, index: number, value: number, mode: MaskSourceMode): void {
  const base = result[index];
  const coverage = clamp01(value);
  let next: number;
  if (mode === 'subtract') next = base * (1 - coverage);
  else if (mode === 'intersect') next = base * coverage;
  else next = base + coverage - base * coverage;
  result[index] = clamp01(next);
}

/**
 * Union of a stroke list as a protection buffer, restricted to the strokes'
 * bounding box so a long stroke list does not cost a full-grid pass. A − hint on
 * the object source and a Remove-brush stroke on the same layer both become
 * "never fill this cell" for FIX-01.
 */
function strokeProtect(
  strokes: readonly MaskBrushStroke[],
  gridW: number,
  gridH: number,
  coords: Float32Array,
  sourceAspect: number,
  out: Float32Array,
): void {
  if (strokes.length === 0) return;
  let minX = 1;
  let minY = 1;
  let maxX = 0;
  let maxY = 0;
  let size = 0;
  for (const stroke of strokes) {
    if (stroke.size > size) size = stroke.size;
    for (const point of stroke.points) {
      if (point.x < minX) minX = point.x;
      if (point.x > maxX) maxX = point.x;
      if (point.y < minY) minY = point.y;
      if (point.y > maxY) maxY = point.y;
    }
  }
  if (maxX < minX) return;
  const pad = size * Math.max(1, sourceAspect);
  minX -= pad;
  maxX += pad;
  minY -= pad;
  maxY += pad;
  for (let y = 0; y < gridH; y++) {
    for (let x = 0; x < gridW; x++) {
      const index = y * gridW + x;
      const point = { x: coords[index * 2], y: coords[index * 2 + 1] };
      if (point.x < minX || point.x > maxX || point.y < minY || point.y > maxY) continue;
      out[index] = strokesCoverage(strokes, point, sourceAspect) >= 0.35 ? 1 : 0;
    }
  }
}

/** Object-source status collected during one compile. */
interface ObjectRasterStatus {
  pending: boolean;
  failed: boolean;
  failure: ObjectFailure;
  key: string | null;
}

/** Semantic-source status collected during one compile. */
interface SemanticRasterStatus {
  pending: boolean;
  failed: boolean;
  failure: SemanticFailure;
  key: string | null;
  ready: boolean;
}

/** Bilinear read of a grid-sized class map at source NIS (u,v). */
function sampleClassMap(map: Float32Array, width: number, height: number, u: number, v: number): number {
  const x = Math.min(width - 1, Math.max(0, u * width - 0.5));
  const y = Math.min(height - 1, Math.max(0, v * height - 0.5));
  const x0 = Math.floor(x);
  const y0 = Math.floor(y);
  const x1 = Math.min(width - 1, x0 + 1);
  const y1 = Math.min(height - 1, y0 + 1);
  const fx = x - x0;
  const fy = y - y0;
  const top = map[y0 * width + x0] * (1 - fx) + map[y0 * width + x1] * fx;
  const bottom = map[y1 * width + x0] * (1 - fx) + map[y1 * width + x1] * fx;
  return top * (1 - fy) + bottom * fy;
}

/** One category's coverage for one cell, before it is folded into the union. */
function semanticCategoryCoverage(input: {
  category: MaskSemanticClass;
  maps: Record<MaskSemanticClass, Float32Array>;
  grid: MaskGrid;
  coords: Float32Array;
  index: number;
  outputX: number;
  outputY: number;
  pixels: MaskSourcePixels | null;
  subjectAlpha: MaskSubjectAlpha | null;
  confidence: number;
  softness: number;
}): number {
  const { category, maps, grid, coords, index, pixels, subjectAlpha } = input;
  const u = coords[index * 2];
  const v = coords[index * 2 + 1];
  // Foreground prefers the subject matte (better hair/edge quality); the model's
  // person/vehicle/animal classes answer only when no matte is in memory.
  if (category === 'foreground' && subjectAlpha) {
    const matte = sampleAlpha(subjectAlpha, input.outputX, input.outputY);
    return gateCoverage(matte, input.confidence, input.softness);
  }
  let probability = sampleClassMap(maps[category], grid.width, grid.height, u, v);
  if (category === 'skin' && pixels) {
    const [r, g, b] = sampleBilinearPixels(pixels, u, v);
    probability *= skinChromaLikelihood(r, g, b);
  }
  return gateCoverage(probability, input.confidence, input.softness);
}

/** Confidence threshold with a soft band whose width is Edge softness. */
function gateCoverage(probability: number, confidence: number, softness: number): number {
  const band = 0.02 + 0.28 * clamp01(softness);
  const low = Math.max(0, confidence - band);
  const high = Math.min(1, confidence + band);
  if (high - low < 1e-6) return probability >= high ? 1 : 0;
  return smoothstep(low, high, probability);
}

/** Per-category override lookup (source-wide defaults when absent). */
function semanticThresholds(source: MaskSemanticSource, category: MaskSemanticClass): { confidence: number; softness: number } {
  const override = source.perClass.find((entry) => entry.id === category);
  return {
    confidence: override ? override.confidence : source.confidence,
    softness: override ? override.softness : source.softness,
  };
}

/** Per-compile object context: the shared alpha key, the protection buffer. */
interface ObjectCompileContext {
  alphaKey: string;
  layerId: string;
  protect: Float32Array | null;
  status: ObjectRasterStatus;
}

/**
 * Rasterizes one source onto the grid. `coords` is the shared projection grid;
 * `result` is the layer accumulator the source is blended into.
 */
function rasterizeSource(
  source: MaskLayerSource,
  ctx: MaskSourceContext,
  coords: SourceCoordinateGrid,
  result: Float32Array,
  object: ObjectCompileContext,
  semantic: SemanticRasterStatus,
  sourceIndex: number,
): void {
  const { width, height } = ctx.grid;
  switch (source.type) {
    case 'semantic': {
      const typed = source as MaskSemanticSource;
      const resolved = semanticMapsForSource({
        photoKey: ctx.photoKey ?? null,
        grid: ctx.grid,
        pixels: ctx.pixels,
      });
      semantic.key = resolved.key;
      if (resolved.pending) semantic.pending = true;
      if (resolved.failed) {
        semantic.failed = true;
        semantic.failure = resolved.failure;
      }
      if (!resolved.maps) return;
      semantic.ready = true;
      const maps = resolved.maps;
      // Thresholds do not vary per cell: resolve them once per source.
      const selections = typed.classes.map((category) => ({
        category,
        ...semanticThresholds(typed, category),
      }));
      for (let y = 0; y < height; y++) {
        const outputY = (y + 0.5) / height;
        for (let x = 0; x < width; x++) {
          const index = y * width + x;
          let best = 0;
          for (const selection of selections) {
            const coverage = semanticCategoryCoverage({
              category: selection.category,
              maps,
              grid: ctx.grid,
              coords: coords.coords,
              index,
              outputX: (x + 0.5) / width,
              outputY,
              pixels: ctx.pixels,
              subjectAlpha: ctx.subjectAlpha,
              confidence: selection.confidence,
              softness: selection.softness,
            });
            if (coverage > best) best = coverage;
          }
          blendInto(result, index, best, source.mode);
        }
      }
      return;
    }
    case 'subject':
    case 'background': {
      if (!ctx.subjectAlpha) return;
      for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
          const index = y * width + x;
          const alpha = sampleAlpha(ctx.subjectAlpha, (x + 0.5) / width, (y + 0.5) / height);
          blendInto(result, index, source.type === 'subject' ? alpha : 1 - alpha, source.mode);
        }
      }
      return;
    }
    case 'color': {
      if (!ctx.pixels) return;
      const typed = source as MaskColorSource;
      const samples = typed.samples;
      for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
          const index = y * width + x;
          const u = coords.coords[index * 2];
          const v = coords.coords[index * 2 + 1];
          const pixel = sampleBilinearPixels(ctx.pixels, u, v);
          let best = 0;
          for (const sample of samples) {
            const coverage = rangeBand(colorDistance(typed.space, pixel, sample), typed.tolerance, typed.softness);
            if (coverage > best) best = coverage;
            if (best >= 1) break;
          }
          blendInto(result, index, best, source.mode);
        }
      }
      return;
    }
    case 'luminance': {
      if (!ctx.pixels) return;
      const typed = source as MaskLuminanceSource;
      const feather = Math.max(0.001, typed.softness * 0.25);
      for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
          const index = y * width + x;
          const u = coords.coords[index * 2];
          const v = coords.coords[index * 2 + 1];
          const [r, g, b] = sampleBilinearPixels(ctx.pixels, u, v);
          const luma = 0.2126 * r + 0.7152 * g + 0.0722 * b;
          const low = smoothstep(typed.min - feather, typed.min + feather, luma);
          const high = 1 - smoothstep(typed.max - feather, typed.max + feather, luma);
          blendInto(result, index, clamp01(low * high), source.mode);
        }
      }
      return;
    }
    case 'brush': {
      const typed = source as MaskBrushSource;
      for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
          const index = y * width + x;
          const point = { x: coords.coords[index * 2], y: coords.coords[index * 2 + 1] };
          blendInto(result, index, strokesCoverage(typed.strokes, point, ctx.sourceAspect), source.mode);
        }
      }
      return;
    }
    case 'object': {
      const typed = source as MaskObjectSource;
      const resolved = objectCoverageForSource({
        source: typed,
        ctx,
        coords: coords.coords,
        alphaKey: object.alphaKey,
        layerId: object.layerId,
        sourceIndex,
        photoKey: ctx.photoKey ?? null,
        protect: object.protect,
      });
      if (resolved.pending) object.status.pending = true;
      if (resolved.failed) {
        object.status.failed = true;
        object.status.failure = resolved.failure;
      }
      if (resolved.key) object.status.key = resolved.key;
      if (!resolved.coverage) return;
      const coverage = resolved.coverage;
      for (let index = 0; index < coverage.length; index++) {
        blendInto(result, index, coverage[index], source.mode);
      }
      return;
    }
    case 'linear-gradient': {
      const typed = source as MaskLinearGradientSource;
      const sx = typed.start.x;
      const sy = typed.start.y;
      const dx = typed.end.x - sx;
      const dy = typed.end.y - sy;
      const lenSq = dx * dx + dy * dy;
      const count = width * height;
      if (lenSq <= EPSILON) {
        for (let index = 0; index < count; index++) {
          blendInto(result, index, 0, source.mode);
        }
        return;
      }
      for (let index = 0; index < count; index++) {
        const px = coords.coords[index * 2];
        const py = coords.coords[index * 2 + 1];
        const t = clamp01(((px - sx) * dx + (py - sy) * dy) / lenSq);
        const coverage = 1 - smoothstep(0, 1, t);
        blendInto(result, index, coverage, source.mode);
      }
      return;
    }
    case 'radial-gradient': {
      const typed = source as MaskRadialGradientSource;
      const rxLimit = typed.radiusX;
      const ryLimit = typed.radiusY;
      const invertInside = typed.invertInside === true;
      const count = width * height;
      if (rxLimit <= EPSILON || ryLimit <= EPSILON) {
        const fallback = invertInside ? 1 : 0;
        for (let index = 0; index < count; index++) {
          blendInto(result, index, fallback, source.mode);
        }
        return;
      }
      const safeAspect = Number.isFinite(ctx.sourceAspect) && ctx.sourceAspect > 0 ? ctx.sourceAspect : 1;
      const scaleX = safeAspect >= 1 ? safeAspect : 1;
      const scaleY = safeAspect >= 1 ? 1 : 1 / safeAspect;
      const cx = typed.center.x;
      const cy = typed.center.y;
      const radians = (-typed.rotation * Math.PI) / 180;
      const cos = Math.cos(radians);
      const sin = Math.sin(radians);
      const inner = 1 - clamp01(typed.feather);
      for (let index = 0; index < count; index++) {
        const dx = (coords.coords[index * 2] - cx) * scaleX;
        const dy = (coords.coords[index * 2 + 1] - cy) * scaleY;
        const rx = dx * cos - dy * sin;
        const ry = dx * sin + dy * cos;
        const r = Math.hypot(rx / rxLimit, ry / ryLimit);
        let coverage = 1 - smoothstep(inner, 1, r);
        if (invertInside) coverage = 1 - coverage;
        blendInto(result, index, coverage, source.mode);
      }
      return;
    }
    default:
      return;
  }
}

/** Separable box blur (3 passes ≈ gaussian) used for the layer feather. */
function blurCoverage(coverage: Float32Array, width: number, height: number, radius: number): Float32Array {
  const r = Math.max(0, Math.min(64, Math.round(radius)));
  if (r <= 0) return coverage;
  let source = coverage;
  let target = new Float32Array(coverage.length);
  const passes = radius >= 2 ? 3 : 1;
  for (let pass = 0; pass < passes; pass++) {
    // Horizontal.
    for (let y = 0; y < height; y++) {
      const row = y * width;
      let sum = 0;
      for (let x = -r; x <= r; x++) sum += source[row + Math.min(width - 1, Math.max(0, x))];
      for (let x = 0; x < width; x++) {
        target[row + x] = sum / (2 * r + 1);
        const remove = source[row + Math.min(width - 1, Math.max(0, x - r))];
        const add = source[row + Math.min(width - 1, Math.max(0, x + r + 1))];
        sum += add - remove;
      }
    }
    // Vertical.
    const vertical = new Float32Array(coverage.length);
    for (let x = 0; x < width; x++) {
      let sum = 0;
      for (let y = -r; y <= r; y++) sum += target[Math.min(height - 1, Math.max(0, y)) * width + x];
      for (let y = 0; y < height; y++) {
        vertical[y * width + x] = sum / (2 * r + 1);
        const remove = target[Math.min(height - 1, Math.max(0, y - r)) * width + x];
        const add = target[Math.min(height - 1, Math.max(0, y + r + 1)) * width + x];
        sum += add - remove;
      }
    }
    source = vertical;
    target = new Float32Array(coverage.length);
  }
  return source;
}

/** True when the layer needs the auto subject matte to produce any coverage. */
export function maskLayerNeedsMatte(layer: MaskLayer): boolean {
  return layer.sources.some((source) => source.type === 'subject' || source.type === 'background');
}

/**
 * Compiles one layer to its alpha buffer (0..1). Sources fold in array order
 * with add/subtract/intersect, then Invert and Feather are applied — the exact
 * order the contract declares.
 *
 * FIX-01: a matte-dependent layer without a matte compiles to an empty buffer
 * and reports `matteMissing`; Invert is skipped so "nothing selected" cannot
 * turn into "the whole photo selected".
 */
export function layerAlphaKey(layer: MaskLayer, grid: MaskGrid, matteMissing = false): string {
  return JSON.stringify({
    id: layer.id,
    revision: layer.revision,
    inverted: layer.inverted,
    feather: layer.feather,
    sources: layer.sources,
    grid: [grid.width, grid.height],
    missing: matteMissing ? 1 : 0,
  });
}

/**
 * FIX-01 — the protection buffer for a layer's object solve: every − hint on the
 * Object source plus every Remove-brush stroke folded into the same layer. One
 * implementation, used by the compiler and by the UAT harness, so a "protected"
 * cell means the same thing in both.
 */
export function objectProtectBuffer(
  layer: MaskLayer,
  ctx: MaskSourceContext,
  coords: Float32Array,
): Float32Array | null {
  const hasObject = layer.sources.some((source) => source.type === 'object');
  if (!hasObject) return null;
  const { width, height } = ctx.grid;
  const protect = new Float32Array(width * height);
  for (const source of layer.sources) {
    const strokes =
      source.type === 'object'
        ? source.backgroundStrokes
        : source.type === 'brush' && source.mode === 'subtract'
          ? source.strokes
          : [];
    strokeProtect(strokes, width, height, coords, ctx.sourceAspect, protect);
  }
  return protect;
}

export function compileMaskLayer(layer: MaskLayer, ctx: MaskSourceContext, coords: SourceCoordinateGrid): CompiledMaskLayer {
  const { width, height } = ctx.grid;
  const matteMissing = maskLayerNeedsMatte(layer) && !ctx.subjectAlpha;
  const alphaKey = layerAlphaKey(layer, ctx.grid, matteMissing);
  recordAlphaCompiles();
  const objectStatus: ObjectRasterStatus = { pending: false, failed: false, failure: 'none', key: null };
  const semanticStatus: SemanticRasterStatus = { pending: false, failed: false, failure: 'none', key: null, ready: false };
  if (matteMissing) {
    return {
      id: layer.id,
      name: layer.name,
      revision: layer.revision,
      adjustmentRevision: layer.adjustmentRevision,
      opacity: layer.opacity,
      enabled: layer.enabled,
      adjustment: { ...layer.adjustment },
      alpha: { width, height, data: new Float32Array(width * height) },
      coverage: 0,
      alphaKey,
      matteMissing: true,
      objectPending: false,
      objectFailed: false,
      objectFailure: 'none',
      objectKey: null,
      semanticPending: false,
      semanticFailed: false,
      semanticFailure: 'none',
      semanticKey: null,
    };
  }
  // FIX-01 — the user's own "not here" statements on this layer, as a grid-sized
  // buffer: the object's − hints plus any Remove-brush stroke folded into it.
  const protect = objectProtectBuffer(layer, ctx, coords.coords);
  const object: ObjectCompileContext = { alphaKey, layerId: layer.id, protect, status: objectStatus };
  const coverage = new Float32Array(width * height);
  layer.sources.forEach((source, index) =>
    rasterizeSource(source, ctx, coords, coverage, object, semanticStatus, index),
  );
  // A semantic answer changes the coverage without changing any source field, so
  // the compiled identity (canvas/texture cache) must carry the solve state.
  // Without it a plan built while the layer was pending would keep serving the
  // empty canvas after the worker answered.
  const semanticIdentity = semanticStatus.key
    ? `${semanticStatus.ready ? 'ready' : semanticStatus.pending ? 'pending' : 'failed'}`
    : 'none';
  const compiledAlphaKey = semanticStatus.key
    ? `${alphaKey}|semantic:${semanticStatus.key}:${semanticIdentity}`
    : alphaKey;
  if (layer.inverted) {
    for (let index = 0; index < coverage.length; index++) coverage[index] = 1 - coverage[index];
  }
  const shortSide = Math.min(width, height);
  const feathered = blurCoverage(coverage, width, height, layer.feather * shortSide);
  let sum = 0;
  for (let index = 0; index < feathered.length; index++) {
    const value = clamp01(feathered[index]);
    feathered[index] = value;
    sum += value;
  }
  return {
    id: layer.id,
    name: layer.name,
    revision: layer.revision,
    adjustmentRevision: layer.adjustmentRevision,
    opacity: layer.opacity,
    enabled: layer.enabled,
    adjustment: { ...layer.adjustment },
    alpha: { width, height, data: feathered },
    coverage: feathered.length > 0 ? sum / feathered.length : 0,
    alphaKey: compiledAlphaKey,
    matteMissing: false,
    objectPending: objectStatus.pending,
    objectFailed: objectStatus.failed,
    objectFailure: objectStatus.failure,
    objectKey: objectStatus.key,
    semanticPending: semanticStatus.pending,
    semanticFailed: semanticStatus.failed,
    semanticFailure: semanticStatus.failure,
    semanticKey: semanticStatus.key,
  };
}

/**
 * Compiles every enabled layer of a state. Returns `enabled: false` when the
 * stage would be inert, so callers can keep the byte-identical path.
 */
export function compileMaskLayers(
  state: MaskLayerState,
  ctx: MaskSourceContext,
  identity: { photoKey: string | null; projectionKey: string; matteVersion: number } = {
    photoKey: null,
    projectionKey: 'identity',
    matteVersion: 0,
  },
): CompiledMaskLayerState {
  if (!maskLayersRenderable(state)) {
    return {
      enabled: false,
      layers: [],
      grid: ctx.grid,
      ...identity,
      alphaIdentity: maskAlphaIdentity(state, ctx.grid),
    };
  }
  const coords = createSourceCoordinateGrid(ctx);
  const layers: CompiledMaskLayer[] = [];
  for (const layer of state.layers.slice(0, MAX_MASK_LAYERS)) {
    if (!layer.enabled) continue;
    layers.push(compileMaskLayer(layer, ctx, coords));
  }
  return {
    enabled: layers.length > 0,
    layers,
    grid: ctx.grid,
    ...identity,
    alphaIdentity: maskAlphaIdentity(state, ctx.grid),
  };
}

/**
 * Identity of everything that changes the alpha buffers — and nothing else:
 * adjustment values and the adjustment revision are deliberately absent, which
 * is what lets FIX-03 keep the compiled buffers across a slider drag.
 */
export function maskAlphaIdentity(state: MaskLayerState, grid: MaskGrid): string {
  const layers = state.layers
    .filter((layer) => layer.enabled)
    .map((layer) => ({
      id: layer.id,
      name: layer.name,
      revision: layer.revision,
      inverted: layer.inverted,
      feather: layer.feather,
      sources: layer.sources,
    }));
  return JSON.stringify({ v: 1, enabled: state.enabled, grid: [grid.width, grid.height], layers });
}

/**
 * Stable identity of everything that changes the alpha buffers. Kept as the
 * runtime cache key: photo, projection, matte and the alpha identity above.
 */
export function maskLayerCompileKey(input: {
  state: MaskLayerState;
  projectionKey: string;
  photoKey: string | null;
  matteVersion: number;
  grid: MaskGrid;
  /**
   * WO-HF-04.2.1 — bumps when an object solve changes state, so the compiled
   * entry from a "pending" frame is never served after the worker answered.
   */
  objectRevision?: number;
  /** WO-HF-04.3 — same rule for the scene labels (per photo + grid). */
  semanticRevision?: number;
}): string {
  return JSON.stringify({
    v: 4,
    photo: input.photoKey,
    projection: input.projectionKey,
    matte: input.matteVersion,
    alpha: maskAlphaIdentity(input.state, input.grid),
    object: input.objectRevision ?? 0,
    semantic: input.semanticRevision ?? 0,
  });
}

/** Adjustment-only identity: the renderer plan key's colour part (FIX-02). */
export function maskAdjustmentIdentity(state: MaskLayerState): string {
  return JSON.stringify(
    state.layers
      .filter((layer) => layer.enabled)
      .map((layer) => [
        layer.id,
        layer.adjustmentRevision,
        layer.opacity,
        Object.keys(layer.adjustment)
          .sort()
          .map((key) => [key, layer.adjustment[key as keyof typeof layer.adjustment]]),
      ]),
  );
}

export function compiledMaskLayersActive(value: CompiledMaskLayerState | null | undefined): boolean {
  return (
    !!value &&
    value.enabled &&
    value.layers.some(
      (layer) => !layer.matteMissing && Object.keys(layer.adjustment).length > 0,
    )
  );
}
