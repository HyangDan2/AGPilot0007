import { describe, expect, it } from 'vitest';
import {
  PSF_PREFILTER_FOOTPRINT,
  PSF_PREFILTER_MAX_LEVEL,
  apertureTapWeights,
  blurRgbaReference,
  planPrefilterLevel,
  psfCellPx,
  psfPrefilterLevel,
} from '../src/engine/optical/lensBlur';
import type { LensBlurPlan } from '../src/engine/contracts/lensBlur';

/**
 * WO-HF-06.1 — the CoC-aware prefilter contract. These tests pin the properties
 * the WO asks for: no footprint at small CoC, a footprint that follows the tap
 * cell, byte-identical output on the neutral path, energy conservation, and a
 * deterministic result.
 */

const W = 96;
const H = 96;

function checker(size: number, period: number): Float32Array {
  const rgba = new Float32Array(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const on = (Math.floor(x / period) + Math.floor(y / period)) % 2 === 0;
      const i = (y * size + x) * 4;
      const v = on ? 0.9 : 0.1;
      rgba[i] = v;
      rgba[i + 1] = v;
      rgba[i + 2] = v;
      rgba[i + 3] = 1;
    }
  }
  return rgba;
}

function flat(size: number, value: number): Float32Array {
  const rgba = new Float32Array(size * size * 4);
  for (let i = 0; i < size * size; i++) {
    rgba[i * 4] = value;
    rgba[i * 4 + 1] = value;
    rgba[i * 4 + 2] = value;
    rgba[i * 4 + 3] = 1;
  }
  return rgba;
}

/** Uniform-CoC plan: depth 1, focus 0, full range → coc = maxCoc everywhere. */
function uniformPlan(taps: number, cocShortSide: number, outputShortSide = H): LensBlurPlan {
  const weights = apertureTapWeights({ blades: 6, rotation: 0, roundness: 0 }, taps);
  const psf = new Float32Array(64 * 4);
  weights.forEach((tap, index) => {
    psf[index * 4] = tap.offset.x;
    psf[index * 4 + 1] = tap.offset.y;
    psf[index * 4 + 2] = tap.weight;
  });
  const depth = new Float32Array(W * H).fill(1);
  return {
    quality: 'export',
    outputWidth: Math.round((W / H) * outputShortSide),
    outputHeight: outputShortSide,
    width: W,
    height: H,
    halfRes: false,
    aperture: 1.4,
    focusPlane: 0,
    focusRange: 1,
    falloff: 0.05,
    maxCocShortSide: cocShortSide,
    maxCocPx: cocShortSide * outputShortSide,
    taps: weights.length,
    tapCount: weights.length,
    psf,
    depth,
    guardBand: 0.08,
    guardStrength: 0,
    highlightBoost: 0,
    alpha: null,
    alphaMode: false,
    alphaRect: [0, 0, 1, 1],
  };
}

function rmse(a: Float32Array, b: Float32Array): number {
  let sum = 0;
  for (let i = 0; i < a.length; i++) {
    if (i % 4 === 3) continue;
    sum += (a[i] - b[i]) ** 2;
  }
  return Math.sqrt(sum / ((a.length / 4) * 3));
}

describe('psfPrefilterLevel', () => {
  it('reports the tap cell radius as R * sqrt(pi / taps)', () => {
    expect(psfCellPx(20, 64)).toBeCloseTo(20 * Math.sqrt(Math.PI / 64), 6);
    expect(psfCellPx(0, 0)).toBe(0);
  });

  it('keeps a sub-texel cell on level 0 (no prefilter for small CoC)', () => {
    // 4 px CoC with a 64-tap PSF: footprint = 0.44 texels at scale 0.5.
    expect(psfPrefilterLevel(4, 64)).toBe(0);
    expect(psfPrefilterLevel(1, 16)).toBe(0);
  });

  it('grows with CoC and saturates at the level cap', () => {
    const small = psfPrefilterLevel(8, 64);
    const large = psfPrefilterLevel(64, 64);
    expect(large).toBeGreaterThan(small);
    expect(psfPrefilterLevel(4096, 4)).toBe(PSF_PREFILTER_MAX_LEVEL);
  });

  it('follows the footprint constant, not a fixed blur radius', () => {
    const coc = 40;
    const taps = 64;
    const expected = Math.log2(Math.max(1, psfCellPx(coc, taps) * PSF_PREFILTER_FOOTPRINT));
    expect(psfPrefilterLevel(coc, taps, 8)).toBeCloseTo(expected, 5);
  });
});

describe('blurRgbaReference prefilter', () => {
  const coc = 0.25; // 24 px at a 96 px short side → cell ≈ 5.3 px at 64 taps

  it('leaves the neutral (small CoC) path byte-identical', () => {
    const plan = uniformPlan(64, 0.02, H);
    const src = checker(W, 4);
    const withPrefilter = blurRgbaReference(src, W, H, plan, { guard: false });
    const baseline = blurRgbaReference(src, W, H, plan, { guard: false, prefilter: false });
    expect(Array.from(withPrefilter)).toEqual(Array.from(baseline));
  });

  it('reduces the structured error of a high-frequency background', () => {
    const plan = uniformPlan(64, coc, H);
    const src = checker(W, 4);
    const prefiltered = blurRgbaReference(src, W, H, plan, { guard: false });
    const baseline = blurRgbaReference(src, W, H, plan, { guard: false, prefilter: false });
    // A 4-px checker at a 5.3-px tap spacing is the PO's repeating-grid case.
    // Reference: the exact box average of the aperture, which for a checker this
    // fine is its mean level.
    const mean = 0.5;
    const ref = new Float32Array(src.length);
    for (let i = 0; i < W * H; i++) {
      ref[i * 4] = mean;
      ref[i * 4 + 1] = mean;
      ref[i * 4 + 2] = mean;
      ref[i * 4 + 3] = 1;
    }
    const prefilteredError = rmse(prefiltered, ref);
    const baselineError = rmse(baseline, ref);
    expect(prefilteredError).toBeLessThan(baselineError * 0.8);
  });

  it('keeps DC gain exact on a flat field', () => {
    const plan = uniformPlan(64, coc, H);
    const src = flat(W, 0.4);
    const out = blurRgbaReference(src, W, H, plan, { guard: false });
    let sum = 0;
    for (let y = 8; y < H - 8; y++) for (let x = 8; x < W - 8; x++) sum += out[(y * W + x) * 4];
    const mean = sum / ((H - 16) * (W - 16));
    expect(Math.abs(mean - 0.4)).toBeLessThan(0.004);
  });

  it('is deterministic for the same input and plan', () => {
    const plan = uniformPlan(32, coc, H);
    const src = checker(W, 3);
    const a = blurRgbaReference(src, W, H, plan, { guard: false });
    const b = blurRgbaReference(src, W, H, plan, { guard: false });
    expect(Array.from(a)).toEqual(Array.from(b));
  });

  it('keeps the aperture outline (no Gaussian replacement)', () => {
    const plan = uniformPlan(64, coc, H);
    const src = new Float32Array(W * H * 4);
    const c = 48;
    for (let y = c - 1; y <= c + 1; y++) for (let x = c - 1; x <= c + 1; x++) {
      const i = (y * W + x) * 4;
      src[i] = 1; src[i + 1] = 1; src[i + 2] = 1; src[i + 3] = 1;
    }
    const out = blurRgbaReference(src, W, H, plan, { guard: false });
    // The bokeh of a hexagon aperture must stay inside its circumscribed radius
    // and must reach it: no extra spread, no collapse to a small disc.
    const radiusPx = plan.maxCocShortSide * H;
    let lit = 0;
    let farthest = 0;
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        const v = out[(y * W + x) * 4];
        if (v > 0.002) {
          lit++;
          farthest = Math.max(farthest, Math.hypot(x - c, y - c));
        }
      }
    }
    expect(lit).toBeGreaterThan(Math.PI * radiusPx * radiusPx * 0.5);
    expect(farthest).toBeLessThan(radiusPx + 3);
  });
});

describe('planPrefilterLevel', () => {
  it('tracks texel density while preserving optical footprint before the LOD floor', () => {
    const full = { width: 258, height: 194 };
    const half = { width: 129, height: 97 };
    const fullLevel = planPrefilterLevel(full, 0.25, 64);
    const halfLevel = planPrefilterLevel(half, 0.25, 64);
    expect(fullLevel - halfLevel).toBeCloseTo(1);
    expect(2 ** fullLevel / full.height).toBeCloseTo(2 ** halfLevel / half.height, 6);
  });

  it('uses the crop-local CoC fraction to preserve the physical footprint', () => {
    const frame = { width: 1023, height: 511 };
    const crop = { width: 307, height: 255 };
    const radius = 29;
    expect(planPrefilterLevel(frame, radius / frame.height, 51)).toBeCloseTo(
      planPrefilterLevel(crop, radius / crop.height, 51),
    );
  });

  it('returns 0 when the source is too small to hold a mip chain', () => {
    expect(planPrefilterLevel({ width: 1, height: 1 }, 0.5, 64)).toBe(0);
  });
});
