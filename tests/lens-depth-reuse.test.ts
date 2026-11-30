import { describe, expect, it } from 'vitest';
import type { LensBlurState } from '../src/engine/contracts/lensBlur';
import { planLensBlur } from '../src/engine/optical/lensBlur';
import type { AlphaMatte } from '../src/engine/optical/alphaMatte';

/**
 * P0 iOS crash hotfix — item 5/6: the lens plan's depth field is a function of
 * the matte and the frame size only, so a slider drag must reuse the buffer
 * instead of allocating a canvas-sized Float32Array per pointer event.
 */

const CAPABILITY = { maxTextureSize: 8192 };

const state = (extra: Partial<LensBlurState> = {}): LensBlurState =>
  ({
    enabled: true,
    aperture: 1.4,
    bladeCount: 6,
    rotationDeg: 0,
    quality: 'preview',
    highlightBoost: 0,
    depthMask: null,
    edgeFeather: 0.5,
    haloSuppression: 1,
    blurAmount: 1,
    focusPlane: 0,
    focusRange: 0.5,
    ...extra,
  }) as LensBlurState;

function matte(width: number, height: number): AlphaMatte {
  const data = new Uint8Array(width * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      // A soft vertical edge: subject on the left, background on the right.
      data[y * width + x] = x < width / 2 ? 255 : 0;
    }
  }
  return { width, height, data };
}

describe('lens blur plan depth reuse', () => {
  it('writes the depth field into the caller-provided buffer', () => {
    const alpha = matte(64, 48);
    const frame = { width: 96, height: 64 };
    const buffer = new Float32Array(frame.width * frame.height);

    const plan = planLensBlur(state(), frame, CAPABILITY, alpha, { depthBuffer: buffer });

    expect(plan).not.toBeNull();
    // Preview plans are half resolution: the depth is a slice of the scratch.
    expect(plan!.width).toBe(48);
    expect(plan!.depth!.buffer).toBe(buffer.buffer);
    expect(plan!.depth!.byteOffset).toBe(0);
    expect(plan!.depth!.length).toBe(48 * 32);
    // Subject side is depth 0, background side is depth 1.
    expect(plan!.depth![Math.floor(32 / 2) * 48 + 1]).toBeCloseTo(0, 5);
    expect(plan!.depth![Math.floor(32 / 2) * 48 + 46]).toBeCloseTo(1, 5);
  });

  it('produces the same depth as a fresh allocation', () => {
    const alpha = matte(64, 48);
    const frame = { width: 96, height: 64 };
    const reused = new Float32Array(frame.width * frame.height).fill(-1);

    const withBuffer = planLensBlur(state(), frame, CAPABILITY, alpha, { depthBuffer: reused })!;
    const fresh = planLensBlur(state(), frame, CAPABILITY, alpha)!;

    expect(Array.from(withBuffer.depth!)).toEqual(Array.from(fresh.depth!));
  });

  it('keeps the same depth buffer across aperture / blur changes', () => {
    const alpha = matte(64, 48);
    const frame = { width: 96, height: 64 };
    const buffer = new Float32Array(frame.width * frame.height);

    const wide = planLensBlur(state({ aperture: 1.4, blurAmount: 1 }), frame, CAPABILITY, alpha, {
      depthBuffer: buffer,
    })!;
    const narrow = planLensBlur(state({ aperture: 2.8, blurAmount: 1 }), frame, CAPABILITY, alpha, {
      depthBuffer: buffer,
    })!;

    expect(wide.depth!.buffer).toBe(buffer.buffer);
    expect(narrow.depth!.buffer).toBe(buffer.buffer);
    // Only the lens parameters changed, not the depth field.
    expect(narrow.maxCocShortSide).toBeLessThan(wide.maxCocShortSide);
    expect(Array.from(narrow.depth!)).toEqual(Array.from(wide.depth!));
  });

  it('still allocates when no buffer is supplied (export path unchanged)', () => {
    const alpha = matte(32, 32);
    const plan = planLensBlur(state({ quality: 'export' }), { width: 32, height: 32 }, CAPABILITY, alpha);
    expect(plan!.depth).toBeInstanceOf(Float32Array);
    expect(plan!.depth!.length).toBe(32 * 32);
  });
});
