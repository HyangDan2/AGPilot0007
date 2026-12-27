import { describe, expect, it } from 'vitest';
import { normalizeLensBlur, type LensBlurState } from '../src/engine/contracts/lensBlur';
import type { LinearMask, LuminanceMask, RadialMask } from '../src/engine/contracts/masks';
import {
  MAX_COC_AT_F1,
  blurRgbaReference,
  planLensBlur,
  rasterizeSubjectDepth,
  subjectBlurMapping,
  subjectMasksOf,
} from '../src/engine/optical/lensBlur';
import { createLensTileTemplate, planLensTileStage, planLensTiles } from '../src/engine/optical/lensTiled';

const CAPABILITY = { maxTextureSize: 8192 };
const FRAME = { width: 96, height: 64 };

const base = {
  enabled: true,
  focusPlane: 0.5,
  focusRange: 0.2,
  aperture: 1,
  bladeCount: 6,
  rotationDeg: 0,
  quality: 'export' as const,
  highlightBoost: 0,
  depthMask: null,
  edgeFeather: 0.5,
  haloSuppression: 1,
  blurAmount: 1,
};

const radial = (extra: Partial<RadialMask> = {}): RadialMask => ({
  id: 'subject',
  name: 'Subject',
  enabled: true,
  blend: 'add',
  opacity: 1,
  inverted: false,
  kind: 'radial',
  center: { x: 0.5, y: 0.5 },
  radiusX: 0.2,
  radiusY: 0.2,
  rotation: 0,
  feather: 0,
  ...extra,
});

const linear = (extra: Partial<LinearMask> = {}): LinearMask => ({
  id: 'subject-linear',
  name: 'Subject edge',
  enabled: true,
  blend: 'add',
  opacity: 1,
  inverted: false,
  kind: 'linear',
  start: { x: 0.5, y: 0.5 },
  end: { x: 1, y: 0.5 },
  feather: 0,
  ...extra,
});

const state = (extra: Partial<LensBlurState> = {}): LensBlurState =>
  normalizeLensBlur({ ...base, ...extra });

const image = (width: number, height: number, pixel: (x: number, y: number) => [number, number, number]): Float32Array => {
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
};

const boxDownsample = (src: Float32Array, width: number, height: number): Float32Array => {
  const outWidth = Math.max(1, width >> 1);
  const outHeight = Math.max(1, height >> 1);
  const out = new Float32Array(outWidth * outHeight * 4);
  for (let y = 0; y < outHeight; y++) {
    for (let x = 0; x < outWidth; x++) {
      for (let c = 0; c < 4; c++) {
        let sum = 0;
        for (let dy = 0; dy < 2; dy++) {
          for (let dx = 0; dx < 2; dx++) {
            const sx = Math.min(width - 1, x * 2 + dx);
            const sy = Math.min(height - 1, y * 2 + dy);
            sum += src[(sy * width + sx) * 4 + c];
          }
        }
        out[(y * outWidth + x) * 4 + c] = sum / 4;
      }
    }
  }
  return out;
};

const bilinearUpsample = (src: Float32Array, width: number, height: number, outWidth: number, outHeight: number): Float32Array => {
  const out = new Float32Array(outWidth * outHeight * 4);
  for (let y = 0; y < outHeight; y++) {
    const sy = Math.min(height - 1, Math.max(0, ((y + 0.5) / outHeight) * height - 0.5));
    const y0 = Math.floor(sy);
    const y1 = Math.min(height - 1, y0 + 1);
    const fy = sy - y0;
    for (let x = 0; x < outWidth; x++) {
      const sx = Math.min(width - 1, Math.max(0, ((x + 0.5) / outWidth) * width - 0.5));
      const x0 = Math.floor(sx);
      const x1 = Math.min(width - 1, x0 + 1);
      const fx = sx - x0;
      for (let c = 0; c < 4; c++) {
        const top = src[(y0 * width + x0) * 4 + c] * (1 - fx) + src[(y0 * width + x1) * 4 + c] * fx;
        const bottom = src[(y1 * width + x0) * 4 + c] * (1 - fx) + src[(y1 * width + x1) * 4 + c] * fx;
        out[(y * outWidth + x) * 4 + c] = top * (1 - fy) + bottom * fy;
      }
    }
  }
  return out;
};

const smoothstep = (value: number): number => {
  const t = Math.min(1, Math.max(0, value));
  return t * t * (3 - 2 * t);
};

const regionSlice = (full: Float32Array, frameWidth: number, tile: { x: number; y: number; width: number; height: number }): Float32Array => {
  const out = new Float32Array(tile.width * tile.height);
  for (let y = 0; y < tile.height; y++) {
    for (let x = 0; x < tile.width; x++) {
      out[y * tile.width + x] = full[(tile.y + y) * frameWidth + tile.x + x];
    }
  }
  return out;
};

describe('subject-focus mapping', () => {
  it('keeps the subject sharp and blurs the background', () => {
    const plan = planLensBlur(state({ subjectMask: [radial()] }), FRAME, CAPABILITY);
    expect(plan).not.toBeNull();
    if (!plan) return;
    expect(plan.focusPlane).toBe(0);
    expect(plan.focusRange).toBeCloseTo(0.5, 9);
    expect(plan.maxCocShortSide).toBeCloseTo(MAX_COC_AT_F1, 9);
    expect(plan.guardBand).toBeCloseTo(0.08, 9);
    expect(plan.guardStrength).toBeCloseTo(1, 9);
    expect(plan.depth).not.toBeNull();
    if (!plan.depth) return;
    const center = plan.depth[(plan.height >> 1) * plan.width + (plan.width >> 1)];
    expect(center).toBeLessThan(0.01);
    expect(plan.depth[0]).toBeGreaterThan(0.99);
  });

  it('ignores blurAmount for pre-corrective recipes so their output is unchanged', () => {
    const legacy = state({ subjectMask: null, depthMask: [radial()], blurAmount: 0.3 });
    expect(subjectMasksOf(legacy)).toBeNull();
    const plan = planLensBlur(legacy, FRAME, CAPABILITY);
    expect(plan).not.toBeNull();
    expect(plan?.maxCocShortSide).toBeCloseTo(MAX_COC_AT_F1, 9);
    expect(plan?.focusPlane).toBeCloseTo(0.5, 9);
  });

  it('clamps blurAmount to the frozen CoC ceiling', () => {
    const wide = subjectBlurMapping(state({ subjectMask: [radial()], aperture: 1, blurAmount: 2 }));
    expect(wide.maxCocShortSide).toBeLessThanOrEqual(MAX_COC_AT_F1 + 1e-12);
    const stopped = subjectBlurMapping(state({ subjectMask: [radial()], aperture: 4, blurAmount: 2 }));
    expect(stopped.maxCocShortSide).toBeCloseTo(0.04, 9);
    const off = planLensBlur(state({ subjectMask: [radial()], blurAmount: 0 }), FRAME, CAPABILITY);
    expect(off).toBeNull();
  });

  it('widens the subject transition monotonically with edgeFeather', () => {
    const transitionWidth = (edgeFeather: number): number => {
      const current = state({ subjectMask: [linear({ feather: 0.4 })], edgeFeather });
      const plan = planLensBlur(current, FRAME, CAPABILITY);
      if (!plan || !plan.depth) throw new Error('plan missing');
      let count = 0;
      const row = plan.height >> 1;
      for (let x = 0; x < plan.width; x++) {
        const depth = plan.depth[row * plan.width + x];
        const delta = Math.abs(depth - plan.focusPlane) - plan.focusRange / 2;
        const coc = plan.maxCocShortSide * smoothstep(delta / plan.falloff);
        if (coc > plan.maxCocShortSide * 0.05 && coc < plan.maxCocShortSide * 0.95) count++;
      }
      return count;
    };
    const crisp = transitionWidth(0);
    const medium = transitionWidth(0.5);
    const soft = transitionWidth(1);
    expect(crisp).toBeLessThan(medium);
    expect(medium).toBeLessThan(soft);
  });

  it('suppresses background bleed at the subject edge as haloSuppression rises', () => {
    const width = 96;
    const height = 96;
    // The sharp subject starts at 3/4 width (the linear mask midpoint is 1/2),
// so only the subject-white taps carry a depth discontinuity to guard.
    const src = image(width, height, (x) => (x >= width * 0.75 ? [1, 1, 1] : [0, 0, 0]));
    const bleed = (haloSuppression: number): number => {
      const plan = planLensBlur(
        state({ subjectMask: [linear()], edgeFeather: 0, haloSuppression }),
        { width, height },
        CAPABILITY,
      );
      if (!plan) throw new Error('plan missing');
      const out = blurRgbaReference(src, width, height, plan);
      const index = ((height >> 1) * width + (width / 2 + 20)) * 4;
      return out[index];
    };
    const weak = bleed(0.2);
    const strong = bleed(1);
    expect(weak).toBeGreaterThan(0);
    expect(strong).toBeLessThan(weak);
    expect(subjectBlurMapping(state({ subjectMask: [radial()], haloSuppression: 0 })).guardStrength).toBe(0);
  });

  it('subtract strokes return coverage to the background', () => {
    const cut = radial({ id: 'cut', blend: 'subtract', radiusX: 0.06, radiusY: 0.06 });
    const depth = rasterizeSubjectDepth([radial(), cut], 96, 64);
    expect(depth).not.toBeNull();
    if (!depth) return;
    const center = depth[(64 >> 1) * 96 + (96 >> 1)];
    const ring = depth[(64 >> 1) * 96 + (96 >> 1) + 8];
    expect(center).toBeGreaterThan(0.95);
    expect(ring).toBeLessThan(0.05);
  });

  it('rejects pixel-sampled subject masks', () => {
    const luminance: LuminanceMask = {
      id: 'luma',
      name: 'Luma',
      enabled: true,
      blend: 'add',
      opacity: 1,
      inverted: false,
      kind: 'luminance',
      lo: 0.2,
      hi: 0.8,
      feather: 0,
    };
    expect(() => rasterizeSubjectDepth([luminance], 32, 16)).toThrow('brush, linear and radial');
    expect(() => planLensBlur(state({ subjectMask: [luminance] }), FRAME, CAPABILITY)).toThrow('brush, linear and radial');
  });

  it('matches preview output after upscale within tolerance', () => {
    const width = 96;
    const height = 64;
    const src = image(width, height, (x, y) => {
      const value = Math.min(1, Math.max(0, 0.15 + (0.7 * x) / (width - 1) + (0.1 * y) / (height - 1)));
      return [value, value, value];
    });
    const shared = { subjectMask: [radial()], aperture: 1, blurAmount: 1, edgeFeather: 0.3 };
    const exported = planLensBlur(state({ ...shared, quality: 'export' }), { width, height }, CAPABILITY)!;
    const preview = planLensBlur(state({ ...shared, quality: 'preview' }), { width, height }, CAPABILITY)!;
    const exportBlur = blurRgbaReference(src, width, height, exported);
    const previewBlur = blurRgbaReference(boxDownsample(src, width, height), preview.width, preview.height, preview);
    const upscaled = bilinearUpsample(previewBlur, preview.width, preview.height, width, height);
    let sum = 0;
    let count = 0;
    let max = 0;
    for (let y = 8; y < height - 8; y++) {
      for (let x = 8; x < width - 8; x++) {
        const index = (y * width + x) * 4;
        const diff = Math.abs(exportBlur[index] - upscaled[index]);
        sum += diff;
        max = Math.max(max, diff);
        count++;
      }
    }
    expect(sum / count).toBeLessThan(0.02);
    expect(max).toBeLessThan(0.08);
  });
});

describe('subject-focus tiling', () => {
  it('slices the subject depth in global coordinates across a seam', () => {
    const frame = { width: 2400, height: 1800 };
    const masks = [radial({ center: { x: 0.47, y: 0.52 }, radiusX: 0.3, radiusY: 0.24, feather: 0.04 })];
    const template = createLensTileTemplate(state({ subjectMask: masks }), frame, CAPABILITY);
    expect(template).not.toBeNull();
    if (!template) return;
    expect(template.paintedDepth).toBe(true);
    expect(template.subjectMask).toEqual(masks);
    expect(template.guardStrength).toBeCloseTo(1, 9);
    const full = rasterizeSubjectDepth(masks, frame.width, frame.height);
    expect(full).not.toBeNull();
    if (!full) return;
    const grid = planLensTiles(frame.width, frame.height, 1000, template.halo);
    for (const tile of grid.tiles) {
      const plan = planLensTileStage(template, frame, tile.crop);
      expect(plan.depth).not.toBeNull();
      if (!plan.depth) continue;
      const slice = regionSlice(full, frame.width, tile.crop);
      let max = 0;
      for (let i = 0; i < slice.length; i++) max = Math.max(max, Math.abs(plan.depth[i] - slice[i]));
      expect(max).toBe(0);
      expect(plan.guardStrength).toBeCloseTo(template.guardStrength, 9);
      expect(plan.focusPlane).toBe(0);
    }
  });

  it('keeps the legacy depth template when no subject is painted', () => {
    const template = createLensTileTemplate(state({ subjectMask: null, depthMask: [radial()] }), FRAME, CAPABILITY);
    expect(template?.subjectMask).toBeNull();
    expect(template?.paintedDepth).toBe(true);
  });
});