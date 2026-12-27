import { describe, expect, it } from 'vitest';
import {
  composeMaskStack,
  composeMaskStackRegion,
  maskCoverageAt,
  rasterizeMask,
} from '../src/engine/local/maskRaster';
import type { MaskData } from '../src/engine/contracts/masks';

/**
 * WO-HF-02 · WO-01 — the brush rasterizer used by the matte correction path.
 *
 * `rasterizeBrushCoverage` replaced the per-pixel/per-point loop, which measured
 * 1.7 s for one 200-point stroke on the 512 grid (3.4 s for an add + erase pair)
 * and ran on the main thread after every stroke — the painting freeze.
 *
 * These tests pin both halves of the contract that made the replacement safe:
 * coverage is unchanged (bit-identical after the float32 store), and the cost is
 * proportional to the painted area instead of points × pixels.
 */

function rnd(seed: number) {
  let state = seed;
  return () => (state = (state * 1103515245 + 12345) % 2147483648) / 2147483648;
}

function randomBrush(seed: number, count: number, inverted = false, opacity = 1): MaskData {
  const random = rnd(seed);
  return {
    id: `brush-${seed}`,
    name: 'brush',
    enabled: true,
    blend: 'add',
    opacity,
    inverted,
    kind: 'brush',
    strokes: Array.from({ length: count }, () => {
      const points = 1 + Math.floor(random() * 8);
      return {
        points: Array.from({ length: points }, () => ({ x: random(), y: random() })),
        radius: 0.02 + random() * 0.2,
        hardness: random(),
        flow: random(),
      };
    }),
  };
}

function longStroke(points: number) {
  return {
    points: Array.from({ length: points }, (_, index) => ({
      x: 0.2 + (index / points) * 0.6,
      y: 0.3 + 0.2 * Math.sin(index / 8),
    })),
    radius: 0.12,
    hardness: 0.6,
    flow: 0.8,
  };
}

function strokeMask(id: string, points: number): MaskData {
  return {
    id,
    name: id,
    enabled: true,
    blend: 'add',
    opacity: 1,
    inverted: false,
    kind: 'brush',
    strokes: [longStroke(points)],
  };
}

describe('brush rasterizer — same coverage as the per-pixel reference', () => {
  for (const [width, height] of [
    [32, 24],
    [40, 40],
    [23, 31],
  ] as const) {
    it(`matches maskCoverageAt at ${width}x${height}`, () => {
      for (let seed = 1; seed <= 5; seed++) {
        const mask = randomBrush(seed, 1 + (seed % 3), seed % 2 === 0, seed === 3 ? 0.55 : 1);
        const fast = rasterizeMask(mask, width, height);
        for (let y = 0; y < height; y++) {
          for (let x = 0; x < width; x++) {
            const reference = Math.fround(
              maskCoverageAt(mask, (x + 0.5) / width, (y + 0.5) / height, width, height, y * width + x),
            );
            expect({ seed, x, y, value: fast[y * width + x] }).toEqual({ seed, x, y, value: reference });
          }
        }
      }
    });
  }

  it('keeps an inverted brush mask inverted exactly', () => {
    const mask: MaskData = { ...randomBrush(11, 2), inverted: true };
    const fast = rasterizeMask(mask, 48, 32);
    for (let y = 0; y < 32; y += 3) {
      for (let x = 0; x < 48; x += 3) {
        const reference = Math.fround(
          maskCoverageAt(mask, (x + 0.5) / 48, (y + 0.5) / 32, 48, 32, y * 48 + x),
        );
        expect(fast[y * 48 + x]).toBe(reference);
      }
    }
  });

  it('produces a region slice identical to the full-frame stack', () => {
    const width = 61;
    const height = 47;
    const masks: MaskData[] = [randomBrush(7, 3), { ...randomBrush(9, 2), blend: 'subtract' }];
    const full = composeMaskStack(masks, width, height);
    const regions = [
      { x: 0, y: 0, width, height },
      { x: 7, y: 5, width: 23, height: 17 },
      { x: 40, y: 30, width: 21, height: 17 },
    ];
    for (const region of regions) {
      const slice = composeMaskStackRegion(masks, width, height, region);
      for (let y = 0; y < region.height; y++) {
        for (let x = 0; x < region.width; x++) {
          expect({ region: region.x, x, y, value: slice[y * region.width + x] }).toEqual({
            region: region.x,
            x,
            y,
            value: full[(region.y + y) * width + region.x + x],
          });
        }
      }
    }
  });
});

describe('brush rasterizer — cost is proportional to the painted area', () => {
  // The pre-fix loop measured 3.4 s for this payload on the 512 grid (and 37 s
  // for 16 strokes). The budget is deliberately loose for shared CI hosts: it
  // fails only if the per-point/per-pixel loop comes back.
  const cases: { grid: number; strokes: number; budgetMs: number }[] = [
    { grid: 320, strokes: 2, budgetMs: 600 },
    { grid: 320, strokes: 8, budgetMs: 1200 },
    { grid: 512, strokes: 2, budgetMs: 1200 },
  ];

  for (const { grid, strokes, budgetMs } of cases) {
    it(`composes ${strokes} x 200-point strokes on the ${grid} grid within ${budgetMs} ms`, () => {
      const masks = [strokeMask('add', 200), ...Array.from({ length: strokes - 1 }, (_, i) => strokeMask(`add-${i + 2}`, 200))];
      // Warm-up so the measurement is the raster, not V8's first-call compile.
      composeMaskStack(masks.slice(0, 1), 64, 64);
      const started = performance.now();
      composeMaskStack(masks, grid, grid);
      const elapsed = performance.now() - started;
      expect(elapsed).toBeLessThan(budgetMs);
    });
  }
});
