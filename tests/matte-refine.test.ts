import { describe, expect, it } from 'vitest';
import { bilinearAlpha, refineMatteAlpha } from '../src/engine/optical/matteRefine';

const LOW = 8;

function splitScene(width: number, height: number, scale: number) {
  const lowGuide = new Uint8ClampedArray(LOW * LOW * 4);
  const lowAlpha = new Uint8Array(LOW * LOW);
  const split = LOW / 2;
  for (let y = 0; y < LOW; y++) {
    for (let x = 0; x < LOW; x++) {
      const offset = (y * LOW + x) * 4;
      const left = x < split;
      lowGuide[offset] = left ? 255 : 0;
      lowGuide[offset + 1] = 0;
      lowGuide[offset + 2] = left ? 0 : 255;
      lowGuide[offset + 3] = 255;
      lowAlpha[y * LOW + x] = left ? 0 : 255;
    }
  }
  const guide = new Uint8ClampedArray(width * height * 4);
  const fullSplit = Math.round((split * width) / LOW);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const offset = (y * width + x) * 4;
      const left = x < fullSplit;
      guide[offset] = left ? 255 : 0;
      guide[offset + 1] = 0;
      guide[offset + 2] = left ? 0 : 255;
      guide[offset + 3] = 255;
    }
  }
  return { guide, lowGuide, lowAlpha, split: fullSplit, scale };
}

describe('refineMatteAlpha (joint bilateral upsampling)', () => {
  it('keeps the boundary aligned with the guide instead of smearing it', () => {
    const scene = splitScene(64, 64, 8);
    const refined = refineMatteAlpha({
      guide: scene.guide,
      width: 64,
      height: 64,
      lowGuide: scene.lowGuide,
      lowAlpha: scene.lowAlpha,
      lowSize: LOW,
    });
    const bilinear = bilinearAlpha(scene.lowAlpha, LOW, 64, 64);
    const row = 32 * 64;
    const boundary = scene.split;
    expect(refined[row + boundary - 1]).toBeLessThan(20);
    expect(refined[row + boundary]).toBeGreaterThan(230);
    expect(bilinear[row + boundary]).toBeGreaterThan(60);
    expect(bilinear[row + boundary]).toBeLessThan(220);

    const intermediates = (map: Uint8Array) => {
      let count = 0;
      for (const value of map) if (value > 16 && value < 239) count += 1;
      return count;
    };
    expect(intermediates(refined)).toBeLessThan(intermediates(bilinear));
  });

  it('reproduces flat interiors exactly and stays deterministic', () => {
    const width = 32;
    const height = 32;
    const guide = new Uint8ClampedArray(width * height * 4);
    for (let index = 0; index < guide.length; index += 4) {
      guide[index] = 120;
      guide[index + 1] = 90;
      guide[index + 2] = 40;
      guide[index + 3] = 255;
    }
    const lowGuide = new Uint8ClampedArray(LOW * LOW * 4);
    for (let index = 0; index < lowGuide.length; index += 4) {
      lowGuide[index] = 120;
      lowGuide[index + 1] = 90;
      lowGuide[index + 2] = 40;
      lowGuide[index + 3] = 255;
    }
    const lowAlpha = new Uint8Array(LOW * LOW).fill(200);
    const input = { guide, width, height, lowGuide, lowAlpha, lowSize: LOW };
    const first = refineMatteAlpha(input);
    const second = refineMatteAlpha(input);
    expect(Array.from(first)).toEqual(Array.from(second));
    expect(first.every((value) => value === 200)).toBe(true);
  });

  it('outputs 8-bit values sized to the working resolution', () => {
    const scene = splitScene(48, 40, 6);
    const refined = refineMatteAlpha({
      guide: scene.guide,
      width: 48,
      height: 40,
      lowGuide: scene.lowGuide,
      lowAlpha: scene.lowAlpha,
      lowSize: LOW,
    });
    expect(refined.length).toBe(48 * 40);
    for (const value of refined) {
      expect(Number.isInteger(value)).toBe(true);
      expect(value).toBeGreaterThanOrEqual(0);
      expect(value).toBeLessThanOrEqual(255);
    }
  });

  it('rejects mismatched buffers', () => {
    const scene = splitScene(64, 64, 8);
    expect(() =>
      refineMatteAlpha({
        guide: scene.guide,
        width: 64,
        height: 64,
        lowGuide: scene.lowGuide,
        lowAlpha: new Uint8Array(LOW * LOW - 1),
        lowSize: LOW,
      }),
    ).toThrow(/lowSize/);
  });
});