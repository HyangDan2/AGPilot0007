/**
 * WO-HF-04.2 — Object Selection: rectangle → GrabCut → edge-aligned alpha.
 * WO-HF-04.2.1 — FIX-01 hole filling, FIX-02 adaptive grid + edge-aware
 * upsampling, FIX-04 a plain-data job the worker can run, FIX-05 honest failure.
 *
 * This module is the bridge between the mask contract and `grabcut.ts`:
 *
 *  1. The rectangle and the ± hint strokes live in **source NIS**. Everything
 *     here reads them through the same output→source projection the rest of the
 *     mask engine uses, so a box drawn before Guided Upright still sits on the
 *     same content afterwards.
 *  2. The cut runs on a **working grid** that is chosen from the box, not from
 *     the frame: the short side of the box targets `OBJECT_TARGET_BOX_SHORT`
 *     cells and the undecided node count is capped by `GRABCUT_MAX_NODES`. A
 *     small object keeps the full mask grid; a box that fills the frame is
 *     solved coarser, so the cost follows the object.
 *  3. The binary result goes through `maskHoleFill` (FIX-01) on the region grid:
 *     enclosed eye/mouth-sized holes are closed, one-cell breaks are bridged,
 *     dust is dropped — and a protected cell (a − hint, a Remove brush) or a
 *     large enclosed gap (arm against body, chair slats) is left alone.
 *  4. The repaired map is refined with a **guided filter whose coefficients are
 *     computed on the working grid and upsampled**, evaluated against the
 *     photo's own luma at region resolution. That is an edge-aware upsample, not
 *     a Gaussian blur: it moves the boundary onto the real edge and leaves the
 *     cut's confident interior and exterior untouched.
 *
 * FIX-04: `solveObjectJob` takes only plain data (typed arrays and numbers), so
 * the same code runs on the main thread (tests, fallback) and inside
 * `objectSelectionWorker.ts` (product path).
 *
 * FIX-05: a solve never returns "the whole rectangle" as if it were a mask. It
 * either returns coverage or a typed failure, and `objectSelectionAsync.ts`
 * keeps the previous good result for the layer while the UI says what failed.
 *
 * No solved alpha is cached here: the async cache keys the result by the layer's
 * alpha revision, so a slider drag never re-enters this code.
 */
import {
  MAX_OBJECT_ITERATIONS,
  OBJECT_GMM_COMPONENTS,
  type MaskBrushStroke,
  type MaskObjectRect,
  type MaskObjectSource,
  type MaskPoint,
} from '../contracts/maskLayers';
import { geometryToSource } from '../contracts/geometryMappings';
import type { GeometryTransform } from '../contracts/geometry';
import { applyOpticalHomography } from '../contracts/optical';
import { clamp01, strokesCoverage } from './maskStroke';
import { fillMaskHoles, type HoleStats } from './maskHoleFill';
import { runGrabCut, TRIMAP_BACKGROUND, TRIMAP_FOREGROUND, TRIMAP_PROBABLE } from './grabcut';

/**
 * Default target for the **short side of the box** on the working grid. 192 is
 * the measured default: 96 visibly stair-steps a face boundary (the guided
 * upsample cannot invent the shape it never saw) while 256 costs ~1.8× the cut
 * time for a boundary difference the 384 mask grid cannot express anyway. The
 * numbers behind that choice are in `docs/uat/hf-04-hybrid-local-masking.md`
 * (UAT 6 — Working Grid 96/192/256).
 */
export const OBJECT_TARGET_BOX_SHORT = 192;
/** Undecided pixels above which the working grid is scaled down. */
export const GRABCUT_MAX_NODES = 48000;
/** Node cap on a phone-class device (FIX-02: memory and compute ceiling kept). */
export const GRABCUT_MAX_NODES_MOBILE = 24000;
/** The three grids UAT compares; `OBJECT_TARGET_BOX_SHORT` must be one of them. */
export const OBJECT_GRID_PRESETS = [96, 192, 256] as const;
/** A rect narrower than this (in NIS) counts as "not drawn yet". */
export const OBJECT_MIN_RECT = 0.006;
export const OBJECT_DEFAULT_EDGE_SENSITIVITY = 0.55;
export const OBJECT_DEFAULT_ITERATIONS = 3;
export const OBJECT_DEFAULT_COMPONENTS = OBJECT_GMM_COMPONENTS;
/** A hint counts once the stroke covers more than half the cell. */
export const OBJECT_HINT_THRESHOLD = 0.5;

/** Guided-filter radius, in working-grid cells. */
const REFINE_RADIUS = 2;
/** How much of the refined edge replaces the raw label at maximum ambiguity. */
const REFINE_STRENGTH = 0.9;

/**
 * Serializable form of the output→source projection — the only thing the mask
 * worker needs to rebuild the exact same `map` the rasterizer used.
 */
export interface ObjectProjectionPayload {
  aspect: number;
  framing: GeometryTransform;
  homography: number[] | null;
}

/** Structural copy of the rasterizer context, so this module owns no cycle. */
export interface ObjectSelectionContext {
  grid: { width: number; height: number };
  /** Corrected (output) NIS → source NIS. */
  map: (point: MaskPoint) => MaskPoint;
  sourceAspect: number;
  pixels: { width: number; height: number; data: Uint8ClampedArray } | null;
  /** FIX-02 — target short side of the box (tests and UAT override it). */
  targetShortSide?: number;
  /** FIX-02 — node ceiling; a phone-class device passes the mobile budget. */
  nodeBudget?: number;
}

/** FIX-05 — why a solve produced no coverage. */
export type ObjectFailure =
  | 'none'
  /** No rectangle drawn yet. Not a failure of the engine; the UI says "drag a box". */
  | 'empty-rect'
  /** The photo's pixels cannot be read on this device (decode failed, …). */
  | 'no-pixels'
  /** Every cell of the box is a sure label, so there is nothing for GrabCut to cut. */
  | 'degenerate-trimap'
  /** The worker was terminated (photo switch, cancel) or threw. */
  | 'worker-error';

export interface ObjectSolveStats {
  /** Working-grid size the cut ran on. */
  workGrid: [number, number];
  /** Target short side that grid was chosen for (FIX-02). */
  targetShortSide: number;
  /** Free (undecided) nodes of the last cut. */
  nodes: number;
  arcs: number;
  iterations: number;
  milliseconds: number;
  /** FIX-01 — what the repair pass did. */
  holes: HoleStats;
  fallback: ObjectFailure;
}

export interface ObjectSelectionResult {
  /** Coverage 0..1 on the mask grid. All zeros on a failure. */
  coverage: Float32Array;
  stats: ObjectSolveStats;
  status: 'ok' | 'failed';
  failure: ObjectFailure;
}

/**
 * Everything one solve needs, as plain data. This is what crosses the worker
 * boundary (FIX-04) and what the synchronous fallback uses unchanged.
 */
export interface ObjectSolveJob {
  source: MaskObjectSource;
  grid: { width: number; height: number };
  /** Output NIS per grid cell, two floats each (source NIS after the map). */
  coords: Float32Array;
  pixels: { width: number; height: number; data: Uint8ClampedArray } | null;
  sourceAspect: number;
  projection: ObjectProjectionPayload | null;
  /**
   * The projection as a function, for the synchronous path only (a structured
   * clone cannot carry it; the worker rebuilds it from `projection`).
   */
  map?: (point: MaskPoint) => MaskPoint;
  /**
   * Grid-sized protection (1 = never fill this cell): the object's own − hints
   * and any Remove-brush coverage on the same layer (FIX-01).
   */
  protect?: Float32Array | null;
  targetShortSide?: number;
  nodeBudget?: number;
  /**
   * Diagnostics only (UAT): run the cut without the FIX-01 repair pass, so the
   * before/after alpha pair is the same solve with and without hole filling.
   * Never set from product code.
   */
  skipHoleFill?: boolean;
}

/** Diagnostics for UAT: the last solve's cost and the number of solves so far. */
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

function lumaOf(rgb: Float32Array, index: number): number {
  return 0.2126 * rgb[index * 3] + 0.7152 * rgb[index * 3 + 1] + 0.0722 * rgb[index * 3 + 2];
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

function emptyHoleStats(): HoleStats {
  return {
    holes: 0,
    holesFilled: 0,
    filledCells: 0,
    closedCells: 0,
    islandsRemoved: 0,
    protectedCells: 0,
    objectCells: 0,
  };
}

function emptyStats(workGrid: [number, number], fallback: ObjectFailure, target: number): ObjectSolveStats {
  return {
    workGrid,
    targetShortSide: target,
    nodes: 0,
    arcs: 0,
    iterations: 0,
    milliseconds: 0,
    holes: emptyHoleStats(),
    fallback,
  };
}

interface Region {
  x0: number;
  y0: number;
  width: number;
  height: number;
  /** Region cells whose source point is inside the rectangle (the cut's free set). */
  interior: number;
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
    return { x0: 0, y0: 0, width: gridWidth, height: gridHeight, interior: 0 };
  }
  const x0 = Math.max(0, minX - 2);
  const y0 = Math.max(0, minY - 2);
  const x1 = Math.min(gridWidth, maxX + 3);
  const y1 = Math.min(gridHeight, maxY + 3);
  let interior = 0;
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const index = y * gridWidth + x;
      if (objectRectContains(rect, { x: coords[index * 2], y: coords[index * 2 + 1] })) interior += 1;
    }
  }
  return { x0, y0, width: x1 - x0, height: y1 - y0, interior };
}

export interface WorkGridChoice {
  width: number;
  height: number;
  /** Why this size: the box target, the node ceiling, or the region itself. */
  limitedBy: 'target' | 'nodes' | 'region';
  /** 1 = the working grid is the region grid (no upsampling). */
  scale: number;
}

/**
 * FIX-02 — the working grid follows the **box**, in this order:
 *
 *  1. Never larger than the region (upscaling a cut invents nothing).
 *  2. The box's short side is brought to `targetShortSide` cells, so a small
 *     object is not solved on a handful of cells and a large one is not solved
 *     at full grid resolution.
 *  3. The undecided area must fit `nodeBudget`, which is the memory/compute
 *     ceiling the phone-class budget keeps.
 */
export function chooseWorkGrid(
  region: Region,
  rect: MaskObjectRect,
  gridWidth: number,
  gridHeight: number,
  targetShortSide = OBJECT_TARGET_BOX_SHORT,
  nodeBudget = GRABCUT_MAX_NODES,
): WorkGridChoice {
  const boxShort = Math.min(rect.width * gridWidth, rect.height * gridHeight);
  let scale = boxShort > 0 ? Math.min(1, targetShortSide / boxShort) : 1;
  let limitedBy: WorkGridChoice['limitedBy'] = scale < 1 ? 'target' : 'region';
  // Free cells at this scale: the interior scaled down, plus the boundary error
  // a downsampled grid can add on each side (the trimap is sampled per cell, so
  // a cell just inside or outside the box counts either way).
  const boundary = 2 * (region.width + region.height) * scale + 16;
  const probable = Math.max(0, region.interior * scale * scale) + boundary;
  if (probable > nodeBudget) {
    const interior = Math.max(1, region.interior);
    scale *= Math.sqrt(Math.max(0, nodeBudget - boundary) / interior);
    limitedBy = 'nodes';
  }
  const width = Math.max(16, Math.min(region.width, Math.round(region.width * scale)));
  const height = Math.max(16, Math.min(region.height, Math.round(region.height * scale)));
  if (width === region.width && height === region.height) limitedBy = 'region';
  return { width, height, limitedBy, scale };
}

/**
 * Guided-filter coefficients on the working grid. `a` follows the luma edges,
 * `b` is the local level; evaluating `a*I + b` at a finer grid is the edge-aware
 * upsample (He et al., "guided filter" §4 — the O(N) fast variant).
 */
function guidedCoefficients(
  luma: Float32Array,
  labels: Float32Array,
  width: number,
  height: number,
  epsilon: number,
): { a: Float32Array; b: Float32Array } {
  const meanLuma = boxMean(luma, width, height, REFINE_RADIUS);
  const meanLabels = boxMean(labels, width, height, REFINE_RADIUS);
  const lumaSquared = new Float32Array(luma.length);
  const product = new Float32Array(luma.length);
  for (let index = 0; index < luma.length; index++) {
    lumaSquared[index] = luma[index] * luma[index];
    product[index] = luma[index] * labels[index];
  }
  const meanLumaSquared = boxMean(lumaSquared, width, height, REFINE_RADIUS);
  const meanProduct = boxMean(product, width, height, REFINE_RADIUS);
  const a = new Float32Array(luma.length);
  const b = new Float32Array(luma.length);
  for (let index = 0; index < luma.length; index++) {
    const variance = Math.max(0, meanLumaSquared[index] - meanLuma[index] * meanLuma[index]);
    const covariance = meanProduct[index] - meanLuma[index] * meanLabels[index];
    const slope = covariance / (variance + epsilon);
    a[index] = slope;
    b[index] = meanLabels[index] - slope * meanLuma[index];
  }
  return {
    a: boxMean(a, width, height, REFINE_RADIUS),
    b: boxMean(b, width, height, REFINE_RADIUS),
  };
}

/** Bilinear read of a small buffer at a fractional position (clamped). */
function sampleBuffer(
  buffer: Float32Array,
  width: number,
  height: number,
  x: number,
  y: number,
): number {
  const cx = Math.min(width - 1, Math.max(0, x));
  const cy = Math.min(height - 1, Math.max(0, y));
  const x0 = Math.floor(cx);
  const y0 = Math.floor(cy);
  const x1 = Math.min(width - 1, x0 + 1);
  const y1 = Math.min(height - 1, y0 + 1);
  const fx = cx - x0;
  const fy = cy - y0;
  const top = buffer[y0 * width + x0] * (1 - fx) + buffer[y0 * width + x1] * fx;
  const bottom = buffer[y1 * width + x0] * (1 - fx) + buffer[y1 * width + x1] * fx;
  return top * (1 - fy) + bottom * fy;
}

/**
 * Solves one Object job. Deterministic: the same job always produces the same
 * bytes. `protect` is read at region resolution so a − hint or a Remove brush
 * survives every pass.
 */
export function solveObjectJob(job: ObjectSolveJob): ObjectSelectionResult {
  const { width, height } = job.grid;
  const target = job.targetShortSide ?? OBJECT_TARGET_BOX_SHORT;
  const emptyGrid = (): Float32Array => new Float32Array(width * height);
  const rect = job.source.rect;
  if (!isObjectRectUsable(rect)) {
    return {
      coverage: emptyGrid(),
      stats: emptyStats([0, 0], 'empty-rect', target),
      status: 'failed',
      failure: 'empty-rect',
    };
  }

  const region = regionFor(rect, width, height, job.coords);
  const work = chooseWorkGrid(
    region,
    rect,
    width,
    height,
    target,
    job.nodeBudget ?? GRABCUT_MAX_NODES,
  );
  const workGrid: [number, number] = [work.width, work.height];

  // FIX-05: a photo whose pixels cannot be read is a failure, not a mask. The
  // previous behaviour returned the rectangle, which then looked like a normal
  // (and useless) selection.
  if (!job.pixels) {
    return {
      coverage: emptyGrid(),
      stats: emptyStats(workGrid, 'no-pixels', target),
      status: 'failed',
      failure: 'no-pixels',
    };
  }

  const started = typeof performance !== 'undefined' ? performance.now() : Date.now();
  const map = job.map ?? buildProjectionMap(job.projection);

  const cells = work.width * work.height;
  const rgb = new Float32Array(cells * 3);
  const trimap = new Uint8Array(cells);
  const foregroundStrokes: MaskBrushStroke[] = job.source.foregroundStrokes;
  const backgroundStrokes: MaskBrushStroke[] = job.source.backgroundStrokes;
  const hasHints = foregroundStrokes.length > 0 || backgroundStrokes.length > 0;

  for (let y = 0; y < work.height; y++) {
    const v = (region.y0 + ((y + 0.5) * region.height) / work.height) / height;
    for (let x = 0; x < work.width; x++) {
      const index = y * work.width + x;
      const u = (region.x0 + ((x + 0.5) * region.width) / work.width) / width;
      const point = map({ x: u, y: v });
      sampleBilinear(job.pixels, point.x, point.y, rgb, index * 3);
      const inside = objectRectContains(rect, point);
      let label: number = inside ? TRIMAP_PROBABLE : TRIMAP_BACKGROUND;
      if (hasHints) {
        const foregroundHint = foregroundStrokes.length > 0
          ? strokesCoverage(foregroundStrokes, point, job.sourceAspect)
          : 0;
        const backgroundHint = backgroundStrokes.length > 0
          ? strokesCoverage(backgroundStrokes, point, job.sourceAspect)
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
      coverage: emptyGrid(),
      stats: emptyStats(workGrid, 'degenerate-trimap', target),
      status: 'failed',
      failure: 'degenerate-trimap',
    };
  }

  const cut = runGrabCut({
    width: work.width,
    height: work.height,
    rgb,
    trimap,
    components: job.source.components || OBJECT_DEFAULT_COMPONENTS,
    iterations: Math.min(MAX_OBJECT_ITERATIONS, job.source.iterations || OBJECT_DEFAULT_ITERATIONS),
    edgeSensitivity: job.source.edgeSensitivity,
  });

  // --- upsample the cut onto the region's grid cells -----------------------
  const regionCells = region.width * region.height;
  const raw = new Float32Array(regionCells);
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
      raw[y * region.width + x] = top * (1 - fy) + bottom * fy;
    }
  }

  // Region-resolution luma: the photo's own edges, sampled through the same
  // projection, at exactly the cells the mask grid will use.
  const regionLuma = new Float32Array(regionCells);
  const pixel = new Float32Array(3);
  for (let y = 0; y < region.height; y++) {
    for (let x = 0; x < region.width; x++) {
      const index = y * region.width + x;
      const gridIndex = (region.y0 + y) * width + (region.x0 + x);
      sampleBilinear(job.pixels, job.coords[gridIndex * 2], job.coords[gridIndex * 2 + 1], pixel, 0);
      regionLuma[index] = 0.2126 * pixel[0] + 0.7152 * pixel[1] + 0.0722 * pixel[2];
    }
  }

  // FIX-01 — repair the cut before it is pulled onto the edges: enclosed
  // eye/mouth holes, one-cell breaks, stray dust. `protect` is the user's word:
  // a − hint or a Remove brush on the same layer keeps those cells as they are.
  const protectRegion = job.protect ? cropProtect(job.protect, width, region) : null;
  const repaired = job.skipHoleFill
    ? { data: raw.slice(), stats: emptyHoleStats() }
    : fillMaskHoles(
        { mask: raw, width: region.width, height: region.height, protect: protectRegion },
        { closeRadius: 1 },
      );

  // FIX-02 — edge-aware upsample + refinement. The coefficients are computed on
  // the working grid (cheap) and evaluated at region resolution against the real
  // luma. `edgeSensitivity` sets how tightly the boundary follows an edge.
  const sensitivity = clamp01(
    job.source.edgeSensitivity === undefined ? OBJECT_DEFAULT_EDGE_SENSITIVITY : job.source.edgeSensitivity,
  );
  const epsilon = 0.02 - 0.0195 * sensitivity;
  const workLuma = new Float32Array(cells);
  for (let index = 0; index < cells; index++) workLuma[index] = lumaOf(rgb, index);
  const workLabels = new Float32Array(cells);
  for (let index = 0; index < cells; index++) workLabels[index] = cut.labels[index];
  const coefficients = guidedCoefficients(workLuma, workLabels, work.width, work.height, epsilon);

  const coverage = new Float32Array(width * height);
  const finalRegion = new Float32Array(regionCells);
  for (let y = 0; y < region.height; y++) {
    for (let x = 0; x < region.width; x++) {
      const index = y * region.width + x;
      const gridIndex = (region.y0 + y) * width + (region.x0 + x);
      const point = { x: job.coords[gridIndex * 2], y: job.coords[gridIndex * 2 + 1] };
      const insideRect = objectRectContains(rect, point);
      const protectedCell = !!protectRegion && protectRegion[index] === 1;
      if (!insideRect && !protectedCell) continue;
      const value = repaired.data[index];
      // Deep inside or outside the object the cut is authoritative: the guided
      // filter must not pull a flat gradient into the mask. Only the ambiguous
      // band (and the boundary the repair just moved) is replaced by the
      // edge-aware value.
      const refinedX = (x + 0.5) * scaleX - 0.5;
      const refinedY = (y + 0.5) * scaleY - 0.5;
      const refined = clamp01(
        sampleBuffer(coefficients.a, work.width, work.height, refinedX, refinedY) * regionLuma[index] +
          sampleBuffer(coefficients.b, work.width, work.height, refinedX, refinedY),
      );
      const rawValue = clamp01(value);
      const ambiguity = 1 - Math.abs(rawValue * 2 - 1);
      finalRegion[index] = clamp01(rawValue + (refined - rawValue) * ambiguity * REFINE_STRENGTH);
    }
  }

  // FIX-01/FIX-02 — the edge-aware pass can leave a speck (a 1–2 cell notch) just
  // inside the boundary where the luma guide dips. Those are artifacts, not
  // holes a user drew, so one tiny-budget pass removes them; the size limit is
  // far below an eye and the − hint / Remove brush protection still applies.
  const despeckled = job.skipHoleFill
    ? { data: finalRegion }
    : fillMaskHoles(
        { mask: finalRegion, width: region.width, height: region.height, protect: protectRegion },
        { maxHoleCells: 12, closeRadius: 0, minIslandCells: 6 },
      );
  for (let y = 0; y < region.height; y++) {
    for (let x = 0; x < region.width; x++) {
      const index = y * region.width + x;
      const gridIndex = (region.y0 + y) * width + (region.x0 + x);
      const value = despeckled.data[index];
      const protectedCell = !!protectRegion && protectRegion[index] === 1;
      const point = { x: job.coords[gridIndex * 2], y: job.coords[gridIndex * 2 + 1] };
      if (value <= 0 && !protectedCell && !objectRectContains(rect, point)) continue;
      coverage[gridIndex] = value;
    }
  }

  const finished = typeof performance !== 'undefined' ? performance.now() : Date.now();
  const stats: ObjectSolveStats = {
    workGrid,
    targetShortSide: target,
    nodes: cut.graph.nodes,
    arcs: cut.graph.arcs,
    iterations: cut.iterations,
    milliseconds: Math.round((finished - started) * 100) / 100,
    holes: repaired.stats,
    fallback: 'none',
  };
  lastStats = stats;
  solveCount += 1;
  return { coverage, stats, status: 'ok', failure: 'none' };
}

/** Crops a grid-sized protection buffer to the region the cut works on. */
function cropProtect(protect: Float32Array, gridWidth: number, region: Region): Uint8Array {
  const out = new Uint8Array(region.width * region.height);
  for (let y = 0; y < region.height; y++) {
    for (let x = 0; x < region.width; x++) {
      const value = protect[(region.y0 + y) * gridWidth + (region.x0 + x)];
      out[y * region.width + x] = value >= 0.35 ? 1 : 0;
    }
  }
  return out;
}

/**
 * Rebuilds the output→source map from the serializable payload. The very same
 * functions the renderer uses (`geometryToSource`, `applyOpticalHomography`), so
 * the worker cannot drift from the preview: a structured clone cannot carry a
 * function across the worker boundary, but it can carry these numbers.
 */
export function buildProjectionMap(
  projection: ObjectProjectionPayload | null,
): (point: MaskPoint) => MaskPoint {
  if (!projection) return (point) => point;
  const { framing, homography } = projection;
  return (point) => {
    const corrected = geometryToSource(point, framing, projection.aspect);
    return homography ? applyOpticalHomography(homography, corrected) : corrected;
  };
}

/**
 * Solves one Object source onto the mask grid from a context (the rasterizer's
 * call). Kept for the synchronous path: tests, the fallback when no worker is
 * available, and the export path before the worker has answered.
 */
export function solveObjectSelection(
  source: MaskObjectSource,
  ctx: ObjectSelectionContext,
  coords: Float32Array,
  protect?: Float32Array | null,
): ObjectSelectionResult {
  return solveObjectJob({
    source,
    grid: ctx.grid,
    coords,
    pixels: ctx.pixels,
    sourceAspect: ctx.sourceAspect,
    projection: null,
    map: ctx.map,
    protect: protect ?? null,
    targetShortSide: ctx.targetShortSide,
    nodeBudget: ctx.nodeBudget,
  });
}

/** Rasterizer entry point: the coverage alone. */
export function objectSelectionCoverage(
  source: MaskObjectSource,
  ctx: ObjectSelectionContext,
  coords: { coords: Float32Array },
  protect?: Float32Array | null,
): Float32Array {
  return solveObjectSelection(source, ctx, coords.coords, protect).coverage;
}

