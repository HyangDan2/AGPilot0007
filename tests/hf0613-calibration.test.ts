import { describe, expect, it } from 'vitest';
import { area, apertureVertices, rasterize, sampledAperture, type Aperture } from '../tools/hf0613/aperture';
import { compareEdges, diagnose } from '../tools/hf0613/geometryDiagnostics';
import { convolveFft } from '../tools/hf061/reference';

const size = 105;
const center = { x: size >> 1, y: size >> 1 };
const sum = (values: Float64Array) => values.reduce((a, b) => a + b, 0);
const l1 = (a: Float64Array, b: ArrayLike<number>) => a.reduce((total, value, i) => total + Math.abs(value - b[i]), 0);

describe('aperture reference calibration', () => {
  for (const blades of [0, 5, 6, 8, 9]) {
    it(`integrates blade geometry and normalizes its energy for ${blades || 'circle'}`, () => {
      const r = 14;
      const side = 2 * r + 1;
      const a = { radius: r, blades, rotation: 0.31, center: { x: r, y: r } };
      const polygon = apertureVertices(a);
      const reference = rasterize([{ polygon, density: 1 }], side);
      const expected = blades ? blades * r * r * Math.sin(2 * Math.PI / blades) * 0.5 : Math.PI * r * r;
      expect(Math.abs(area(polygon) / expected - 1)).toBeLessThan(0.0002);
      expect(sum(reference)).toBeCloseTo(1, 9);
      const coarse = sampledAperture(a, side, 8);
      const fine = sampledAperture(a, side, 32);
      expect(l1(reference, fine)).toBeLessThan(l1(reference, coarse));
      expect(l1(reference, fine)).toBeLessThan(0.002);
      // The independent convolution reproduces the sampled aperture on an impulse.
      const impulse = new Float64Array(side * side);
      impulse[r * side + r] = 1;
      expect(l1(convolveFft(impulse, side, side, Float32Array.from(fine), side), fine)).toBeLessThan(1e-6);
      const uniform = convolveFft(impulse.fill(1), side, side, Float32Array.from(fine), side);
      expect(uniform[r * side + r]).toBeCloseTo(1, 7);
    });
  }

  it('preserves the moment of a translated impulse and matches rotation', () => {
    const a = { radius: 14, blades: 6, rotation: Math.PI / 5, center: { x: 35.25, y: 34.625 } };
    const ref = rasterize([{ polygon: apertureVertices(a), density: 1 }], size);
    const x = ref.reduce((sum, value, i) => sum + value * (i % size), 0);
    const y = ref.reduce((sum, value, i) => sum + value * Math.floor(i / size), 0);
    expect(x).toBeCloseTo(a.center.x, 2);
    expect(y).toBeCloseTo(a.center.y, 2);
    const rotated = rasterize([{ polygon: apertureVertices({ ...a, rotation: 0 }), density: 1 }], size);
    expect(rotated).not.toEqual(ref);
    const d = diagnose(ref, size, a);
    expect(d.invalidDirections).toBe(0);
    expect(d.interiorVoid).toBe(0);
    expect(compareEdges(d, d)).toMatchObject({ status: 'valid', maximumIncrease: 0 });
  });
});

describe('direction-normalized 10–90% edge calibration', () => {
  const a: Aperture = { radius: 20, blades: 0, rotation: 0, center };
  function fixture(edit: (r: number, base: number) => number = (_, b) => b) {
    return Float64Array.from({ length: size * size }, (_, i) => {
      const r = Math.hypot(i % size - center.x, Math.floor(i / size) - center.y);
      return edit(r, Math.max(0, Math.min(1, (24 - r) / 8)));
    });
  }
  it('recovers a 6.4 px ramp and ignores a disconnected interior dip', () => {
    const regular = diagnose(fixture(), size, a);
    const valley = diagnose(fixture((r, b) => r > 9 && r < 12 ? b * 0.1 : b), size, a);
    expect(regular.invalidDirections).toBe(0);
    expect(regular.edges.every(edge => edge !== null && Math.abs(edge - 6.4) < 0.15)).toBe(true);
    expect(valley.edges).toEqual(regular.edges);
  });
  it('marks a dark center, exterior halo and uniform field invalid', () => {
    const hole = diagnose(fixture((r, b) => r < 3 ? 0 : b), size, a);
    const halo = diagnose(fixture((r, b) => r >= 27 && r <= 30 ? 0.25 : b), size, a);
    const uniform = diagnose(fixture(() => 1), size, a);
    expect(hole.centerHole).toBe(true);
    expect(hole.invalidDirections).toBe(64);
    expect(halo.haloDirections).toBe(64);
    expect(halo.invalidDirections).toBe(64);
    expect(uniform.invalidDirections).toBe(64);
  });
});
