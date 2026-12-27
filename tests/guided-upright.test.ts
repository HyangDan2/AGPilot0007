import { describe, expect, it } from 'vitest';
import {
  angleFromAxis,
  clipPolygonToBox,
  guideToCorrected,
  invertMat3,
  largestInscribedRect,
  multiplyMat3,
  solveGuidedUpright,
  toMetric,
  type MetricPoint,
} from '../src/engine/geometry/guidedUpright';
import { planGuidedUpright, geometryWithCrop } from '../src/engine/geometry/guidedUprightPlan';
import { normalizeGuidedUpright, MIN_GUIDE_LENGTH, type GuideLine } from '../src/engine/contracts/guidedUpright';
import { applyOpticalHomography, determinantMat3 } from '../src/engine/contracts/optical';
import { IDENTITY_GEOMETRY } from '../src/engine/contracts/geometry';

const ASPECT = 3 / 2;

function verticalFrom(x: number, top: number, bottom: number, tiltDegrees: number): GuideLine {
  // A guide whose midpoint sits at x and that leans by `tiltDegrees` from vertical.
  const radians = (tiltDegrees * Math.PI) / 180;
  const half = (bottom - top) / 2;
  const mid = { x, y: (top + bottom) / 2 };
  return {
    a: { x: mid.x - Math.sin(radians) * half, y: mid.y - Math.cos(radians) * half },
    b: { x: mid.x + Math.sin(radians) * half, y: mid.y + Math.cos(radians) * half },
  };
}

function horizontalFrom(y: number, left: number, right: number, tiltDegrees: number): GuideLine {
  const radians = (tiltDegrees * Math.PI) / 180;
  const half = (right - left) / 2;
  const mid = { x: (left + right) / 2, y };
  return {
    a: { x: mid.x - Math.cos(radians) * half, y: mid.y + Math.sin(radians) * half },
    b: { x: mid.x + Math.cos(radians) * half, y: mid.y - Math.sin(radians) * half },
  };
}

function correctedAngles(guides: readonly GuideLine[], mode: 'vertical' | 'horizontal', homography: readonly number[]) {
  return guides.map((guide) => {
    const [a, b] = guideToCorrected(guide, {
      sourceAspect: ASPECT,
      rotation: 0,
      optical: { version: 1, homography },
    });
    const metricA = toMetric(a, ASPECT);
    const metricB = toMetric(b, ASPECT);
    return angleFromAxis({ x: metricB.x - metricA.x, y: metricB.y - metricA.y }, mode);
  });
}

describe('solveGuidedUpright — perspective correction', () => {
  it('makes two tilted vertical guides vertical and parallel', () => {
    const guides = [verticalFrom(0.3, 0.15, 0.9, 6), verticalFrom(0.72, 0.1, 0.85, 2)];
    const result = solveGuidedUpright({ guides, mode: 'vertical', sourceAspect: ASPECT });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.solution.skipped).toBe(false);
    expect(Math.abs(result.solution.deviationDeg[0])).toBeGreaterThan(1);
    const angles = correctedAngles(guides, 'vertical', result.solution.homography);
    expect(Math.abs(angles[0])).toBeLessThan(1e-7);
    expect(Math.abs(angles[1])).toBeLessThan(1e-7);
    expect(result.solution.parallelismDeg).toBeLessThan(1e-7);
    expect(result.solution.residualDeg[0]).toBeLessThan(1e-7);
    expect(result.solution.residualDeg[1]).toBeLessThan(1e-7);
    // No flip: the projective Jacobian keeps its sign over the frame.
    expect(determinantMat3(result.solution.homography)).toBeGreaterThan(0);
  });

  it('levels a horizon in horizontal mode', () => {
    const guides = [horizontalFrom(0.62, 0.1, 0.9, -4), horizontalFrom(0.3, 0.15, 0.85, -4)];
    const result = solveGuidedUpright({ guides, mode: 'horizontal', sourceAspect: ASPECT });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const angles = correctedAngles(guides, 'horizontal', result.solution.homography);
    expect(Math.abs(angles[0])).toBeLessThan(1e-7);
    expect(Math.abs(angles[1])).toBeLessThan(1e-7);
    expect(result.solution.parallelismDeg).toBeLessThan(1e-7);
  });

  it('keeps each guide midpoint in place so the image centre does not jump', () => {
    const guides = [verticalFrom(0.28, 0.2, 0.8, 5), verticalFrom(0.7, 0.2, 0.8, 5)];
    const result = solveGuidedUpright({ guides, mode: 'vertical', sourceAspect: ASPECT });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const [mappedA, mappedB] = guideToCorrected(guides[0], {
      sourceAspect: ASPECT,
      rotation: 0,
      optical: { version: 1, homography: result.solution.homography },
    });
    const sourceMid = {
      x: (guides[0].a.x + guides[0].b.x) / 2,
      y: (guides[0].a.y + guides[0].b.y) / 2,
    };
    expect(mappedA.x + mappedB.x).toBeCloseTo(sourceMid.x * 2, 6);
    expect(mappedA.y + mappedB.y).toBeCloseTo(sourceMid.y * 2, 6);
  });

  it('keeps the segment length so the warp adds no zoom', () => {
    const guides = [verticalFrom(0.3, 0.1, 0.9, 4), verticalFrom(0.7, 0.1, 0.9, 4)];
    const result = solveGuidedUpright({ guides, mode: 'vertical', sourceAspect: ASPECT });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const [a, b] = guideToCorrected(guides[0], {
      sourceAspect: ASPECT,
      rotation: 0,
      optical: { version: 1, homography: result.solution.homography },
    });
    const correctedLength = Math.hypot((b.x - a.x) * ASPECT, b.y - a.y);
    const sourceLength = Math.hypot((guides[0].b.x - guides[0].a.x) * ASPECT, guides[0].b.y - guides[0].a.y);
    expect(correctedLength).toBeCloseTo(sourceLength, 6);
  });

  it('skips an already upright frame instead of resampling it', () => {
    const guides = [verticalFrom(0.3, 0.1, 0.9, 0.01), verticalFrom(0.7, 0.1, 0.9, 0.01)];
    const result = solveGuidedUpright({ guides, mode: 'vertical', sourceAspect: ASPECT });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.solution.skipped).toBe(true);
    expect(result.solution.homography).toEqual([1, 0, 0, 0, 1, 0, 0, 0, 1]);
  });

  it('reports parallel guides, still solves, and stays inside the frame', () => {
    const guides = [verticalFrom(0.3, 0.15, 0.9, 3), verticalFrom(0.7, 0.15, 0.9, 3)];
    const result = solveGuidedUpright({ guides, mode: 'vertical', sourceAspect: ASPECT });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.solution.vanishingPoint).toBeNull();
    expect(result.solution.warnings).toContain('guides-parallel');
    for (const corner of result.solution.validQuad) {
      expect(corner.x).toBeGreaterThan(-1.001);
      expect(corner.x).toBeLessThan(2.001);
    }
  });

  it('needs two guides', () => {
    const result = solveGuidedUpright({
      guides: [verticalFrom(0.4, 0.2, 0.8, 3)],
      mode: 'vertical',
      sourceAspect: ASPECT,
    });
    expect(result).toEqual({ ok: false, reason: 'no-guides' });
  });

  it('rejects a guide too short to define a direction', () => {
    const tiny: GuideLine = { a: { x: 0.5, y: 0.5 }, b: { x: 0.5 + MIN_GUIDE_LENGTH * 0.1, y: 0.52 } };
    const result = solveGuidedUpright({
      guides: [tiny, verticalFrom(0.7, 0.1, 0.9, 2)],
      mode: 'vertical',
      sourceAspect: ASPECT,
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe('guide-too-short');
  });

  it('rejects a guide that is not plausibly vertical', () => {
    const diagonal: GuideLine = { a: { x: 0.1, y: 0.1 }, b: { x: 0.8, y: 0.7 } };
    const result = solveGuidedUpright({
      guides: [diagonal, verticalFrom(0.7, 0.1, 0.9, 2)],
      mode: 'vertical',
      sourceAspect: ASPECT,
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe('guide-angle');
  });

  it('never folds or mirrors the photo for a strong but plausible keystone', () => {
    // A building shot: both verticals converge strongly towards the top.
    const guides: GuideLine[] = [
      { a: { x: 0.32, y: 0.1 }, b: { x: 0.12, y: 0.95 } },
      { a: { x: 0.68, y: 0.1 }, b: { x: 0.88, y: 0.95 } },
    ];
    const result = solveGuidedUpright({ guides, mode: 'vertical', sourceAspect: ASPECT });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(Math.abs(result.solution.deviationDeg[0])).toBeGreaterThan(10);
    const angles = correctedAngles(guides, 'vertical', result.solution.homography);
    expect(Math.abs(angles[0])).toBeLessThan(1e-6);
    expect(Math.abs(angles[1])).toBeLessThan(1e-6);
    expect(determinantMat3(result.solution.homography)).toBeGreaterThan(0);
  });

  it('solves the same guides to the same matrix (a re-solve never dissolves the correction)', () => {
    const guides = [verticalFrom(0.3, 0.15, 0.9, 6), verticalFrom(0.7, 0.15, 0.9, 2)];
    const first = solveGuidedUpright({ guides, mode: 'vertical', sourceAspect: ASPECT });
    const second = solveGuidedUpright({ guides, mode: 'vertical', sourceAspect: ASPECT });
    expect(first.ok && second.ok).toBe(true);
    if (!first.ok || !second.ok) return;
    expect(second.solution.skipped).toBe(false);
    for (let index = 0; index < 9; index++) {
      expect(second.solution.homography[index]).toBeCloseTo(first.solution.homography[index], 12);
    }
  });

  it('inverts its own matrix', () => {
    const guides = [verticalFrom(0.3, 0.15, 0.9, 6), verticalFrom(0.7, 0.15, 0.9, 2)];
    const result = solveGuidedUpright({ guides, mode: 'vertical', sourceAspect: ASPECT });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const inverse = invertMat3(result.solution.homography);
    expect(inverse).not.toBeNull();
    const product = multiplyMat3(result.solution.homography, inverse!);
    const identity = [1, 0, 0, 0, 1, 0, 0, 0, 1];
    product.forEach((value, index) => expect(value).toBeCloseTo(identity[index], 8));
    const roundTrip = applyOpticalHomography(
      result.solution.homography,
      applyOpticalHomography(inverse!, { x: 0.4, y: 0.7 }),
    );
    expect(roundTrip.x).toBeCloseTo(0.4, 8);
    expect(roundTrip.y).toBeCloseTo(0.7, 8);
  });
});

describe('largestInscribedRect — valid region crop', () => {
  const trapezoid = [
    { x: 0.12, y: 0 },
    { x: 0.88, y: 0 },
    { x: 1, y: 1 },
    { x: 0, y: 1 },
  ];

  it('returns a rectangle inside the warped frame', () => {
    const result = largestInscribedRect(trapezoid, { keepAspect: true });
    expect(result).not.toBeNull();
    const rect = result!.rect;
    expect(rect.width).toBeGreaterThan(0.5);
    expect(rect.width).toBeLessThan(0.95);
    expect(rect.width).toBeCloseTo(rect.height, 9);
    expect(result!.coverage).toBeLessThan(1);
    // Every corner of the crop is inside the trapezoid.
    for (const corner of [
      { x: rect.x, y: rect.y },
      { x: rect.x + rect.width, y: rect.y },
      { x: rect.x + rect.width, y: rect.y + rect.height },
      { x: rect.x, y: rect.y + rect.height },
    ]) {
      expect(corner.y).toBeGreaterThanOrEqual(-1e-6);
      expect(corner.y).toBeLessThanOrEqual(1 + 1e-6);
      // Left edge at that height: x >= y*0 (bottom) .. interp of the left side.
      const leftAtY = 0.12 * (1 - corner.y) + 0 * corner.y;
      const rightAtY = 0.88 * (1 - corner.y) + 1 * corner.y;
      expect(corner.x).toBeGreaterThanOrEqual(leftAtY - 1e-6);
      expect(corner.x).toBeLessThanOrEqual(rightAtY + 1e-6);
    }
  });

  it('maximises area when the aspect is not locked', () => {
    const locked = largestInscribedRect(trapezoid, { keepAspect: true })!;
    const free = largestInscribedRect(trapezoid, { keepAspect: false })!;
    expect(free.coverage).toBeGreaterThanOrEqual(locked.coverage - 1e-9);
    expect(free.rect.width).not.toBeCloseTo(free.rect.height, 3);
  });

  it('returns the whole frame for an unwarped quad', () => {
    const square = [
      { x: 0, y: 0 },
      { x: 1, y: 0 },
      { x: 1, y: 1 },
      { x: 0, y: 1 },
    ];
    const result = largestInscribedRect(square, { keepAspect: true })!;
    expect(result.rect.width).toBeCloseTo(1, 3);
    expect(result.rect.height).toBeCloseTo(1, 3);
  });

  it('clips a quad that runs outside the frame before cropping', () => {
    const spilled = [
      { x: -0.4, y: -0.2 },
      { x: 1.3, y: -0.2 },
      { x: 1.3, y: 1.2 },
      { x: -0.4, y: 1.2 },
    ];
    const clipped = clipPolygonToBox(spilled);
    expect(clipped.length).toBe(4);
    for (const point of clipped) {
      expect(point.x).toBeGreaterThanOrEqual(-1e-9);
      expect(point.x).toBeLessThanOrEqual(1 + 1e-9);
      expect(point.y).toBeGreaterThanOrEqual(-1e-9);
      expect(point.y).toBeLessThanOrEqual(1 + 1e-9);
    }
  });
});

describe('planGuidedUpright — store-facing plan', () => {
  const guides = [verticalFrom(0.3, 0.15, 0.9, 6), verticalFrom(0.7, 0.15, 0.9, 2)];

  it('produces a warp and a crop that keeps the photo aspect', () => {
    const result = planGuidedUpright({
      state: normalizeGuidedUpright({ guides, mode: 'vertical' }),
      sourceAspect: ASPECT,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.plan.optical).not.toBeNull();
    expect(result.plan.crop).not.toBeNull();
    expect(result.plan.crop!.width).toBeCloseTo(result.plan.crop!.height, 9);
    expect(result.plan.coverage).toBeLessThan(1);
    expect(result.plan.coverage).toBeGreaterThan(0.5);
    expect(result.plan.solution.residualDeg[0]).toBeLessThan(1e-6);
  });

  it('leaves the frame uncropped when Constrain Crop is off', () => {
    const result = planGuidedUpright({
      state: normalizeGuidedUpright({ guides, mode: 'vertical', constrainCrop: false }),
      sourceAspect: ASPECT,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.plan.crop).toBeNull();
    expect(result.plan.coverage).toBe(1);
    expect(result.plan.validCoverage).toBeLessThan(1);
  });

  it('carries no transform for an already upright photo', () => {
    const result = planGuidedUpright({
      state: normalizeGuidedUpright({
        guides: [verticalFrom(0.3, 0.1, 0.9, 0), verticalFrom(0.7, 0.1, 0.9, 0)],
        mode: 'vertical',
      }),
      sourceAspect: ASPECT,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.plan.optical).toBeNull();
    expect(result.plan.crop).toBeNull();
  });
});

describe('geometryWithCrop', () => {
  it('changes only the crop', () => {
    const geometry = { ...IDENTITY_GEOMETRY, rotation: 90 as const };
    const patched = geometryWithCrop(geometry, { x: 0.1, y: 0.1, width: 0.8, height: 0.8 });
    expect(patched.rotation).toBe(90);
    expect(patched.crop).toEqual({ x: 0.1, y: 0.1, width: 0.8, height: 0.8 });
    expect(patched.straighten).toBe(0);
  });
});

describe('metric angle helper', () => {
  it('measures against the vertical axis with the frame aspect', () => {
    const direction: MetricPoint = { x: 0, y: 1 };
    expect(angleFromAxis(direction, 'vertical')).toBeCloseTo(0, 9);
    expect(angleFromAxis({ x: 1, y: 0 }, 'horizontal')).toBeCloseTo(0, 9);
    expect(angleFromAxis({ x: 1, y: 0 }, 'vertical')).toBeCloseTo(90, 9);
  });
});
