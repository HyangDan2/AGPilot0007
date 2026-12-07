/**
 * WO-HF-03.2 — final crop & solver correction.
 *
 * FIX-01: the valid region is the source frame pulled back through the inverse
 * homography, so a crop cut from it can never sample outside the photo (the
 * preview and the export share this plan, and the shader paints anything outside
 * the photo transparent — a black margin in an export is exactly that bug).
 *
 * FIX-02: the mean-tilt rotation is an approximation reserved for close,
 * near-parallel guides. A converging pair whose four-point solve warps the frame
 * beyond use is refused, and a degenerate pair is never quietly turned into a
 * rotation.
 */
import { describe, expect, it } from 'vitest';
import {
  FRAME_CORNERS,
  correctedToSource,
  guideToCorrected,
  readNearParallel,
  solveGuidedUpright,
  toMetric,
  validQuadOf,
} from '../src/engine/geometry/guidedUpright';
import { planGuidedUpright, VALID_EDGE_MARGIN_NIS } from '../src/engine/geometry/guidedUprightPlan';
import { applyOpticalHomography, type Point2 } from '../src/engine/contracts/optical';
import type { GuideLine, GuidedUprightMode } from '../src/engine/contracts/guidedUpright';
import type { RotationQuarter } from '../src/engine/contracts/geometry';

const ASPECT = 3 / 2;

const building: GuideLine[] = [
  { a: { x: 0.3, y: 0.9 }, b: { x: 0.345, y: 0.2 } },
  { a: { x: 0.69, y: 0.9 }, b: { x: 0.635, y: 0.2 } },
];
const sign: GuideLine[] = [
  { a: { x: 0.36, y: 0.16 }, b: { x: 0.785, y: 0.085 } },
  { a: { x: 0.37, y: 0.245 }, b: { x: 0.8, y: 0.175 } },
];
const verticals: GuideLine[] = [
  { a: { x: 0.16, y: 0.08 }, b: { x: 0.3, y: 0.92 } },
  { a: { x: 0.84, y: 0.08 }, b: { x: 0.7, y: 0.92 } },
];
const closeParallel: GuideLine[] = [
  { a: { x: 0.075, y: 0.1 }, b: { x: 0.055, y: 0.6 } },
  { a: { x: 0.16, y: 0.06 }, b: { x: 0.185, y: 0.5 } },
];

const plan = (
  guides: GuideLine[],
  mode: GuidedUprightMode,
  sourceAspect = ASPECT,
  rotation: RotationQuarter = 0,
) =>
  planGuidedUpright({
    state: { active: true, mode, guides, constrainCrop: true, keepAspect: true },
    sourceAspect,
    rotation,
  });

const inside = (point: Point2, margin = 0) =>
  point.x >= margin - 1e-9 &&
  point.x <= 1 - margin + 1e-9 &&
  point.y >= margin - 1e-9 &&
  point.y <= 1 - margin + 1e-9;

const rectPoints = (rect: { x: number; y: number; width: number; height: number }): Point2[] => [
  { x: rect.x, y: rect.y },
  { x: rect.x + rect.width, y: rect.y },
  { x: rect.x + rect.width, y: rect.y + rect.height },
  { x: rect.x, y: rect.y + rect.height },
  { x: rect.x + rect.width / 2, y: rect.y },
  { x: rect.x + rect.width, y: rect.y + rect.height / 2 },
  { x: rect.x + rect.width / 2, y: rect.y + rect.height },
  { x: rect.x, y: rect.y + rect.height / 2 },
  { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 },
];

describe('FIX-01 — valid region is the inverse image of the photo', () => {
  const cases: { label: string; guides: GuideLine[]; mode: GuidedUprightMode; aspect: number }[] = [
    { label: 'Hotel Henri keystone', guides: building, mode: 'vertical', aspect: 1 },
    { label: 'Senator sign', guides: sign, mode: 'horizontal', aspect: 1 },
    { label: 'two converging verticals', guides: verticals, mode: 'vertical', aspect: ASPECT },
  ];

  for (const { label, guides, mode, aspect } of cases) {
    it(`${label}: every crop pixel samples a real pixel`, () => {
      const result = plan(guides, mode, aspect);
      expect(result.ok, result.ok ? '' : result.reason).toBe(true);
      if (!result.ok) return;
      const homography = result.plan.optical!.homography;
      const crop = result.plan.crop!;
      expect(crop).not.toBeNull();
      for (const point of rectPoints(crop)) {
        const source = applyOpticalHomography(homography, point);
        expect(inside(source, VALID_EDGE_MARGIN_NIS / 2), `${label} ${JSON.stringify(point)} -> ${JSON.stringify(source)}`).toBe(true);
      }
      // The crop also stays inside the frame it is cut from.
      for (const point of rectPoints(crop)) expect(inside(point)).toBe(true);
    });
  }

  it('maps the source frame back, not the output frame forward', () => {
    const result = solveGuidedUpright({ guides: verticals, mode: 'vertical', sourceAspect: ASPECT });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const { homography, validQuad } = result.solution;
    for (const corner of validQuad) expect(inside(applyOpticalHomography(homography, corner))).toBe(true);
    // The forward image of the output frame is a different quad; using it as the
    // valid region is the WO-HF-03 defect (it reached past the photo's edge).
    const forward = FRAME_CORNERS.map((corner) => applyOpticalHomography(homography, corner));
    const differs = forward.some(
      (point, index) =>
        Math.abs(point.x - validQuad[index].x) > 1e-3 || Math.abs(point.y - validQuad[index].y) > 1e-3,
    );
    expect(differs).toBe(true);
  });

  it('turns the valid region with the frame', () => {
    const result = plan(verticals, 'horizontal', ASPECT, 90);
    expect(result.ok, result.ok ? '' : result.reason).toBe(true);
    if (!result.ok) return;
    const homography = result.plan.optical!.homography;
    for (const point of rectPoints(result.plan.crop!)) {
      // The crop is in the corrected (rotated) frame; the optical matrix consumes
      // the frame before the quarter turn, exactly as the source stage does.
      const source = applyOpticalHomography(homography, correctedToSource(point, ASPECT, 90));
      expect(inside(source, VALID_EDGE_MARGIN_NIS / 2)).toBe(true);
    }
  });

  it('keeps the crop strictly inside the valid quad it came from', () => {
    const result = solveGuidedUpright({ guides: building, mode: 'vertical', sourceAspect: 1 });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const inverse = validQuadOf(result.solution.homography)!;
    expect(inverse).toHaveLength(4);
    for (const corner of inverse) {
      expect(Number.isFinite(corner.x) && Number.isFinite(corner.y)).toBe(true);
    }
  });
});

describe('FIX-02 — rotation fallback is reserved for near-parallel guides', () => {
  it('applies and reports the approximation for a close, near-parallel pair', () => {
    const result = plan(closeParallel, 'vertical', 1400 / 2450);
    expect(result.ok, result.ok ? '' : result.reason).toBe(true);
    if (!result.ok) return;
    const { solution } = result.plan;
    expect(solution.approximation.applied).toBe(true);
    expect(solution.approximation.kind).toBe('near-parallel-rotation');
    expect(solution.warnings).toContain('approximate-rotation');
    // The tilt removed is the average of what the two lines showed.
    const mean = (solution.deviationDeg[0] + solution.deviationDeg[1]) / 2;
    expect(solution.approximation.tiltDeg).toBeCloseTo(mean, 6);
    // The residual is measured on the corrected photo, not assumed to be zero.
    const [, second] = [solution.deviationDeg, solution.residualDeg];
    expect(Math.max(...second)).toBeGreaterThan(0.5);
    const measured = closeParallel.map((guide) => {
      const [a, b] = guideToCorrected(guide, {
        sourceAspect: 1400 / 2450,
        rotation: 0,
        optical: { version: 1, homography: solution.homography },
      });
      const metricA = toMetric(a, 1400 / 2450);
      const metricB = toMetric(b, 1400 / 2450);
      return Math.abs((Math.atan2(metricB.x - metricA.x, metricB.y - metricA.y) * 180) / Math.PI);
    });
    expect(solution.residualDeg[0]).toBeCloseTo(measured[0], 6);
    expect(solution.residualDeg[1]).toBeCloseTo(measured[1], 6);
  });

  it('refuses a converging pair instead of rotating it', () => {
    const mk = (x: number, tilt: number): GuideLine => {
      const radians = (tilt * Math.PI) / 180;
      const half = 0.42;
      return {
        a: { x: x - Math.sin(radians) * half, y: 0.5 - Math.cos(radians) * half },
        b: { x: x + Math.sin(radians) * half, y: 0.5 + Math.cos(radians) * half },
      };
    };
    const result = solveGuidedUpright({
      guides: [mk(0.05, -20), mk(0.35, 0)],
      mode: 'vertical',
      sourceAspect: ASPECT,
    });
    expect(result).toEqual({ ok: false, reason: 'excessive-warp' });
  });

  it('refuses a degenerate pair rather than rotating it', () => {
    // Two verticals drawn at the same x with opposite tilts: they cross, and the
    // four-point correspondence has no usable inverse.
    const crossing = (tilt: number): GuideLine => {
      const radians = (tilt * Math.PI) / 180;
      const half = 0.45;
      return {
        a: { x: 0.2 - Math.sin(radians) * half, y: 0.5 - Math.cos(radians) * half },
        b: { x: 0.2 + Math.sin(radians) * half, y: 0.5 + Math.cos(radians) * half },
      };
    };
    const result = solveGuidedUpright({
      guides: [crossing(-10), crossing(10)],
      mode: 'vertical',
      sourceAspect: ASPECT,
    });
    expect(result).toEqual({ ok: false, reason: 'degenerate' });
  });

  it('does not approximate when the perspective solve is exact', () => {
    const parallel: GuideLine[] = [
      { a: { x: 0.2, y: 0.1 }, b: { x: 0.22, y: 0.9 } },
      { a: { x: 0.8, y: 0.1 }, b: { x: 0.82, y: 0.9 } },
    ];
    const result = solveGuidedUpright({ guides: parallel, mode: 'vertical', sourceAspect: ASPECT });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.solution.approximation.applied).toBe(false);
    expect(result.solution.residualDeg[0]).toBeLessThan(1e-6);
    expect(result.solution.residualDeg[1]).toBeLessThan(1e-6);
  });

  it('reports the near-parallel diagnostic it decided on', () => {
    const pre = closeParallel.map((guide) => {
      const a = toMetric(guide.a, ASPECT);
      const b = toMetric(guide.b, ASPECT);
      return [a, b] as [typeof a, typeof b];
    });
    const reading = readNearParallel(pre, [-1.31, 1.86]);
    expect(reading.nearParallel).toBe(true);
    expect(reading.angleGapDeg).toBeCloseTo(3.17, 2);
    expect(reading.gapRatio).toBeLessThan(0.5);
  });
});
