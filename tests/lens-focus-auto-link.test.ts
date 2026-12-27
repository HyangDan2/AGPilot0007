import { describe, expect, it } from 'vitest';
import { normalizeLensBlur, type LensBlurState } from '../src/engine/contracts/lensBlur';
import type { AlphaMatte } from '../src/engine/optical/alphaMatte';
import type { DepthField } from '../src/engine/optical/depthInference';
import { planLensStage } from '../src/engine/optical/lensPlan';
import { selectFocusPlane } from '../src/engine/optical/hybridOptics';
import { focusLabelSource, focusSourceHint, focusSourceLabel } from '../src/components/optical/focusLabels';
import { lensStageCacheMatches, type LensStageCacheEntry } from '../src/components/optical/lensStageCache';

/**
 * WO-HF-02 · WO-05 follow-up — the two behaviours the handoff names.
 *
 *  1. A plane the engine had to *fall back* to (no subject matte, or a matte
 *     covering under 1 % of the frame) must not be labelled "Focused on the
 *     subject". The label belongs to what the render actually did.
 *  2. In depth mode, `Analyze depth` can run before `Auto subject`. When the
 *     matte then lands and the user left the focus point on Auto, the plane has
 *     to be re-derived from the subject — both for the label and for the render
 *     plan the viewport builds, whose cache key must stop matching while it was
 *     built without a matte.
 *
 * The scene is deliberately simple: a person at relative depth 0.30 across the
 * middle of the frame, background at 0.90, foreground at 0.05.
 */

const WIDTH = 48;
const HEIGHT = 32;
const CAPABILITY = { maxTextureSize: 8192 };

function personAt(x: number, y: number): boolean {
  return x >= 16 && x < 32 && y >= 8 && y < 26;
}

function scene(): { depth: DepthField; alpha: AlphaMatte; emptyAlpha: AlphaMatte; sliverAlpha: AlphaMatte } {
  const depth = new Float32Array(WIDTH * HEIGHT);
  const alpha = new Uint8Array(WIDTH * HEIGHT);
  const sliver = new Uint8Array(WIDTH * HEIGHT);
  for (let y = 0; y < HEIGHT; y++) {
    for (let x = 0; x < WIDTH; x++) {
      const index = y * WIDTH + x;
      let value = 0.9;
      if (x < 4) value = 0.05;
      if (personAt(x, y)) {
        value = 0.3;
        alpha[index] = 255;
      }
      depth[index] = value;
    }
  }
  // A matte that found almost nothing: below the 1 % coverage the engine needs.
  sliver[0] = 255;
  return {
    depth: { width: WIDTH, height: HEIGHT, data: depth },
    alpha: { width: WIDTH, height: HEIGHT, data: alpha },
    emptyAlpha: { width: WIDTH, height: HEIGHT, data: new Uint8Array(WIDTH * HEIGHT) },
    sliverAlpha: { width: WIDTH, height: HEIGHT, data: sliver },
  };
}

function lensState(extra: Partial<LensBlurState> = {}): LensBlurState {
  return normalizeLensBlur({
    enabled: true,
    aperture: 1.8,
    bladeCount: 7,
    quality: 'export',
    blurMode: 'depth',
    // Auto focus: the engine derives the plane (this is the state `Auto subject`
    // has to move off the scene median).
    depthFocus: null,
    depthFocusRange: null,
    ...extra,
  });
}

const FRAME = { width: WIDTH, height: HEIGHT };

describe('focus label — a fallback plane is not "the subject"', () => {
  it('labels the scene median as a scene focus when there is no subject matte', () => {
    const world = scene();
    const stage = planLensStage(lensState(), FRAME, CAPABILITY, null, { depth: world.depth });
    expect(stage.hybrid).not.toBeNull();
    expect(stage.hybrid!.focus.source).toBe('fallback');

    const state = { selection: stage.hybrid!.focus, manualDepth: false };
    expect(focusLabelSource(state)).toBe('fallback');
    const label = focusSourceLabel(state);
    expect(label).toContain('no subject matte');
    expect(label).not.toContain('Focused on the subject');
    // The numbers still describe the plane the render uses.
    expect(label).toContain(`depth ${stage.hybrid!.focus.depth.toFixed(2)}`);
    expect(label).toContain(`band ${stage.hybrid!.focus.range.toFixed(2)}`);
    // …and a hint pointing at the fix.
    expect(focusSourceHint('fallback')).toContain('Auto subject');
  });

  it('labels a subject plane as the subject and never adds the fallback hint', () => {
    const world = scene();
    const stage = planLensStage(lensState(), FRAME, CAPABILITY, world.alpha, { depth: world.depth });
    const state = { selection: stage.hybrid!.focus, manualDepth: false };
    expect(focusLabelSource(state)).toBe('subject');
    expect(focusSourceLabel(state)).toBe(
      `Focused on the subject (depth ${stage.hybrid!.focus.depth.toFixed(2)}, band ${stage.hybrid!.focus.range.toFixed(2)})`,
    );
    expect(focusSourceHint('subject')).toBeNull();
  });

  it('treats a matte under 1 % coverage as a fallback, not as a subject', () => {
    const world = scene();
    const focus = selectFocusPlane(world.depth, world.sliverAlpha);
    expect(focus.source).toBe('fallback');
    expect(focusSourceLabel({ selection: focus, manualDepth: false })).toContain('no subject matte');
  });

  it('keeps a manual focus point labelled as manual whatever the matte says', () => {
    const world = scene();
    const stage = planLensStage(lensState({ depthFocus: 0.8 }), FRAME, CAPABILITY, world.alpha, {
      depth: world.depth,
    });
    expect(stage.hybrid!.focus.source).toBe('manual');
    expect(focusLabelSource({ selection: stage.hybrid!.focus, manualDepth: true })).toBe('manual');
    expect(focusSourceLabel({ selection: stage.hybrid!.focus, manualDepth: true })).toBe('Manual focus point');
  });
});

describe('auto focus — the subject matte that lands after Analyze depth moves the plane', () => {
  it('re-derives the plane from the subject once the matte is available', () => {
    const world = scene();
    // Analyze depth first: no matte, so the engine reports a scene plane.
    const before = planLensStage(lensState(), FRAME, CAPABILITY, null, { depth: world.depth });
    expect(before.hybrid!.focus.source).toBe('fallback');
    // The scene is mostly background: the fallback plane sits near 0.9.
    expect(before.hybrid!.focus.depth).toBeGreaterThan(0.5);

    // Auto subject completes; the user never touched the focus point.
    const after = planLensStage(lensState(), FRAME, CAPABILITY, world.alpha, { depth: world.depth });
    expect(after.hybrid!.focus.source).toBe('subject');
    expect(after.hybrid!.focus.depth).toBeCloseTo(0.3, 2);
    expect(after.hybrid!.focus.depth).not.toBeCloseTo(before.hybrid!.focus.depth, 2);
    // The plan really changed: the person is in focus, the background is not.
    expect(after.plan).not.toBeNull();
    expect(after.plan!.depth).not.toEqual(before.plan?.depth ?? null);
  });

  it('does not let the matte overrule a manual focus point', () => {
    const world = scene();
    const manual = planLensStage(lensState({ depthFocus: 0.85 }), FRAME, CAPABILITY, world.alpha, {
      depth: world.depth,
    });
    expect(manual.hybrid!.focus.source).toBe('manual');
    expect(manual.hybrid!.focus.depth).toBeCloseTo(0.85, 2);
  });

  it('drops the cached plan when the matte arrives, so the viewport re-plans', () => {
    const world = scene();
    const state = lensState();
    const request = { state, width: 48, height: 32, maxTextureSize: 8192 };
    // The plan the viewport built while only the depth map existed.
    const cached: LensStageCacheEntry<typeof state> = {
      ...request,
      alpha: null,
      depth: world.depth.data,
      plan: planLensStage(state, FRAME, CAPABILITY, null, { depth: world.depth }).plan,
    };
    // Same inputs → reuse (a slider drag must not re-plan).
    expect(lensStageCacheMatches(cached, { ...request, alpha: null, depth: world.depth.data })).toBe(true);
    // A matte lands → the cached scene-focus plan is stale.
    expect(lensStageCacheMatches(cached, { ...request, alpha: world.alpha.data, depth: world.depth.data })).toBe(false);
    // A depth map lands after the matte → also stale (the field is the other input).
    expect(lensStageCacheMatches(cached, { ...request, alpha: null, depth: new Float32Array(WIDTH * HEIGHT) })).toBe(
      false,
    );
    // Nothing cached yet.
    expect(lensStageCacheMatches(null, { ...request, alpha: null, depth: null })).toBe(false);
  });
});
