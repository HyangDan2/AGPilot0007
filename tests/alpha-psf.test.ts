import { describe, expect, it } from 'vitest';
import { normalizeLensBlur, type LensBlurState } from '../src/engine/contracts/lensBlur';
import { planLensBlur } from '../src/engine/optical/lensBlur';
import { alphaDepthField, normalizeAlphaMatte, type AlphaMatte } from '../src/engine/optical/alphaMatte';
import { compositeAlphaPsf, compositeNaivePsf } from '../src/engine/optical/alphaPsfReference';

const CAPABILITY = { maxTextureSize: 4096 };

const state = (extra: Partial<LensBlurState> = {}): LensBlurState =>
  normalizeLensBlur({
    enabled: true,
    focusPlane: 0.5,
    focusRange: 0.1,
    aperture: 1,
    bladeCount: 6,
    rotationDeg: 0,
    quality: 'export',
    highlightBoost: 0,
    edgeFeather: 0,
    haloSuppression: 1,
    blurAmount: 1,
    ...extra,
  });

/** Square matte: the left half is subject (255), the right half background (0). */
function halfMatte(width: number, height: number, subjectRatio = 0.5): AlphaMatte {
  const data = new Uint8Array(width * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) data[y * width + x] = x < width * subjectRatio ? 255 : 0;
  }
  return { width, height, data };
}

/** Matte with a soft vertical band (hair-like semi-transparency). */
function softMatte(width: number, height: number): AlphaMatte {
  const data = new Uint8Array(width * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) data[y * width + x] = Math.max(0, Math.min(255, Math.round(255 * (1 - x / width))));
  }
  return { width, height, data };
}

function image(
  width: number,
  height: number,
  pixel: (x: number, y: number) => [number, number, number],
): Float32Array {
  const data = new Float32Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const [r, g, b] = pixel(x, y);
      const index = (y * width + x) * 4;
      data[index] = r;
      data[index + 1] = g;
      data[index + 2] = b;
      data[index + 3] = 1;
    }
  }
  return data;
}

describe('alpha matte contract', () => {
  it('rejects malformed mattes instead of guessing', () => {
    expect(normalizeAlphaMatte(null)).toBeNull();
    expect(normalizeAlphaMatte({ width: 0, height: 4, data: new Uint8Array(0) })).toBeNull();
    expect(normalizeAlphaMatte({ width: 4, height: 4, data: new Uint8Array(10) })).toBeNull();
    const ok = { width: 4, height: 4, data: new Uint8Array(16) };
    expect(normalizeAlphaMatte(ok)).toEqual(ok);
  });

  it('inverts coverage into a depth field: subject 0, background 1', () => {
    const matte = halfMatte(64, 8);
    const depth = alphaDepthField(matte, 64, 8);
    expect(depth[0]).toBeCloseTo(0, 6);
    expect(depth[63]).toBeCloseTo(1, 6);
    // A semi-transparent pixel keeps a proportional CoC instead of a hard cut.
    const soft = alphaDepthField(softMatte(64, 8), 64, 8);
    expect(soft[32]).toBeGreaterThan(0.2);
    expect(soft[32]).toBeLessThan(0.8);
  });
});

describe('alpha × PSF plan', () => {
  it('uses the matte as the depth source and drops the depth guard', () => {
    const matte = halfMatte(128, 96);
    const plan = planLensBlur(state(), { width: 128, height: 96 }, CAPABILITY, matte)!;
    expect(plan).not.toBeNull();
    expect(plan.alphaMode).toBe(true);
    expect(plan.alpha?.width).toBe(128);
    expect(plan.alphaRect).toEqual([0, 0, 1, 1]);
    expect(plan.guardStrength).toBe(0);
    expect(plan.depth).not.toBeNull();
    expect(plan.depth![0]).toBeCloseTo(0, 5);
    expect(plan.depth![96 * 128 - 1]).toBeCloseTo(1, 5);
  });

  it('follows blur amount and aperture through the CoC ceiling', () => {
    const matte = halfMatte(128, 96);
    const small = planLensBlur(state({ aperture: 8, blurAmount: 1 }), { width: 128, height: 96 }, CAPABILITY, matte)!;
    const wide = planLensBlur(state({ aperture: 1, blurAmount: 2 }), { width: 128, height: 96 }, CAPABILITY, matte)!;
    expect(wide.maxCocShortSide).toBeGreaterThan(small.maxCocShortSide);
    expect(wide.maxCocPx).toBeGreaterThan(small.maxCocPx);
  });

  it('stays inert without a matte when lens blur is enabled', () => {
    expect(planLensBlur(state(), { width: 128, height: 96 }, CAPABILITY, null)).toBeNull();
  });

  it('ignores a malformed matte rather than blurring the whole frame', () => {
    const broken = { width: 10, height: 10, data: new Uint8Array(4) } as unknown as AlphaMatte;
    expect(planLensBlur(state(), { width: 128, height: 96 }, CAPABILITY, broken)).toBeNull();
  });
});

describe('alpha × PSF composite', () => {
  const width = 96;
  const height = 64;
  const matte = halfMatte(width, height, 1 / 3);
  const plan = planLensBlur(state({ aperture: 1, blurAmount: 1 }), { width, height }, CAPABILITY, matte)!;

  it('keeps the subject pixels byte-identical to the sharp scene', () => {
    const scene = image(width, height, (x, y) => [x / width, y / height, 0.4]);
    const out = compositeAlphaPsf(scene, matte, width, height, plan);
    for (let y = 0; y < height; y += 7) {
      for (let x = 0; x < width; x += 5) {
        if (x >= width / 3) continue;
        const index = (y * width + x) * 4;
        expect(out[index]).toBeCloseTo(scene[index], 3);
        expect(out[index + 1]).toBeCloseTo(scene[index + 1], 3);
        expect(out[index + 2]).toBeCloseTo(scene[index + 2], 3);
      }
    }
  });

  it('blurs the background measurably', () => {
    // Vertical stripes: blur must flatten them away from the subject edge.
    const scene = image(width, height, (x) => (x % 2 === 0 ? [0, 0, 0] : [1, 1, 1]));
    const out = compositeAlphaPsf(scene, matte, width, height, plan);
    let min = 1;
    let max = 0;
    for (let y = 8; y < height - 8; y++) {
      for (let x = Math.round(width * 0.6); x < width - 8; x++) {
        const value = out[(y * width + x) * 4];
        min = Math.min(min, value);
        max = Math.max(max, value);
      }
    }
    expect(max - min).toBeLessThan(0.5);
  });

  it('does not pull foreground colour into the blurred background (no halo)', () => {
    // Saturated red subject on a neutral grey field.
    const scene = image(width, height, (x) => (x < width / 3 ? [1, 0, 0] : [0.5, 0.5, 0.5]));
    const separated = compositeAlphaPsf(scene, matte, width, height, plan);
    const naive = compositeNaivePsf(scene, matte, width, height, plan);
    // Sample a background column just outside the subject boundary.
    const column = Math.round(width / 3) + 3;
    const row = height >> 1;
    const index = (row * width + column) * 4;
    const separatedTint = separated[index] - separated[index + 1];
    const naiveTint = naive[index] - naive[index + 1];
    // The naive path carries the red subject into the bokeh; the separated path
    // must stay near-neutral grey.
    expect(naiveTint).toBeGreaterThan(0.02);
    expect(separatedTint).toBeLessThan(naiveTint * 0.5);
    expect(separated[index]).toBeCloseTo(0.5, 1);
  });

  it('honours semi-transparent alpha instead of hard-cutting the subject', () => {
    const soft = softMatte(width, height);
    const softPlan = planLensBlur(state({ aperture: 1 }), { width, height }, CAPABILITY, soft)!;
    const scene = image(width, height, (x) => (x < width / 2 ? [1, 0, 0] : [0, 0, 0]));
    const out = compositeAlphaPsf(scene, soft, width, height, softPlan);
    const row = height >> 1;
    const values: number[] = [];
    for (let x = Math.round(width * 0.35); x < Math.round(width * 0.45); x++) {
      values.push(out[(row * width + x) * 4]);
    }
    // A soft band produces intermediate red values, not a binary cut.
    expect(Math.min(...values)).toBeGreaterThan(0);
    expect(Math.max(...values)).toBeLessThan(1);
  });

  it('reflects a manual matte edit immediately', () => {
    // Subject area alternates bright/dark red rows, so "sharp" and "blurred" are
    // distinguishable inside the region the stroke erases.
    const scene = image(width, height, (x, y) => (x < width / 3 ? [y % 2 === 0 ? 1 : 0.55, 0, 0] : [0.5, 0.5, 0.5]));
    const edited: AlphaMatte = { ...matte, data: new Uint8Array(matte.data) };
    // Erase the top half of the subject: it must become background (blurred).
    for (let y = 0; y < height / 2; y++) {
      for (let x = 0; x < width / 3; x++) edited.data[y * width + x] = 0;
    }
    // The editor re-plans from the refined matte, so both the depth field and
    // the composite below follow the edited alpha.
    const editedPlan = planLensBlur(state({ aperture: 1 }), { width, height }, CAPABILITY, edited)!;
    expect(editedPlan.depth![(height >> 2) * width + 4]).toBeCloseTo(1, 5);
    const before = compositeAlphaPsf(scene, matte, width, height, plan);
    const after = compositeAlphaPsf(scene, edited, width, height, editedPlan);
    const index = ((height >> 2) * width + 4) * 4;
    // Sharp row value is 1.0; the erased pixel is an average of both rows.
    expect(before[index]).toBeCloseTo(1, 2);
    expect(after[index]).toBeLessThan(0.95);
    expect(after[index]).toBeGreaterThan(0.6);
  });
});
