/**
 * WO-HF-03.1 — FIX-01: the correction must not depend on which way a guide was
 * drawn or on the order the two guides were entered.
 *
 * The eight permutations of (guide-1 start/end) × (guide-2 start/end) ×
 * (guide order) are compared on the exact matrix and crop the renderer uses, at
 * four rotations, so a regression in any one of them fails here rather than in
 * a real photo.
 */
import { describe, it, expect } from 'vitest';
import { planGuidedUpright } from '../src/engine/geometry/guidedUprightPlan';
import { canonicalGuides, solveGuidedUpright } from '../src/engine/geometry/guidedUpright';
import type { GuideLine, GuidedUprightMode } from '../src/engine/contracts/guidedUpright';
import type { RotationQuarter } from '../src/engine/contracts/geometry';

const ASPECT = 3 / 2;

function plan(guides: GuideLine[], mode: GuidedUprightMode, rotation: RotationQuarter = 0) {
  return planGuidedUpright({
    state: { active: true, mode, guides, constrainCrop: true, keepAspect: true },
    sourceAspect: ASPECT,
    rotation,
  });
}

/** The numbers the renderer and the panel actually consume. */
function flatten(result: ReturnType<typeof plan>) {
  if (!result.ok) return { ok: false as const, reason: result.reason };
  return {
    ok: true as const,
    homography: result.plan.optical?.homography.map((value) => Number(value.toFixed(9))) ?? null,
    crop: result.plan.crop
      ? [
          Number(result.plan.crop.x.toFixed(7)),
          Number(result.plan.crop.y.toFixed(7)),
          Number(result.plan.crop.width.toFixed(7)),
          Number(result.plan.crop.height.toFixed(7)),
        ]
      : null,
    skipped: result.plan.solution.skipped,
    parallel: Number(result.plan.solution.parallelismDeg.toFixed(7)),
    validQuad: result.plan.solution.validQuad.map((point) => [Number(point.x.toFixed(7)), Number(point.y.toFixed(7))]),
  };
}

const verticalGuides: [GuideLine, GuideLine] = [
  { a: { x: 0.16, y: 0.08 }, b: { x: 0.3, y: 0.92 } },
  { a: { x: 0.84, y: 0.08 }, b: { x: 0.7, y: 0.92 } },
];

const horizontalGuides: [GuideLine, GuideLine] = [
  { a: { x: 0.08, y: 0.4 }, b: { x: 0.92, y: 0.32 } },
  { a: { x: 0.08, y: 0.8 }, b: { x: 0.92, y: 0.72 } },
];

/** A person-sized frame with a horizon that is 3.5° off, aspect 3:2. */
const gentleHorizon: [GuideLine, GuideLine] = [
  { a: { x: 0.05, y: 0.45 }, b: { x: 0.95, y: 0.39 } },
  { a: { x: 0.05, y: 0.72 }, b: { x: 0.95, y: 0.66 } },
];

function permutations(pair: [GuideLine, GuideLine]) {
  const swap = (guide: GuideLine): GuideLine => ({ a: guide.b, b: guide.a });
  return {
    'line 1 top→bottom': [pair[0], pair[1]],
    'line 1 bottom→top': [swap(pair[0]), pair[1]],
    'line 2 top→bottom': [pair[0], swap(pair[1])],
    'both lines reversed': [swap(pair[0]), swap(pair[1])],
    'line order exchanged': [pair[1], pair[0]],
    'order exchanged + line 1 reversed': [swap(pair[1]), pair[0]],
    'order exchanged + line 2 reversed': [pair[1], swap(pair[0])],
    'order and both lines reversed': [swap(pair[1]), swap(pair[0])],
  } as Record<string, GuideLine[]>;
}

const cases: { label: string; pair: [GuideLine, GuideLine]; mode: GuidedUprightMode; rotation: RotationQuarter }[] = [
  { label: 'vertical, landscape', pair: verticalGuides, mode: 'vertical', rotation: 0 },
  // Rotating the frame 90° turns the photo's vertical edges into the horizontal
  // axis of the corrected frame, so the matching mode is Horizontal — the same
  // physical correction, reached from the other side.
  { label: 'vertical edges, frame rotated 90°', pair: verticalGuides, mode: 'horizontal', rotation: 90 },
  { label: 'vertical edges, frame rotated 270°', pair: verticalGuides, mode: 'horizontal', rotation: 270 },
  { label: 'vertical, upside down (rot 180)', pair: verticalGuides, mode: 'vertical', rotation: 180 },
  { label: 'horizontal, landscape', pair: horizontalGuides, mode: 'horizontal', rotation: 0 },
  { label: 'horizontal edges, frame rotated 90°', pair: horizontalGuides, mode: 'vertical', rotation: 90 },
  { label: 'horizontal, rot 270 edges', pair: horizontalGuides, mode: 'vertical', rotation: 270 },
  { label: 'horizontal horizon (near parallel)', pair: gentleHorizon, mode: 'horizontal', rotation: 0 },
];

describe('FIX-01 — guide direction independence', () => {
  for (const { label, pair, mode, rotation } of cases) {
    it(`${label}: all 8 endpoint/order permutations give one result`, () => {
      const reference = flatten(plan([pair[0], pair[1]], mode, rotation));
      expect(reference.ok, 'the reference case must solve').toBe(true);
      for (const [name, guides] of Object.entries(permutations(pair))) {
        expect(flatten(plan(guides, mode, rotation)), name).toEqual(reference);
      }
    });
  }

  it('canonicalises a guide to the same segment whichever end was first', () => {
    const reversed = canonicalGuides([{ a: verticalGuides[0].b, b: verticalGuides[0].a }], 'vertical');
    const direct = canonicalGuides([verticalGuides[0]], 'vertical');
    expect(reversed.guides[0]).toEqual(direct.guides[0]);
  });

  it('sorts guides left→right (vertical) / top→bottom (horizontal)', () => {
    expect(canonicalGuides([verticalGuides[1], verticalGuides[0]], 'vertical').fromCanonical).toEqual([1, 0]);
    expect(canonicalGuides([horizontalGuides[1], horizontalGuides[0]], 'horizontal').fromCanonical).toEqual([1, 0]);
  });

  it('reports each residual against the guide the user drew, not the sorted one', () => {
    const solution = solveGuidedUpright({
      guides: [verticalGuides[1], verticalGuides[0]],
      mode: 'vertical',
      sourceAspect: ASPECT,
      rotation: 0,
    });
    expect(solution.ok).toBe(true);
    if (!solution.ok) return;
    // Line 1 is the right-hand guide (drawn first), line 2 the left: the signs
    // are opposite and neither keeps its tilt after the correction.
    expect(Math.sign(solution.solution.deviationDeg[0])).toBe(-Math.sign(solution.solution.deviationDeg[1]));
    expect(Math.abs(solution.solution.deviationDeg[0])).toBeGreaterThan(5);
    expect(Math.abs(solution.solution.deviationDeg[1])).toBeGreaterThan(5);
    expect(solution.solution.residualDeg[0]).toBeCloseTo(0, 6);
    expect(solution.solution.residualDeg[1]).toBeCloseTo(0, 6);
  });

  it('a reversed line drawn on an already upright frame still skips the resample', () => {
    const upright: [GuideLine, GuideLine] = [
      { a: { x: 0.2, y: 0.1 }, b: { x: 0.2, y: 0.9 } },
      { a: { x: 0.8, y: 0.1 }, b: { x: 0.8, y: 0.9 } },
    ];
    const forward = plan([upright[0], upright[1]], 'vertical');
    const backward = plan([{ a: upright[1].b, b: upright[1].a }, { a: upright[0].b, b: upright[0].a }], 'vertical');
    expect(flatten(backward)).toEqual(flatten(forward));
    expect(forward.ok && forward.plan.solution.skipped).toBe(true);
  });

  /**
   * Two long edges that nearly coincide leave the four-point perspective
   * ill-conditioned. A portrait frame with the guides sitting close together
   * used to be rejected as an "excessive warp" — the photo was simply refused.
   * It now falls back to the rotation both lines agree on, which is the honest
   * correction for a near-parallel pair, and stays invariant to direction.
   */
  describe('near-parallel guides keep a usable correction', () => {
    const portraitAspect = 1400 / 2450;
    const close: [GuideLine, GuideLine] = [
      { a: { x: 0.075, y: 0.1 }, b: { x: 0.055, y: 0.6 } },
      { a: { x: 0.16, y: 0.06 }, b: { x: 0.185, y: 0.5 } },
    ];
    const planFor = (guides: GuideLine[]) =>
      planGuidedUpright({
        state: { active: true, mode: 'vertical', guides, constrainCrop: true, keepAspect: true },
        sourceAspect: portraitAspect,
        rotation: 0,
      });

    it('solves instead of rejecting, with the residual the two lines allow', () => {
      const result = planFor([close[0], close[1]]);
      expect(result.ok, result.ok ? '' : result.reason).toBe(true);
      if (!result.ok) return;
      expect(result.plan.optical).not.toBeNull();
      expect(result.plan.crop).not.toBeNull();
      // A rotation cannot zero two opposite tilts; it splits the difference.
      const [first, second] = result.plan.solution.residualDeg;
      expect(Math.abs(first - second)).toBeLessThan(0.01);
      expect(Math.max(first, second)).toBeLessThan(3);
    });

    it('is invariant to endpoint order and guide order there too', () => {
      const reference = planFor([close[0], close[1]]);
      expect(reference.ok).toBe(true);
      if (!reference.ok) return;
      const base = reference.plan.optical?.homography.map((value) => Number(value.toFixed(9)));
      for (const guides of [
        [{ a: close[0].b, b: close[0].a }, close[1]],
        [close[0], { a: close[1].b, b: close[1].a }],
        [close[1], close[0]],
        [{ a: close[1].b, b: close[1].a }, { a: close[0].b, b: close[0].a }],
      ] as GuideLine[][]) {
        const result = planFor(guides);
        expect(result.ok).toBe(true);
        if (!result.ok) continue;
        expect(result.plan.optical?.homography.map((value) => Number(value.toFixed(9)))).toEqual(base);
      }
    });
  });
});
