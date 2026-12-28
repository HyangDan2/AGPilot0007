import { describe, expect, it } from 'vitest';
import {
  EMPTY_SPOT_HEAL_STATE,
  MAX_SPOT_HEALS,
  MAX_SPOT_HEAL_RADIUS,
  MIN_SPOT_HEAL_RADIUS,
  applySpotHealsCpu,
  findAutoHealSource,
  isSpotHealActive,
  normalizeSpotHealState,
  validateSpotHealState,
  type SpotHealEntry,
  type SpotHealState,
} from '../src/engine/local/spotHeal';

function makeImage(
  width: number,
  height: number,
  fill: (x: number, y: number) => [number, number, number, number?],
): Uint8ClampedArray {
  const rgba = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const [r, g, b, a = 255] = fill(x, y);
      const idx = (y * width + x) * 4;
      rgba[idx] = r;
      rgba[idx + 1] = g;
      rgba[idx + 2] = b;
      rgba[idx + 3] = a;
    }
  }
  return rgba;
}

function getPixel(
  rgba: Uint8ClampedArray,
  width: number,
  x: number,
  y: number,
): [number, number, number, number] {
  const idx = (y * width + x) * 4;
  return [rgba[idx], rgba[idx + 1], rgba[idx + 2], rgba[idx + 3]];
}

function makeSpot(overrides: Partial<SpotHealEntry> = {}): SpotHealEntry {
  return {
    id: 'spot-1',
    mode: 'heal',
    target: { x: 0.5, y: 0.5 },
    source: { x: 0.25, y: 0.5 },
    radius: 0.05,
    feather: 0.4,
    opacity: 1,
    enabled: true,
    ...overrides,
  };
}

describe('spotHeal state normalization and validation', () => {
  it('normalizes missing/null input to an empty inactive state', () => {
    expect(normalizeSpotHealState()).toEqual({ enabled: false, spots: [] });
    expect(normalizeSpotHealState(null)).toEqual({ enabled: false, spots: [] });
    expect(isSpotHealActive(EMPTY_SPOT_HEAL_STATE)).toBe(false);
  });

  it('clamps out-of-range coordinates, radius, feather, opacity, and caps at MAX_SPOT_HEALS', () => {
    const manySpots = Array.from({ length: MAX_SPOT_HEALS + 10 }, (_, i) => ({
      id: i === 0 ? 'dup' : i === 1 ? 'dup' : `s-${i}`,
      mode: (i % 2 === 0 ? 'clone' : 'invalid') as unknown as SpotHealEntry['mode'],
      target: { x: -0.5, y: 1.75 },
      source: { x: 2.5, y: Number.NaN },
      radius: i === 0 ? 0.0001 : 0.9,
      feather: i === 0 ? -0.3 : 1.8,
      opacity: i === 0 ? -1 : 2.5,
      enabled: true,
    }));

    const normalized = normalizeSpotHealState({
      enabled: true,
      spots: manySpots,
    });

    expect(normalized.enabled).toBe(true);
    expect(normalized.spots).toHaveLength(MAX_SPOT_HEALS);

    const first = normalized.spots[0];
    expect(first.id).toBe('dup');
    expect(first.mode).toBe('clone');
    expect(first.target).toEqual({ x: 0, y: 1 });
    expect(first.source).toEqual({ x: 1, y: 1 });
    expect(first.radius).toBe(MIN_SPOT_HEAL_RADIUS);
    expect(first.feather).toBe(0);
    expect(first.opacity).toBe(0);

    const second = normalized.spots[1];
    expect(second.id).toBe('dup-2');
    expect(second.mode).toBe('heal');
    expect(second.radius).toBe(MAX_SPOT_HEAL_RADIUS);
    expect(second.feather).toBe(1);
    expect(second.opacity).toBe(1);
  });

  it('strictly validates recipes and rejects malformed or out-of-range fields', () => {
    const valid: SpotHealState = {
      enabled: true,
      spots: [makeSpot()],
    };
    expect(() => validateSpotHealState(EMPTY_SPOT_HEAL_STATE)).not.toThrow();
    expect(() => validateSpotHealState(valid)).not.toThrow();

    expect(() => validateSpotHealState(null)).toThrow();
    expect(() => validateSpotHealState([])).toThrow();
    expect(() => validateSpotHealState({ enabled: 'yes', spots: [] })).toThrow();

    // NaN values
    expect(() =>
      validateSpotHealState({
        enabled: true,
        spots: [makeSpot({ target: { x: Number.NaN, y: 0.5 } })],
      }),
    ).toThrow();
    expect(() =>
      validateSpotHealState({
        enabled: true,
        spots: [makeSpot({ radius: Number.NaN })],
      }),
    ).toThrow();

    // Invalid mode
    expect(() =>
      validateSpotHealState({
        enabled: true,
        spots: [makeSpot({ mode: 'blur' as unknown as 'heal' })],
      }),
    ).toThrow();

    // More than 64 spots
    const overLimit: SpotHealState = {
      enabled: true,
      spots: Array.from({ length: MAX_SPOT_HEALS + 1 }, (_, i) =>
        makeSpot({ id: `spot-${i}` }),
      ),
    };
    expect(() => validateSpotHealState(overLimit)).toThrow();

    // Out-of-range coords & radius
    expect(() =>
      validateSpotHealState({
        enabled: true,
        spots: [makeSpot({ target: { x: -0.01, y: 0.5 } })],
      }),
    ).toThrow();
    expect(() =>
      validateSpotHealState({
        enabled: true,
        spots: [makeSpot({ source: { x: 0.5, y: 1.01 } })],
      }),
    ).toThrow();
    expect(() =>
      validateSpotHealState({
        enabled: true,
        spots: [makeSpot({ radius: 0.001 })],
      }),
    ).toThrow();
    expect(() =>
      validateSpotHealState({
        enabled: true,
        spots: [makeSpot({ radius: 0.3 })],
      }),
    ).toThrow();
    expect(() =>
      validateSpotHealState({
        enabled: true,
        spots: [makeSpot({ feather: 1.2 })],
      }),
    ).toThrow();
    expect(() =>
      validateSpotHealState({
        enabled: true,
        spots: [makeSpot({ opacity: -0.1 })],
      }),
    ).toThrow();
    expect(() =>
      validateSpotHealState({
        enabled: true,
        spots: [makeSpot({ id: 'same' }), makeSpot({ id: 'same' })],
      }),
    ).toThrow();
  });

  it('reports inactive when disabled, empty, or all spots disabled/zero-opacity', () => {
    expect(isSpotHealActive({ enabled: false, spots: [makeSpot()] })).toBe(false);
    expect(isSpotHealActive({ enabled: true, spots: [] })).toBe(false);
    expect(
      isSpotHealActive({ enabled: true, spots: [makeSpot({ enabled: false })] }),
    ).toBe(false);
    expect(
      isSpotHealActive({ enabled: true, spots: [makeSpot({ opacity: 0 })] }),
    ).toBe(false);
    expect(isSpotHealActive({ enabled: true, spots: [makeSpot()] })).toBe(true);
  });
});

describe('applySpotHealsCpu and findAutoHealSource', () => {
  it('returns an unchanged copy when inactive without mutating input', () => {
    const src = makeImage(32, 32, (x, y) => [(x * 7) % 256, (y * 5) % 256, 120, 255]);
    const out = applySpotHealsCpu(src, 32, 32, EMPTY_SPOT_HEAL_STATE);

    expect(out).not.toBe(src);
    expect(Array.from(out)).toEqual(Array.from(src));
  });

  it('findAutoHealSource avoids high-contrast anomalies and stays strictly in-bounds', () => {
    const width = 100;
    const height = 100;
    const target = { x: 0.5, y: 0.5 };
    const radius = 0.06; // 6px radius, ring at 14.4px

    // Uniform gray (120,120,120) except a high-contrast checkerboard anomaly on the right (k=0)
    // and top-right/bottom-right area where x > 56.
    const rgba = makeImage(width, height, (x, y) => {
      if (x > 56) {
        const checker = (x + y) % 2 === 0 ? 255 : 0;
        return [checker, checker, checker, 255];
      }
      return [120, 120, 120, 255];
    });

    const source = findAutoHealSource(rgba, width, height, target, radius);
    expect(source.x).toBeGreaterThanOrEqual(0);
    expect(source.x).toBeLessThanOrEqual(1);
    expect(source.y).toBeGreaterThanOrEqual(0);
    expect(source.y).toBeLessThanOrEqual(1);

    // Must not land inside the high-contrast x > 56 region
    const sxPx = source.x * (width - 1);
    expect(sxPx).toBeLessThanOrEqual(56);

    // Edge/corner target must still produce an in-bounds source
    const cornerSource = findAutoHealSource(rgba, width, height, { x: 0.01, y: 0.02 }, 0.08);
    expect(cornerSource.x).toBeGreaterThanOrEqual(0);
    expect(cornerSource.x).toBeLessThanOrEqual(1);
    expect(cornerSource.y).toBeGreaterThanOrEqual(0);
    expect(cornerSource.y).toBeLessThanOrEqual(1);
  });

  it('clone mode transfers exact pixels at the center and leaves outside pixels untouched', () => {
    const width = 65;
    const height = 65;
    // Left half is teal (30, 170, 210), right half is dark (20, 25, 30)
    const rgba = makeImage(width, height, (x) =>
      x < 32 ? [30, 170, 210, 255] : [20, 25, 30, 255],
    );

    const state: SpotHealState = {
      enabled: true,
      spots: [
        makeSpot({
          mode: 'clone',
          source: { x: 16 / 64, y: 32 / 64 },
          target: { x: 48 / 64, y: 32 / 64 },
          radius: 0.1, // ~6.5px
          feather: 0.5,
          opacity: 1,
        }),
      ],
    };

    const out = applySpotHealsCpu(rgba, width, height, state);

    // Exact pixel transfer at target center (48, 32)
    expect(getPixel(out, width, 48, 32)).toEqual([30, 170, 210, 255]);

    // Pixel well outside radius stays untouched
    expect(getPixel(out, width, 60, 60)).toEqual([20, 25, 30, 255]);

    // Original buffer was not mutated
    expect(getPixel(rgba, width, 48, 32)).toEqual([20, 25, 30, 255]);
  });

  it('heal mode matches destination surround luminance and chroma when source is brighter', () => {
    const width = 81;
    const height = 81;
    // Left half (source region): bright warm background (210, 195, 180) with subtle +/-4 texture
    // Right half (target region): darker cool background (90, 100, 115) with a dark blemish at (60, 40)
    const rgba = makeImage(width, height, (x, y) => {
      if (x < 40) {
        const tex = ((x + y) % 2 === 0 ? 4 : -4);
        return [210 + tex, 195 + tex, 180 + tex, 255];
      }
      const distToBlemish = Math.hypot(x - 60, y - 40);
      if (distToBlemish <= 3) {
        return [15, 15, 15, 255];
      }
      return [90, 100, 115, 255];
    });

    const state: SpotHealState = {
      enabled: true,
      spots: [
        makeSpot({
          mode: 'heal',
          source: { x: 20 / 80, y: 40 / 80 },
          target: { x: 60 / 80, y: 40 / 80 },
          radius: 0.08, // ~6.5px
          feather: 0.4,
          opacity: 1,
        }),
      ],
    };

    const out = applySpotHealsCpu(rgba, width, height, state);
    const [r, g, b] = getPixel(out, width, 60, 40);

    // Blemish (15, 15, 15) is removed AND brightness/color matches destination surround (90, 100, 115),
    // NOT the bright source (210, 195, 180).
    expect(Math.abs(r - 90)).toBeLessThanOrEqual(8);
    expect(Math.abs(g - 100)).toBeLessThanOrEqual(8);
    expect(Math.abs(b - 115)).toBeLessThanOrEqual(8);

    // Sanity check: clone with the exact same spot would have copied ~210 instead of ~90
    const cloned = applySpotHealsCpu(rgba, width, height, {
      enabled: true,
      spots: [{ ...state.spots[0], mode: 'clone' }],
    });
    const [cr] = getPixel(cloned, width, 60, 40);
    expect(cr).toBeGreaterThan(200);
  });
});
