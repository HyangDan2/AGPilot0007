/**
 * WO-HF-04.2 — source NIS → output NIS, for drawing what a mask stores.
 *
 * A mask stores geometry in **source** NIS (that is what keeps it on the same
 * content after Guided Upright or crop), but the overlay has to *draw* it on the
 * corrected frame. `frameProjection` only exposes the output→source direction,
 * because that is the direction the pixel pipeline samples with.
 *
 * The projection chain (rotation, straighten, crop, flip, optical homography) is
 * projective, so it is exactly invertible from four correspondences: build the
 * homography from the output unit square to its image under `map`, invert the
 * 3×3, and the reverse direction costs one matrix product per point.
 */
import type { MaskPoint } from '../contracts/maskLayers';

type PointMap = (point: MaskPoint) => MaskPoint;

/** Applies a row-major 3×3 homography to a point. */
function apply(matrix: number[], x: number, y: number): MaskPoint {
  const w = matrix[6] * x + matrix[7] * y + matrix[8];
  const scale = Math.abs(w) < 1e-12 ? 1e-12 : w;
  return {
    x: (matrix[0] * x + matrix[1] * y + matrix[2]) / scale,
    y: (matrix[3] * x + matrix[4] * y + matrix[5]) / scale,
  };
}

/** Homography from four point pairs (source → destination). */
function homographyFromPairs(pairs: Array<[MaskPoint, MaskPoint]>): number[] | null {
  // 8×9 augmented system, one row per unknown per correspondence.
  const rows: number[][] = [];
  for (const [from, to] of pairs) {
    const { x, y } = from;
    const { x: u, y: v } = to;
    rows.push([x, y, 1, 0, 0, 0, -u * x, -u * y, u]);
    rows.push([0, 0, 0, x, y, 1, -v * x, -v * y, v]);
  }
  // Gauss–Jordan with partial pivoting.
  for (let column = 0; column < 8; column++) {
    let pivot = column;
    for (let row = column + 1; row < 8; row++) {
      if (Math.abs(rows[row][column]) > Math.abs(rows[pivot][column])) pivot = row;
    }
    if (Math.abs(rows[pivot][column]) < 1e-12) return null;
    if (pivot !== column) {
      const swap = rows[pivot];
      rows[pivot] = rows[column];
      rows[column] = swap;
    }
    const divisor = rows[column][column];
    for (let c = column; c < 9; c++) rows[column][c] /= divisor;
    for (let row = 0; row < 8; row++) {
      if (row === column) continue;
      const factor = rows[row][column];
      if (factor === 0) continue;
      for (let c = column; c < 9; c++) rows[row][c] -= factor * rows[column][c];
    }
  }
  const h = rows.map((row) => row[8]);
  return [...h, 1];
}

export function invertMatrix3(m: number[]): number[] | null {
  const [a, b, c, d, e, f, g, h, i] = m;
  const det = a * (e * i - f * h) - b * (d * i - f * g) + c * (d * h - e * g);
  if (!Number.isFinite(det) || Math.abs(det) < 1e-12) return null;
  const inv = 1 / det;
  return [
    (e * i - f * h) * inv,
    (c * h - b * i) * inv,
    (b * f - c * e) * inv,
    (f * g - d * i) * inv,
    (a * i - c * g) * inv,
    (c * d - a * f) * inv,
    (d * h - e * g) * inv,
    (b * g - a * h) * inv,
    (a * e - b * d) * inv,
  ];
}

/**
 * Builds source→output from an output→source map. Returns null when the map
 * cannot be inverted (a degenerate projection), so callers can fall back to the
 * forward map instead of drawing garbage.
 */
export function invertProjection(map: PointMap): PointMap | null {
  const corners: MaskPoint[] = [
    { x: 0, y: 0 },
    { x: 1, y: 0 },
    { x: 1, y: 1 },
    { x: 0, y: 1 },
  ];
  const pairs: Array<[MaskPoint, MaskPoint]> = corners.map((corner) => [corner, map(corner)]);
  const forward = homographyFromPairs(pairs);
  if (!forward) return null;
  const inverse = invertMatrix3(forward);
  if (!inverse) return null;
  // One sanity point: the projection must be finite and near the centre.
  const middle = apply(inverse, map({ x: 0.5, y: 0.5 }).x, map({ x: 0.5, y: 0.5 }).y);
  if (!Number.isFinite(middle.x) || !Number.isFinite(middle.y)) return null;
  if (Math.abs(middle.x - 0.5) > 0.02 || Math.abs(middle.y - 0.5) > 0.02) return null;
  return (point) => apply(inverse, point.x, point.y);
}
