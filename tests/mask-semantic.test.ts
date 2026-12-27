import { describe, expect, it, beforeEach } from 'vitest';
import {
  MASK_SEMANTIC_CLASSES,
  emptyMaskLayerState,
  normalizeMaskLayerState,
  validateMaskLayerState,
  type MaskLayer,
  type MaskLayerState,
  type MaskSemanticSource,
} from '../src/engine/contracts/maskLayers';
import {
  SEMANTIC_CLASS_GROUPS,
  SEMANTIC_MODEL,
  adeClassesFor,
  classGroupTable,
  semanticModelUrl,
} from '../src/engine/local/semanticModel';
import {
  prepareSemanticInput,
  semanticClassMapsFromLogits,
  skinChromaLikelihood,
  type SemanticClassMaps,
} from '../src/engine/local/semanticInference';
import {
  applySemanticSolveResult,
  currentSemanticEpoch,
  failPendingSemanticCoverage,
  invalidateAllSemanticCoverage,
  primeSemanticCoverageForTests,
  requestSemanticCoverage,
  resetSemanticCoverageForTests,
  semanticCoverageState,
  semanticMapsForSource,
  semanticSolveRevision,
  setSemanticSolveScheduler,
} from '../src/engine/local/semanticSolveAsync';
import { compileMaskLayer, createSourceCoordinateGrid, maskGridFor } from '../src/engine/local/maskLayerRaster';
import { maskLayerSourceSummary } from '../src/stores/maskLayerStore';

const PHOTO = 'uat-photo-1';

function semanticSource(patch: Partial<MaskSemanticSource> = {}): MaskSemanticSource {
  return {
    type: 'semantic',
    mode: 'add',
    classes: ['sky'],
    confidence: 0.5,
    softness: 0.5,
    perClass: [],
    ...patch,
  };
}

function layerWith(source: MaskSemanticSource, patch: Partial<MaskLayer> = {}): MaskLayer {
  return {
    id: 'layer-sem',
    name: 'Semantic 1',
    sourceImageId: PHOTO,
    sources: [source],
    enabled: true,
    inverted: false,
    feather: 0,
    opacity: 1,
    adjustment: { exposure: 0.6 },
    revision: 1,
    adjustmentRevision: 1,
    ...patch,
  };
}

/** Six grid maps with a top sky band and a water band below it. */
function sceneMaps(width: number, height: number): SemanticClassMaps {
  const maps = Object.fromEntries(
    MASK_SEMANTIC_CLASSES.map((id) => [id, new Float32Array(width * height)]),
  ) as SemanticClassMaps;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const index = y * width + x;
      maps.sky[index] = y < height / 2 ? 1 : 0;
      maps.water[index] = y >= height / 2 ? 1 : 0;
      maps.vegetation[index] = 0;
      maps.building[index] = 0;
      maps.skin[index] = 0;
      maps.foreground[index] = 0;
    }
  }
  return maps;
}

/** 16×16 RGBA photo; the rasterizer only needs a readable buffer here. */
function photoPixels(size = 16): { width: number; height: number; data: Uint8ClampedArray } {
  const data = new Uint8ClampedArray(size * size * 4);
  for (let index = 0; index < data.length; index += 4) {
    data[index] = 120;
    data[index + 1] = 120;
    data[index + 2] = 120;
    data[index + 3] = 255;
  }
  return { width: size, height: size, data };
}

function logitsFor(size: number, fill: (classId: number, x: number, y: number) => number): Float32Array {
  const data = new Float32Array(size * size * SEMANTIC_MODEL.classCount);
  for (let classId = 0; classId < SEMANTIC_MODEL.classCount; classId++) {
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        data[classId * size * size + y * size + x] = fill(classId, x, y);
      }
    }
  }
  return data;
}

beforeEach(() => {
  resetSemanticCoverageForTests();
});

describe('semantic source contract', () => {
  it('normalizes a multi-class selection and drops unknown or duplicate ids', () => {
    const state = normalizeMaskLayerState({
      version: 1,
      enabled: true,
      layers: [
        {
          id: 'a',
          name: 'Scene',
          sources: [
            {
              type: 'semantic',
              mode: 'add',
              classes: ['water', 'sky', 'water', 'dragon'],
              confidence: 0.62,
              softness: 0.31,
              perClass: [
                { id: 'water', confidence: 0.7, softness: 0.2 },
                { id: 'nope', confidence: 0.1, softness: 0.1 },
              ],
            },
          ],
        },
      ],
    });
    const source = state.layers[0].sources[0] as MaskSemanticSource;
    expect(source.type).toBe('semantic');
    expect(source.classes).toEqual(['water', 'sky']);
    expect(source.confidence).toBeCloseTo(0.62);
    expect(source.softness).toBeCloseTo(0.31);
    expect(source.perClass).toEqual([{ id: 'water', confidence: 0.7, softness: 0.2 }]);
  });

  it('keeps at least one category when a stored source has none', () => {
    const state = normalizeMaskLayerState({
      version: 1,
      enabled: true,
      layers: [{ id: 'a', name: 'S', sources: [{ type: 'semantic', mode: 'add', classes: [] }] }],
    });
    expect((state.layers[0].sources[0] as MaskSemanticSource).classes).toEqual(['sky']);
  });

  it('accepts the strict recipe path and rejects a class the engine does not own', () => {
    const valid: MaskLayerState = {
      version: 1,
      enabled: true,
      layers: [layerWith(semanticSource({ classes: ['sky', 'water'] }))],
    };
    expect(() => validateMaskLayerState(valid)).not.toThrow();
    const invalid = {
      version: 1,
      enabled: true,
      layers: [layerWith(semanticSource())],
    } as unknown as MaskLayerState;
    (invalid.layers[0].sources[0] as unknown as { classes: string[] }).classes = ['lava'];
    expect(() => validateMaskLayerState(invalid)).toThrow(/semantic class/);
  });

  it('round-trips through normalization without losing the selection', () => {
    const state: MaskLayerState = {
      version: 1,
      enabled: true,
      layers: [layerWith(semanticSource({ classes: ['vegetation', 'water'], confidence: 0.58 }))],
    };
    const again = normalizeMaskLayerState(JSON.parse(JSON.stringify(state)));
    const source = again.layers[0].sources[0] as MaskSemanticSource;
    expect(source.classes).toEqual(['vegetation', 'water']);
    expect(source.confidence).toBeCloseTo(0.58);
    expect(emptyMaskLayerState().layers).toHaveLength(0);
  });

  it('names the categories in the manager summary', () => {
    expect(maskLayerSourceSummary(layerWith(semanticSource({ classes: ['sky', 'water'] })))).toBe(
      'Semantic: Sky, Water',
    );
  });
});

describe('semantic model registry', () => {
  it('pins a commercially usable, same-origin graph', () => {
    expect(SEMANTIC_MODEL.weights.sameOrigin.startsWith('models/')).toBe(true);
    expect(SEMANTIC_MODEL.weights.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(SEMANTIC_MODEL.license.spdx).toBe('Apache-2.0');
    expect(SEMANTIC_MODEL.license.commercialUse).toBe(true);
    expect(semanticModelUrl('https://example.test/AGPilot0007/')).toBe(
      'https://example.test/AGPilot0007/models/pp-mobileseg-base-ade20k.onnx',
    );
  });

  it('maps every category to in-range ADE20K class ids', () => {
    for (const category of MASK_SEMANTIC_CLASSES) {
      const ids = adeClassesFor(category);
      expect(ids.length).toBeGreaterThan(0);
      for (const id of ids) {
        expect(Number.isInteger(id)).toBe(true);
        expect(id).toBeGreaterThanOrEqual(0);
        expect(id).toBeLessThan(SEMANTIC_MODEL.classCount);
      }
    }
    expect(adeClassesFor('sky')).toEqual([2]);
    expect(SEMANTIC_CLASS_GROUPS.water.ade20k).toContain(21);
    const table = classGroupTable();
    expect(table[2]).toBe(MASK_SEMANTIC_CLASSES.indexOf('sky'));
    expect(table[21]).toBe(MASK_SEMANTIC_CLASSES.indexOf('water'));
    expect(table[16]).toBe(255); // mountain is not an editing category
  });
});

describe('semantic preprocessing and scoring', () => {
  it('writes planar, ImageNet-normalized RGB from RGBA pixels', () => {
    const pixels = {
      width: 2,
      height: 1,
      data: Uint8ClampedArray.from([255, 0, 128, 255, 255, 0, 128, 255]),
    };
    const input = prepareSemanticInput(pixels, 1);
    expect(input.length).toBe(3);
    expect(input[0]).toBeCloseTo((1 - SEMANTIC_MODEL.mean[0]) / SEMANTIC_MODEL.std[0], 5);
    expect(input[1]).toBeCloseTo((0 - SEMANTIC_MODEL.mean[1]) / SEMANTIC_MODEL.std[1], 5);
    expect(input[2]).toBeCloseTo((128 / 255 - SEMANTIC_MODEL.mean[2]) / SEMANTIC_MODEL.std[2], 5);
  });

  it('rejects a pixel buffer that does not match its size', () => {
    expect(() => prepareSemanticInput({ width: 2, height: 2, data: new Uint8ClampedArray(4) }, 2)).toThrow(
      /Expected 16 RGBA bytes/,
    );
  });

  it('turns ADE logits into six class scores (winner high, other classes low)', () => {
    const size = 4;
    const logits = logitsFor(size, (classId, _x, y) => {
      const top = y < size / 2;
      if (classId === 2) return top ? 9 : -9; // sky
      if (classId === 21) return top ? -9 : 9; // water
      return -9;
    });
    const maps = semanticClassMapsFromLogits(logits, size, { width: 2, height: 2 });
    for (const id of MASK_SEMANTIC_CLASSES) {
      expect(maps[id].length).toBe(4);
    }
    expect(maps.sky[0]).toBeGreaterThan(0.99);
    expect(maps.sky[2]).toBeLessThan(0.01);
    expect(maps.water[2]).toBeGreaterThan(0.99);
    expect(maps.water[0]).toBeLessThan(0.01);
    expect(maps.vegetation[0]).toBeLessThan(0.01);
  });

  it('derives Skin from the person class and Foreground from person or vehicle', () => {
    const size = 2;
    const person = logitsFor(size, (classId) => (classId === 12 ? 8 : -6));
    const personMaps = semanticClassMapsFromLogits(person, size, { width: 2, height: 2 });
    expect(personMaps.skin[0]).toBeGreaterThan(0.99);
    expect(personMaps.foreground[0]).toBeGreaterThan(0.99);
    expect(personMaps.sky[0]).toBeLessThan(0.01);

    const boat = logitsFor(size, (classId) => (classId === 76 ? 8 : -6));
    const boatMaps = semanticClassMapsFromLogits(boat, size, { width: 2, height: 2 });
    expect(boatMaps.foreground[1]).toBeGreaterThan(0.99);
    expect(boatMaps.skin[1]).toBeLessThan(0.01);
  });

  it('gives an ambiguous boundary a middle score, not a binary flip', () => {
    const size = 2;
    const logits = logitsFor(size, (classId) => (classId === 2 ? 0.2 : classId === 21 ? 0.0 : -6));
    const maps = semanticClassMapsFromLogits(logits, size, { width: 1, height: 1 });
    expect(maps.sky[0]).toBeGreaterThan(0.5);
    expect(maps.sky[0]).toBeLessThan(0.6);
  });

  it('rejects an output tensor whose class count is wrong', () => {
    expect(() => semanticClassMapsFromLogits(new Float32Array(12), 2, { width: 1, height: 1 })).toThrow(
      /Unexpected semantic output length/,
    );
  });

  it('only calls skin-like colours skin', () => {
    expect(skinChromaLikelihood(0.86, 0.66, 0.55)).toBeGreaterThan(0.5);
    expect(skinChromaLikelihood(0.2, 0.5, 0.2)).toBe(0); // foliage
    expect(skinChromaLikelihood(0.5, 0.5, 0.5)).toBeLessThan(0.2); // neutral grey
    expect(skinChromaLikelihood(0.05, 0.05, 0.08)).toBeLessThan(0.1); // deep shadow
  });
});

describe('semantic source on the mask grid', () => {
  const grid = maskGridFor(1, 8);

  const compile = (layer: MaskLayer, map = (point: { x: number; y: number }) => point) => {
    const ctx = {
      grid,
      map,
      sourceAspect: 1,
      subjectAlpha: null,
      pixels: photoPixels(),
      photoKey: PHOTO,
    };
    return compileMaskLayer(layer, ctx, createSourceCoordinateGrid(ctx));
  };

  it('selects the top half for Sky and the bottom half for Water', () => {
    primeSemanticCoverageForTests(PHOTO, grid, sceneMaps(grid.width, grid.height));
    const sky = compile(layerWith(semanticSource({ classes: ['sky'] })));
    const water = compile(layerWith(semanticSource({ classes: ['water'] }), { id: 'layer-water' }));
    const row = (layer: typeof sky, y: number) =>
      layer.alpha.data[y * grid.width + Math.floor(grid.width / 2)];
    expect(row(sky, 1)).toBeGreaterThan(0.99);
    expect(row(sky, grid.height - 2)).toBeLessThan(0.01);
    expect(row(water, grid.height - 2)).toBeGreaterThan(0.99);
    expect(row(water, 1)).toBeLessThan(0.01);
    expect(sky.coverage).toBeCloseTo(0.5, 1);
  });

  it('unions multiple categories (Sky + Water covers the photo)', () => {
    primeSemanticCoverageForTests(PHOTO, grid, sceneMaps(grid.width, grid.height));
    const both = compile(layerWith(semanticSource({ classes: ['sky', 'water'] })));
    expect(both.coverage).toBeGreaterThan(0.98);
  });

  it('subtracts one semantic selection from another with the layer mode', () => {
    primeSemanticCoverageForTests(PHOTO, grid, sceneMaps(grid.width, grid.height));
    const layer = layerWith(semanticSource({ classes: ['sky'] }));
    layer.sources = [
      semanticSource({ classes: ['sky'], mode: 'add' }),
      semanticSource({ classes: ['water'], mode: 'subtract' }),
    ];
    const compiled = compile(layer);
    const row = (y: number) => compiled.alpha.data[y * grid.width + Math.floor(grid.width / 2)];
    expect(row(1)).toBeGreaterThan(0.99);
    expect(row(grid.height - 2)).toBeLessThan(0.01);
  });

  it('drops a category once its own confidence excludes it', () => {
    primeSemanticCoverageForTests(PHOTO, grid, sceneMaps(grid.width, grid.height));
    // Water is a hard 1.0; raising its own threshold to 1 with a tight band still
    // keeps it, so use a soft scene instead: water at 0.45 must fall out at 0.9.
    const soft = sceneMaps(grid.width, grid.height);
    soft.water.fill(0.45);
    primeSemanticCoverageForTests(PHOTO, grid, soft);
    const layer = layerWith(
      semanticSource({
        classes: ['sky', 'water'],
        confidence: 0.5,
        perClass: [{ id: 'water', confidence: 0.9, softness: 0 }],
      }),
    );
    const compiled = compile(layer);
    const bottom = compiled.alpha.data[(grid.height - 2) * grid.width + Math.floor(grid.width / 2)];
    expect(bottom).toBeLessThan(0.02);
  });

  it('follows the projected content, not the screen', () => {
    primeSemanticCoverageForTests(PHOTO, grid, sceneMaps(grid.width, grid.height));
    const flipped = compile(layerWith(semanticSource()), (point) => ({ x: point.x, y: 1 - point.y }));
    const top = flipped.alpha.data[1 * grid.width + Math.floor(grid.width / 2)];
    expect(top).toBeLessThan(0.02);
  });

  it('compiles as pending (empty but flagged) before the answer lands, then re-keys', () => {
    const layer = layerWith(semanticSource());
    const pending = compile(layer);
    expect(pending.semanticPending).toBe(true);
    expect(pending.semanticFailed).toBe(false);
    expect(pending.coverage).toBe(0);
    primeSemanticCoverageForTests(PHOTO, grid, sceneMaps(grid.width, grid.height));
    const ready = compile(layer);
    expect(ready.semanticPending).toBe(false);
    expect(ready.coverage).toBeGreaterThan(0.4);
    // The compiled identity must change with the solve, or a cached canvas would
    // keep serving the empty pending frame.
    expect(ready.alphaKey).not.toBe(pending.alphaKey);
  });

  it('reports a typed failure when the photo cannot be read', () => {
    const ctx = {
      grid,
      map: (point: { x: number; y: number }) => point,
      sourceAspect: 1,
      subjectAlpha: null,
      pixels: null,
      photoKey: PHOTO,
    };
    const compiled = compileMaskLayer(layerWith(semanticSource()), ctx, createSourceCoordinateGrid(ctx));
    expect(compiled.semanticFailed).toBe(true);
    expect(compiled.semanticFailure).toBe('no-pixels');
    expect(compiled.coverage).toBe(0);
  });

  it('reports the model identity the coverage came from', () => {
    primeSemanticCoverageForTests(PHOTO, grid, sceneMaps(grid.width, grid.height));
    const compiled = compile(layerWith(semanticSource()));
    expect(compiled.semanticKey).toBe(`${PHOTO}::${grid.width}x${grid.height}::${SEMANTIC_MODEL.id}`);
  });
});

describe('semantic solve state machine', () => {
  it('runs one solve per photo and drops stale answers by token and epoch', () => {
    const grid = { width: 4, height: 4 };
    const maps = sceneMaps(grid.width, grid.height);
    const seen: { epoch: number; token: number }[] = [];
    setSemanticSolveScheduler((_job, epoch, token) => seen.push({ epoch, token }));
    const first = requestSemanticCoverage({
      key: 'k',
      photoKey: PHOTO,
      grid,
      pixels: photoPixels(),
      modelId: SEMANTIC_MODEL.id,
    });
    expect(first.state).toBe('solving');
    expect(seen).toHaveLength(1);
    // A duplicate request while solving does not start a second inference.
    requestSemanticCoverage({
      key: 'k',
      photoKey: PHOTO,
      grid,
      pixels: photoPixels(),
      modelId: SEMANTIC_MODEL.id,
    });
    expect(seen).toHaveLength(1);
    expect(applySemanticSolveResult({ key: 'k', epoch: 0, token: seen[0].token + 99, ok: true, maps })).toBe(false);
    expect(applySemanticSolveResult({ key: 'k', epoch: 0, token: seen[0].token, ok: true, maps })).toBe(true);
    expect(semanticCoverageState('k')?.state).toBe('ready');
  });

  it('discards an answer that arrives after a photo switch', () => {
    const grid = { width: 4, height: 4 };
    let token = 0;
    setSemanticSolveScheduler((_job, _epoch, next) => {
      token = next;
    });
    requestSemanticCoverage({ key: 'k', photoKey: PHOTO, grid, pixels: photoPixels(), modelId: SEMANTIC_MODEL.id });
    const oldEpoch = currentSemanticEpoch();
    invalidateAllSemanticCoverage();
    expect(
      applySemanticSolveResult({
        key: 'k',
        epoch: oldEpoch,
        token,
        ok: true,
        maps: sceneMaps(4, 4),
      }),
    ).toBe(false);
  });

  it('bumps the revision whenever an answer changes state (compile cache key)', () => {
    const grid = { width: 4, height: 4 };
    let token = 0;
    setSemanticSolveScheduler((_job, _epoch, next) => {
      token = next;
    });
    requestSemanticCoverage({ key: 'k', photoKey: PHOTO, grid, pixels: photoPixels(), modelId: SEMANTIC_MODEL.id });
    const before = semanticSolveRevision();
    applySemanticSolveResult({ key: 'k', epoch: 0, token, ok: true, maps: sceneMaps(4, 4) });
    expect(semanticSolveRevision()).toBeGreaterThan(before);
    expect(semanticMapsForSource({ photoKey: PHOTO, grid, pixels: null }).pending).toBe(false);
  });

  it('turns a worker crash into a typed failure for every pending job', () => {
    setSemanticSolveScheduler(() => undefined);
    requestSemanticCoverage({
      key: 'k2',
      photoKey: 'another-photo',
      grid: { width: 4, height: 4 },
      pixels: photoPixels(),
      modelId: SEMANTIC_MODEL.id,
    });
    failPendingSemanticCoverage('worker stopped');
    const entry = semanticCoverageState('k2');
    expect(entry?.state).toBe('failed');
    expect(entry?.failure).toBe('worker-error');
    expect(entry?.message).toMatch(/worker stopped/);
  });
});
