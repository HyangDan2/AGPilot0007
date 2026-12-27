/**
 * WO-HF-04.1 — corrections FIX-01 … FIX-05 at the unit level.
 *
 * The GPU side (grid texture size, upload counts) needs a real WebGL context and
 * is measured in `tools/qa/hf041-uat.mjs`; everything decidable without one is
 * pinned here so a regression fails before UAT.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const matteRunner = vi.hoisted(() => ({
  segment: vi.fn(),
  pending: [] as Array<{ resolve: (value: unknown) => void; reject: (error: unknown) => void }>,
}));

vi.mock('../src/engine/platform/deviceProfile', () => ({ isMobileDevice: () => true }));
vi.mock('../src/engine/optical/matteClient', () => {
  class MatteRunError extends Error {
    code: string;
    constructor(code: string, message?: string) {
      super(message ?? code);
      this.code = code;
    }
  }
  return {
    MatteRunError,
    getSubjectMatteRunner: () => ({ segment: matteRunner.segment }),
  };
});
vi.mock('../src/engine/image/decoder', () => ({
  decodeImageFile: vi.fn(),
}));

import {
  compileMaskLayer,
  compileMaskLayers,
  createSourceCoordinateGrid,
  layerAlphaKey,
  maskAlphaIdentity,
  maskLayerCompileKey,
  type MaskSourceContext,
} from '../src/engine/local/maskLayerRaster';
import {
  compileMaskLayersForPhoto,
  resetMaskLayerRuntimeCache,
  projectionRevisionOf,
} from '../src/engine/local/maskLayerRuntime';
import { maskStageMetrics, resetMaskStageMetrics } from '../src/engine/local/maskStageMetrics';
import { maskLayerPlanKey } from '../src/engine/local/maskLayerPlan';
import {
  emptyMaskLayerState,
  normalizeMaskLayerState,
  type MaskLayer,
  type MaskLayerState,
} from '../src/engine/contracts/maskLayers';
import { useEditorStore } from '../src/stores/editorStore';
import { useMaskUiStore } from '../src/stores/maskUiStore';
import { useMaskLayerUiStore } from '../src/stores/maskLayerStore';
import {
  currentSubjectMatteRequest,
  ensureSubjectMatte,
  invalidateSubjectMatteRequests,
} from '../src/engine/optical/autoSubjectMatte';
import { clearMatteResults } from '../src/engine/optical/matteResultCache';

const layer = (overrides: Partial<MaskLayer> = {}): MaskLayer => ({
  id: 'layer-a',
  name: 'Mask 1',
  sourceImageId: 'photo-a',
  sources: [{ type: 'subject', mode: 'add' }],
  enabled: true,
  inverted: false,
  feather: 0,
  opacity: 1,
  adjustment: { exposure: 1 },
  revision: 1,
  adjustmentRevision: 1,
  ...overrides,
});

const stateOf = (layers: MaskLayer[]): MaskLayerState => ({ version: 1, enabled: true, layers });

const context = (grid = { width: 8, height: 8 }, overrides: Partial<MaskSourceContext> = {}): MaskSourceContext => ({
  grid,
  map: (point) => point,
  sourceAspect: 1,
  subjectAlpha: null,
  pixels: null,
  ...overrides,
});

function subjectAlpha(width = 8, height = 8, inside = (x: number, _y: number) => x < 0.5): MaskSourceContext['subjectAlpha'] {
  const data = new Uint8Array(width * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) data[y * width + x] = inside((x + 0.5) / width, (y + 0.5) / height) ? 255 : 0;
  }
  return { width, height, data };
}

const image = (key: string) => ({
  workspaceKey: key,
  name: key,
  sourceUrl: `blob:${key}`,
  originalWidth: 64,
  originalHeight: 48,
  previewWidth: 64,
  previewHeight: 48,
  previewCanvas: {} as HTMLCanvasElement,
  originalElement: {} as HTMLImageElement,
});

beforeEach(() => {
  resetMaskStageMetrics();
  resetMaskLayerRuntimeCache();
  invalidateSubjectMatteRequests();
  clearMatteResults();
  matteRunner.segment.mockReset();
  matteRunner.pending.length = 0;
  useMaskUiStore.setState({
    matteAlpha: null,
    mattePhotoKey: null,
    matteStatus: 'idle',
    matteVersion: 0,
    matteWidth: 320,
    matteHeight: 320,
    matteError: null,
    matteFailure: null,
    matteModel: null,
  });
  useEditorStore.setState({ image: null, maskLayers: emptyMaskLayerState() });
});

describe('FIX-01 — async photo isolation', () => {
  it('keeps a matte-dependent layer empty instead of letting Invert select the whole photo', () => {
    const ctx = context();
    const compiled = compileMaskLayer(layer({ inverted: true, feather: 0.04 }), ctx, createSourceCoordinateGrid(ctx));
    expect(compiled.matteMissing).toBe(true);
    expect(compiled.coverage).toBe(0);
    expect(Array.from(compiled.alpha.data).every((value) => value === 0)).toBe(true);
  });

  it('compiles the mask normally once a matte exists', () => {
    const ctx = context({ width: 8, height: 8 }, { subjectAlpha: subjectAlpha() });
    const compiled = compileMaskLayer(layer({ inverted: false }), ctx, createSourceCoordinateGrid(ctx));
    expect(compiled.matteMissing).toBe(false);
    expect(compiled.coverage).toBeGreaterThan(0.3);
  });

  it('does not paint a result that arrived after the photo changed', async () => {
    useEditorStore.setState({ image: image('photo-a') as never });
    useMaskUiStore.setState({ mattePhotoKey: 'photo-a', matteStatus: 'idle' });
    matteRunner.segment.mockImplementation(
      () =>
        new Promise((resolve, reject) => {
          matteRunner.pending.push({ resolve, reject });
        }),
    );

    const request = ensureSubjectMatte();
    // FIX-02: the runner claims the single-resident slot before it starts, so
    // the mocked segment is reached a macrotask later.
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(currentSubjectMatteRequest()?.photoKey).toBe('photo-a');

    // The user switches to photo B while A is still inferring.
    useEditorStore.setState({ image: image('photo-b') as never });
    useMaskUiStore.setState({ mattePhotoKey: 'photo-b', matteAlpha: null, matteStatus: 'idle' });

    matteRunner.pending[0].resolve({
      alpha: new Uint8Array(16).fill(255),
      lowAlpha: new Uint8Array(4),
      width: 4,
      height: 4,
      lowSize: 2,
      modelId: 'test-model',
      provider: 'wasm',
      sessionReused: false,
      timings: null,
    });
    await request;
    await Promise.resolve();
    await Promise.resolve();

    const store = useMaskUiStore.getState();
    expect(store.mattePhotoKey).toBe('photo-b');
    expect(store.matteAlpha).toBeNull();
    expect(store.matteVersion).toBe(0);
  });

  it('drops progress and errors once a request is invalidated', async () => {
    useEditorStore.setState({ image: image('photo-a') as never });
    useMaskUiStore.setState({ mattePhotoKey: 'photo-a' });
    const progress: { tick: ((value: unknown) => void) | null } = { tick: null };
    matteRunner.segment.mockImplementation(
      (_source, onProgress) =>
        new Promise((resolve, reject) => {
          progress.tick = onProgress as (value: unknown) => void;
          matteRunner.pending.push({ resolve, reject });
        }),
    );
    const request = ensureSubjectMatte();
    await new Promise((resolve) => setTimeout(resolve, 0));
    invalidateSubjectMatteRequests();
    progress.tick?.({ phase: 'infer', ratio: 0.5 });
    matteRunner.pending[0].reject(new Error('cancelled'));
    await request;
    await Promise.resolve();
    const store = useMaskUiStore.getState();
    expect(store.matteStatus).not.toBe('error');
    expect(store.matteProgress).toBeNull();
  });
});

describe('FIX-02/FIX-03 — revision split and alpha identity', () => {
  it('keeps alpha identity stable across adjustment edits and exposes the adjustment in the plan key', () => {
    const base = layer();
    const adjusted = layer({ adjustment: { exposure: 2, saturation: 20 }, adjustmentRevision: 9 });
    const grid = { width: 8, height: 8 };
    expect(maskAlphaIdentity(stateOf([base]), grid)).toBe(maskAlphaIdentity(stateOf([adjusted]), grid));
    const compiledA = compileMaskLayers(stateOf([base]), context(grid, { subjectAlpha: subjectAlpha() }), {
      photoKey: 'photo-a',
      projectionKey: 'identity',
      matteVersion: 1,
    });
    const compiledB = {
      ...compiledA,
      layers: compiledA.layers.map((entry) => ({ ...entry, adjustment: { exposure: 2 }, adjustmentRevision: 9 })),
    };
    expect(maskLayerPlanKey(compiledA, 100, 100)).not.toBe(maskLayerPlanKey(compiledB, 100, 100));
  });

  it('reuses the compiled alpha buffer when only adjustment values change', () => {
    const before = compileMaskLayersForPhoto({
      state: stateOf([layer()]),
      image: image('photo-a') as never,
      geometry: null,
      optical: null,
      matteAlpha: subjectAlpha(8, 8)!.data,
      matteWidth: 8,
      matteHeight: 8,
      matteVersion: 1,
      shortSide: 8,
    });
    const compilesAfterFirst = maskStageMetrics().alphaCompiles;
    const after = compileMaskLayersForPhoto({
      state: stateOf([layer({ adjustment: { exposure: 2 }, adjustmentRevision: 2 })]),
      image: image('photo-a') as never,
      geometry: null,
      optical: null,
      matteAlpha: subjectAlpha(8, 8)!.data,
      matteWidth: 8,
      matteHeight: 8,
      matteVersion: 1,
      shortSide: 8,
    });
    expect(maskStageMetrics().alphaCompiles).toBe(compilesAfterFirst);
    expect(after.compiled.layers[0].alpha.data).toBe(before.compiled.layers[0].alpha.data);
    // …but the plan sees the new values.
    expect(after.compiled.layers[0].adjustment).toEqual({ exposure: 2 });
  });

  it('recompiles when the selection, projection or matte changes', () => {
    const run = (overrides: Partial<Parameters<typeof compileMaskLayersForPhoto>[0]> = {}) =>
      compileMaskLayersForPhoto({
        state: stateOf([layer()]),
        image: image('photo-a') as never,
        geometry: null,
        optical: null,
        matteAlpha: subjectAlpha(8, 8)!.data,
        matteWidth: 8,
        matteHeight: 8,
        matteVersion: 1,
        shortSide: 8,
        ...overrides,
      });
    const first = run();
    const key = first.key;
    expect(run().key).toBe(key);
    expect(run({ matteVersion: 2 }).key).not.toBe(key);
    expect(run({ mattePhotoKey: 'photo-b' }).key).not.toBe(key);
    expect(run({ state: stateOf([layer({ revision: 2 })]) }).key).not.toBe(key);
    // Geometry/crop identity is the projection part of the key.
    const geometry = {
      rotation: 90 as const,
      straighten: 0,
      flipHorizontal: false,
      flipVertical: false,
      crop: null,
    };
    expect(run({ geometry }).key).not.toBe(key);
    expect(projectionRevisionOf('{"x":1}')).toBeGreaterThan(0);
    expect(projectionRevisionOf('identity')).toBe(0);
  });

  it('never reuses another photo\u2019s matte', () => {
    const runtime = compileMaskLayersForPhoto({
      state: stateOf([layer()]),
      image: image('photo-b') as never,
      geometry: null,
      optical: null,
      matteAlpha: subjectAlpha(8, 8)!.data,
      matteWidth: 8,
      matteHeight: 8,
      matteVersion: 3,
      mattePhotoKey: 'photo-a',
      shortSide: 8,
    });
    expect(runtime.compiled.layers[0].matteMissing).toBe(true);
    expect(runtime.compiled.matteVersion).toBe(0);
  });

  it('bumps the alpha revision only for selection edits in the layer store', () => {
    useEditorStore.setState({ image: image('photo-a') as never, maskLayers: emptyMaskLayerState() });
    const ui = useMaskLayerUiStore.getState();
    ui.openEditor('photo-a');
    const maskUi = useMaskLayerUiStore.getState();
    maskUi.createLayer('color', 'photo-a');
    const layerId = useEditorStore.getState().maskLayers.layers[0].id;
    useMaskLayerUiStore.getState().selectLayer(layerId);
    const initial = useEditorStore.getState().maskLayers.layers[0];

    useMaskLayerUiStore.getState().setAdjustment('exposure', 0.8);
    let current = useEditorStore.getState().maskLayers.layers[0];
    expect(current.revision).toBe(initial.revision);
    expect(current.adjustmentRevision).toBe(initial.adjustmentRevision + 1);

    useMaskLayerUiStore.getState().setFeather(0.02);
    const beforeAlpha = current;
    current = useEditorStore.getState().maskLayers.layers[0];
    expect(current.revision).toBe(beforeAlpha.revision + 1);
    expect(current.adjustmentRevision).toBe(beforeAlpha.adjustmentRevision);
    useMaskLayerUiStore.getState().closeEditor();
  });
});

describe('FIX-05 — restoration contracts', () => {
  it('round-trips adjustmentRevision through normalization and keeps old recipes valid', () => {
    const normalized = normalizeMaskLayerState({
      version: 1,
      enabled: true,
      layers: [layer({ adjustmentRevision: 4 })],
    });
    expect(normalized.layers[0].adjustmentRevision).toBe(4);
    const legacy = normalizeMaskLayerState({
      version: 1,
      enabled: true,
      layers: [{ ...layer(), adjustmentRevision: undefined }],
    });
    expect(legacy.layers[0].adjustmentRevision).toBe(1);
  });

  it('derives the canvas/texture identity from content, not the revision counter', () => {
    const grid = { width: 8, height: 8 };
    const beforeUndo = layer({ revision: 3, sources: [{ type: 'luminance', mode: 'add', min: 0, max: 0.4, softness: 0.5 }] });
    // Undo returns to revision 2, then a *different* edit reaches revision 3
    // again: the counter matches but the coverage does not.
    const afterDifferentEdit = layer({ revision: 3, sources: [{ type: 'luminance', mode: 'add', min: 0.2, max: 0.8, softness: 0.5 }] });
    expect(layerAlphaKey(beforeUndo, grid)).not.toBe(layerAlphaKey(afterDifferentEdit, grid));
    expect(layerAlphaKey(beforeUndo, grid)).toBe(layerAlphaKey({ ...beforeUndo }, grid));
  });

  it('compile key ignores adjustment revisions', () => {
    const grid = { width: 8, height: 8 };
    const keyOf = (state: MaskLayerState) =>
      maskLayerCompileKey({ state, projectionKey: 'identity', photoKey: 'photo-a', matteVersion: 1, grid });
    expect(keyOf(stateOf([layer()]))).toBe(keyOf(stateOf([layer({ adjustmentRevision: 7, adjustment: { contrast: 10 } })])));
  });
});
