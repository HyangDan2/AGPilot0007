import { describe, expect, it } from 'vitest';
import {
  LUMINANCE_PRESETS,
  MAX_MASK_LAYERS,
  emptyMaskLayerState,
  maskLayerSourceLabel,
  maskLayersActive,
  maskLayersRenderable,
  normalizeMaskLayerState,
  validateMaskLayerState,
  type MaskLayer,
  type MaskLayerState,
} from '../src/engine/contracts/maskLayers';
import {
  MASK_GRID_SHORT_SIDE,
  compileMaskLayers,
  compileMaskLayer,
  createSourceCoordinateGrid,
  maskGridFor,
  type MaskSourceContext,
  type MaskSubjectAlpha,
} from '../src/engine/local/maskLayerRaster';

const layerBase = (overrides: Partial<MaskLayer> = {}): MaskLayer => ({
  id: 'layer-1',
  name: 'Mask 1',
  sourceImageId: 'photo-a',
  sources: [{ type: 'subject', mode: 'add' }],
  enabled: true,
  inverted: false,
  feather: 0,
  opacity: 1,
  adjustment: {},
  revision: 1,
  adjustmentRevision: 1,
  ...overrides,
});

const stateOf = (layers: MaskLayer[]): MaskLayerState => ({ version: 1, enabled: true, layers });

function alpha(width: number, height: number, value: (x: number, y: number) => number): MaskSubjectAlpha {
  const data = new Uint8Array(width * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) data[y * width + x] = Math.round(value(x / width, y / height) * 255);
  }
  return { width, height, data };
}

function pixels(
  width: number,
  height: number,
  value: (x: number, y: number) => [number, number, number],
): MaskSourceContext['pixels'] {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const [r, g, b] = value(x / width, y / height);
      const offset = (y * width + x) * 4;
      data[offset] = Math.round(r * 255);
      data[offset + 1] = Math.round(g * 255);
      data[offset + 2] = Math.round(b * 255);
      data[offset + 3] = 255;
    }
  }
  return { width, height, data };
}

function context(overrides: Partial<MaskSourceContext> = {}): MaskSourceContext {
  return {
    grid: { width: 16, height: 16 },
    map: (point) => point,
    sourceAspect: 1,
    subjectAlpha: null,
    pixels: null,
    ...overrides,
  };
}

const coverageAt = (
  data: Float32Array,
  width: number,
  height: number,
  u: number,
  v: number,
): number => data[Math.min(height - 1, Math.floor(v * height)) * width + Math.min(width - 1, Math.floor(u * width))];

describe('WO-HF-04 mask layer contract', () => {
  it('normalizes a stored layer, clamping feather, opacity and parameters', () => {
    const state = normalizeMaskLayerState({
      enabled: true,
      layers: [
        {
          id: 'a',
          name: 'Mine',
          sourceImageId: 'photo-a',
          sources: [
            { type: 'color', mode: 'subtract', samples: [{ r: 0.2, g: 0.4, b: 0.6 }], tolerance: 5, softness: -1 },
          ],
          feather: 9,
          opacity: 4,
          adjustment: { exposure: 900, bogus: 3 },
          revision: 'x',
        },
        { id: 'a', sources: [{ type: 'subject' }] },
        { id: 'b', sources: [] },
      ],
    });
    expect(state.layers).toHaveLength(1);
    expect(state.layers[0].feather).toBe(0.08);
    expect(state.layers[0].opacity).toBe(1);
    expect(state.layers[0].revision).toBe(1);
    expect(state.layers[0].adjustment).toEqual({ exposure: 3 });
    expect(state.layers[0].sources[0]).toMatchObject({ type: 'color', mode: 'subtract', tolerance: 1, softness: 0 });
  });

  it('drops more layers than the renderer can bind', () => {
    const layers = Array.from({ length: MAX_MASK_LAYERS + 3 }, (_, index) => ({
      id: `layer-${index}`,
      sources: [{ type: 'subject' }],
    }));
    expect(normalizeMaskLayerState({ enabled: true, layers }).layers).toHaveLength(MAX_MASK_LAYERS);
  });

  it('validates a strict layer and rejects bad sources, ids and parameters', () => {
    const good = stateOf([layerBase()]);
    expect(() => validateMaskLayerState(good)).not.toThrow();
    expect(() => validateMaskLayerState({ ...good, layers: [layerBase({ id: '' })] })).toThrow();
    expect(() => validateMaskLayerState({ ...good, layers: [layerBase(), layerBase()] })).toThrow();
    expect(() => validateMaskLayerState({ ...good, layers: [layerBase({ feather: 0.5 })] })).toThrow();
    expect(() =>
      validateMaskLayerState({ ...good, layers: [layerBase({ sources: [{ type: 'subject', mode: 'nope' as never }] })] }),
    ).toThrow();
    expect(() =>
      validateMaskLayerState({
        ...good,
        layers: [layerBase({ sources: [{ type: 'color', mode: 'add', samples: [{ r: 0, g: 0, b: 0 }], space: 'hsv', tolerance: 5, softness: 0.5 }] })],
      }),
    ).toThrow();
    expect(() =>
      validateMaskLayerState({ ...good, layers: [layerBase({ adjustment: { grain: 10 } as never })] }),
    ).toThrow();
  });

  it('accepts an unsampled colour range and an unpainted brush (the UI creates them empty)', () => {
    const state = stateOf([
      layerBase({ sources: [{ type: 'color', mode: 'add', samples: [], space: 'hsv', tolerance: 0.2, softness: 0.5 }] }),
      layerBase({ id: 'layer-2', sources: [{ type: 'brush', mode: 'add', strokes: [] }] }),
    ]);
    expect(() => validateMaskLayerState(state)).not.toThrow();
    expect(normalizeMaskLayerState(state).layers).toHaveLength(2);
  });

  it('tells an adjusted layer from a preview-only one', () => {
    const empty = emptyMaskLayerState();
    expect(maskLayersActive(empty)).toBe(false);
    expect(maskLayersRenderable(empty)).toBe(false);
    const preview = stateOf([layerBase({ adjustment: {} })]);
    expect(maskLayersRenderable(preview)).toBe(true);
    expect(maskLayersActive(preview)).toBe(false);
    const adjusted = stateOf([layerBase({ adjustment: { exposure: 0.5 } })]);
    expect(maskLayersActive(adjusted)).toBe(true);
    expect(maskLayersActive(stateOf([layerBase({ adjustment: { exposure: 0.5 }, enabled: false })]))).toBe(false);
  });

  it('labels every source the UI can create', () => {
    expect(maskLayerSourceLabel({ type: 'subject', mode: 'add' })).toBe('Subject');
    expect(maskLayerSourceLabel({ type: 'background', mode: 'add' })).toBe('Background');
    expect(
      maskLayerSourceLabel({ type: 'color', mode: 'add', samples: [{ r: 0, g: 0, b: 0 }], space: 'hsv', tolerance: 0.2, softness: 0.5 }),
    ).toBe('Color range');
    expect(maskLayerSourceLabel({ type: 'luminance', mode: 'add', min: 0, max: 1, softness: 0.5 })).toBe(
      'Luminance range',
    );
    expect(maskLayerSourceLabel({ type: 'brush', mode: 'add', strokes: [] })).toBe('Brush');
  });

  it('ships usable luminance presets', () => {
    expect(LUMINANCE_PRESETS.shadows.max).toBeLessThan(LUMINANCE_PRESETS.midtones.max);
    expect(LUMINANCE_PRESETS.highlights.min).toBeGreaterThan(LUMINANCE_PRESETS.midtones.min);
  });
});

describe('WO-HF-04 mask rasterizer', () => {
  it('keeps the mask grid independent of the photo size', () => {
    expect(maskGridFor(1)).toEqual({ width: MASK_GRID_SHORT_SIDE, height: MASK_GRID_SHORT_SIDE });
    expect(maskGridFor(1.5, 100)).toEqual({ width: 150, height: 100 });
    expect(maskGridFor(0.5, 100)).toEqual({ width: 100, height: 200 });
    expect(maskGridFor(0, 100)).toEqual({ width: 100, height: 100 });
  });

  it('reads Select Subject from the projected matte and Select Background as its inverse', () => {
    const subjectAlpha = alpha(4, 4, (u) => (u < 0.5 ? 1 : 0));
    const ctx = context({ subjectAlpha });
    const subject = compileMaskLayer(layerBase(), ctx, createSourceCoordinateGrid(ctx));
    const background = compileMaskLayer(
      layerBase({ sources: [{ type: 'background', mode: 'add' }] }),
      ctx,
      createSourceCoordinateGrid(ctx),
    );
    const width = ctx.grid.width;
    expect(coverageAt(subject.alpha.data, width, width, 0.1, 0.5)).toBeCloseTo(1, 5);
    expect(coverageAt(subject.alpha.data, width, width, 0.9, 0.5)).toBeCloseTo(0, 5);
    expect(coverageAt(background.alpha.data, width, width, 0.9, 0.5)).toBeCloseTo(1, 5);
    expect(coverageAt(background.alpha.data, width, width, 0.1, 0.5)).toBeCloseTo(0, 5);
    expect(subject.coverage).toBeGreaterThan(0.4);
    expect(subject.coverage).toBeLessThan(0.6);
  });

  it('inverts and feathers without leaving the unit range', () => {
    const ctx = context({ subjectAlpha: alpha(4, 4, (u) => (u < 0.5 ? 1 : 0)) });
    const inverted = compileMaskLayer(layerBase({ inverted: true }), ctx, createSourceCoordinateGrid(ctx));
    const width = ctx.grid.width;
    expect(coverageAt(inverted.alpha.data, width, width, 0.1, 0.5)).toBeCloseTo(0, 5);
    expect(coverageAt(inverted.alpha.data, width, width, 0.9, 0.5)).toBeCloseTo(1, 5);

    const feathered = compileMaskLayer(
      layerBase({ feather: 0.06 }),
      context({ grid: { width: 64, height: 64 }, subjectAlpha: alpha(4, 4, (u) => (u < 0.5 ? 1 : 0)) }),
      createSourceCoordinateGrid(context({ grid: { width: 64, height: 64 }, subjectAlpha: alpha(4, 4, (u) => (u < 0.5 ? 1 : 0)) })),
    );
    expect(Math.min(...feathered.alpha.data)).toBeGreaterThanOrEqual(0);
    expect(Math.max(...feathered.alpha.data)).toBeLessThanOrEqual(1);
    // The hard edge is now a gradient: neither side is fully saturated at the seam.
    const seam = coverageAt(feathered.alpha.data, 64, 64, 0.5, 0.5);
    expect(seam).toBeGreaterThan(0.05);
    expect(seam).toBeLessThan(0.95);
  });

  it('selects a colour range from the original pixels, not from the render', () => {
    const sand: [number, number, number] = [0.85, 0.7, 0.5];
    const blue: [number, number, number] = [0.1, 0.2, 0.8];
    const ctx = context({
      pixels: pixels(32, 16, (u) => (u < 0.5 ? blue : sand)),
      grid: { width: 32, height: 16 },
    });
    const sandLayer = compileMaskLayer(
      layerBase({
        sources: [
          { type: 'color', mode: 'add', samples: [{ r: sand[0], g: sand[1], b: sand[2] }], space: 'hsv', tolerance: 0.15, softness: 0.4 },
        ],
      }),
      ctx,
      createSourceCoordinateGrid(ctx),
    );
    expect(coverageAt(sandLayer.alpha.data, 32, 16, 0.9, 0.5)).toBeCloseTo(1, 4);
    expect(coverageAt(sandLayer.alpha.data, 32, 16, 0.1, 0.5)).toBeCloseTo(0, 4);

    const lab = compileMaskLayer(
      layerBase({
        sources: [
          { type: 'color', mode: 'add', samples: [{ r: sand[0], g: sand[1], b: sand[2] }], space: 'lab', tolerance: 0.15, softness: 0.4 },
        ],
      }),
      ctx,
      createSourceCoordinateGrid(ctx),
    );
    expect(coverageAt(lab.alpha.data, 32, 16, 0.9, 0.5)).toBeGreaterThan(0.8);
    expect(coverageAt(lab.alpha.data, 32, 16, 0.1, 0.5)).toBeLessThan(0.2);
  });

  it('takes multiple colour samples as a union and keeps the widest at full coverage', () => {
    const ctx = context({
      pixels: pixels(32, 16, (u) => (u < 0.33 ? [0.9, 0.2, 0.2] : u < 0.66 ? [0.2, 0.8, 0.2] : [0.2, 0.2, 0.9])),
      grid: { width: 32, height: 16 },
    });
    const layer = compileMaskLayer(
      layerBase({
        sources: [
          {
            type: 'color',
            mode: 'add',
            samples: [
              { r: 0.9, g: 0.2, b: 0.2 },
              { r: 0.2, g: 0.2, b: 0.9 },
            ],
            space: 'hsv',
            tolerance: 0.12,
            softness: 0.2,
          },
        ],
      }),
      ctx,
      createSourceCoordinateGrid(ctx),
    );
    expect(coverageAt(layer.alpha.data, 32, 16, 0.1, 0.5)).toBeGreaterThan(0.9);
    expect(coverageAt(layer.alpha.data, 32, 16, 0.9, 0.5)).toBeGreaterThan(0.9);
    expect(coverageAt(layer.alpha.data, 32, 16, 0.5, 0.5)).toBeLessThan(0.1);
  });

  it('selects a luminance band and honours the shadow/highlight presets', () => {
    const ctx = context({
      pixels: pixels(32, 1, (u) => [u, u, u]),
      grid: { width: 32, height: 1 },
    });
    const coords = createSourceCoordinateGrid(ctx);
    const mid = compileMaskLayer(
      layerBase({ sources: [{ type: 'luminance', mode: 'add', min: 0.3, max: 0.7, softness: 0.1 }] }),
      ctx,
      coords,
    );
    const shadows = compileMaskLayer(
      layerBase({ sources: [{ ...LUMINANCE_PRESETS.shadows, type: 'luminance', mode: 'add' }] }),
      ctx,
      coords,
    );
    const highlights = compileMaskLayer(
      layerBase({ sources: [{ ...LUMINANCE_PRESETS.highlights, type: 'luminance', mode: 'add' }] }),
      ctx,
      coords,
    );
    expect(coverageAt(mid.alpha.data, 32, 1, 0.5, 0.5)).toBeCloseTo(1, 2);
    expect(coverageAt(mid.alpha.data, 32, 1, 0.02, 0.5)).toBeLessThan(0.1);
    expect(coverageAt(shadows.alpha.data, 32, 1, 0.2, 0.5)).toBeGreaterThan(0.8);
    expect(coverageAt(shadows.alpha.data, 32, 1, 0.9, 0.5)).toBeLessThan(0.1);
    expect(coverageAt(highlights.alpha.data, 32, 1, 0.9, 0.5)).toBeGreaterThan(0.8);
    expect(coverageAt(highlights.alpha.data, 32, 1, 0.1, 0.5)).toBeLessThan(0.1);
  });

  it('paints a brush stroke in source NIS and subtracts with a second stroke', () => {
    const ctx = context({ grid: { width: 32, height: 32 }, subjectAlpha: alpha(4, 4, () => 1) });
    const coords = createSourceCoordinateGrid(ctx);
    const painted = compileMaskLayer(
      layerBase({
        sources: [
          { type: 'subject', mode: 'add' },
          { type: 'brush', mode: 'subtract', strokes: [{ points: [{ x: 0.5, y: 0.5 }], size: 0.2, feather: 0, flow: 1 }] },
        ],
      }),
      ctx,
      coords,
    );
    expect(coverageAt(painted.alpha.data, 32, 32, 0.5, 0.5)).toBeCloseTo(0, 3);
    expect(coverageAt(painted.alpha.data, 32, 32, 0.05, 0.05)).toBeCloseTo(1, 3);

    const brushOnly = compileMaskLayer(
      layerBase({ sources: [{ type: 'brush', mode: 'add', strokes: [{ points: [{ x: 0.5, y: 0.5 }], size: 0.2, feather: 0, flow: 1 }] }] }),
      ctx,
      coords,
    );
    expect(coverageAt(brushOnly.alpha.data, 32, 32, 0.5, 0.5)).toBeCloseTo(1, 2);
    expect(coverageAt(brushOnly.alpha.data, 32, 32, 0.05, 0.05)).toBeCloseTo(0, 3);
  });

  it('follows the frame projection, so a warp keeps the mask on the same content', () => {
    const marker: [number, number, number] = [0.9, 0.2, 0.2];
    const plain = context({
      pixels: pixels(32, 32, (u, v) => (u < 0.5 && v < 0.5 ? marker : [0.1, 0.1, 0.1])),
      grid: { width: 32, height: 32 },
    });
    const mirrored = { ...plain, map: (point: { x: number; y: number }) => ({ x: 1 - point.x, y: point.y }) };
    const source = {
      type: 'color' as const,
      mode: 'add' as const,
      samples: [{ r: marker[0], g: marker[1], b: marker[2] }],
      space: 'hsv' as const,
      tolerance: 0.2,
      softness: 0.3,
    };
    const a = compileMaskLayer(layerBase({ sources: [source] }), plain, createSourceCoordinateGrid(plain));
    const b = compileMaskLayer(layerBase({ sources: [source] }), mirrored, createSourceCoordinateGrid(mirrored));
    expect(coverageAt(a.alpha.data, 32, 32, 0.2, 0.2)).toBeGreaterThan(0.8);
    expect(coverageAt(b.alpha.data, 32, 32, 0.8, 0.2)).toBeGreaterThan(0.8);
    expect(coverageAt(b.alpha.data, 32, 32, 0.2, 0.2)).toBeLessThan(0.2);
  });

  it('keeps layer opacity out of the alpha buffer (the shader applies it)', () => {
    const ctx = context({ subjectAlpha: alpha(4, 4, () => 1) });
    const layer = compileMaskLayer(layerBase({ opacity: 0.25 }), ctx, createSourceCoordinateGrid(ctx));
    expect(layer.opacity).toBe(0.25);
    expect(coverageAt(layer.alpha.data, 16, 16, 0.5, 0.5)).toBeCloseTo(1, 5);
  });

  it('compiles only enabled layers, in order, with a stable revision', () => {
    const ctx = context({ subjectAlpha: alpha(4, 4, () => 1) });
    const state = stateOf([
      layerBase({ id: 'a', adjustment: { exposure: 0.5 } }),
      layerBase({ id: 'b', enabled: false }),
      layerBase({ id: 'c', adjustment: { contrast: -10 } }),
    ]);
    const compiled = compileMaskLayers(state, ctx);
    expect(compiled.enabled).toBe(true);
    expect(compiled.layers.map((layer) => layer.id)).toEqual(['a', 'c']);
    expect(compiled.layers[0].adjustment).toEqual({ exposure: 0.5 });

    const off = compileMaskLayers({ ...state, enabled: false }, ctx);
    expect(off.enabled).toBe(false);
    expect(off.layers).toHaveLength(0);
  });

  it('is deterministic for the same state and context', () => {
    const ctx = context({
      subjectAlpha: alpha(8, 8, (u, v) => u * v),
      pixels: pixels(16, 16, (u, v) => [u, v, 0.5]),
    });
    const state = stateOf([
      layerBase({ sources: [{ type: 'subject', mode: 'add' }, { type: 'color', mode: 'intersect', samples: [{ r: 0.5, g: 0.5, b: 0.5 }], space: 'lab', tolerance: 0.3, softness: 0.5 }] }),
    ]);
    const a = compileMaskLayers(state, ctx);
    const b = compileMaskLayers(state, ctx);
    expect(Array.from(a.layers[0].alpha.data)).toEqual(Array.from(b.layers[0].alpha.data));
  });

  it('leaves a source inert instead of inventing coverage when its input is missing', () => {
    const noMatte = context();
    const subject = compileMaskLayer(layerBase(), noMatte, createSourceCoordinateGrid(noMatte));
    expect(subject.coverage).toBe(0);
    const noPixels = context();
    const color = compileMaskLayer(
      layerBase({ sources: [{ type: 'color', mode: 'add', samples: [{ r: 1, g: 1, b: 1 }], space: 'hsv', tolerance: 0.2, softness: 0.5 }] }),
      noPixels,
      createSourceCoordinateGrid(noPixels),
    );
    expect(color.coverage).toBe(0);
  });
});
