import { describe, expect, it } from 'vitest';
import { refineDepthFieldEdgeAware, type DepthField } from '../src/engine/optical/depthInference';
import { LENS_BLUR_FRAGMENT } from '../src/engine/optical/lensBlur';

function makeUniformRgba(width: number, height: number, r: number, g: number, b: number): Uint8ClampedArray {
  const rgba = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    const o = i * 4;
    rgba[o] = r;
    rgba[o + 1] = g;
    rgba[o + 2] = b;
    rgba[o + 3] = 255;
  }
  return rgba;
}

describe('refineDepthFieldEdgeAware', () => {
  it('smooths noisy depth on uniform RGB while preserving width and height', () => {
    const width = 16;
    const height = 16;
    const rgba = makeUniformRgba(width, height, 128, 128, 128);
    const data = new Float32Array(width * height);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        // Checkerboard speckle around 0.5
        data[y * width + x] = (x + y) % 2 === 0 ? 0.7 : 0.3;
      }
    }
    const field: DepthField = { width, height, data };
    const refined = refineDepthFieldEdgeAware(field, rgba, width, height);

    expect(refined.width).toBe(width);
    expect(refined.height).toBe(height);
    expect(refined.data).toHaveLength(width * height);

    let rawSqErr = 0;
    let refinedSqErr = 0;
    let interior = 0;
    for (let y = 2; y < height - 2; y++) {
      for (let x = 2; x < width - 2; x++) {
        const idx = y * width + x;
        rawSqErr += (data[idx] - 0.5) ** 2;
        refinedSqErr += (refined.data[idx] - 0.5) ** 2;
        interior += 1;
      }
    }
    expect(Math.sqrt(refinedSqErr / interior)).toBeLessThan(Math.sqrt(rawSqErr / interior) * 0.2);
  });

  it('preserves a sharp depth step across a high-contrast RGB luminance edge', () => {
    const width = 16;
    const height = 16;
    const rgba = new Uint8ClampedArray(width * height * 4);
    const data = new Float32Array(width * height);
    const split = 8;

    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const left = x < split;
        const o = (y * width + x) * 4;
        const rgb = left ? 24 : 232;
        rgba[o] = rgb;
        rgba[o + 1] = rgb;
        rgba[o + 2] = rgb;
        rgba[o + 3] = 255;
        data[y * width + x] = left ? 0.2 : 0.8;
      }
    }

    const refined = refineDepthFieldEdgeAware({ width, height, data }, rgba, width, height);
    const midY = 8;
    // Pixels directly adjacent to the edge must not bleed across the boundary.
    expect(refined.data[midY * width + (split - 1)]).toBeCloseTo(0.2, 4);
    expect(refined.data[midY * width + split]).toBeCloseTo(0.8, 4);
    expect(refined.data[midY * width + split] - refined.data[midY * width + (split - 1)]).toBeGreaterThan(0.59);
  });

  it('maps guide luminance when guide dimensions differ from depth dimensions', () => {
    const depthW = 12;
    const depthH = 12;
    const guideW = 24;
    const guideH = 24;
    const rgba = new Uint8ClampedArray(guideW * guideH * 4);
    for (let y = 0; y < guideH; y++) {
      for (let x = 0; x < guideW; x++) {
        const o = (y * guideW + x) * 4;
        const rgb = x < guideW / 2 ? 20 : 240;
        rgba[o] = rgb;
        rgba[o + 1] = rgb;
        rgba[o + 2] = rgb;
        rgba[o + 3] = 255;
      }
    }
    const data = new Float32Array(depthW * depthH);
    for (let y = 0; y < depthH; y++) {
      for (let x = 0; x < depthW; x++) {
        data[y * depthW + x] = x < depthW / 2 ? 0.15 : 0.85;
      }
    }

    const refined = refineDepthFieldEdgeAware({ width: depthW, height: depthH, data }, rgba, guideW, guideH);
    expect(refined.width).toBe(depthW);
    expect(refined.height).toBe(depthH);
    expect(refined.data[6 * depthW + 5]).toBeLessThan(0.2);
    expect(refined.data[6 * depthW + 6]).toBeGreaterThan(0.8);
  });

  it('clamps output to [0, 1] and handles flat, empty, and NaN inputs safely', () => {
    const rgba = makeUniformRgba(4, 4, 100, 100, 100);
    const extreme: DepthField = {
      width: 4,
      height: 4,
      data: new Float32Array([
        -0.5, -0.2, 1.4, 2.0,
        0.0, 0.5, 1.0, Number.NaN,
        0.2, 0.4, 0.6, 0.8,
        Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 0.1, 0.9,
      ]),
    };
    const refined = refineDepthFieldEdgeAware(extreme, rgba, 4, 4);
    for (const value of refined.data) {
      expect(Number.isFinite(value)).toBe(true);
      expect(value).toBeGreaterThanOrEqual(0);
      expect(value).toBeLessThanOrEqual(1);
    }

    const flat = refineDepthFieldEdgeAware(
      { width: 4, height: 4, data: new Float32Array(16).fill(0.5) },
      rgba,
      4,
      4,
    );
    expect(Array.from(flat.data).every((v) => Math.abs(v - 0.5) < 1e-6)).toBe(true);

    const empty = refineDepthFieldEdgeAware({ width: 0, height: 0, data: new Float32Array(0) }, new Uint8Array(0), 0, 0);
    expect(empty.width).toBe(0);
    expect(empty.height).toBe(0);
    expect(empty.data).toHaveLength(0);
  });
});

describe('LENS_BLUR_FRAGMENT post-blur Date Stamp and Depth mip floor', () => {
  it('contains post-blur u_stamp_enabled compositing uniforms and helper', () => {
    expect(LENS_BLUR_FRAGMENT).toContain('uniform sampler2D u_stamp;');
    expect(LENS_BLUR_FRAGMENT).toContain('uniform bool u_stamp_enabled;');
    expect(LENS_BLUR_FRAGMENT).toContain('uniform vec4 u_stamp_rect;');
    expect(LENS_BLUR_FRAGMENT).toContain('uniform vec2 u_frame_size;');
    expect(LENS_BLUR_FRAGMENT).toContain('uniform vec2 u_tile_origin;');
    expect(LENS_BLUR_FRAGMENT).toContain('uniform vec2 u_tile_size;');
    expect(LENS_BLUR_FRAGMENT).toContain('uniform bool u_tile_enabled;');
    expect(LENS_BLUR_FRAGMENT).toContain('if (u_stamp_enabled)');
    expect(LENS_BLUR_FRAGMENT).toContain('framePx');
    expect(LENS_BLUR_FRAGMENT).toContain('q02_lens_stamp');
    expect(LENS_BLUR_FRAGMENT).not.toContain('#version');
  });

  it('contains the Depth mode high-CoC continuous mip floor', () => {
    expect(LENS_BLUR_FRAGMENT).toContain('uniform int u_q02_lens_mode;');
    expect(LENS_BLUR_FRAGMENT).toContain('u_q02_lens_mode == 2');
    expect(LENS_BLUR_FRAGMENT).toContain('cocPx > 10.0');
    expect(LENS_BLUR_FRAGMENT).toContain('log2(max(1.0, cocPx * 0.16))');
  });
});
