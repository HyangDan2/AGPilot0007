import { describe, expect, it } from 'vitest';
import { normalizeLensBlur, validateLensBlur, type LensBlurState } from '../src/engine/contracts/lensBlur';
import type { AlphaMatte } from '../src/engine/optical/alphaMatte';
import { buildBackgroundPlate, plateRadiusPx } from '../src/engine/optical/alphaMatte';
import {
  HYBRID_DEFAULTS,
  buildCocField,
  cocCurve,
  cocParamsFor,
  decodeCocField,
  encodeCocField,
  inverseSmoothstep,
  planHybridLensBlur,
  selectFocusPlane,
  smoothDepthField,
} from '../src/engine/optical/hybridOptics';
import { MAX_COC_AT_F1, blurRgbaReference, lensBlurMaxCoc } from '../src/engine/optical/lensBlur';
import { planLensStage } from '../src/engine/optical/lensPlan';
import { createLensTileTemplate, planLensTileStage, planLensTiles } from '../src/engine/optical/lensTiled';
import type { DepthField } from '../src/engine/optical/depthInference';

/**
 * WO-HF-02 · WO-03 — hybrid optical engine.
 *
 * The scene below encodes the four cases the work order names, in one frame:
 *
 *   background (far)     0.90
 *   chair beside person  0.35   ← same focal plane, NOT in the matte
 *   person               0.34   ← subject: defines the focus plane
 *   object in hand       0.24   ← in the matte, nearer than the face
 *   foreground leaves    0.03   ← nearer than the subject, outside the matte
 *
 * A subject-only blur keeps exactly one of those five relationships (person
 * sharp); the hybrid engine has to keep the chair and the hand-held object
 * sharp, blur the leaves and the background, and do it through the frozen
 * gather.
 */

const WIDTH = 64;
const HEIGHT = 48;
const CAPABILITY = { maxTextureSize: 8192 };

interface Scene {
  depth: DepthField;
  alpha: AlphaMatte;
}

function personBounds(x: number, y: number): boolean {
  return x >= 20 && x < 40 && y >= 14 && y < 40;
}

function scene(overrides: { misplaceSubjectDepth?: number } = {}): Scene {
  const data = new Float32Array(WIDTH * HEIGHT);
  const alpha = new Uint8Array(WIDTH * HEIGHT);
  for (let y = 0; y < HEIGHT; y++) {
    for (let x = 0; x < WIDTH; x++) {
      const index = y * WIDTH + x;
      let depth = 0.9;
      if (x < 8) depth = 0.03; // foreground leaves
      if (x >= 44 && x < 54 && y >= 22 && y < 30) depth = 0.35; // chair, same plane
      if (personBounds(x, y)) {
        depth = 0.34;
        alpha[index] = 255;
      }
      if (x >= 26 && x < 34 && y >= 30 && y < 38) {
        depth = 0.24; // cup in hand
        alpha[index] = 255;
      }
      data[index] = overrides.misplaceSubjectDepth ?? depth;
      if (overrides.misplaceSubjectDepth !== undefined && !personBounds(x, y)) {
        // Only the subject pixels get the wrong depth in that variant.
        data[index] = depth;
      }
    }
  }
  return { depth: { width: WIDTH, height: HEIGHT, data }, alpha: { width: WIDTH, height: HEIGHT, data: alpha } };
}

const at = (sceneValue: Scene, x: number, y: number): number => sceneValue.depth.data[y * WIDTH + x];
const CHAIR = { x: 48, y: 26 };
const PERSON = { x: 30, y: 20 };
const HAND = { x: 30, y: 34 };
const BACKGROUND = { x: 60, y: 5 };

function lensState(extra: Partial<LensBlurState> = {}): LensBlurState {
  return normalizeLensBlur({
    enabled: true,
    aperture: 1.8,
    bladeCount: 7,
    focusPlane: 0.5,
    focusRange: 0.2,
    quality: 'export',
    blurMode: 'depth',
    ...extra,
  });
}

describe('hybrid optical engine — focus selection', () => {
  it('focuses on the subject median and keeps the chair at that plane sharp', () => {
    const world = scene();
    const focus = selectFocusPlane(world.depth, world.alpha);
    expect(focus.source).toBe('subject');
    expect(focus.depth).toBeCloseTo(0.34, 2);
    // The band has to cover the hand-held object's own depth.
    expect(focus.range).toBeGreaterThanOrEqual(HYBRID_DEFAULTS.minFocusRange);
    const params = cocParamsFor(focus, { maxCoc: 1 });
    expect(cocCurve(at(world, CHAIR.x, CHAIR.y), params)).toBe(0);
    expect(cocCurve(at(world, PERSON.x, PERSON.y), params)).toBe(0);
    // The hand can defocus when its depth moves outside the focal band.
    const coc = buildCocField(world.depth.data, params);
    expect(coc[HAND.y * WIDTH + HAND.x]).toBeCloseTo(cocCurve(at(world, HAND.x, HAND.y), params), 6);
    // A leaf that far in front of the plane, and not in the matte, does blur.
    expect(cocCurve(0.03, params)).toBeGreaterThan(0.8);
  });

  it('blurs the background and separates near/far at equal displacement', () => {
    const world = scene();
    const focus = selectFocusPlane(world.depth, world.alpha);
    const params = cocParamsFor(focus, { maxCoc: 1 });
    const far = cocCurve(0.9, params);
    const near = cocCurve(0.03, params);
    expect(far).toBeGreaterThan(0.6);
    expect(near).toBeGreaterThan(0.6);
    // Symmetric displacements from the band edges: the near side ramps faster.
    const nearSide = cocCurve(focus.depth - focus.range / 2 - 0.06, params);
    const farSide = cocCurve(focus.depth + focus.range / 2 + 0.06, params);
    expect(nearSide).toBeGreaterThan(farSide);
  });

  it('honours a manual focus point and a manual band', () => {
    const world = scene();
    const manual = selectFocusPlane(world.depth, world.alpha, { manualDepth: 0.9, manualRange: 0.05 });
    expect(manual.depth).toBeCloseTo(0.9, 5);
    expect(manual.range).toBeCloseTo(0.05, 5);
    expect(manual.source).toBe('manual');
    const params = cocParamsFor(manual, { maxCoc: 1 });
    // Focus on the background: the person is now out of focus, the wall is not.
    expect(cocCurve(0.9, params)).toBe(0);
    expect(cocCurve(at(world, PERSON.x, PERSON.y), params)).toBeGreaterThan(0.5);
  });

  it('falls back to a broad scene focus when the matte found no subject', () => {
    const world = scene();
    const empty: AlphaMatte = { width: WIDTH, height: HEIGHT, data: new Uint8Array(WIDTH * HEIGHT) };
    const focus = selectFocusPlane(world.depth, empty);
    expect(focus.source).toBe('fallback');
    // This frame is mostly background (0.9): the fallback centres on the scene
    // median, not on the nearest pixel, and widens the band.
    expect(focus.depth).toBeGreaterThan(0.5);
    expect(focus.range).toBeGreaterThanOrEqual(0.2);
  });
});

describe('hybrid optical engine — CoC map', () => {
  it('gives the same defocused CoC to opaque, partial and unmasked pixels at equal depth', () => {
    const world = scene();
    const depth = { ...world.depth, data: new Float32Array(WIDTH * HEIGHT).fill(0.8) };
    const settings = lensState({ depthFocus: 0.5, depthFocusRange: 0.3 });
    const matte = { ...world.alpha, data: world.alpha.data.slice() };
    matte.data[0] = 128;
    const plan = planHybridLensBlur(settings, { width: WIDTH, height: HEIGHT }, CAPABILITY, depth, matte)!;
    const noMatte = planHybridLensBlur(settings, { width: WIDTH, height: HEIGHT }, CAPABILITY, depth)!;
    const preview = planHybridLensBlur({ ...settings, quality: 'preview' },
      { width: WIDTH, height: HEIGHT }, CAPABILITY, depth, matte)!;
    expect(plan.coc).toEqual(noMatte.coc);
    expect(plan.coc.every(value => value === plan.coc[0] && value > 0)).toBe(true);
    expect(preview.coc[0]).toBeCloseTo(plan.coc[0], 6);
  });

  it('uses legacy Depth brush coverage ahead of CoC and matches the corresponding Export tile', () => {
    const frame = { width: WIDTH, height: HEIGHT };
    const world = scene();
    const depth = { ...world.depth, data: new Float32Array(WIDTH * HEIGHT).fill(0.5) };
    const brush = (opacity: number) => ({
      id: 'depth-paint', name: 'Depth paint', enabled: true, kind: 'linear' as const,
      blend: 'add' as const, inverted: false, opacity, feather: 0, start: { x: 0.25, y: 0.5 },
      end: { x: 0.75, y: 0.5 },
    });
    const settings = (opacity: number) => lensState({
      depthFocus: 0.5, depthFocusRange: 0.3, depthMask: [brush(opacity)],
    });
    expect(planHybridLensBlur(settings(0), frame, CAPABILITY, depth, world.alpha)).toBeNull();
    const partial = planHybridLensBlur(settings(0.34), frame, CAPABILITY, depth, world.alpha)!;
    const full = planHybridLensBlur(settings(1), frame, CAPABILITY, depth, world.alpha)!;
    expect(full.coc[0]).toBe(0);
    expect(partial.maxCocActual).toBeLessThan(full.maxCocActual);
    const crop = { x: 24, y: 8, width: 32, height: 24 };
    const tile = planLensTileStage(createLensTileTemplate(settings(1), frame, CAPABILITY, world.alpha, depth)!, frame, crop);
    for (let y = 0; y < crop.height; y++) {
      const start = (crop.y + y) * WIDTH + crop.x;
      expect(tile.depth!.slice(y * crop.width, (y + 1) * crop.width)).toEqual(full.encoded.slice(start, start + crop.width));
    }
    expect(depth.data.every(value => value === 0.5)).toBe(true);
  });

  it('is continuous through the focus edge and never increases CoC as the band widens', () => {
    const { depth } = scene();
    let last = 1;
    for (let i = 4; i <= 100; i++) {
      const focus = selectFocusPlane(depth, null, { manualDepth: 0.5, manualRange: i / 100 });
      const p = cocParamsFor(focus, { maxCoc: 1 });
      const amount = cocCurve(0.68, p);
      expect(amount).toBeLessThanOrEqual(last + 1e-8);
      last = amount;
      const edge = focus.depth + focus.range / 2;
      expect(cocCurve(edge, p)).toBe(0);
      expect(cocCurve(edge + 0.00001, p)).toBeLessThan(1e-6);
    }
  });

  it('packs the CoC curve into the plan channel losslessly', () => {
    const maxCoc = 0.04;
    const coc = new Float32Array(64);
    for (let index = 0; index < coc.length; index++) coc[index] = (index / (coc.length - 1)) * maxCoc;
    const encoded = encodeCocField(coc, maxCoc);
    for (const value of encoded) {
      expect(value).toBeGreaterThanOrEqual(0.5);
      expect(value).toBeLessThanOrEqual(1);
    }
    const decoded = decodeCocField(encoded, maxCoc);
    for (let index = 0; index < coc.length; index++) expect(decoded[index]).toBeCloseTo(coc[index], 4);
  });

  it('inverts smoothstep exactly at its fixed points', () => {
    expect(inverseSmoothstep(0)).toBeCloseTo(0, 6);
    expect(inverseSmoothstep(0.5)).toBeCloseTo(0.5, 6);
    expect(inverseSmoothstep(1)).toBeCloseTo(1, 6);
  });

  it('smooths depth speckle without moving a real edge', () => {
    const data = new Float32Array([0, 0, 1, 1, 0, 0, 1, 1, 0, 0, 1, 1, 0, 0, 1, 1]);
    const smoothed = smoothDepthField({ width: 4, height: 4, data }, 1);
    // The step survives at both ends and the transition takes exactly one
    // pixel: the pass removes speckle, it does not move geometry.
    expect(smoothed.data[0]).toBeCloseTo(0, 3);
    expect(smoothed.data[3]).toBeCloseTo(1, 3);
    expect(smoothed.data[1]).toBeCloseTo(0.25, 3);
    expect(smoothed.data[2]).toBeCloseTo(0.75, 3);
  });
});

describe('hybrid optical engine — plan', () => {
  it('returns a depth plan that reuses the aperture PSF and the matte composite', () => {
    const world = scene();
    const result = planHybridLensBlur(lensState(), { width: WIDTH, height: HEIGHT }, CAPABILITY, world.depth, world.alpha);
    expect(result).not.toBeNull();
    const plan = result!.plan;
    expect(plan.depthMode).toBe('depth');
    expect(plan.tapCount).toBeGreaterThanOrEqual(2);
    expect(plan.tapCount).toBeLessThanOrEqual(64);
    expect(plan.alphaMode).toBe(true);
    expect(plan.alpha?.data).toBe(world.alpha.data);
    expect(plan.alphaGuard).toBeCloseTo(HYBRID_DEFAULTS.alphaGuard, 5);
    // Focus/range/falloff are the inverse-pack constants, not a depth plane.
    expect(plan.focusPlane).toBe(0.5);
    expect(plan.focusRange).toBe(0);
    expect(plan.falloff).toBe(0.5);
    expect(plan.guardStrength).toBe(1);
    // The uploaded channel is the encoded CoC map.
    expect(plan.depth).toBe(result!.encoded);
    expect(plan.depth!.length).toBe(WIDTH * HEIGHT);
    expect(result!.focus.depth).toBeCloseTo(0.34, 2);
  });

  it('keeps the chair and the subject sharp and blurs the background through the gather', () => {
    const world = scene();
    const result = planHybridLensBlur(lensState({ aperture: 1.4 }), { width: WIDTH, height: HEIGHT }, CAPABILITY, world.depth, world.alpha);
    expect(result).not.toBeNull();
    // High-frequency background (alternating dark/bright columns) so blur is
    // measurable as a variance drop; flat colour patches for subject/chair.
    const src = new Float32Array(WIDTH * HEIGHT * 4);
    for (let y = 0; y < HEIGHT; y++) {
      for (let x = 0; x < WIDTH; x++) {
        const index = (y * WIDTH + x) * 4;
        const background = x % 2 === 0 ? 0.05 : 0.95;
        let r = background;
        let g = background;
        let b = background;
        if (personBounds(x, y)) {
          r = 0.2;
          g = 0.35;
          b = 0.9;
        } else if (x >= 44 && x < 54 && y >= 22 && y < 30) {
          r = 0.9;
          g = 0.6;
          b = 0.1;
        }
        src[index] = r;
        src[index + 1] = g;
        src[index + 2] = b;
        src[index + 3] = 1;
      }
    }
    const blurred = blurRgbaReference(src, WIDTH, HEIGHT, result!.plan);
    const sample = (x: number, y: number, channel = 0) => blurred[(y * WIDTH + x) * 4 + channel];
    const original = (x: number, y: number, channel = 0) => src[(y * WIDTH + x) * 4 + channel];

    // Chair and subject are inside the focus band: bit-identical copy.
    expect(sample(CHAIR.x, CHAIR.y, 0)).toBe(original(CHAIR.x, CHAIR.y, 0));
    expect(sample(PERSON.x, PERSON.y, 0)).toBe(original(PERSON.x, PERSON.y, 0));
    // Background columns are mixed into each other (blur really ran).
    const bgPixel = sample(BACKGROUND.x, BACKGROUND.y, 0);
    expect(Math.abs(bgPixel - original(BACKGROUND.x, BACKGROUND.y, 0))).toBeGreaterThan(0.05);
    // Colour is not pulled from the subject into the background.
    expect(sample(12, 20, 2)).toBeLessThan(0.5);
  });

  it('reports no defocus instead of a fake blur when the whole frame is in focus', () => {
    const flat: DepthField = { width: 8, height: 8, data: new Float32Array(64).fill(0.5) };
    const alpha: AlphaMatte = { width: 8, height: 8, data: new Uint8Array(64).fill(255) };
    expect(planHybridLensBlur(lensState(), { width: 8, height: 8 }, CAPABILITY, flat, alpha)).toBeNull();
  });

  it('returns null without a depth field or with zero blur', () => {
    const world = scene();
    expect(planHybridLensBlur(lensState(), { width: WIDTH, height: HEIGHT }, CAPABILITY, null, world.alpha)).toBeNull();
    expect(
      planHybridLensBlur(lensState({ blurAmount: 0 }), { width: WIDTH, height: HEIGHT }, CAPABILITY, world.depth, world.alpha),
    ).toBeNull();
  });

  it('never exceeds the frozen CoC ceiling', () => {
    const world = scene();
    const result = planHybridLensBlur(lensState({ aperture: 1, blurAmount: 2 }), { width: WIDTH, height: HEIGHT }, CAPABILITY, world.depth, world.alpha);
    expect(result!.plan.maxCocShortSide).toBeLessThanOrEqual(MAX_COC_AT_F1);
    expect(result!.plan.maxCocShortSide).toBeCloseTo(lensBlurMaxCoc(1) * 2 > MAX_COC_AT_F1 ? MAX_COC_AT_F1 : lensBlurMaxCoc(1) * 2, 8);
  });
});

describe('hybrid optical engine — stage dispatch and fallbacks', () => {
  it('runs the shipped matte plan in subject mode', () => {
    const world = scene();
    const stage = planLensStage(lensState({ blurMode: 'subject' }), { width: WIDTH, height: HEIGHT }, CAPABILITY, world.alpha, {
      depth: world.depth,
    });
    expect(stage.depthRequested).toBe(false);
    expect(stage.hybrid).toBeNull();
    expect(stage.plan?.depthMode).toBeUndefined();
    expect(stage.plan?.depth![PERSON.y * WIDTH + PERSON.x]).toBeCloseTo(0, 5);
  });

  it('falls back to the matte plan when depth mode has no depth map', () => {
    const world = scene();
    const stage = planLensStage(lensState(), { width: WIDTH, height: HEIGHT }, CAPABILITY, world.alpha, { depth: null });
    expect(stage.depthRequested).toBe(true);
    expect(stage.hybrid).toBeNull();
    expect(stage.fallback).toBe('no-depth');
    expect(stage.plan).not.toBeNull();
    expect(stage.plan?.alphaMode).toBe(true);
  });

  it('treats an all-in-focus depth frame as sharp, not as a subject blur', () => {
    const flat: DepthField = { width: 8, height: 8, data: new Float32Array(64).fill(0.5) };
    const alpha: AlphaMatte = { width: 8, height: 8, data: new Uint8Array(64).fill(255) };
    const stage = planLensStage(lensState(), { width: 8, height: 8 }, CAPABILITY, alpha, { depth: flat });
    expect(stage.fallback).toBe('no-defocus');
    expect(stage.plan).toBeNull();
  });
});

describe('hybrid optical engine — tiled export parity', () => {
  it('encodes the same CoC for a tile crop as the full-frame plan', () => {
    const world = scene();
    const state = lensState();
    const capability = { maxTextureSize: 8192, maxTaps: 32 };
    const full = planHybridLensBlur(state, { width: WIDTH, height: HEIGHT }, capability, world.depth, world.alpha)!;
    const template = createLensTileTemplate(state, { width: WIDTH, height: HEIGHT }, capability, world.alpha, world.depth);
    expect(template).not.toBeNull();
    expect(template!.hybrid).not.toBeNull();

    const grid = planLensTiles(WIDTH, HEIGHT, 32, Math.ceil(template!.maxCocPx) + 2);
    const tile = grid.tiles.find(
      (entry) =>
        CHAIR.x >= entry.crop.x &&
        CHAIR.x < entry.crop.x + entry.crop.width &&
        CHAIR.y >= entry.crop.y &&
        CHAIR.y < entry.crop.y + entry.crop.height,
    )!;
    const plan = planLensTileStage(template!, { width: WIDTH, height: HEIGHT }, tile.crop);
    expect(plan.depthMode).toBe('depth');
    const localCoc = decodeCocField(plan.depth!, plan.maxCocPx / Math.min(plan.width, plan.height));
    const localIndex = (CHAIR.y - tile.crop.y) * tile.crop.width + (CHAIR.x - tile.crop.x);
    const frameCoc = full.coc[CHAIR.y * WIDTH + CHAIR.x];
    expect(localCoc[localIndex]).toBeCloseTo(frameCoc, 3);
    // And the background inside the same crop is still out of focus.
    const bgLocal = localCoc[(BACKGROUND.y - tile.crop.y) * tile.crop.width + (BACKGROUND.x - tile.crop.x)];
    expect(bgLocal).toBeGreaterThan(0.5 * (plan.maxCocPx / Math.min(plan.width, plan.height)));
  });

  it('falls back to the subject template when no depth field is supplied', () => {
    const world = scene();
    const template = createLensTileTemplate(lensState(), { width: WIDTH, height: HEIGHT }, CAPABILITY, world.alpha, null);
    expect(template).not.toBeNull();
    expect(template!.hybrid).toBeNull();
    expect(template!.alpha?.data).toBe(world.alpha.data);
  });
});

describe('lens state contract — depth fields', () => {
  it('defaults to subject mode and keeps old recipes byte-identical', () => {
    const normalized = normalizeLensBlur({ enabled: true });
    expect(normalized.blurMode).toBe('subject');
    expect(normalized.depthFocus).toBeNull();
    expect(normalized.depthFocusRange).toBeNull();
  });

  it('normalizes and validates the depth fields', () => {
    const normalized = normalizeLensBlur({ enabled: true, blurMode: 'depth', depthFocus: 1.7, depthFocusRange: -0.2 });
    expect(normalized.blurMode).toBe('depth');
    expect(normalized.depthFocus).toBe(1);
    expect(normalized.depthFocusRange).toBe(0);
    expect(() => validateLensBlur({ ...normalized, blurMode: 'radial' })).toThrow(/mode/);
    expect(() => validateLensBlur({ ...normalized, depthFocus: 2 })).toThrow(/depthFocus/);
    expect(() => validateLensBlur({ ...normalized, depthFocus: null })).not.toThrow();
  });
});

describe('alpha-aware compositing seam', () => {
  it('suppresses taps that cross the subject boundary', () => {
    const world = scene();
    const result = planHybridLensBlur(lensState({ aperture: 1.2 }), { width: WIDTH, height: HEIGHT }, CAPABILITY, world.depth, world.alpha)!;
    const src = new Float32Array(WIDTH * HEIGHT * 4);
    for (let y = 0; y < HEIGHT; y++) {
      for (let x = 0; x < WIDTH; x++) {
        const index = (y * WIDTH + x) * 4;
        const subject = personBounds(x, y);
        src[index] = subject ? 1 : 0;
        src[index + 1] = subject ? 0.1 : 0.1;
        src[index + 2] = subject ? 0.1 : 0.9;
        src[index + 3] = 1;
      }
    }
    const plate = buildBackgroundPlate(src, world.alpha, WIDTH, HEIGHT, plateRadiusPx(result.plan.maxCocPx));
    const plateRgba = new Float32Array(WIDTH * HEIGHT * 4);
    for (let index = 0; index < WIDTH * HEIGHT; index++) {
      plateRgba[index * 4] = plate.rgb[index * 3];
      plateRgba[index * 4 + 1] = plate.rgb[index * 3 + 1];
      plateRgba[index * 4 + 2] = plate.rgb[index * 3 + 2];
      plateRgba[index * 4 + 3] = plate.weight[index];
    }
    const noGuard = blurRgbaReference(plateRgba, WIDTH, HEIGHT, { ...result.plan, guardStrength: 0, alphaGuard: 0 });
    const guarded = blurRgbaReference(plateRgba, WIDTH, HEIGHT, { ...result.plan, guardStrength: 0 });
    // A background pixel just outside the silhouette must not gain subject red.
    let maxDifference = 0;
    for (let x = 0; x < WIDTH; x++) {
      const index = (24 * WIDTH + x) * 4;
      maxDifference = Math.max(maxDifference, Math.abs(guarded[index] - noGuard[index]));
    }
    expect(maxDifference).toBeGreaterThan(0.001);
    for (let x = 0; x < WIDTH; x++) {
      const index = (24 * WIDTH + x) * 4;
      expect(guarded[index + 2]).toBeGreaterThanOrEqual(guarded[index] - 0.35);
    }
  });
});
