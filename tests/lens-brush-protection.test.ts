import { describe, expect, it } from 'vitest';
import { normalizeLensBlur, type LensBlurState } from '../src/engine/contracts/lensBlur';
import type { BrushMask, MaskData } from '../src/engine/contracts/masks';
import { composeMaskStack } from '../src/engine/local/maskRaster';
import { alphaDepthField, type AlphaMatte } from '../src/engine/optical/alphaMatte';
import { planLensBlur } from '../src/engine/optical/lensBlur';
import { refineMatteAlpha } from '../src/engine/optical/matteRefine';
import { composeMatteAlpha } from '../src/engine/optical/subjectMatte';

/**
 * WO-HF-02 · WO-01 — Add/Remove brush correction.
 *
 * The product promise is that a stroke paints *protection*: Add keeps the auto
 * subject sharp and, importantly, also protects a nearby object that the model
 * did not segment (the UAT case: a chair beside the person). Remove returns an
 * area to the blurred background. These tests run the real composition and
 * refinement path at matte grid resolution and then check the lens-blur depth
 * field the viewport consumes.
 */

const SIZE = 128;
const CAPABILITY = { maxTextureSize: 8192 };

const stroke = (points: { x: number; y: number }[], radius = 0.09): BrushMask => ({
  id: 'brush',
  name: 'brush',
  enabled: true,
  blend: 'add',
  opacity: 1,
  inverted: false,
  kind: 'brush',
  strokes: [{ points, radius, hardness: 0.6, flow: 0.8 }],
});

const brush = (id: string, strokes: { x: number; y: number }[][]): BrushMask => ({
  ...stroke([]),
  id,
  strokes: strokes.map((points) => ({ points, radius: 0.09, hardness: 0.6, flow: 0.8 })),
});

/** Ellipse of subject coverage in a SIZE x SIZE grid. */
function personAlpha(cx: number, cy: number, rx: number, ry: number): Uint8Array {
  const alpha = new Uint8Array(SIZE * SIZE);
  for (let y = 0; y < SIZE; y++) {
    for (let x = 0; x < SIZE; x++) {
      const nx = (x + 0.5) / SIZE;
      const ny = (y + 0.5) / SIZE;
      const inside = ((nx - cx) / rx) ** 2 + ((ny - cy) / ry) ** 2 <= 1;
      alpha[y * SIZE + x] = inside ? 255 : 0;
    }
  }
  return alpha;
}

const at = (data: Uint8Array | Float32Array, nx: number, ny: number): number =>
  data[Math.floor(ny * SIZE) * SIZE + Math.floor(nx * SIZE)];

function composited(base: Uint8Array, add: MaskData[] | null, erase: MaskData[] | null): Uint8Array {
  const addCoverage = add ? composeMaskStack(add, SIZE, SIZE) : null;
  const eraseCoverage = erase ? composeMaskStack(erase, SIZE, SIZE) : null;
  return composeMatteAlpha(base, addCoverage, eraseCoverage);
}

function lensState(): LensBlurState {
  return normalizeLensBlur({
    enabled: true,
    aperture: 1.8,
    bladeCount: 7,
    focusPlane: 0.5,
    focusRange: 0.2,
    quality: 'export',
  });
}

/**
 * True when the pixel sits inside the focus band (the shader gives it CoC 0).
 * The subject mapping puts the focus plane at 0 with the band set by feather.
 */
function isInFocusAt(alpha: AlphaMatte, nx: number, ny: number): boolean {
  const plan = planLensBlur(lensState(), { width: SIZE, height: SIZE }, CAPABILITY, alpha);
  if (!plan || !plan.depth) throw new Error('expected a lens blur plan');
  const depth = plan.depth[Math.floor(ny * plan.height) * plan.width + Math.floor(nx * plan.width)];
  return Math.abs(depth - plan.focusPlane) <= plan.focusRange / 2;
}

describe('matte brush protection', () => {
  const person = personAlpha(0.35, 0.5, 0.12, 0.22);

  it('Add protects a nearby object the model did not segment (person + chair)', () => {
    const chair = brush('lens-matte-add', [[{ x: 0.68, y: 0.55 }, { x: 0.78, y: 0.55 }]]);
    const composed = composited(person, [chair], null);

    expect(at(person, 0.72, 0.55)).toBe(0);
    // One pass paints flow (0.8) of the way, two passes complete the protection.
    expect(at(composed, 0.72, 0.55)).toBeGreaterThan(200);
    const twice = composited(person, [chair, { ...chair, id: 'add-2' }], null);
    expect(at(twice, 0.72, 0.55)).toBeGreaterThanOrEqual(245);

    // The chair sits on the subject focal plane, so the background plate is not
    // blurred over it, while the far background still receives the full CoC.
    const chairAlpha: AlphaMatte = { width: SIZE, height: SIZE, data: composed };
    expect(isInFocusAt(chairAlpha, 0.72, 0.55)).toBe(true);
    expect(isInFocusAt(chairAlpha, 0.1, 0.9)).toBe(false);
    // The person is untouched by the add stroke.
    expect(at(composed, 0.35, 0.5)).toBe(255);
  });

  it('Remove returns an area of the person to the blurred background', () => {
    const erase = brush('lens-matte-erase', [[{ x: 0.32, y: 0.62 }, { x: 0.38, y: 0.62 }]]);
    const composed = composited(person, null, [erase]);
    expect(at(composed, 0.35, 0.62)).toBeLessThan(80);
    const erased: AlphaMatte = { width: SIZE, height: SIZE, data: composed };
    expect(isInFocusAt(erased, 0.35, 0.62)).toBe(false);
    // Nor does it eat the rest of the subject.
    expect(at(composed, 0.35, 0.4)).toBe(255);
  });

  it('survives the edge-aware refinement that produces the working-resolution alpha', () => {
    const chair = brush('lens-matte-add', [[{ x: 0.68, y: 0.55 }, { x: 0.78, y: 0.55 }]]);
    const composed = composited(person, [chair], null);

    // A plain guide: mid-grey background, darker chair, light person.
    const width = 96;
    const height = 96;
    const guide = new Uint8ClampedArray(width * height * 4);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const nx = (x + 0.5) / width;
        const ny = (y + 0.5) / height;
        const offset = (y * width + x) * 4;
        const inChair = nx > 0.62 && nx < 0.84 && ny > 0.45 && ny < 0.66;
        const inPerson = ((nx - 0.35) / 0.12) ** 2 + ((ny - 0.5) / 0.22) ** 2 <= 1;
        const value = inPerson ? 200 : inChair ? 40 : 120;
        guide[offset] = value;
        guide[offset + 1] = value;
        guide[offset + 2] = value;
        guide[offset + 3] = 255;
      }
    }
    const lowGuide = new Uint8ClampedArray(SIZE * SIZE * 4);
    for (let y = 0; y < SIZE; y++) {
      for (let x = 0; x < SIZE; x++) {
        const source = (Math.floor((y / SIZE) * height) * width + Math.floor((x / SIZE) * width)) * 4;
        const offset = (y * SIZE + x) * 4;
        lowGuide[offset] = guide[source];
        lowGuide[offset + 1] = guide[source + 1];
        lowGuide[offset + 2] = guide[source + 2];
        lowGuide[offset + 3] = 255;
      }
    }

    const refined = refineMatteAlpha({
      guide,
      width,
      height,
      lowGuide,
      lowAlpha: composed,
      lowSize: SIZE,
    });

    const refinedAt = (nx: number, ny: number): number =>
      refined[Math.floor(ny * height) * width + Math.floor(nx * width)];
    expect(refinedAt(0.72, 0.55)).toBeGreaterThan(200);
    expect(refinedAt(0.35, 0.5)).toBe(255);
    expect(refinedAt(0.05, 0.05)).toBeLessThan(10);
  });

  it('protects the added object in the composited stack used by the depth field', () => {
    const chair = brush('lens-matte-add', [[{ x: 0.68, y: 0.55 }, { x: 0.78, y: 0.55 }]]);
    const composed = composited(person, [chair], null);
    const depth = alphaDepthField({ width: SIZE, height: SIZE, data: composed }, SIZE, SIZE);
    expect(depth[Math.floor(0.55 * SIZE) * SIZE + Math.floor(0.72 * SIZE)]).toBeLessThan(0.25);
  });
});
