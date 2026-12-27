/**
 * WO-HF-04.2 — Object Selection (rectangle + GrabCut + ± hints).
 *
 * Everything here is decidable without a browser: the solver is pure TypeScript
 * and the mask rasterizer takes the photo pixels as a parameter. The real-photo
 * UAT (`tools/qa/hf042-uat.mjs`) covers the product path; these tests pin the
 * contract, the geometry and the cut itself so a regression fails first here.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import {
  MAX_OBJECT_HINT_STROKES,
  emptyMaskLayerState,
  maskLayerSourceLabel,
  normalizeMaskLayerState,
  validateMaskLayerState,
  type MaskLayer,
  type MaskLayerSource,
  type MaskObjectSource,
} from '../src/engine/contracts/maskLayers';
import {
  GRABCUT_MAX_NODES,
  isObjectRectUsable,
  objectRectContains,
  objectRectCorners,
  objectRectFromPoints,
  solveObjectSelection,
} from '../src/engine/local/objectSelection';
import { runGrabCut, TRIMAP_PROBABLE } from '../src/engine/local/grabcut';
import { invertProjection } from '../src/engine/geometry/projectionInverse';
import {
  compileMaskLayer,
  createSourceCoordinateGrid,
  maskGridFor,
  type MaskSourceContext,
} from '../src/engine/local/maskLayerRaster';
import {
  maskLayerSourceSummary,
  objectSourceOf,
  useMaskLayerUiStore,
} from '../src/stores/maskLayerStore';
import { useEditorStore } from '../src/stores/editorStore';

// ---------------------------------------------------------------------------
// Synthetic scenes
// ---------------------------------------------------------------------------

const lcg = (seed: number) => () => {
  seed = (seed * 1664525 + 1013904223) % 4294967296;
  return seed / 4294967296;
};

interface Scene {
  width: number;
  height: number;
  data: Uint8ClampedArray;
  /** Ground truth: 1 inside the object, 0 outside. */
  truth: Uint8Array;
}

/**
 * A textured background (two-tone bands + noise) with a distinctly coloured,
 * slightly textured disc in the middle. Colour is what GrabCut sees, so the
 * separation has to be real, not a rectangle heuristic.
 */
function makeScene(width = 240, height = 160): Scene {
  const data = new Uint8ClampedArray(width * height * 4);
  const truth = new Uint8Array(width * height);
  const random = lcg(20261206);
  const cx = width * 0.5;
  const cy = height * 0.52;
  const radius = Math.min(width, height) * 0.28;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const index = y * width + x;
      const offset = index * 4;
      const inObject = (x - cx) ** 2 + (y - cy) ** 2 <= radius * radius;
      const noise = (random() - 0.5) * 18;
      if (inObject) {
        truth[index] = 1;
        data[offset] = 196 + noise;
        data[offset + 1] = 78 + noise * 0.6;
        data[offset + 2] = 62 + noise * 0.4;
      } else {
        const band = Math.floor(y / 12) % 2 === 0 ? 0 : 26;
        data[offset] = 54 + band + noise;
        data[offset + 1] = 96 + band + noise;
        data[offset + 2] = 132 + band * 0.5 + noise;
      }
      data[offset + 3] = 255;
    }
  }
  return { width, height, data, truth };
}

function contextFor(scene: Scene): MaskSourceContext {
  return {
    grid: maskGridFor(scene.width / scene.height),
    map: (point) => point,
    sourceAspect: scene.width / scene.height,
    subjectAlpha: null,
    pixels: { width: scene.width, height: scene.height, data: scene.data },
  };
}

function objectSource(patch: Partial<MaskObjectSource> = {}): MaskObjectSource {
  return {
    type: 'object',
    mode: 'add',
    algorithm: 'grabcut',
    rect: { x: 0.18, y: 0.14, width: 0.64, height: 0.72 },
    components: 5,
    iterations: 3,
    edgeSensitivity: 0.55,
    foregroundStrokes: [],
    backgroundStrokes: [],
    ...patch,
  };
}

function coordsFor(ctx: MaskSourceContext): Float32Array {
  const source = createSourceCoordinateGrid({
    grid: ctx.grid,
    map: ctx.map,
    sourceAspect: ctx.sourceAspect,
    subjectAlpha: null,
    pixels: ctx.pixels,
  });
  return source.coords;
}

function layerFor(source: MaskLayerSource): MaskLayer {
  return {
    id: 'layer-object',
    name: 'Object 1',
    sourceImageId: 'photo',
    sources: [source],
    enabled: true,
    inverted: false,
    feather: 0,
    opacity: 1,
    adjustment: {},
    revision: 1,
    adjustmentRevision: 1,
  };
}

/** IoU between the compiled coverage (>0.5) and an upsampled ground truth. */
function quality(
  coverage: Float32Array,
  grid: { width: number; height: number },
  scene: Scene,
  map: (point: { x: number; y: number }) => { x: number; y: number } = (point) => point,
): { iou: number; insideMean: number; outsideMean: number; coverage: number } {
  let intersection = 0;
  let union = 0;
  let insideSum = 0;
  let insideCount = 0;
  let outsideSum = 0;
  let outsideCount = 0;
  let covered = 0;
  for (let gy = 0; gy < grid.height; gy++) {
    for (let gx = 0; gx < grid.width; gx++) {
      const value = coverage[gy * grid.width + gx];
      covered += value;
      const source = map({ x: (gx + 0.5) / grid.width, y: (gy + 0.5) / grid.height });
      const sx = Math.min(scene.width - 1, Math.max(0, Math.floor(source.x * scene.width)));
      const sy = Math.min(scene.height - 1, Math.max(0, Math.floor(source.y * scene.height)));
      const truth = scene.truth[sy * scene.width + sx] === 1;
      const predicted = value >= 0.5;
      if (truth && predicted) intersection += 1;
      if (truth || predicted) union += 1;
      if (truth) {
        insideSum += value;
        insideCount += 1;
      } else {
        outsideSum += value;
        outsideCount += 1;
      }
    }
  }
  return {
    iou: union > 0 ? intersection / union : 0,
    insideMean: insideCount ? insideSum / insideCount : 0,
    outsideMean: outsideCount ? outsideSum / outsideCount : 0,
    coverage: covered / coverage.length,
  };
}

// ---------------------------------------------------------------------------
// Contract
// ---------------------------------------------------------------------------

describe('object source contract', () => {
  it('keeps an object source through normalize and validate', () => {
    const state = emptyMaskLayerState();
    const source = objectSource({
      foregroundStrokes: [{ points: [{ x: 0.4, y: 0.5 }], size: 0.05, feather: 0.5, flow: 1 }],
      backgroundStrokes: [{ points: [{ x: 0.1, y: 0.1 }], size: 0.04, feather: 0.5, flow: 1 }],
    });
    const normalized = normalizeMaskLayerState({
      version: 1,
      enabled: true,
      layers: [
        {
          ...layerFor(source),
          sources: [source],
        },
      ],
    });
    expect(normalized.layers).toHaveLength(1);
    const restored = normalized.layers[0].sources[0] as MaskObjectSource;
    expect(restored.type).toBe('object');
    expect(restored.algorithm).toBe('grabcut');
    expect(restored.rect.width).toBeCloseTo(0.64, 6);
    expect(restored.components).toBe(5);
    expect(restored.iterations).toBe(3);
    expect(restored.foregroundStrokes).toHaveLength(1);
    expect(restored.backgroundStrokes).toHaveLength(1);
    expect(state.layers).toHaveLength(0);
    expect(() => validateMaskLayerState(normalized)).not.toThrow();
  });

  it('clamps a rect that leaves the frame and defaults a missing one', () => {
    const normalized = normalizeMaskLayerState({
      version: 1,
      enabled: true,
      layers: [
        {
          id: 'l1',
          name: 'Object',
          sources: [{ type: 'object', mode: 'add', rect: { x: 0.8, y: 0.7, width: 0.5, height: 0.9 } }],
        },
      ],
    });
    const source = normalized.layers[0].sources[0] as MaskObjectSource;
    expect(source.rect.x + source.rect.width).toBeLessThanOrEqual(1.000001);
    expect(source.rect.y + source.rect.height).toBeLessThanOrEqual(1.000001);
    expect(source.edgeSensitivity).toBeGreaterThan(0);

    const empty = normalizeMaskLayerState({
      version: 1,
      enabled: true,
      layers: [{ id: 'l2', name: 'Object', sources: [{ type: 'object', mode: 'add' }] }],
    });
    const noRect = empty.layers[0].sources[0] as MaskObjectSource;
    expect(noRect.rect).toEqual({ x: 0, y: 0, width: 0, height: 0 });
    expect(isObjectRectUsable(noRect.rect)).toBe(false);
  });

  it('rejects an object source the import path cannot trust', () => {
    const base = {
      id: 'l1',
      name: 'Object',
      sources: [{ type: 'object', mode: 'add', rect: { x: 0.1, y: 0.1, width: 0.2, height: 0.2 } }],
      feather: 0,
      opacity: 1,
      adjustment: {},
    };
    expect(() =>
      validateMaskLayerState({
        version: 1,
        layers: [{ ...base, sources: [{ ...base.sources[0], rect: { x: 0.1, y: 0.1, width: 0.2, height: 2 } }] }],
      }),
    ).toThrow();
    expect(() =>
      validateMaskLayerState({
        version: 1,
        layers: [{ ...base, sources: [{ ...base.sources[0], algorithm: 'magic' }] }],
      }),
    ).toThrow();
    expect(() =>
      validateMaskLayerState({
        version: 1,
        layers: [{ ...base, sources: [{ ...base.sources[0], iterations: 99 }] }],
      }),
    ).toThrow();
    expect(() =>
      validateMaskLayerState({
        version: 1,
        layers: [
          {
            ...base,
            sources: [
              {
                ...base.sources[0],
                foregroundStrokes: new Array(MAX_OBJECT_HINT_STROKES + 1).fill({
                  points: [{ x: 0.5, y: 0.5 }],
                  size: 0.05,
                  feather: 0.5,
                  flow: 1,
                }),
              },
            ],
          },
        ],
      }),
    ).toThrow();
  });

  it('labels and summarises the new source like the others', () => {
    const source = objectSource();
    expect(maskLayerSourceLabel(source)).toBe('Object');
    expect(maskLayerSourceSummary(layerFor(source))).toBe('Object');
  });
});

// ---------------------------------------------------------------------------
// Geometry
// ---------------------------------------------------------------------------

describe('object rectangle geometry', () => {
  it('builds the same rect from any drag direction', () => {
    const forward = objectRectFromPoints({ x: 0.2, y: 0.3 }, { x: 0.7, y: 0.8 });
    const backward = objectRectFromPoints({ x: 0.7, y: 0.8 }, { x: 0.2, y: 0.3 });
    expect(forward).toEqual(backward);
    expect(forward.x).toBeCloseTo(0.2, 6);
    expect(forward.width).toBeCloseTo(0.5, 6);
    expect(objectRectContains(forward, { x: 0.5, y: 0.5 })).toBe(true);
    expect(objectRectContains(forward, { x: 0.9, y: 0.5 })).toBe(false);
    expect(objectRectCorners(forward)).toHaveLength(4);
  });

  it('clamps a drag that leaves the frame', () => {
    const rect = objectRectFromPoints({ x: 0.6, y: 0.6 }, { x: 1.4, y: -0.2 });
    expect(rect.x).toBeCloseTo(0.6, 6);
    expect(rect.y).toBeCloseTo(0, 6);
    expect(rect.x + rect.width).toBeLessThanOrEqual(1.000001);
  });
});

// ---------------------------------------------------------------------------
// The cut
// ---------------------------------------------------------------------------

describe('GrabCut solver', () => {
  it('separates a coloured object from a textured background', () => {
    const scene = makeScene();
    const width = scene.width;
    const height = scene.height;
    const rgb = new Float32Array(width * height * 3);
    const trimap = new Uint8Array(width * height).fill(TRIMAP_PROBABLE);
    const rect = { x: 0.18, y: 0.14, width: 0.64, height: 0.72 };
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const index = y * width + x;
        rgb[index * 3] = scene.data[index * 4] / 255;
        rgb[index * 3 + 1] = scene.data[index * 4 + 1] / 255;
        rgb[index * 3 + 2] = scene.data[index * 4 + 2] / 255;
        const inside =
          x / width >= rect.x &&
          x / width <= rect.x + rect.width &&
          y / height >= rect.y &&
          y / height <= rect.y + rect.height;
        trimap[index] = inside ? TRIMAP_PROBABLE : 0;
      }
    }
    const result = runGrabCut({ width, height, rgb, trimap, components: 5, iterations: 3, edgeSensitivity: 0.55 });
    expect(result.graph.nodes).toBeGreaterThan(0);
    let truePositive = 0;
    let falsePositive = 0;
    let total = 0;
    for (let index = 0; index < width * height; index++) {
      if (trimap[index] === TRIMAP_PROBABLE) {
        total += 1;
        if (scene.truth[index] === 1 && result.labels[index] === 1) truePositive += 1;
        if (scene.truth[index] === 0 && result.labels[index] === 1) falsePositive += 1;
      }
    }
    // The cut must actually find the object, not return the box or nothing.
    expect(truePositive / total).toBeGreaterThan(0.2);
    expect(falsePositive / total).toBeLessThan(0.12);
    expect(result.iterations).toBe(3);
  });

  it('is deterministic for the same input', () => {
    const scene = makeScene(120, 80);
    const cells = scene.width * scene.height;
    const rgb = new Float32Array(cells * 3);
    for (let index = 0; index < cells; index++) {
      rgb[index * 3] = scene.data[index * 4] / 255;
      rgb[index * 3 + 1] = scene.data[index * 4 + 1] / 255;
      rgb[index * 3 + 2] = scene.data[index * 4 + 2] / 255;
    }
    const trimap = new Uint8Array(cells);
    for (let y = 0; y < scene.height; y++) {
      for (let x = 0; x < scene.width; x++) {
        const inside = x > scene.width * 0.2 && x < scene.width * 0.8 && y > scene.height * 0.2 && y < scene.height * 0.8;
        trimap[y * scene.width + x] = inside ? TRIMAP_PROBABLE : 0;
      }
    }
    const first = runGrabCut({ width: scene.width, height: scene.height, rgb, trimap });
    const second = runGrabCut({ width: scene.width, height: scene.height, rgb, trimap });
    expect(Array.from(first.labels)).toEqual(Array.from(second.labels));
  });
});

// ---------------------------------------------------------------------------
// The source on the mask grid
// ---------------------------------------------------------------------------

describe('object source on the mask grid', () => {
  it('covers the object and leaves the background out', () => {
    const scene = makeScene();
    const ctx = contextFor(scene);
    const result = solveObjectSelection(objectSource(), ctx, coordsFor(ctx));
    const score = quality(result.coverage, ctx.grid, scene);
    expect(result.stats.fallback).toBe('none');
    expect(result.stats.nodes).toBeGreaterThan(1000);
    expect(result.stats.nodes).toBeLessThanOrEqual(GRABCUT_MAX_NODES + 1);
    expect(score.iou).toBeGreaterThan(0.9);
    expect(score.insideMean).toBeGreaterThan(0.9);
    expect(score.outsideMean).toBeLessThan(0.05);
  });

  it('feeds the compiled layer alpha (the whole rasterizer path)', () => {
    const scene = makeScene();
    const ctx = contextFor(scene);
    const layer = layerFor(objectSource());
    const coords = createSourceCoordinateGrid({
      grid: ctx.grid,
      map: ctx.map,
      sourceAspect: ctx.sourceAspect,
      subjectAlpha: null,
      pixels: ctx.pixels,
    });
    const compiled = compileMaskLayer(layer, ctx, coords);
    const score = quality(compiled.alpha.data, ctx.grid, scene);
    expect(compiled.matteMissing).toBe(false);
    expect(score.iou).toBeGreaterThan(0.9);
    expect(compiled.coverage).toBeGreaterThan(0.1);
    expect(compiled.coverage).toBeLessThan(0.4);
  });

  it('subtracts with a − hint and adds back with a + hint', () => {
    const scene = makeScene();
    const ctx = contextFor(scene);
    const base = solveObjectSelection(objectSource(), ctx, coordsFor(ctx));
    // A − hint on the object's centre: the cut must give that area up.
    const minus = solveObjectSelection(
      objectSource({
        backgroundStrokes: [
          { points: [{ x: 0.5, y: 0.52 }], size: 0.1, feather: 0.5, flow: 1 },
        ],
      }),
      ctx,
      coordsFor(ctx),
    );
    const centre = { x: Math.round(ctx.grid.width * 0.5), y: Math.round(ctx.grid.height * 0.52) };
    const at = (coverage: Float32Array) => coverage[centre.y * ctx.grid.width + centre.x];
    expect(at(minus.coverage)).toBeLessThan(at(base.coverage) - 0.3);

    // A + hint outside the original coverage claims that spot back.
    const scene2 = makeScene();
    const ctx2 = contextFor(scene2);
    const corner = { x: 0.22, y: 0.18 };
    const plus = solveObjectSelection(
      objectSource({
        foregroundStrokes: [{ points: [corner], size: 0.08, feather: 0.5, flow: 1 }],
      }),
      ctx2,
      coordsFor(ctx2),
    );
    const gridPoint = {
      x: Math.min(ctx2.grid.width - 1, Math.floor(ctx2.grid.width * corner.x)),
      y: Math.min(ctx2.grid.height - 1, Math.floor(ctx2.grid.height * corner.y)),
    };
    expect(plus.coverage[gridPoint.y * ctx2.grid.width + gridPoint.x]).toBeGreaterThan(0.5);
  });

  it('does nothing until a rectangle is drawn', () => {
    const scene = makeScene(120, 80);
    const ctx = contextFor(scene);
    const result = solveObjectSelection(
      objectSource({ rect: { x: 0, y: 0, width: 0, height: 0 } }),
      ctx,
      coordsFor(ctx),
    );
    expect(result.stats.fallback).toBe('empty-rect');
    expect(result.coverage.every((value) => value === 0)).toBe(true);
  });

  it('follows the content through the output→source projection', () => {
    const scene = makeScene();
    const identity = contextFor(scene);
    const straight = solveObjectSelection(objectSource(), identity, coordsFor(identity));

    // A projection that shifts the frame by a fifth of the width: the rect is in
    // source NIS, so it has to land on the same pixels as before.
    const shifted: MaskSourceContext = {
      ...identity,
      map: (point) => ({ x: point.x - 0.1, y: point.y }),
    };
    const rect = { x: 0.18, y: 0.14, width: 0.64, height: 0.72 };
    const moved = solveObjectSelection(objectSource({ rect }), shifted, coordsFor(shifted));
    const score = quality(moved.coverage, shifted.grid, scene, shifted.map);
    expect(score.iou).toBeGreaterThan(0.85);

    // And the same solution as the unshifted one, coverage-wise.
    const straightCoverage = straight.coverage.reduce((sum, value) => sum + value, 0);
    const movedCoverage = moved.coverage.reduce((sum, value) => sum + value, 0);
    expect(Math.abs(straightCoverage - movedCoverage) / straightCoverage).toBeLessThan(0.15);
  });

  it('measures a solve on the 384 grid inside the frame budget', () => {
    const scene = makeScene(1920, 1280);
    const ctx = contextFor(scene);
    const result = solveObjectSelection(objectSource(), ctx, coordsFor(ctx));
    expect(ctx.grid.height).toBe(384);
    expect(result.stats.fallback).toBe('none');
    // Generous ceiling: the UAT records microseconds; this catches an accidental
    // O(n²) or a full-grid cut.
    expect(result.stats.milliseconds).toBeLessThan(1500);
    expect(result.stats.nodes).toBeLessThanOrEqual(GRABCUT_MAX_NODES + 1);
  });
});

// ---------------------------------------------------------------------------
// Store: the Object tool flow
// ---------------------------------------------------------------------------

describe('object selection in the mask layer store', () => {
  const reset = () => {
    useEditorStore.setState({
      maskLayers: normalizeMaskLayerState(undefined),
      maskLayerSession: null,
      history: useEditorStore.getState().history.slice(0, 1),
      historyIndex: 0,
      canUndo: false,
      canRedo: false,
    });
    useMaskLayerUiStore.setState({
      editing: false,
      selectedLayerId: null,
      previewMode: 'off',
      eyedropper: false,
      notice: null,
      photoTool: 'brush',
    });
  };

  const photo = () =>
    ({
      name: 'object.jpg',
      previewWidth: 1600,
      previewHeight: 1067,
      originalWidth: 3000,
      originalHeight: 2000,
      previewCanvas: document.createElement('canvas'),
      originalElement: document.createElement('canvas'),
      sourceUrl: 'blob:object.jpg',
      captureDate: '',
    }) as never;

  beforeEach(reset);

  it('creates an empty box, then arms the rectangle tool', () => {
    useEditorStore.getState().setImage(photo());
    const ui = useMaskLayerUiStore.getState();
    ui.openEditor('blob:object.jpg');
    ui.createLayer('object', 'blob:object.jpg');

    const layer = useEditorStore.getState().maskLayers.layers[0];
    const source = objectSourceOf(layer);
    expect(source).not.toBeNull();
    expect(source!.rect).toEqual({ x: 0, y: 0, width: 0, height: 0 });
    expect(useMaskLayerUiStore.getState().photoTool).toBe('object-rect');
    expect(layer.name).toBe('Object 1');
  });

  it('bumps the alpha revision on a rect and hint, and never on a slider', () => {
    useEditorStore.getState().setImage(photo());
    const ui = useMaskLayerUiStore.getState();
    ui.openEditor('blob:object.jpg');
    ui.createLayer('object', 'blob:object.jpg');
    const revision = () => useEditorStore.getState().maskLayers.layers[0].revision;
    const adjustmentRevision = () =>
      useEditorStore.getState().maskLayers.layers[0].adjustmentRevision;

    const start = revision();
    ui.setObjectRect({ x: 0.2, y: 0.2, width: 0.5, height: 0.5 });
    expect(revision()).toBe(start + 1);

    const afterRect = revision();
    const afterRectAdjust = adjustmentRevision();
    ui.setObjectParams({ edgeSensitivity: 0.8 });
    expect(revision()).toBe(afterRect + 1);

    const afterParams = revision();
    ui.setAdjustment('exposure', 0.4);
    expect(revision()).toBe(afterParams);
    expect(adjustmentRevision()).toBe(afterRectAdjust + 1);
  });

  it('adds, undoes and clears ± hints', () => {
    useEditorStore.getState().setImage(photo());
    const ui = useMaskLayerUiStore.getState();
    ui.openEditor('blob:object.jpg');
    ui.createLayer('object', 'blob:object.jpg');
    ui.setObjectRect({ x: 0.2, y: 0.2, width: 0.5, height: 0.5 });

    const stroke = (x: number) => ({
      points: [
        { x, y: 0.5 },
        { x: x + 0.02, y: 0.5 },
      ],
      size: 0.05,
      feather: 0.5,
      flow: 1,
    });

    ui.addObjectHintStroke('foreground', stroke(0.3));
    ui.addObjectHintStroke('background', stroke(0.6));
    let source = objectSourceOf(useEditorStore.getState().maskLayers.layers[0])!;
    expect(source.foregroundStrokes).toHaveLength(1);
    expect(source.backgroundStrokes).toHaveLength(1);

    // Painting the other meaning over the same place replaces it.
    ui.addObjectHintStroke('foreground', stroke(0.6));
    source = objectSourceOf(useEditorStore.getState().maskLayers.layers[0])!;
    expect(source.backgroundStrokes).toHaveLength(0);
    expect(source.foregroundStrokes).toHaveLength(2);

    useMaskLayerUiStore.setState({ photoTool: 'object-background' });
    ui.addObjectHintStroke('background', stroke(0.8));
    ui.undoObjectHint();
    source = objectSourceOf(useEditorStore.getState().maskLayers.layers[0])!;
    expect(source.backgroundStrokes).toHaveLength(0);

    ui.clearObjectHints();
    source = objectSourceOf(useEditorStore.getState().maskLayers.layers[0])!;
    expect(source.foregroundStrokes).toHaveLength(0);
    expect(source.backgroundStrokes).toHaveLength(0);
  });

  it('survives a recipe round trip', async () => {
    useEditorStore.getState().setImage(photo());
    const ui = useMaskLayerUiStore.getState();
    ui.openEditor('blob:object.jpg');
    ui.createLayer('object', 'blob:object.jpg');
    ui.setObjectRect({ x: 0.25, y: 0.3, width: 0.4, height: 0.35 });
    ui.addObjectHintStroke('background', {
      points: [
        { x: 0.3, y: 0.35 },
        { x: 0.32, y: 0.35 },
      ],
      size: 0.04,
      feather: 0.5,
      flow: 1,
    });
    // A recipe only carries mask layers once one of them actually adjusts.
    ui.setAdjustment('exposure', 0.3);
    const saved = await useEditorStore.getState().saveCurrentAsRecipe('HF042 object');
    expect(saved.maskLayers?.layers[0].sources[0].type).toBe('object');

    useEditorStore.getState().resetMaskLayers();
    useEditorStore.getState().applyRecipe(saved);
    const restored = objectSourceOf(useEditorStore.getState().maskLayers.layers[0]);
    expect(restored?.rect.width).toBeCloseTo(0.4, 5);
    expect(restored?.backgroundStrokes).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// Drawing the box back on the corrected frame
// ---------------------------------------------------------------------------

describe('invertProjection', () => {
  it('round-trips an identity and a translation', () => {
    const identity = invertProjection((point) => point);
    expect(identity).not.toBeNull();
    expect(identity!({ x: 0.3, y: 0.7 }).x).toBeCloseTo(0.3, 6);

    const shift = invertProjection((point) => ({ x: point.x - 0.15, y: point.y + 0.05 }));
    expect(shift).not.toBeNull();
    const back = shift!({ x: 0.4, y: 0.4 });
    expect(back.x).toBeCloseTo(0.55, 6);
    expect(back.y).toBeCloseTo(0.35, 6);
  });

  it('round-trips a projective warp', () => {
    const warp = (point: { x: number; y: number }) => {
      const w = 1 + 0.35 * point.y;
      return { x: point.x / w, y: (point.y + 0.08 * point.x) / w };
    };
    const inverse = invertProjection(warp);
    expect(inverse).not.toBeNull();
    for (const point of [{ x: 0.2, y: 0.3 }, { x: 0.8, y: 0.9 }, { x: 0.5, y: 0.5 }]) {
      const back = inverse!(warp(point));
      expect(back.x).toBeCloseTo(point.x, 3);
      expect(back.y).toBeCloseTo(point.y, 3);
    }
  });
});
