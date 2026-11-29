import { describe, expect, it } from 'vitest';
import { cleanMatteAlpha } from '../src/engine/optical/matteCleanup';

const SIZE = 32;

function scene(options: {
  alpha: (x: number, y: number) => number;
  color: (x: number, y: number) => [number, number, number];
}) {
  const alpha = new Uint8Array(SIZE * SIZE);
  const guide = new Uint8ClampedArray(SIZE * SIZE * 4);
  for (let y = 0; y < SIZE; y++) {
    for (let x = 0; x < SIZE; x++) {
      const index = y * SIZE + x;
      alpha[index] = options.alpha(x, y);
      const [r, g, b] = options.color(x, y);
      guide[index * 4] = r;
      guide[index * 4 + 1] = g;
      guide[index * 4 + 2] = b;
      guide[index * 4 + 3] = 255;
    }
  }
  return { alpha, guide };
}

describe('cleanMatteAlpha (WO-HF-01.1 veil cleanup)', () => {
  it('clears background-coloured haze and keeps the subject untouched', () => {
    // Left half: backdrop grey with a 0.12 alpha veil. Right half: dark
    // subject at full alpha, ending in a soft band the cleanup must keep.
    const { alpha, guide } = scene({
      alpha: (x) => (x < 14 ? 31 : x < 18 ? 140 : 255),
      color: (x) => (x < 14 ? [150, 150, 150] : x < 18 ? [90, 90, 90] : [20, 20, 20]),
    });
    const cleaned = cleanMatteAlpha(alpha, guide, SIZE);
    expect(cleaned[5 * SIZE + 3]).toBe(0);
    expect(cleaned[20 * SIZE + 25]).toBe(255);
    // The band carries structure (a guide edge), so it is not flattened away.
    expect(cleaned[20 * SIZE + 16]).toBeGreaterThan(60);
  });

  it('never adds coverage: every output is less than or equal to its input', () => {
    const { alpha, guide } = scene({
      alpha: (x, y) => (x + y) % 255,
      color: (x) => [x * 7, 120, 200],
    });
    const cleaned = cleanMatteAlpha(alpha, guide, SIZE);
    for (let index = 0; index < alpha.length; index++) {
      expect(cleaned[index]).toBeLessThanOrEqual(alpha[index]);
    }
  });

  it('keeps confident subject pixels exactly and is deterministic', () => {
    const { alpha, guide } = scene({
      alpha: () => 255,
      color: () => [12, 34, 56],
    });
    const first = cleanMatteAlpha(alpha, guide, SIZE);
    const second = cleanMatteAlpha(alpha, guide, SIZE);
    expect(Array.from(first)).toEqual(Array.from(second));
    expect(first.every((value) => value === 255)).toBe(true);
  });

  it('leaves a fully transparent frame transparent', () => {
    const { alpha, guide } = scene({ alpha: () => 0, color: () => [255, 255, 255] });
    const cleaned = cleanMatteAlpha(alpha, guide, SIZE);
    expect(cleaned.some((value) => value !== 0)).toBe(false);
  });

  it('rejects mismatched buffers', () => {
    const { alpha, guide } = scene({ alpha: () => 128, color: () => [10, 10, 10] });
    expect(() => cleanMatteAlpha(new Uint8Array(SIZE * SIZE - 1), guide, SIZE)).toThrow(/lowSize|x/);
    expect(() => cleanMatteAlpha(alpha, new Uint8ClampedArray(4), SIZE)).toThrow(/lowSize|x/);
  });
});
