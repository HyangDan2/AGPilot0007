import { describe, expect, it } from 'vitest';
import {
  computeHistogramFromRgba,
  solveWhiteBalanceFromRgb,
} from '../src/engine/color/histogram';

function makeSolidRgba(
  width: number,
  height: number,
  r: number,
  g: number,
  b: number,
  a = 255,
): Uint8ClampedArray {
  const buf = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    const o = i * 4;
    buf[o] = r;
    buf[o + 1] = g;
    buf[o + 2] = b;
    buf[o + 3] = a;
  }
  return buf;
}

describe('computeHistogramFromRgba', () => {
  it('handles empty and zero-dimension buffers safely', () => {
    const empty = computeHistogramFromRgba(new Uint8ClampedArray(0), 0, 0);
    expect(empty.bins).toBe(64);
    expect(empty.pixelCount).toBe(0);
    expect(empty.maxCount).toBe(0);
    expect(empty.shadowClippedCount).toBe(0);
    expect(empty.highlightClippedCount).toBe(0);
    expect(empty.shadowClippedPct).toBe(0);
    expect(empty.highlightClippedPct).toBe(0);
    expect(empty.r.length).toBe(64);
    expect(empty.g.length).toBe(64);
    expect(empty.b.length).toBe(64);
    expect(empty.luma.length).toBe(64);
  });

  it('computes pure black image as 100% shadow clipped in bin 0', () => {
    const rgba = makeSolidRgba(4, 4, 0, 0, 0, 255);
    const hist = computeHistogramFromRgba(rgba, 4, 4);
    expect(hist.pixelCount).toBe(16);
    expect(hist.maxCount).toBe(16);
    expect(hist.r[0]).toBe(16);
    expect(hist.g[0]).toBe(16);
    expect(hist.b[0]).toBe(16);
    expect(hist.luma[0]).toBe(16);
    expect(hist.shadowClippedCount).toBe(16);
    expect(hist.shadowClippedPct).toBe(100);
    expect(hist.highlightClippedCount).toBe(0);
    expect(hist.highlightClippedPct).toBe(0);
  });

  it('computes pure white image as 100% highlight clipped in final bin', () => {
    const rgba = makeSolidRgba(4, 4, 255, 255, 255, 255);
    const hist = computeHistogramFromRgba(rgba, 4, 4);
    expect(hist.pixelCount).toBe(16);
    expect(hist.maxCount).toBe(16);
    expect(hist.r[63]).toBe(16);
    expect(hist.g[63]).toBe(16);
    expect(hist.b[63]).toBe(16);
    expect(hist.luma[63]).toBe(16);
    expect(hist.shadowClippedCount).toBe(0);
    expect(hist.shadowClippedPct).toBe(0);
    expect(hist.highlightClippedCount).toBe(16);
    expect(hist.highlightClippedPct).toBe(100);
  });

  it('computes midgray image with zero clipping in midtone bin', () => {
    const rgba = makeSolidRgba(5, 4, 128, 128, 128, 255);
    const hist = computeHistogramFromRgba(rgba, 5, 4);
    expect(hist.pixelCount).toBe(20);
    expect(hist.maxCount).toBe(20);
    expect(hist.r[32]).toBe(20);
    expect(hist.g[32]).toBe(20);
    expect(hist.b[32]).toBe(20);
    expect(hist.luma[32]).toBe(20);
    expect(hist.shadowClippedCount).toBe(0);
    expect(hist.highlightClippedCount).toBe(0);
    expect(hist.shadowClippedPct).toBe(0);
    expect(hist.highlightClippedPct).toBe(0);
  });

  it('counts clipping thresholds (<= 1 and >= 254) and exact percentages', () => {
    // 4 pixels:
    // 1: shadow clipped via single channel === 1
    // 2: highlight clipped via single channel === 254
    // 3: both shadow (0) and highlight (255) clipped
    // 4: unclipped boundary (2, 128, 253)
    const rgba = new Uint8Array([
      1, 128, 128, 255,
      128, 254, 128, 255,
      0, 128, 255, 255,
      2, 128, 253, 255,
    ]);
    const hist = computeHistogramFromRgba(rgba, 4, 1);
    expect(hist.pixelCount).toBe(4);
    expect(hist.shadowClippedCount).toBe(2);
    expect(hist.highlightClippedCount).toBe(2);
    expect(hist.shadowClippedPct).toBeCloseTo(50, 5);
    expect(hist.highlightClippedPct).toBeCloseTo(50, 5);
  });

  it('ignores fully transparent pixels (alpha === 0)', () => {
    const rgba = new Uint8ClampedArray([
      0, 0, 0, 0,         // transparent black (ignored)
      255, 255, 255, 0,   // transparent white (ignored)
      128, 128, 128, 255, // opaque midgray
      128, 128, 128, 128, // semi-transparent midgray (counted)
    ]);
    const hist = computeHistogramFromRgba(rgba, 2, 2);
    expect(hist.pixelCount).toBe(2);
    expect(hist.shadowClippedCount).toBe(0);
    expect(hist.highlightClippedCount).toBe(0);
    expect(hist.r[32]).toBe(2);
    expect(hist.r[0]).toBe(0);
    expect(hist.r[63]).toBe(0);
  });

  it('computes Rec.709 luminance weighting and supports custom bin counts', () => {
    const pureRed = computeHistogramFromRgba(makeSolidRgba(1, 1, 200, 0, 0), 1, 1, 256);
    const pureGreen = computeHistogramFromRgba(makeSolidRgba(1, 1, 0, 200, 0), 1, 1, 256);
    const pureBlue = computeHistogramFromRgba(makeSolidRgba(1, 1, 0, 0, 200), 1, 1, 256);

    expect(pureRed.luma[Math.round(0.2126 * 200)]).toBe(1);
    expect(pureGreen.luma[Math.round(0.7152 * 200)]).toBe(1);
    expect(pureBlue.luma[Math.round(0.0722 * 200)]).toBe(1);
  });
});

describe('solveWhiteBalanceFromRgb', () => {
  it('leaves WB unchanged for neutral gray at default and non-zero current settings', () => {
    expect(solveWhiteBalanceFromRgb(128, 128, 128, 0, 0)).toEqual({
      temperature: 0,
      tint: 0,
    });
    expect(solveWhiteBalanceFromRgb(180, 180, 180, 24, -18)).toEqual({
      temperature: 24,
      tint: -18,
    });
  });

  it('increases temperature (warms) when sampled pixel has a cool blue cast', () => {
    const result = solveWhiteBalanceFromRgb(110, 125, 150, 0, 0);
    expect(result.temperature).toBeGreaterThan(0);
    expect(result.temperature).toBeLessThanOrEqual(100);
  });

  it('decreases temperature (cools) when sampled pixel has a warm amber cast', () => {
    const result = solveWhiteBalanceFromRgb(155, 130, 105, 0, 0);
    expect(result.temperature).toBeLessThan(0);
    expect(result.temperature).toBeGreaterThanOrEqual(-100);
  });

  it('increases tint toward magenta when sampled pixel has a green cast', () => {
    const result = solveWhiteBalanceFromRgb(115, 150, 115, 0, 0);
    expect(result.tint).toBeGreaterThan(0);
    expect(result.temperature).toBe(0);
  });

  it('decreases tint toward green when sampled pixel has a magenta cast', () => {
    const result = solveWhiteBalanceFromRgb(150, 115, 150, 0, 0);
    expect(result.tint).toBeLessThan(0);
    expect(result.temperature).toBe(0);
  });

  it('clamps extreme color casts to [-100, 100]', () => {
    const extremeBlue = solveWhiteBalanceFromRgb(5, 20, 255, 0, 0);
    expect(extremeBlue.temperature).toBe(100);
    expect(extremeBlue.tint).toBeGreaterThanOrEqual(-100);
    expect(extremeBlue.tint).toBeLessThanOrEqual(100);

    const extremeRed = solveWhiteBalanceFromRgb(255, 20, 5, 0, 0);
    expect(extremeRed.temperature).toBe(-100);
    expect(extremeRed.tint).toBeGreaterThanOrEqual(-100);
    expect(extremeRed.tint).toBeLessThanOrEqual(100);

    const extremeGreen = solveWhiteBalanceFromRgb(10, 255, 10, 0, 0);
    expect(extremeGreen.tint).toBe(100);
    expect(extremeGreen.temperature).toBeGreaterThanOrEqual(-100);
    expect(extremeGreen.temperature).toBeLessThanOrEqual(100);
  });

  it('handles pure black, near-zero luminance, and non-finite inputs without NaN', () => {
    const black = solveWhiteBalanceFromRgb(0, 0, 0, 12, -8);
    expect(Number.isNaN(black.temperature)).toBe(false);
    expect(Number.isNaN(black.tint)).toBe(false);
    expect(black).toEqual({ temperature: 12, tint: -8 });

    const nearBlack = solveWhiteBalanceFromRgb(0, 0, 0.2, 5, 5);
    expect(Number.isNaN(nearBlack.temperature)).toBe(false);
    expect(Number.isNaN(nearBlack.tint)).toBe(false);
    expect(nearBlack).toEqual({ temperature: 5, tint: 5 });

    const invalid = solveWhiteBalanceFromRgb(Number.NaN, 128, 128, 10, -10);
    expect(invalid).toEqual({ temperature: 10, tint: -10 });
  });
});
