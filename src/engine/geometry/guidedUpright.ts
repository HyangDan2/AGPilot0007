/**
 * WO-HF-03 — Guided Upright solver (perspective straightening).
 *
 * Pipeline implemented here, in the order the work order names it:
 *
 *   guide lines → vanishing-point estimation → constrained homography
 *   → inverse mapping (the stored matrix is corrected → source)
 *   → resampling (source stage, unchanged) → valid-region crop
 *
 * The correction is a true projective map. Each guide contributes its two
 * endpoints as a point correspondence to a target position that keeps the
 * segment's midpoint and metric length but points exactly along the vertical
 * (or horizontal) axis, so four correspondences fully determine the homography
 * and both guides come out parallel by construction. That choice is also what
 * fixes the remaining degrees of freedom the work order asks about: the
 * midpoint keeps the image centre in place, the metric length keeps the scale,
 * and nothing is left free to add shear nobody asked for.
 *
 * Two properties are relied on by the rest of the app:
 *  - the result is an ordinary `OpticalTransform` homography, so the existing
 *    source stage (preview, full-frame export and tiled export) warps with it
 *    and there is exactly one resample;
 *  - guides are stored in source NIS and the correction is expressed in the
 *    corrected frame, so a guide keeps describing the same photo edges whatever
 *    crop or rotation is applied on top.
 */
import { normalizeGuidedUpright, type GuideLine, type GuidedUprightMode } from '../contracts/guidedUpright';
import { geometryToSource, rotatedAspect, sourceToGeometry } from '../contracts/geometryMappings';
import type { GeometryTransform, RotationQuarter } from '../contracts/geometry';
import {
  applyOpticalHomography,
  determinantMat3,
  isInvertibleMat3,
  type Mat3,
  type OpticalTransform,
  type Point2,
} from '../contracts/optical';

const EPSILON = 1e-12;

export type GuidedUprightFailure =
  | 'no-guides'
  | 'guide-too-short'
  | 'guide-angle'
  | 'degenerate'
  | 'excessive-warp';

export type GuidedUprightWarning = 'guides-parallel';

export interface GuidedUprightInput {
  guides: readonly GuideLine[];
  mode: GuidedUprightMode;
  /** Source width / height. */
  sourceAspect: number;
  rotation?: RotationQuarter;
}

export interface GuidedUprightSolution {
  /** Corrected NIS → source NIS, the matrix the optical stage samples with. */
  homography: Mat3;
  /** Valid (in-image) quad in corrected NIS, TL TR BR BL order. */
  validQuad: readonly Point2[];
  /** Angle each guide still deviates from its target axis after the correction, degrees. */
  residualDeg: readonly [number, number];
  /** How far each guide was off before the correction, degrees. */
  deviationDeg: readonly [number, number];
  /** Angle between the two corrected guides; 0 means exactly parallel. */
  parallelismDeg: number;
  /** Vanishing point of the two guides in corrected metric space, null when parallel. */
  vanishingPoint: Point2 | null;
  /** True when the frame was already upright and no transform was produced. */
  skipped: boolean;
  warnings: readonly GuidedUprightWarning[];
}

export type GuidedUprightResult =
  | { ok: true; solution: GuidedUprightSolution }
  | { ok: false; reason: GuidedUprightFailure };

// ---------------------------------------------------------------------------
// Small homogeneous-matrix helpers (row-major, matching contracts/optical)
// ---------------------------------------------------------------------------

export function multiplyMat3(left: Mat3, right: Mat3): Mat3 {
  const out = new Array<number>(9).fill(0);
  for (let row = 0; row < 3; row++) {
    for (let column = 0; column < 3; column++) {
      let sum = 0;
      for (let index = 0; index < 3; index++) {
        sum += left[row * 3 + index] * right[index * 3 + column];
      }
      out[row * 3 + column] = sum;
    }
  }
  return out;
}

export function invertMat3(matrix: Mat3): Mat3 | null {
  if (!isInvertibleMat3(matrix)) return null;
  const [a, b, c, d, e, f, g, h, i] = matrix;
  const cofactorA = e * i - f * h;
  const cofactorB = -(d * i - f * g);
  const cofactorC = d * h - e * g;
  const determinant = a * cofactorA + b * cofactorB + c * cofactorC;
  if (!Number.isFinite(determinant) || Math.abs(determinant) < EPSILON) return null;
  const inverse = [
    cofactorA,
    -(b * i - c * h),
    b * f - c * e,
    cofactorB,
    a * i - c * g,
    -(a * f - c * d),
    cofactorC,
    -(a * h - b * g),
    a * e - b * d,
  ].map((value) => value / determinant);
  return inverse.every(Number.isFinite) ? inverse : null;
}

export const IDENTITY_MAT3: Mat3 = Object.freeze([1, 0, 0, 0, 1, 0, 0, 0, 1]) as unknown as Mat3;

/**
 * Homography mapping four points onto four points. Solves the 8x8 linear system
 * with h33 fixed to 1, which is enough for every non-degenerate quad here.
 */
export function homographyFromFourPoints(from: readonly Point2[], to: readonly Point2[]): Mat3 | null {
  if (from.length !== 4 || to.length !== 4) return null;
  const rows: number[][] = [];
  for (let index = 0; index < 4; index++) {
    const { x: u, y: v } = from[index];
    const { x, y } = to[index];
    rows.push([u, v, 1, 0, 0, 0, -u * x, -v * x, x]);
    rows.push([0, 0, 0, u, v, 1, -u * y, -v * y, y]);
  }
  const solution = solveLinearSystem(rows);
  if (!solution) return null;
  const matrix = [...solution, 1];
  return matrix.every(Number.isFinite) ? matrix : null;
}

/** Gaussian elimination with partial pivoting on an augmented system. */
function solveLinearSystem(rows: number[][]): number[] | null {
  const size = rows.length;
  const matrix = rows.map((row) => [...row]);
  for (let column = 0; column < size; column++) {
    let pivotRow = column;
    for (let row = column + 1; row < size; row++) {
      if (Math.abs(matrix[row][column]) > Math.abs(matrix[pivotRow][column])) pivotRow = row;
    }
    if (Math.abs(matrix[pivotRow][column]) < 1e-10) return null;
    if (pivotRow !== column) {
      const swap = matrix[column];
      matrix[column] = matrix[pivotRow];
      matrix[pivotRow] = swap;
    }
    const pivot = matrix[column][column];
    for (let row = column + 1; row < size; row++) {
      const factor = matrix[row][column] / pivot;
      if (factor === 0) continue;
      for (let k = column; k <= size; k++) matrix[row][k] -= factor * matrix[column][k];
    }
  }
  const solution = new Array<number>(size).fill(0);
  for (let row = size - 1; row >= 0; row--) {
    let sum = matrix[row][size];
    for (let column = row + 1; column < size; column++) sum -= matrix[row][column] * solution[column];
    solution[row] = sum / matrix[row][row];
    if (!Number.isFinite(solution[row])) return null;
  }
  return solution;
}

// ---------------------------------------------------------------------------
// Metric helpers: angles must not depend on the frame's aspect
// ---------------------------------------------------------------------------

export interface MetricPoint {
  x: number;
  y: number;
}

export function toMetric(point: Point2, aspect: number): MetricPoint {
  return { x: (point.x - 0.5) * aspect, y: point.y - 0.5 };
}

export function fromMetric(point: MetricPoint, aspect: number): Point2 {
  return { x: point.x / aspect + 0.5, y: point.y + 0.5 };
}

function subtract(left: MetricPoint, right: MetricPoint): MetricPoint {
  return { x: left.x - right.x, y: left.y - right.y };
}

function vectorLength(vector: MetricPoint): number {
  return Math.hypot(vector.x, vector.y);
}

/** Signed angle of a direction from the vertical (+y) or horizontal (+x) axis. */
export function angleFromAxis(direction: MetricPoint, mode: GuidedUprightMode): number {
  const degrees = mode === 'vertical'
    ? (Math.atan2(direction.x, direction.y) * 180) / Math.PI
    : (Math.atan2(direction.y, direction.x) * 180) / Math.PI;
  if (mode === 'vertical') {
    if (degrees > 90) return degrees - 180;
    if (degrees < -90) return degrees + 180;
    return degrees;
  }
  let wrapped = degrees;
  if (wrapped > 180) wrapped -= 360;
  if (wrapped <= -180) wrapped += 360;
  if (wrapped > 90) wrapped -= 180;
  if (wrapped < -90) wrapped += 180;
  return wrapped;
}

/** Vanishing point of two metric lines, null when they are (nearly) parallel. */
export function intersectLines(
  first: readonly [MetricPoint, MetricPoint],
  second: readonly [MetricPoint, MetricPoint],
): MetricPoint | null {
  const d1 = subtract(first[1], first[0]);
  const d2 = subtract(second[1], second[0]);
  const denominator = d1.x * d2.y - d1.y * d2.x;
  if (Math.abs(denominator) < 1e-9) return null;
  const delta = subtract(second[0], first[0]);
  const t = (delta.x * d2.y - delta.y * d2.x) / denominator;
  const point = { x: first[0].x + d1.x * t, y: first[0].y + d1.y * t };
  return Number.isFinite(point.x) && Number.isFinite(point.y) ? point : null;
}

// ---------------------------------------------------------------------------
// Framing: the guides live in source NIS, the correction in the corrected frame
// ---------------------------------------------------------------------------

/**
 * The legacy framing step (flip + quarter turn) that the geometry stage applies
 * before the crop. Straighten is deliberately excluded: the guided solver owns
 * the perspective, and mixing both would correct the same tilt twice.
 */
function framingGeometry(rotation: RotationQuarter): GeometryTransform {
  return { rotation, straighten: 0, flipHorizontal: false, flipVertical: false, crop: null };
}

/** Source NIS → corrected frame NIS (before crop). */
export function sourceToCorrected(point: Point2, sourceAspect: number, rotation: RotationQuarter): Point2 {
  return sourceToGeometry(point, framingGeometry(rotation), sourceAspect);
}

/** Corrected frame NIS (before crop) → source NIS. */
export function correctedToSource(point: Point2, sourceAspect: number, rotation: RotationQuarter): Point2 {
  return geometryToSource(point, framingGeometry(rotation), sourceAspect);
}

export interface GuideContext {
  sourceAspect: number;
  rotation: RotationQuarter;
  /** Correction in force; the guide is shown where the photo currently puts it. */
  optical?: OpticalTransform | null;
}

/** Where a stored guide appears on the photo under the given correction. */
export function guideToCorrected(guide: GuideLine, context: GuideContext): [Point2, Point2] {
  // The optical matrix maps a corrected pixel to the source pixel it samples, so
  // the place a source point appears is its inverse image (WO-02's inverse step).
  const inverse = context.optical ? invertMat3(context.optical.homography) : null;
  const map = (point: Point2) => {
    if (context.optical && !inverse) throw new Error('Optical homography is not invertible');
    const corrected = inverse ? applyOpticalHomography(inverse, point) : point;
    return sourceToCorrected(corrected, context.sourceAspect, context.rotation);
  };
  return [map(guide.a), map(guide.b)];
}

// ---------------------------------------------------------------------------
// Solve
// ---------------------------------------------------------------------------

/**
 * Solves the guided correction for two guides.
 *
 * Returns `skipped` (identity) when the frame is already upright — the work
 * order asks for that explicitly and a needless resample would cost quality.
 * Every rejection names a machine-readable reason so the panel can say what to
 * fix instead of silently doing nothing.
 */
/**
 * WO-HF-03.1 — the solve must not depend on how a guide was drawn.
 *
 * A guide is two points, and a drag can produce either order (top→bottom or
 * bottom→top, left→right or right→left); the two guides can also be entered in
 * either order. None of that is information about the photo, so it must not
 * reach the numbers. Each guide is oriented along the axis (its start is the
 * top endpoint for vertical, the left endpoint for horizontal) and the pair is
 * sorted by position before anything is measured, which makes every one of the
 * eight permutations produce exactly the same homography and crop.
 */
export interface CanonicalGuideSet {
  /** Oriented and sorted guides, in the order the solve works in. */
  guides: GuideLine[];
  /** Canonical index → the index the user's guide had, for reporting. */
  fromCanonical: number[];
}

export function canonicalGuides(
  guides: readonly GuideLine[],
  mode: GuidedUprightMode,
): CanonicalGuideSet {
  const oriented = guides.map((guide) => {
    const swap = mode === 'vertical'
      ? guide.a.y > guide.b.y
      : guide.a.x > guide.b.x;
    return swap ? { a: guide.b, b: guide.a } : { a: guide.a, b: guide.b };
  });
  const midpoint = (guide: GuideLine) =>
    mode === 'vertical' ? (guide.a.x + guide.b.x) / 2 : (guide.a.y + guide.b.y) / 2;
  const order = oriented
    .map((_, index) => index)
    .sort((left, right) => midpoint(oriented[left]) - midpoint(oriented[right]) || left - right);
  return { guides: order.map((index) => oriented[index]), fromCanonical: order };
}

export function solveGuidedUpright(input: GuidedUprightInput): GuidedUprightResult {
  const state = normalizeGuidedUpright({
    active: true,
    mode: input.mode,
    guides: input.guides,
    constrainCrop: true,
    keepAspect: true,
  });
  if (state.guides.length < 2) return { ok: false, reason: 'no-guides' };
  const sourceAspect = input.sourceAspect;
  if (!Number.isFinite(sourceAspect) || sourceAspect <= 0) return { ok: false, reason: 'degenerate' };
  const rotation = input.rotation ?? 0;
  const correctedAspect = rotatedAspect(rotation, sourceAspect);
  const mode = state.mode;
  const axisMetric = mode === 'vertical' ? { x: 0, y: 1 } : { x: 1, y: 0 };
  const canonical = canonicalGuides(state.guides, mode);

  const pre: [MetricPoint, MetricPoint][] = [];
  const targets: [MetricPoint, MetricPoint][] = [];
  const deviations: number[] = [];

  for (const guide of canonical.guides) {
    // The target is where the guide's own source line must land: a guide is
    // stored in source NIS, so it describes the photo, not the current warp.
    // Solving against the guide rather than against its on-screen appearance is
    // what keeps a re-solve (a crop toggle, a second drag) idempotent instead of
    // dissolving the correction that is already in force.
    const appearance = guideToCorrected(guide, { sourceAspect, rotation, optical: null });
    const appearanceA = toMetric(appearance[0], correctedAspect);
    const appearanceB = toMetric(appearance[1], correctedAspect);
    const appearanceLength = vectorLength(subtract(appearanceB, appearanceA));
    if (!Number.isFinite(appearanceLength) || appearanceLength < 0.04) {
      return { ok: false, reason: 'guide-too-short' };
    }
    const deviation = angleFromAxis(subtract(appearanceB, appearanceA), mode);
    if (!Number.isFinite(deviation) || Math.abs(deviation) > 30) return { ok: false, reason: 'guide-angle' };
    deviations.push(deviation);

    // Work in the frame the optical matrix consumes (pre flip/rotate).
    const preA = correctedToSource(appearance[0], sourceAspect, rotation);
    const preB = correctedToSource(appearance[1], sourceAspect, rotation);
    const metricA = toMetric(preA, sourceAspect);
    const metricB = toMetric(preB, sourceAspect);
    const segment = vectorLength(subtract(metricB, metricA));
    if (!Number.isFinite(segment) || segment < 1e-9) return { ok: false, reason: 'degenerate' };

    // The target axis expressed in this frame: step along the axis in the
    // corrected frame, pull the step back through the framing, and measure it.
    const midpointAppearance = {
      x: (appearance[0].x + appearance[1].x) / 2,
      y: (appearance[0].y + appearance[1].y) / 2,
    };
    const axisStep = {
      x: midpointAppearance.x + axisMetric.x / correctedAspect,
      y: midpointAppearance.y + axisMetric.y,
    };
    const axisPreA = correctedToSource(midpointAppearance, sourceAspect, rotation);
    const axisPreB = correctedToSource(axisStep, sourceAspect, rotation);
    const axisVector = subtract(toMetric(axisPreB, sourceAspect), toMetric(axisPreA, sourceAspect));
    const axisLength = vectorLength(axisVector);
    if (!Number.isFinite(axisLength) || axisLength < 1e-9) return { ok: false, reason: 'degenerate' };
    const direction = { x: axisVector.x / axisLength, y: axisVector.y / axisLength };

    const midpoint = { x: (metricA.x + metricB.x) / 2, y: (metricA.y + metricB.y) / 2 };
    const half = segment / 2;
    pre.push([metricA, metricB]);
    // The target keeps the guide's own start at the target's start. Without
    // this the two correspondences can be crossed (a half turn inside the
    // solve), which is what made a reversed guide, or a rotated frame whose
    // axis points the other way in source space, fail instead of correcting.
    const along = (metricA.x - midpoint.x) * direction.x + (metricA.y - midpoint.y) * direction.y;
    const sign = along >= 0 ? 1 : -1;
    targets.push([
      { x: midpoint.x + direction.x * half * sign, y: midpoint.y + direction.y * half * sign },
      { x: midpoint.x - direction.x * half * sign, y: midpoint.y - direction.y * half * sign },
    ]);
  }

  const maximumDeviation = Math.max(...deviations.map(Math.abs));
  const vanishingPoint = intersectLines(pre[0], pre[1]);
  const warnings: GuidedUprightWarning[] = [];
  const corners: Point2[] = [
    { x: 0, y: 0 },
    { x: 1, y: 0 },
    { x: 1, y: 1 },
    { x: 0, y: 1 },
  ];

  // Report per guide in the order the user entered them, not the order the
  // solve used, so the panel's "Line 1 / Line 2" keeps meaning what it drew.
  const byGuide = <T,>(canonicalValues: readonly T[], fallback: T): [T, T] => {
    const out: T[] = [fallback, fallback];
    canonical.fromCanonical.forEach((originalIndex, canonicalIndex) => {
      if (originalIndex === 0 || originalIndex === 1) out[originalIndex] = canonicalValues[canonicalIndex];
    });
    return [out[0], out[1]];
  };

  if (vanishingPoint === null && maximumDeviation <= 0.05) {
    return {
      ok: true,
      solution: {
        homography: IDENTITY_MAT3,
        validQuad: corners,
        residualDeg: [0, 0],
        deviationDeg: byGuide(deviations, 0),
        parallelismDeg: 0,
        vanishingPoint: null,
        skipped: true,
        warnings,
      },
    };
  }
  if (vanishingPoint === null) warnings.push('guides-parallel');

  // Correspondence: target position → position the photo currently has. The
  // resulting homography maps a corrected-frame coordinate to the source
  // coordinate the stage must sample there.
  const from: Point2[] = [targets[0][0], targets[0][1], targets[1][0], targets[1][1]];
  const to: Point2[] = [pre[0][0], pre[0][1], pre[1][0], pre[1][1]];

  // Re-express a metric homography in NIS: NIS → metric is a similarity, so
  // the matrix is conjugated by the frame's aspect matrix.
  const aspectMatrix: Mat3 = [sourceAspect, 0, -0.5 * sourceAspect, 0, 1, -0.5, 0, 0, 1];
  const aspectInverse: Mat3 = [1 / sourceAspect, 0, 0.5, 0, 1, 0.5, 0, 0, 1];
  const toNis = (metricMatrix: Mat3): Mat3 =>
    multiplyMat3(aspectInverse, multiplyMat3(metricMatrix, aspectMatrix)).map((value) =>
      Math.abs(value) < EPSILON ? 0 : value,
    );

  /** Null when the matrix is usable, otherwise the reason the panel should show. */
  const guard = (matrix: Mat3 | null): { reason: GuidedUprightFailure; quad: Point2[] } | null => {
    if (!matrix || !matrix.every(Number.isFinite) || !isInvertibleMat3(matrix)) {
      return { reason: 'degenerate', quad: [] };
    }
    // No runaway magnification, no folding, image stays near the frame.
    const quad = corners.map((corner) => applyOpticalHomography(matrix, corner));
    for (const corner of quad) {
      if (!Number.isFinite(corner.x) || !Number.isFinite(corner.y)) return { reason: 'degenerate', quad };
      if (corner.x < -1 || corner.x > 2 || corner.y < -1 || corner.y > 2) {
        return { reason: 'excessive-warp', quad };
      }
    }
    if (!isConvex(quad)) return { reason: 'excessive-warp', quad };
    if (jacobianSign(matrix) <= 0) return { reason: 'excessive-warp', quad };
    return null;
  };

  const metricMatrix = homographyFromFourPoints(from, to);
  let homography = metricMatrix ? toNis(metricMatrix) : null;
  let guarded = guard(homography);

  // Two guides that sit close together and point almost the same way leave the
  // four-point perspective ill-conditioned: it technically fits the guides but
  // throws the rest of the frame across the screen, which the guards call an
  // excessive warp. What those guides actually say is a rotation — the average
  // tilt the two lines agree on — so that is the honest correction to show
  // instead of a rejection (real photos have plenty of near-parallel edges).
  if (guarded) {
    const meanDeviation = (deviations[0] + deviations[1]) / 2;
    // Sign: the matrix maps corrected → source, so the frame is turned by the
    // negative of the tilt the guides agree on.
    const radians = (-meanDeviation * Math.PI) / 180;
    const rotationMetric: Mat3 = [
      Math.cos(radians),
      -Math.sin(radians),
      0,
      Math.sin(radians),
      Math.cos(radians),
      0,
      0,
      0,
      1,
    ];
    const rotated = toNis(rotationMetric);
    const rotationGuard = guard(rotated);
    if (rotationGuard) return { ok: false, reason: guarded.reason };
    homography = rotated;
    guarded = null;
  }
  const validQuad = guarded ? [] : corners.map((corner) => applyOpticalHomography(homography as Mat3, corner));
  const matrix = homography as Mat3;

  // Residual: measure the guides after the correction, in the frame the user
  // sees, rather than trusting the solve.
  const corrected = canonical.guides.map((guide) => {
    const [a, b] = guideToCorrected(guide, {
      sourceAspect,
      rotation,
      optical: { version: 1, homography: matrix },
    });
    return {
      a: toMetric(a, correctedAspect),
      b: toMetric(b, correctedAspect),
    };
  });
  const signedAngles = corrected.map((segment) => angleFromAxis(subtract(segment.b, segment.a), mode));
  const residual: [number, number] = byGuide(signedAngles.map(Math.abs), 0);

  return {
    ok: true,
    solution: {
      homography: matrix,
      validQuad,
      residualDeg: residual,
      deviationDeg: byGuide(deviations, 0),
      parallelismDeg: Math.abs(signedAngles[0] - signedAngles[1]),
      vanishingPoint,
      skipped: false,
      warnings,
    },
  };
}

function isConvex(quad: readonly Point2[]): boolean {
  let sign = 0;
  for (let index = 0; index < 4; index++) {
    const a = quad[index];
    const b = quad[(index + 1) % 4];
    const c = quad[(index + 2) % 4];
    const cross = (b.x - a.x) * (c.y - b.y) - (b.y - a.y) * (c.x - b.x);
    if (Math.abs(cross) < 1e-10) return false;
    const current = Math.sign(cross);
    if (sign === 0) sign = current;
    else if (sign !== current) return false;
  }
  return true;
}

/** Sign of the perspective Jacobian over the frame; a flip shows up as a change. */
function jacobianSign(matrix: Mat3): number {
  const determinant = determinantMat3(matrix);
  let sign = 0;
  for (const corner of [
    { x: 0, y: 0 },
    { x: 1, y: 0 },
    { x: 1, y: 1 },
    { x: 0, y: 1 },
    { x: 0.5, y: 0.5 },
  ]) {
    const w = matrix[6] * corner.x + matrix[7] * corner.y + matrix[8];
    if (Math.abs(w) < 1e-9) return 0;
    const current = Math.sign(determinant / (w * w * w));
    if (sign === 0) sign = current;
    else if (current !== sign) return 0;
  }
  return sign;
}

// ---------------------------------------------------------------------------
// Crop: the largest upright rectangle inside the warped valid region
// ---------------------------------------------------------------------------

export interface CropSearchResult {
  rect: { x: number; y: number; width: number; height: number };
  /** Share of the frame the crop keeps, 0..1. */
  coverage: number;
}

interface HalfPlane {
  a: number;
  b: number;
  c: number;
}

function halfPlanesOf(quad: readonly Point2[]): HalfPlane[] {
  const centroid = {
    x: quad.reduce((sum, point) => sum + point.x, 0) / quad.length,
    y: quad.reduce((sum, point) => sum + point.y, 0) / quad.length,
  };
  const planes: HalfPlane[] = [];
  for (let index = 0; index < quad.length; index++) {
    const p = quad[index];
    const q = quad[(index + 1) % quad.length];
    let nx = -(q.y - p.y);
    let ny = q.x - p.x;
    const norm = Math.hypot(nx, ny);
    if (norm < 1e-12) return [];
    nx /= norm;
    ny /= norm;
    if (nx * (centroid.x - p.x) + ny * (centroid.y - p.y) < 0) {
      nx = -nx;
      ny = -ny;
    }
    planes.push({ a: nx, b: ny, c: -(nx * p.x + ny * p.y) });
  }
  return planes;
}

/** Vertical extent available at a given x span, or null when nothing fits. */
function heightSpan(planes: readonly HalfPlane[], x0: number, x1: number): [number, number] | null {
  let lower = -Infinity;
  let upper = Infinity;
  for (const plane of planes) {
    const atX0 = plane.a * x0 + plane.c;
    const atX1 = plane.a * x1 + plane.c;
    if (Math.abs(plane.b) < 1e-12) {
      if (Math.min(atX0, atX1) < -1e-12) return null;
      continue;
    }
    const bound0 = -atX0 / plane.b;
    const bound1 = -atX1 / plane.b;
    if (plane.b > 0) lower = Math.max(lower, Math.max(bound0, bound1));
    else upper = Math.min(upper, Math.min(bound0, bound1));
  }
  if (!Number.isFinite(lower) || !Number.isFinite(upper) || upper - lower <= 1e-9) return null;
  return [lower, upper];
}

function boundsOf(quad: readonly Point2[]): { minX: number; maxX: number; minY: number; maxY: number } {
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  for (const point of quad) {
    minX = Math.min(minX, point.x);
    maxX = Math.max(maxX, point.x);
    minY = Math.min(minY, point.y);
    maxY = Math.max(maxY, point.y);
  }
  return { minX, maxX, minY, maxY };
}

/**
 * Largest axis-aligned rectangle inside a convex quad.
 *
 * `keepAspect` fixes width and height to be equal in NIS, which is what keeps
 * the photo's own aspect ratio: the corrected frame's pixel grid is unchanged by
 * a crop, so an NIS square is the frame's own shape. Without it the search
 * maximises area — the work order's separate "aspect policy" toggle.
 */
export function largestInscribedRect(
  quad: readonly Point2[],
  options: { keepAspect: boolean } = { keepAspect: true },
): CropSearchResult | null {
  if (quad.length < 3) return null;
  const planes = halfPlanesOf(quad);
  if (planes.length !== quad.length) return null;
  const bounds = boundsOf(quad);
  const spanX = bounds.maxX - bounds.minX;
  const spanY = bounds.maxY - bounds.minY;
  if (!(spanX > 1e-6) || !(spanY > 1e-6)) return null;

  let best: { x: number; y: number; width: number; height: number; area: number } | null = null;
  const consider = (x: number, width: number) => {
    const span = heightSpan(planes, x, x + width);
    if (!span) return;
    const height = span[1] - span[0];
    if (height <= 1e-6) return;
    const area = width * height;
    if (!best || area > best.area) best = { x, y: span[0], width, height, area };
  };

  if (options.keepAspect) {
    let low = 0;
    let high = Math.min(2, Math.max(spanX, spanY));
    for (let step = 0; step < 36; step++) {
      const side = (low + high) / 2;
      let feasible = false;
      for (let index = 0; index <= 40 && !feasible; index++) {
        const x = bounds.minX + (spanX - side) * (index / 40);
        if (x + side > bounds.maxX + 1e-9) break;
        const span = heightSpan(planes, x, x + side);
        if (span && span[1] - span[0] >= side - 1e-9) feasible = true;
      }
      if (feasible) low = side;
      else high = side;
    }
    if (low <= 1e-3) return null;
    // The bisection only proves *some* span of that side fits; find where. The
    // side is eased back a little until a placement is found, so rounding can
    // never turn a feasible crop into no crop at all.
    let placed: { x: number; y: number } | null = null;
    for (let side = low; side > low * 0.9 && !placed; side *= 0.99) {
      let bestSlack = -Infinity;
      for (let index = 0; index <= 256; index++) {
        const x = bounds.minX + (spanX - side) * (index / 256);
        if (x + side > bounds.maxX + 1e-9) break;
        const span = heightSpan(planes, x, x + side);
        if (!span || span[1] - span[0] < side - 1e-9) continue;
        const slack = span[1] - span[0] - side;
        if (slack > bestSlack) {
          bestSlack = slack;
          placed = { x, y: (span[0] + span[1]) / 2 - side / 2 };
          low = side;
        }
      }
    }
    if (!placed) return null;
    best = { ...placed, width: low, height: low, area: low * low };
  } else {
    const steps = 80;
    for (let index = 1; index <= steps; index++) {
      const width = (spanX * index) / steps;
      let bestAtWidth: { x: number; height: number } | null = null;
      for (let scan = 0; scan <= 48; scan++) {
        const x = bounds.minX + (spanX - width) * (scan / 48);
        if (x + width > bounds.maxX + 1e-9) break;
        const span = heightSpan(planes, x, x + width);
        if (!span) continue;
        const height = span[1] - span[0];
        if (!bestAtWidth || height > bestAtWidth.height) bestAtWidth = { x, height };
      }
      if (bestAtWidth) consider(bestAtWidth.x, width);
    }
  }

  const chosen = best as { x: number; y: number; width: number; height: number; area: number } | null;
  if (!chosen) return null;
  const x = Math.max(0, Math.min(1, chosen.x));
  const y = Math.max(0, Math.min(1, chosen.y));
  const rect = {
    x,
    y,
    width: Math.min(1 - x, chosen.width),
    height: Math.min(1 - y, chosen.height),
  };
  if (rect.width < 0.01 || rect.height < 0.01) return null;
  return { rect, coverage: rect.width * rect.height };
}

/**
 * Clips a convex polygon against the frame box. A warp can push the valid
 * region outside the frame; the crop must stay inside both.
 */
export function clipPolygonToBox(points: readonly Point2[]): Point2[] {
  const intersectX = (a: Point2, b: Point2, x: number): Point2 => ({
    x,
    y: a.y + ((x - a.x) / (b.x - a.x)) * (b.y - a.y),
  });
  const intersectY = (a: Point2, b: Point2, y: number): Point2 => ({
    x: a.x + ((y - a.y) / (b.y - a.y)) * (b.x - a.x),
    y,
  });
  const edges: { inside: (point: Point2) => boolean; intersect: (a: Point2, b: Point2) => Point2 }[] = [
    { inside: (p) => p.x >= 0, intersect: (a, b) => intersectX(a, b, 0) },
    { inside: (p) => p.x <= 1, intersect: (a, b) => intersectX(a, b, 1) },
    { inside: (p) => p.y >= 0, intersect: (a, b) => intersectY(a, b, 0) },
    { inside: (p) => p.y <= 1, intersect: (a, b) => intersectY(a, b, 1) },
  ];
  let polygon = points.map((point) => ({ x: point.x, y: point.y }));
  for (const edge of edges) {
    if (polygon.length === 0) return [];
    const next: Point2[] = [];
    for (let index = 0; index < polygon.length; index++) {
      const current = polygon[index];
      const previous = polygon[(index + polygon.length - 1) % polygon.length];
      const currentInside = edge.inside(current);
      const previousInside = edge.inside(previous);
      const distinct =
        Math.abs(current.x - previous.x) + Math.abs(current.y - previous.y) > 1e-12;
      if (currentInside) {
        if (!previousInside && distinct) next.push(edge.intersect(previous, current));
        next.push(current);
      } else if (previousInside && distinct) {
        next.push(edge.intersect(previous, current));
      }
    }
    polygon = next;
  }
  return polygon;
}

/** Area of a polygon in NIS, used for coverage reporting in the panel and docs. */
export function quadArea(quad: readonly Point2[]): number {
  let area = 0;
  for (let index = 0; index < quad.length; index++) {
    const a = quad[index];
    const b = quad[(index + 1) % quad.length];
    area += a.x * b.y - b.x * a.y;
  }
  return Math.abs(area) / 2;
}
