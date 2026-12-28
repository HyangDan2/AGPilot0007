import { describe, expect, it } from 'vitest';
import {
  maskLayerSourceLabel,
  normalizeMaskLayerState,
  validateMaskLayerState,
  type MaskLayer,
  type MaskLayerState,
  type MaskLinearGradientSource,
  type MaskRadialGradientSource,
} from '../src/engine/contracts/maskLayers';
import {
  compileMaskLayer,
  createSourceCoordinateGrid,
  type MaskSourceContext,
} from '../src/engine/local/maskLayerRaster';

const layerBase = (overrides: Partial<MaskLayer> = {}): MaskLayer => ({
  id: 'layer-grad',
  name: 'Gradient Mask',
  sourceImageId: 'photo-grad',
  sources: [
    {
      type: 'linear-gradient',
      mode: 'add',
      start: { x: 0, y: 0.5 },
      end: { x: 1, y: 0.5 },
    },
  ],
  enabled: true,
  inverted: false,
  feather: 0,
  opacity: 1,
  adjustment: {},
  revision: 1,
  adjustmentRevision: 1,
  ...overrides,
});

const stateOf = (layers: MaskLayer[]): MaskLayerState => ({
  version: 1,
  enabled: true,
  layers,
});

function context(overrides: Partial<MaskSourceContext> = {}): MaskSourceContext {
  return {
    grid: { width: 64, height: 64 },
    map: (point) => point,
    sourceAspect: 1,
    subjectAlpha: null,
    pixels: null,
    ...overrides,
  };
}

const sampleAt = (
  data: Float32Array,
  width: number,
  height: number,
  u: number,
  v: number,
): number => {
  const x = Math.min(width - 1, Math.max(0, Math.floor(u * width)));
  const y = Math.min(height - 1, Math.max(0, Math.floor(v * height)));
  return data[y * width + x];
};

describe('Linear gradient mask source', () => {
  it('rasterizes horizontal, vertical, and diagonal orientations with smoothstep falloff', () => {
    const ctx = context({ grid: { width: 64, height: 64 } });
    const coords = createSourceCoordinateGrid(ctx);

    // Horizontal: left (start=0.2) -> right (end=0.8)
    const horizontal = compileMaskLayer(
      layerBase({
        sources: [
          {
            type: 'linear-gradient',
            mode: 'add',
            start: { x: 0.2, y: 0.5 },
            end: { x: 0.8, y: 0.5 },
          },
        ],
      }),
      ctx,
      coords,
    );
    expect(sampleAt(horizontal.alpha.data, 64, 64, 0.05, 0.5)).toBeCloseTo(1, 5);
    expect(sampleAt(horizontal.alpha.data, 64, 64, 0.35, 0.5)).toBeGreaterThan(0.75);
    expect(sampleAt(horizontal.alpha.data, 64, 64, 0.5, 0.5)).toBeCloseTo(0.5, 1);
    expect(sampleAt(horizontal.alpha.data, 64, 64, 0.65, 0.5)).toBeLessThan(0.25);
    expect(sampleAt(horizontal.alpha.data, 64, 64, 0.95, 0.5)).toBeCloseTo(0, 5);
    // Constant along perpendicular axis
    expect(sampleAt(horizontal.alpha.data, 64, 64, 0.5, 0.1)).toBeCloseTo(
      sampleAt(horizontal.alpha.data, 64, 64, 0.5, 0.9),
      5,
    );

    // Vertical: top (start=0.1) -> bottom (end=0.9)
    const vertical = compileMaskLayer(
      layerBase({
        sources: [
          {
            type: 'linear-gradient',
            mode: 'add',
            start: { x: 0.5, y: 0.1 },
            end: { x: 0.5, y: 0.9 },
          },
        ],
      }),
      ctx,
      coords,
    );
    expect(sampleAt(vertical.alpha.data, 64, 64, 0.5, 0.02)).toBeCloseTo(1, 5);
    expect(sampleAt(vertical.alpha.data, 64, 64, 0.5, 0.5)).toBeCloseTo(0.5, 1);
    expect(sampleAt(vertical.alpha.data, 64, 64, 0.5, 0.98)).toBeCloseTo(0, 5);

    // Diagonal: top-left (0,0) -> bottom-right (1,1)
    const diagonal = compileMaskLayer(
      layerBase({
        sources: [
          {
            type: 'linear-gradient',
            mode: 'add',
            start: { x: 0, y: 0 },
            end: { x: 1, y: 1 },
          },
        ],
      }),
      ctx,
      coords,
    );
    expect(sampleAt(diagonal.alpha.data, 64, 64, 0.02, 0.02)).toBeGreaterThan(0.95);
    expect(sampleAt(diagonal.alpha.data, 64, 64, 0.5, 0.5)).toBeCloseTo(0.5, 1);
    expect(sampleAt(diagonal.alpha.data, 64, 64, 0.98, 0.98)).toBeLessThan(0.05);
    // Anti-diagonal corners project to t = 0.5
    expect(sampleAt(diagonal.alpha.data, 64, 64, 0.98, 0.02)).toBeCloseTo(0.5, 1);
    expect(sampleAt(diagonal.alpha.data, 64, 64, 0.02, 0.98)).toBeCloseTo(0.5, 1);
  });

  it('handles degenerate start == end gracefully without NaN', () => {
    const ctx = context({ grid: { width: 16, height: 16 } });
    const compiled = compileMaskLayer(
      layerBase({
        sources: [
          {
            type: 'linear-gradient',
            mode: 'add',
            start: { x: 0.5, y: 0.5 },
            end: { x: 0.5, y: 0.5 },
          },
        ],
      }),
      ctx,
      createSourceCoordinateGrid(ctx),
    );
    for (const value of compiled.alpha.data) {
      expect(Number.isFinite(value)).toBe(true);
      expect(value).toBe(0);
    }
    expect(compiled.coverage).toBe(0);
  });

  it('stays locked to photo content under frame projection (ctx.map)', () => {
    const plain = context({ grid: { width: 32, height: 32 } });
    const mirrored = context({
      grid: { width: 32, height: 32 },
      map: (p) => ({ x: 1 - p.x, y: p.y }),
    });
    const source: MaskLinearGradientSource = {
      type: 'linear-gradient',
      mode: 'add',
      start: { x: 0.1, y: 0.5 },
      end: { x: 0.9, y: 0.5 },
    };
    const a = compileMaskLayer(layerBase({ sources: [source] }), plain, createSourceCoordinateGrid(plain));
    const b = compileMaskLayer(layerBase({ sources: [source] }), mirrored, createSourceCoordinateGrid(mirrored));
    expect(sampleAt(a.alpha.data, 32, 32, 0.05, 0.5)).toBeCloseTo(1, 5);
    expect(sampleAt(b.alpha.data, 32, 32, 0.95, 0.5)).toBeCloseTo(1, 5);
    expect(sampleAt(b.alpha.data, 32, 32, 0.05, 0.5)).toBeCloseTo(0, 5);
  });
});

describe('Radial gradient mask source', () => {
  it('evaluates center=1, outside=0, and distinguishes feather=0 vs feather=1', () => {
    const ctx = context({ grid: { width: 64, height: 64 } });
    const coords = createSourceCoordinateGrid(ctx);

    const hard = compileMaskLayer(
      layerBase({
        sources: [
          {
            type: 'radial-gradient',
            mode: 'add',
            center: { x: 0.5, y: 0.5 },
            radiusX: 0.3,
            radiusY: 0.3,
            rotation: 0,
            feather: 0,
          },
        ],
      }),
      ctx,
      coords,
    );
    expect(sampleAt(hard.alpha.data, 64, 64, 0.5, 0.5)).toBeCloseTo(1, 5);
    expect(sampleAt(hard.alpha.data, 64, 64, 0.72, 0.5)).toBeCloseTo(1, 5);
    expect(sampleAt(hard.alpha.data, 64, 64, 0.85, 0.5)).toBeCloseTo(0, 5);

    const soft = compileMaskLayer(
      layerBase({
        sources: [
          {
            type: 'radial-gradient',
            mode: 'add',
            center: { x: 0.5, y: 0.5 },
            radiusX: 0.3,
            radiusY: 0.3,
            rotation: 0,
            feather: 1,
          },
        ],
      }),
      ctx,
      coords,
    );
    expect(sampleAt(soft.alpha.data, 64, 64, 0.5, 0.5)).toBeGreaterThan(0.95);
    const midSoft = sampleAt(soft.alpha.data, 64, 64, 0.65, 0.5);
    expect(midSoft).toBeGreaterThan(0.35);
    expect(midSoft).toBeLessThan(0.65);
    expect(sampleAt(soft.alpha.data, 64, 64, 0.85, 0.5)).toBeCloseTo(0, 5);
  });

  it('rotates elliptical radial gradients by 90 degrees', () => {
    const ctx = context({ grid: { width: 64, height: 64 } });
    const coords = createSourceCoordinateGrid(ctx);

    const unrotated = compileMaskLayer(
      layerBase({
        sources: [
          {
            type: 'radial-gradient',
            mode: 'add',
            center: { x: 0.5, y: 0.5 },
            radiusX: 0.35,
            radiusY: 0.1,
            rotation: 0,
            feather: 0,
          },
        ],
      }),
      ctx,
      coords,
    );
    expect(sampleAt(unrotated.alpha.data, 64, 64, 0.75, 0.5)).toBeCloseTo(1, 5);
    expect(sampleAt(unrotated.alpha.data, 64, 64, 0.5, 0.75)).toBeCloseTo(0, 5);

    const rotated90 = compileMaskLayer(
      layerBase({
        sources: [
          {
            type: 'radial-gradient',
            mode: 'add',
            center: { x: 0.5, y: 0.5 },
            radiusX: 0.35,
            radiusY: 0.1,
            rotation: 90,
            feather: 0,
          },
        ],
      }),
      ctx,
      coords,
    );
    expect(sampleAt(rotated90.alpha.data, 64, 64, 0.5, 0.75)).toBeCloseTo(1, 5);
    expect(sampleAt(rotated90.alpha.data, 64, 64, 0.75, 0.5)).toBeCloseTo(0, 5);
  });

  it('flips inside vs outside coverage when invertInside is true', () => {
    const ctx = context({ grid: { width: 64, height: 64 } });
    const coords = createSourceCoordinateGrid(ctx);

    const inverted = compileMaskLayer(
      layerBase({
        sources: [
          {
            type: 'radial-gradient',
            mode: 'add',
            center: { x: 0.5, y: 0.5 },
            radiusX: 0.25,
            radiusY: 0.25,
            rotation: 0,
            feather: 0,
            invertInside: true,
          },
        ],
      }),
      ctx,
      coords,
    );
    expect(sampleAt(inverted.alpha.data, 64, 64, 0.5, 0.5)).toBeCloseTo(0, 5);
    expect(sampleAt(inverted.alpha.data, 64, 64, 0.9, 0.5)).toBeCloseTo(1, 5);
  });
});

describe('Gradient source folding (Add / Subtract / Intersect)', () => {
  const linearLeft: MaskLinearGradientSource = {
    type: 'linear-gradient',
    mode: 'add',
    start: { x: 0.3, y: 0.5 },
    end: { x: 0.31, y: 0.5 },
  };
  const radialCenter: Omit<MaskRadialGradientSource, 'mode'> = {
    type: 'radial-gradient',
    center: { x: 0.5, y: 0.5 },
    radiusX: 0.35,
    radiusY: 0.35,
    rotation: 0,
    feather: 0,
  };

  it('combines linear and radial gradients with add, subtract, and intersect', () => {
    const ctx = context({ grid: { width: 64, height: 64 } });
    const coords = createSourceCoordinateGrid(ctx);

    const added = compileMaskLayer(
      layerBase({ sources: [linearLeft, { ...radialCenter, mode: 'add' }] }),
      ctx,
      coords,
    );
    expect(sampleAt(added.alpha.data, 64, 64, 0.1, 0.5)).toBeCloseTo(1, 5);
    expect(sampleAt(added.alpha.data, 64, 64, 0.5, 0.5)).toBeCloseTo(1, 5);
    expect(sampleAt(added.alpha.data, 64, 64, 0.95, 0.5)).toBeCloseTo(0, 5);

    const subtracted = compileMaskLayer(
      layerBase({ sources: [linearLeft, { ...radialCenter, mode: 'subtract' }] }),
      ctx,
      coords,
    );
    // (0.1, 0.5) is inside linearLeft (1) and outside radialCenter (0) -> 1
    expect(sampleAt(subtracted.alpha.data, 64, 64, 0.1, 0.5)).toBeCloseTo(1, 5);
    // (0.25, 0.5) is inside both linearLeft (1) and radialCenter (1) -> 0
    expect(sampleAt(subtracted.alpha.data, 64, 64, 0.25, 0.5)).toBeCloseTo(0, 5);
    // (0.5, 0.5) is outside linearLeft (0) -> 0
    expect(sampleAt(subtracted.alpha.data, 64, 64, 0.5, 0.5)).toBeCloseTo(0, 5);

    const intersected = compileMaskLayer(
      layerBase({ sources: [linearLeft, { ...radialCenter, mode: 'intersect' }] }),
      ctx,
      coords,
    );
    // Only overlap region (0.25, 0.5) survives
    expect(sampleAt(intersected.alpha.data, 64, 64, 0.25, 0.5)).toBeCloseTo(1, 5);
    expect(sampleAt(intersected.alpha.data, 64, 64, 0.1, 0.5)).toBeCloseTo(0, 5);
    expect(sampleAt(intersected.alpha.data, 64, 64, 0.5, 0.5)).toBeCloseTo(0, 5);
  });
});

describe('Gradient mask contract validation and normalization', () => {
  it('labels linear and radial gradient sources', () => {
    expect(
      maskLayerSourceLabel({
        type: 'linear-gradient',
        mode: 'add',
        start: { x: 0, y: 0 },
        end: { x: 1, y: 1 },
      }),
    ).toBe('Linear gradient');
    expect(
      maskLayerSourceLabel({
        type: 'radial-gradient',
        mode: 'add',
        center: { x: 0.5, y: 0.5 },
        radiusX: 0.3,
        radiusY: 0.3,
        rotation: 0,
        feather: 0.5,
      }),
    ).toBe('Radial gradient');
  });

  it('normalizes out-of-range gradient values cleanly', () => {
    const state = normalizeMaskLayerState({
      enabled: true,
      layers: [
        {
          id: 'g1',
          name: 'Gradients',
          sources: [
            { type: 'linear-gradient', mode: 'add', start: { x: -1, y: 2 }, end: { x: 0.5, y: 0.5 }, feather: 3 },
            {
              type: 'radial-gradient',
              mode: 'subtract',
              center: { x: 0.5, y: 0.5 },
              radiusX: -2,
              radiusY: 5,
              rotation: 360,
              feather: -0.5,
              invertInside: true,
            },
          ],
        },
      ],
    });
    expect(state.layers).toHaveLength(1);
    expect(state.layers[0].sources[0]).toEqual({
      type: 'linear-gradient',
      mode: 'add',
      start: { x: 0, y: 1 },
      end: { x: 0.5, y: 0.5 },
      feather: 1,
    });
    expect(state.layers[0].sources[1]).toEqual({
      type: 'radial-gradient',
      mode: 'subtract',
      center: { x: 0.5, y: 0.5 },
      radiusX: 0.002,
      radiusY: 1.5,
      rotation: 180,
      feather: 0,
      invertInside: true,
    });
  });

  it('accepts valid gradients and rejects NaN, negative radius, and out-of-range feather', () => {
    const validLinear = stateOf([
      layerBase({
        sources: [
          {
            type: 'linear-gradient',
            mode: 'add',
            start: { x: 0.1, y: 0.2 },
            end: { x: 0.9, y: 0.8 },
            feather: 0.5,
          },
        ],
      }),
    ]);
    const validRadial = stateOf([
      layerBase({
        sources: [
          {
            type: 'radial-gradient',
            mode: 'intersect',
            center: { x: 0.5, y: 0.5 },
            radiusX: 0.4,
            radiusY: 0.2,
            rotation: -45,
            feather: 0.7,
            invertInside: false,
          },
        ],
      }),
    ]);
    expect(() => validateMaskLayerState(validLinear)).not.toThrow();
    expect(() => validateMaskLayerState(validRadial)).not.toThrow();

    // NaN in linear start
    expect(() =>
      validateMaskLayerState(
        stateOf([
          layerBase({
            sources: [
              {
                type: 'linear-gradient',
                mode: 'add',
                start: { x: Number.NaN, y: 0.5 },
                end: { x: 1, y: 0.5 },
              },
            ],
          }),
        ]),
      ),
    ).toThrow();

    // Out-of-range linear feather
    expect(() =>
      validateMaskLayerState(
        stateOf([
          layerBase({
            sources: [
              {
                type: 'linear-gradient',
                mode: 'add',
                start: { x: 0, y: 0.5 },
                end: { x: 1, y: 0.5 },
                feather: 1.5,
              },
            ],
          }),
        ]),
      ),
    ).toThrow();

    // Negative / zero / excessive radial radius
    for (const badRadius of [-0.1, 0, 1.6, Number.NaN]) {
      expect(() =>
        validateMaskLayerState(
          stateOf([
            layerBase({
              sources: [
                {
                  type: 'radial-gradient',
                  mode: 'add',
                  center: { x: 0.5, y: 0.5 },
                  radiusX: badRadius,
                  radiusY: 0.3,
                  rotation: 0,
                  feather: 0.5,
                },
              ],
            }),
          ]),
        ),
      ).toThrow();
    }

    // Out-of-range radial feather
    for (const badFeather of [-0.01, 1.01, Number.NaN]) {
      expect(() =>
        validateMaskLayerState(
          stateOf([
            layerBase({
              sources: [
                {
                  type: 'radial-gradient',
                  mode: 'add',
                  center: { x: 0.5, y: 0.5 },
                  radiusX: 0.3,
                  radiusY: 0.3,
                  rotation: 0,
                  feather: badFeather,
                },
              ],
            }),
          ]),
        ),
      ).toThrow();
    }

    // Out-of-range radial rotation
    expect(() =>
      validateMaskLayerState(
        stateOf([
          layerBase({
            sources: [
              {
                type: 'radial-gradient',
                mode: 'add',
                center: { x: 0.5, y: 0.5 },
                radiusX: 0.3,
                radiusY: 0.3,
                rotation: 200,
                feather: 0.5,
              },
            ],
          }),
        ]),
      ),
    ).toThrow();
  });
});
