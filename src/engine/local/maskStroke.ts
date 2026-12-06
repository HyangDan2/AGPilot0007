/**
 * WO-HF-04.2 — brush-stroke geometry, shared by every source that paints.
 *
 * The Brush source and the Object Selection's ± hints are the same primitive:
 * a polyline in source NIS with a size in short-side units. Keeping the metric
 * in one place is what makes a hint stroke land exactly where the equivalent
 * brush stroke would.
 */
import type { MaskBrushStroke, MaskPoint } from '../contracts/maskLayers';

export const EPSILON = 1e-9;

export const clamp01 = (value: number): number => Math.min(1, Math.max(0, value));

export function smoothstep(edge0: number, edge1: number, value: number): number {
  if (Math.abs(edge1 - edge0) <= EPSILON) return value >= edge1 ? 1 : 0;
  const t = clamp01((value - edge0) / (edge1 - edge0));
  return t * t * (3 - 2 * t);
}

/** Short-side units of the source frame, so stroke sizes stay round. */
export function toShortSideSource(point: MaskPoint, sourceAspect: number): MaskPoint {
  return sourceAspect >= 1
    ? { x: (point.x - 0.5) * sourceAspect, y: point.y - 0.5 }
    : { x: point.x - 0.5, y: (point.y - 0.5) / sourceAspect };
}

export function segmentDistance(
  px: number,
  py: number,
  ax: number,
  ay: number,
  bx: number,
  by: number,
): number {
  const dx = bx - ax;
  const dy = by - ay;
  const lengthSquared = dx * dx + dy * dy;
  if (lengthSquared <= EPSILON) return Math.hypot(px - ax, py - ay);
  const t = clamp01(((px - ax) * dx + (py - ay) * dy) / lengthSquared);
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}

export function strokeCoverage(stroke: MaskBrushStroke, point: MaskPoint, sourceAspect: number): number {
  const size = stroke.size;
  if (size <= 0) return 0;
  const inner = size * clamp01(1 - stroke.feather);
  const target = toShortSideSource(point, sourceAspect);
  const points = stroke.points.map((entry) => toShortSideSource(entry, sourceAspect));
  let best = 0;
  if (points.length === 1) {
    best = 1 - smoothstep(inner, size, Math.hypot(target.x - points[0].x, target.y - points[0].y));
  } else {
    for (let index = 1; index < points.length; index++) {
      const value =
        1 -
        smoothstep(
          inner,
          size,
          segmentDistance(
            target.x,
            target.y,
            points[index - 1].x,
            points[index - 1].y,
            points[index].x,
            points[index].y,
          ),
        );
      if (value > best) best = value;
    }
  }
  return clamp01(best * stroke.flow);
}

/** Union coverage of several strokes at one point (a stroke list, not a layer). */
export function strokesCoverage(
  strokes: readonly MaskBrushStroke[],
  point: MaskPoint,
  sourceAspect: number,
): number {
  let coverage = 0;
  for (const stroke of strokes) {
    const stamp = strokeCoverage(stroke, point, sourceAspect);
    if (stamp <= 0) continue;
    coverage = coverage + stamp - coverage * stamp;
    if (coverage >= 1) break;
  }
  return coverage;
}
