import { describe, expect, it } from 'vitest';
import {
  depthFieldStats,
  depthOutputSize,
  normalizeDepthField,
  prepareDepthInput,
  resampleDepthField,
  resampleDepthRegion,
} from '../src/engine/optical/depthInference';

/**
 * WO-HF-02 · WO-03 — depth output handling.
 *
 * The engine treats the model as an ordering signal only. These checks fix the
 * two properties everything else depends on: the field is `0 = nearest` whatever
 * the graph convention is, and percentile normalisation cannot be collapsed by a
 * single outlier or a flat frame.
 */
describe('depth inference helpers', () => {
  it('maps inverse depth (larger = nearer) to 0 = nearest', () => {
    // 3x1: raw 10 (nearest), 5, 0 (farthest).
    const { field, normalization } = normalizeDepthField(new Float32Array([10, 5, 0]), 3, 1, {
      inverted: true,
    });
    expect(Array.from(field.data).map((value) => Number(value.toFixed(3)))).toEqual([0, 0.5, 1]);
    expect(normalization.inverted).toBe(true);
    expect(normalization.near).toBeGreaterThan(normalization.far);
  });

  it('maps a plain depth graph (larger = farther) without the flip', () => {
    const { field } = normalizeDepthField(new Float32Array([0, 5, 10]), 3, 1, { inverted: false });
    expect(Array.from(field.data).map((value) => Number(value.toFixed(3)))).toEqual([0, 0.5, 1]);
  });

  it('clips a single outlier with percentiles instead of collapsing the range', () => {
    // 100 pixels of genuine detail 0..1 plus one 1000 outlier.
    const values = new Float32Array(101);
    for (let index = 0; index < 100; index++) values[index] = index / 100;
    values[100] = 1000;
    const { field } = normalizeDepthField(values, 101, 1, { inverted: true });
    // The genuine range still spans most of the field.
    const genuine = Array.from(field.data.subarray(0, 100));
    expect(Math.min(...genuine)).toBeGreaterThan(0.3);
    expect(Math.max(...genuine)).toBeLessThanOrEqual(1);
    // The outlier is clamped to the nearest end, not given half the range.
    expect(field.data[100]).toBe(0);
  });

  it('returns a flat field for a blank frame and never NaN', () => {
    const { field } = normalizeDepthField(new Float32Array([0.3, 0.3, 0.3, 0.3]), 2, 2, { inverted: true });
    expect(Array.from(field.data)).toEqual([0.5, 0.5, 0.5, 0.5]);
    const withNaN = normalizeDepthField(new Float32Array([Number.NaN, 1, 2, 3]), 2, 2, { inverted: true });
    for (const value of withNaN.field.data) expect(Number.isFinite(value)).toBe(true);
    expect(withNaN.field.data[0]).toBe(0.5);
  });

  it('reads the real output grid of the graph', () => {
    expect(depthOutputSize([1, 392, 392], 392)).toEqual({ width: 392, height: 392 });
    expect(depthOutputSize([1, 280, 392], 392)).toEqual({ width: 392, height: 280 });
    expect(depthOutputSize(undefined, 336)).toEqual({ width: 336, height: 336 });
    expect(depthOutputSize([1, 0, 0], 392)).toEqual({ width: 392, height: 392 });
  });

  it('prepares NCHW ImageNet-normalised input', () => {
    const pixels = new Uint8ClampedArray(2 * 2 * 4);
    for (let index = 0; index < pixels.length; index += 4) {
      pixels[index] = 255;
      pixels[index + 3] = 255;
    }
    const tensor = prepareDepthInput(
      pixels,
      { mean: [0.485, 0.456, 0.406], std: [0.229, 0.224, 0.225] },
      2,
    );
    expect(tensor).toHaveLength(3 * 2 * 2);
    expect(tensor[0]).toBeCloseTo((1 - 0.485) / 0.229, 5);
    expect(tensor[4]).toBeCloseTo((0 - 0.456) / 0.224, 5);
    expect(pixels[3]).toBe(255);
  });

  it('bilinearly resamples and slices regions consistently', () => {
    const field = { width: 2, height: 2, data: new Float32Array([0, 1, 0, 1]) };
    const resized = resampleDepthField(field, 4, 4);
    expect(resized).toHaveLength(16);
    expect(resized[0]).toBeCloseTo(0, 5);
    expect(resized[3]).toBeCloseTo(1, 5);
    const region = resampleDepthRegion(field, { x: 0, y: 0, width: 2, height: 2 }, 4, 4);
    // Top-left quarter of a 4x4 view of the field: near the left edge.
    expect(region[0]).toBeLessThan(region[1]);
    const stats = depthFieldStats(field);
    expect(stats.min).toBe(0);
    expect(stats.max).toBe(1);
    expect(stats.mean).toBeCloseTo(0.5, 5);
  });
});
