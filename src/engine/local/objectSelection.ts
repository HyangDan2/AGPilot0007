/**
 * WO-HF-04.2 — Object Selection: rectangle → GrabCut → edge-aligned alpha.
 *
 * This module is the bridge between the mask contract and `grabcut.ts`:
 *
 *  1. The rectangle and the ± hint strokes live in **source NIS**. Everything
 *     here reads them through the same output→source projection the rest of the
 *     mask engine uses, so a box drawn before Guided Upright still sits on the
 *     same content afterwards.
 *  2. The cut itself runs on a **working grid** — the 384 px mask grid scaled
 *     down until the undecided node count fits `GRABCUT_MAX_NODES`. A 384 px
 *     grid is ~0.2 MP; re-cutting that at full size on every hint would cost
 *     more than the preview has. The working grid is what keeps this inside a
 *     frame budget in plain TypeScript.
 *  3. The binary result is bilinearly upsampled to the mask grid and refined
 *     with a **guided filter** driven by the photo's own luma, so the boundary
 *     snaps back to the real edge instead of showing the working grid's
 *     stair-stepping. This is the same idea a matting-aware upsample uses, just
 *     without a model.
 *
 * No solved alpha is cached here: the mask runtime keys the compiled layer by
 * the layer's alpha revision, so a slider drag never re-enters this code.
 */
import {
  MAX_OBJECT_ITERATIONS,
  OBJECT_GMM_COMPONENTS,
  type MaskBrushStroke,
  type MaskObjectRect,
  type MaskObjectSource,
  type MaskPoint,
} from '../contracts/maskLayers';
import { clamp01, strokesCoverage } from './maskStroke';
import { runGrabCut, TRIMAP_BACKGROUND, TRIMAP_FOREGROUND, TRIMAP_PROBABLE } from './grabcut';

/**
 * Target short side of the **box** on the working grid: the resolution of the
 * cut is driven by the object, not by the frame. A small object keeps the full
 * mask grid (it would otherwise be solved at a handful of cells) while a box
 * that fills the frame is solved coarser, which is also what keeps the cost
 * proportional to the box area rather than to the photo.
 */
export const GRABCUT_TARGET_BOX_SHORT = 96;
/** Undecided pixels above which the working grid is scaled down. */
export const GRABCUT_MAX_NODES = 24000;
/** A rect narrower than this (in NIS) counts as "not drawn yet". */
export const OBJECT_MIN_RECT = 0.006;
export const OBJECT_DEFAULT_EDGE_SENSITIVITY = 0.55;
export const OBJECT_DEFAULT_ITERATIONS = 3;
export const OBJECT_DEFAULT_COMPONENTS = OBJECT_GMM_COMPONENTS;
/** A hint counts once the stroke covers more than half the cell. */
export const OBJECT_HINT_THRESHOLD = 0.5;

/** Guided-filter radius, in mask-grid cells. */
const REFINE_RADIUS = 2;
/** Guided-filter regularisation on the luma variance. */
const REFINE_EPSILON = 0.0025;

/** Structural copy of the rasterizer context, so this module owns no cycle. */
export interface ObjectSelectionContext {
  grid: { width: number; height: number };
  /** Corrected (output) NIS → source NIS. */
  map: (point: MaskPoint) => MaskPoint;
  sourceAspect: number;
  pixels: { width: number; height: number; data: Uint8ClampedArray } | null;
}

export interface ObjectSolveStats {
  /** Working-grid size the cut ran on. */
  workGrid: [number, number];
  /** Free (undecided) nodes of the last cut. */
  nodes: number;
  arcs: number;
  iterations: number;
  milliseconds: number;
  /** Why the result is a plain rectangle, when it is. */
  fallback: 'none' | 'empty-rect' | 'no-pixels';
}

export interface ObjectSelectionResult {
  /** Coverage 0..1 on the mask grid. */
  coverage: Float32Array;
  stats: ObjectSolveStats;
}

/**
 * Diagnostics for UAT: the last solve's cost and the number of solves so far.
 * Exposed the same way `maskStageMetrics` is — read-only, never used by the
 * product code.
 */
let lastStats: ObjectSolveStats | null = null;
let solveCount = 0;

export function objectSelectionDiagnostics(): { last: ObjectSolveStats | null; solves: number } {
  return { last: lastStats, solves: solveCount };
}

export function resetObjectSelectionDiagnostics(): void {
  lastStats = null;
  solveCount = 0;
}

export function isObjectRectUsable(rect: MaskObjectRect): boolean {
  return (
    Number.isFinite(rect.width) &&
    Number.isFinite(rect.height) &&
    rect.width >= OBJECT_MIN_RECT &&
    rect.height >= OBJECT_MIN_RECT
  );
}

/** Normalises a drag from any corner into x/y + positive width/height. */
export function objectRectFromPoints(a: MaskPoint, b: MaskPoint): MaskObjectRect {
  const x = clamp01(Math.min(a.x, b.x));
  const y = clamp01(Math.min(a.y, b.y));
  const width = Math.min(clamp01(Math.abs(b.x - a.x)), 1 - x);
  const height = Math.min(clamp01(Math.abs(b.y - a.y)), 1 - y);
  return { x, y, width: Math.max(0, width), height: Math.max(0, height) };
}

/** `{x,y,w,h}` → the four corners, in source NIS. */
export function objectRectCorners(rect: MaskObjectRect): MaskPoint[] {
  return [
    { x: rect.x, y: rect.y },
    { x: rect.x + rect.width, y: rect.y },
    { x: rect.x + rect.width, y: rect.y + rect.height },
    { x: rect.x, y: rect.y + rect.height },
  ];
}

export type ObjectRectCorner = 0 | 1 | 2 | 3;

/**
 * Moves corner `corner` of the rect to `point`, keeping the opposite corner
 * pinned. Used by the overlay's corner handles; the result is a normalised
 * (positive width/height, inside the frame) rect.
 */
export function resizeObjectRect(
  rect: MaskObjectRect,
  corner: ObjectRectCorner,
  point: MaskPoint,
): MaskObjectRect {
  const corners = objectRectCorners(rect);
  const opposite = corners[(corner + 2) % 4];
  return objectRectFromPoints(opposite, point);
}

export function objectRectContains(rect: MaskObjectRect, point: MaskPoint): boolean {
  return (
    point.x >= rect.x &&
    point.x <= rect.x + rect.width &&
    point.y >= rect.y &&
    point.y <= rect.y + rect.height
  );
}

function sampleBilinear(
  pixels: { width: number; height: number; data: Uint8ClampedArray },
  u: number,
  v: number,
  out: Float32Array,
  offset: number,
): void {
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
  for (let channel = 0; channel < 3; channel++) {
    const top = data[i00 + channel] * (1 - fx) + data[i10 + channel] * fx;
    const bottom = data[i01 + channel] * (1 - fx) + data[i11 + channel] * fx;
    out[offset + channel] = (top * (1 - fy) + bottom * fy) / 255;
  }
}

/** Box mean with clamped edges — the building block of the guided filter. */
function boxMean(source: Float32Array, width: number, height: number, radius: number): Float32Array {
  const r = Math.max(0, Math.round(radius));
  if (r <= 0) return source.slice();
  const horizontal = new Float32Array(source.length);
  const output = new Float32Array(source.length);
  const norm = 1 / (2 * r + 1);
  for (let y = 0; y < height; y++) {
    const row = y * width;
    let sum = 0;
    for (let x = -r; x <= r; x++) sum += source[row + Math.min(width - 1, Math.max(0, x))];
    for (let x = 0; x < width; x++) {
      horizontal[row + x] = sum * norm;
      sum -= source[row + Math.min(width - 1, Math.max(0, x - r))];
      sum += source[row + Math.min(width - 1, Math.max(0, x + r + 1))];
    }
  }
  for (let x = 0; x < width; x++) {
    let sum = 0;
    for (let y = -r; y <= r; y++) sum += horizontal[Math.min(height - 1, Math.max(0, y)) * width + x];
    for (let y = 0; y < height; y++) {
      output[y * width + x] = sum * norm;
      sum -= horizontal[Math.min(height - 1, Math.max(0, y - r)) * width + x];
      sum += horizontal[Math.min(height - 1, Math.max(0, y + r + 1)) * width + x];
    }
  }
  return output;
}

function rectCoverage(rect: MaskObjectRect, width: number, height: number, coords: Float32Array): Float32Array {
  const out = new Float32Array(width * height);
  for (let index = 0; index < out.length; index++) {
    out[index] = objectRectContains(rect, { x: coords[index * 2], y: coords[index * 2 + 1] }) ? 1 : 0;
  }
  return out;
}

function emptyStats(workGrid: [number, number], fallback: ObjectSolveStats['fallback']): ObjectSolveStats {
  return {
    workGrid,
    nodes: 0,
    arcs: 0,
    iterations: 0,
    milliseconds: 0,
    fallback,
  };
}

interface Region {
  x0: number;
  y0: number;
  width: number;
  height: number;
}

/**
 * Footprint of the box on the mask grid, padded. Everything outside it is
 * outside the rectangle, so the cut, the refinement and the coverage all agree
 * it is 0 — there is no reason to run any of them there. That is what keeps a
 * small object cheap in a large photo.
 */
function regionFor(
  rect: MaskObjectRect,
  gridWidth: number,
  gridHeight: number,
  coords: Float32Array,
): Region {
  const pad = Math.min(0.5, Math.max(0.02, 0.35 * Math.min(rect.width, rect.height)));
  const expanded = {
    x: Math.max(0, rect.x - pad),
    y: Math.max(0, rect.y - pad),
    width: Math.min(1, rect.x + rect.width + pad) - Math.max(0, rect.x - pad),
    height: Math.min(1, rect.y + rect.height + pad) - Math.max(0, rect.y - pad),
  };
  let minX = gridWidth;
  let minY = gridHeight;
  let maxX = -1;
  let maxY = -1;
  for (let y = 0; y < gridHeight; y++) {
    for (let x = 0; x < gridWidth; x++) {
      const index = y * gridWidth + x;
      if (!objectRectContains(expanded, { x: coords[index * 2], y: coords[index * 2 + 1] })) continue;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
  }
  if (maxX < minX || maxY < minY) {
    return { x0: 0, y0: 0, width: gridWidth, height: gridHeight };
  }
  const x0 = Math.max(0, minX - 2);
  const y0 = Math.max(0, minY - 2);
  const x1 = Math.min(gridWidth, maxX + 3);
  const y1 = Math.min(gridHeight, maxY + 3);
  return { x0, y0, width: x1 - x0, height: y1 - y0 };
}

/** Working grid for a region: driven by the box size, capped by the node budget. */
function workingGrid(
  region: Region,
  gridWidth: number,
  gridHeight: number,
  rect: MaskObjectRect,
): { width: number; height: number } {
  const boxShort = Math.min(rect.width * gridWidth, rect.height * gridHeight);
  let scale = boxShort > 0 ? Math.min(1, GRABCUT_TARGET_BOX_SHORT / boxShort) : 1;
  const area = Math.max(1e-6, Math.min(1, rect.width) * Math.min(1, rect.height));
  const probable = area * gridWidth * gridHeight * scale * scale;
  if (probable > GRABCUT_MAX_NODES) scale *= Math.sqrt(GRABCUT_MAX_NODES / probable);
  return {
    width: Math.max(16, Math.min(region.width, Math.round(region.width * scale))),
    height: Math.max(16, Math.min(region.height, Math.round(region.height * scale))),
  };
}

/**
 * Solves one Object source onto the mask grid. Deterministic: the same source,
 * grid and photo pixels always produce the same bytes.
 */
export function solveObjectSelection(
  source: MaskObjectSource,
  ctx: ObjectSelectionContext,
  coords: Float32Array,
): ObjectSelectionResult {
  const { width, height } = ctx.grid;
  const emptyGrid = (): Float32Array => new Float32Array(width * height);
  const rect = source.rect;
  if (!isObjectRectUsable(rect)) {
    return { coverage: emptyGrid(), stats: emptyStats([0, 0], 'empty-rect') };
  }

  const region = regionFor(rect, width, height, coords);
  const work = workingGrid(region, width, height, rect);
  if (!ctx.pixels) {
    // The photo cannot be read on this device. The rectangle is still exactly
    // what the user drew, so honour it instead of returning nothing.
    return {
      coverage: rectCoverage(rect, width, height, coords),
      stats: emptyStats([work.width, work.height], 'no-pixels'),
    };
  }

  const started = typeof performance !== 'undefined' ? performance.now() : Date.now();

  const cells = work.width * work.height;
  const rgb = new Float32Array(cells * 3);
  const trimap = new Uint8Array(cells);
  const foregroundStrokes: MaskBrushStroke[] = source.foregroundStrokes;
  const backgroundStrokes: MaskBrushStroke[] = source.backgroundStrokes;

  for (let y = 0; y < work.height; y++) {
    const v = (region.y0 + ((y + 0.5) * region.height) / work.height) / height;
    for (let x = 0; x < work.width; x++) {
      const index = y * work.width + x;
      const u = (region.x0 + ((x + 0.5) * region.width) / work.width) / width;
      const point = ctx.map({ x: u, y: v });
      sampleBilinear(ctx.pixels, point.x, point.y, rgb, index * 3);
      const inside = objectRectContains(rect, point);
      let label: number = inside ? TRIMAP_PROBABLE : TRIMAP_BACKGROUND;
      if (foregroundStrokes.length > 0 || backgroundStrokes.length > 0) {
        const foregroundHint = foregroundStrokes.length > 0
          ? strokesCoverage(foregroundStrokes, point, ctx.sourceAspect)
          : 0;
        const backgroundHint = backgroundStrokes.length > 0
          ? strokesCoverage(backgroundStrokes, point, ctx.sourceAspect)
          : 0;
        if (backgroundHint >= OBJECT_HINT_THRESHOLD && backgroundHint >= foregroundHint) {
          label = TRIMAP_BACKGROUND;
        } else if (foregroundHint >= OBJECT_HINT_THRESHOLD) {
          label = TRIMAP_FOREGROUND;
        }
      }
      trimap[index] = label;
    }
  }

  // A trimap with no undecided cell is the rectangle alone: nothing to cut.
  let probable = 0;
  for (let index = 0; index < cells; index++) if (trimap[index] === TRIMAP_PROBABLE) probable += 1;
  if (probable === 0) {
    return {
      coverage: rectCoverage(rect, width, height, coords),
      stats: emptyStats([work.width, work.height], 'no-pixels'),
    };
  }

  const cut = runGrabCut({
    width: work.width,
    height: work.height,
    rgb,
    trimap,
    components: source.components || OBJECT_DEFAULT_COMPONENTS,
    iterations: Math.min(MAX_OBJECT_ITERATIONS, source.iterations || OBJECT_DEFAULT_ITERATIONS),
    edgeSensitivity: source.edgeSensitivity,
  });

  // --- upsample the cut onto the region's grid cells -----------------------
  const regionCells = region.width * region.height;
  const upsampled = new Float32Array(regionCells);
  const scaleX = work.width / region.width;
  const scaleY = work.height / region.height;
  for (let y = 0; y < region.height; y++) {
    const wy = Math.min(work.height - 1, Math.max(0, (y + 0.5) * scaleY - 0.5));
    const y0 = Math.floor(wy);
    const y1 = Math.min(work.height - 1, y0 + 1);
    const fy = wy - y0;
    for (let x = 0; x < region.width; x++) {
      const wx = Math.min(work.width - 1, Math.max(0, (x + 0.5) * scaleX - 0.5));
      const x0 = Math.floor(wx);
      const x1 = Math.min(work.width - 1, x0 + 1);
      const fx = wx - x0;
      const top = cut.labels[y0 * work.width + x0] * (1 - fx) + cut.labels[y0 * work.width + x1] * fx;
      const bottom = cut.labels[y1 * work.width + x0] * (1 - fx) + cut.labels[y1 * work.width + x1] * fx;
      upsampled[y * region.width + x] = top * (1 - fy) + bottom * fy;
    }
  }

  // --- edge-aware refinement (guided filter on luma) ------------------------
  const luma = new Float32Array(regionCells);
  const pixel = new Float32Array(3);
  for (let y = 0; y < region.height; y++) {
    for (let x = 0; x < region.width; x++) {
      const index = y * region.width + x;
      const gridIndex = (region.y0 + y) * width + (region.x0 + x);
      sampleBilinear(ctx.pixels, coords[gridIndex * 2], coords[gridIndex * 2 + 1], pixel, 0);
      luma[index] = 0.2126 * pixel[0] + 0.7152 * pixel[1] + 0.0722 * pixel[2];
    }
  }
  const meanLuma = boxMean(luma, region.width, region.height, REFINE_RADIUS);
  const meanAlpha = boxMean(upsampled, region.width, region.height, REFINE_RADIUS);
  const lumaSquared = new Float32Array(regionCells);
  const product = new Float32Array(regionCells);
  for (let index = 0; index < regionCells; index++) {
    lumaSquared[index] = luma[index] * luma[index];
    product[index] = luma[index] * upsampled[index];
  }
  const meanLumaSquared = boxMean(lumaSquared, region.width, region.height, REFINE_RADIUS);
  const meanProduct = boxMean(product, region.width, region.height, REFINE_RADIUS);
  const slope = new Float32Array(regionCells);
  const offset = new Float32Array(regionCells);
  for (let index = 0; index < regionCells; index++) {
    const variance = Math.max(0, meanLumaSquared[index] - meanLuma[index] * meanLuma[index]);
    const covariance = meanProduct[index] - meanLuma[index] * meanAlpha[index];
    const a = covariance / (variance + REFINE_EPSILON);
    slope[index] = a;
    offset[index] = meanAlpha[index] - a * meanLuma[index];
  }
  const meanSlope = boxMean(slope, region.width, region.height, REFINE_RADIUS);
  const meanOffset = boxMean(offset, region.width, region.height, REFINE_RADIUS);

  const coverage = new Float32Array(width * height);
  for (let y = 0; y < region.height; y++) {
    for (let x = 0; x < region.width; x++) {
      const index = y * region.width + x;
      const gridIndex = (region.y0 + y) * width + (region.x0 + x);
      if (!objectRectContains(rect, { x: coords[gridIndex * 2], y: coords[gridIndex * 2 + 1] })) continue;
      // Blend toward the refined edge only where the raw label is ambiguous:
      // deep inside or outside the object the cut is authoritative, and the
      // guided filter must not pull a flat gradient into the mask.
      const refined = clamp01(meanSlope[index] * luma[index] + meanOffset[index]);
      const raw = clamp01(upsampled[index]);
      const ambiguity = 1 - Math.abs(raw * 2 - 1);
      coverage[gridIndex] = clamp01(raw + (refined - raw) * ambiguity * 0.9);
    }
  }

  const finished = typeof performance !== 'undefined' ? performance.now() : Date.now();
  const stats: ObjectSolveStats = {
    workGrid: [work.width, work.height],
    nodes: cut.graph.nodes,
    arcs: cut.graph.arcs,
    iterations: cut.iterations,
    milliseconds: Math.round((finished - started) * 100) / 100,
    fallback: 'none',
  };
  lastStats = stats;
  solveCount += 1;
  return { coverage, stats };
}

/** Rasterizer entry point: the coverage alone. */
export function objectSelectionCoverage(
  source: MaskObjectSource,
  ctx: ObjectSelectionContext,
  coords: { coords: Float32Array },
): Float32Array {
  return solveObjectSelection(source, ctx, coords.coords).coverage;
}
