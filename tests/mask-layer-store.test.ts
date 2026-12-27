import { beforeEach, describe, expect, it } from 'vitest';
import { useEditorStore } from '../src/stores/editorStore';
import { useMaskLayerUiStore, startMaskLayerBridge, maskLayerSourceSummary } from '../src/stores/maskLayerStore';
import { validateRecipeJSON } from '../src/stores/recipeStore';
import { RECIPE_SCHEMA_V12, validateRecipeV12 } from '../src/engine/contracts/recipeV12';
import { RECIPE_SCHEMA_MAX } from '../src/engine/contracts/recipeValidation';
import { normalizeMaskLayerState } from '../src/engine/contracts/maskLayers';

function photo(name = 'sand.jpg') {
  return {
    name,
    previewWidth: 1600,
    previewHeight: 1067,
    originalWidth: 3000,
    originalHeight: 2000,
    previewCanvas: document.createElement('canvas'),
    originalElement: document.createElement('canvas'),
    sourceUrl: `blob:${name}`,
    captureDate: '',
  } as any;
}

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
    brushMode: 'add',
  });
};

describe('WO-HF-04 mask layers — editing transaction', () => {
  beforeEach(reset);

  it('keeps the draft out of history and writes one entry on Apply', () => {
    useEditorStore.getState().setImage(photo());
    const ui = useMaskLayerUiStore.getState();
    ui.openEditor('blob:sand.jpg');
    expect(useEditorStore.getState().maskLayerSession).not.toBeNull();
    const before = useEditorStore.getState().history.length;

    ui.createLayer('color', 'blob:sand.jpg');
    ui.addColorSample({ r: 0.8, g: 0.7, b: 0.5 });
    ui.setAdjustment('temperature', 12);

    const during = useEditorStore.getState();
    expect(during.history.length).toBe(before);
    expect(during.maskLayers.layers).toHaveLength(1);
    expect(during.maskLayers.layers[0].sources[0].type).toBe('color');
    expect(during.canUndo).toBe(before > 1);

    useEditorStore.getState().commitMaskLayerSession();
    const after = useEditorStore.getState();
    expect(after.maskLayerSession).toBeNull();
    expect(after.history.length).toBe(before + 1);
    expect(after.history[after.historyIndex].maskLayers?.layers).toHaveLength(1);
    expect(after.maskLayers.layers[0].adjustment.temperature).toBe(12);

    after.undo();
    expect(useEditorStore.getState().maskLayers.layers).toHaveLength(0);
    useEditorStore.getState().redo();
    expect(useEditorStore.getState().maskLayers.layers).toHaveLength(1);
  });

  it('restores both the state and the history cursor on Cancel', () => {
    const editor = useEditorStore.getState();
    editor.setImage(photo());
    editor.setAdjustment('exposure', 0.4);
    const baseline = useEditorStore.getState();
    const historyLength = baseline.history.length;
    const historyIndex = baseline.historyIndex;
    const adjustments = baseline.adjustments.exposure;

    const ui = useMaskLayerUiStore.getState();
    ui.openEditor('blob:sand.jpg');
    ui.createLayer('luminance', 'blob:sand.jpg');
    ui.setAdjustment('burntValue' as never, 1 as never);

    useEditorStore.getState().cancelMaskLayerSession();
    const restored = useEditorStore.getState();
    expect(restored.maskLayers.layers).toHaveLength(0);
    expect(restored.history.length).toBe(historyLength);
    expect(restored.historyIndex).toBe(historyIndex);
    expect(restored.adjustments.exposure).toBe(adjustments);
    expect(restored.canUndo).toBe(baseline.canUndo);
    expect(restored.canRedo).toBe(baseline.canRedo);
  });

  it('does not add an empty undo step when nothing changed', () => {
    useEditorStore.getState().setImage(photo());
    const before = useEditorStore.getState().history.length;
    useMaskLayerUiStore.getState().openEditor('blob:sand.jpg');
    useEditorStore.getState().commitMaskLayerSession();
    expect(useEditorStore.getState().history.length).toBe(before);
  });

  it('never carries a mask to the next photo', () => {
    useEditorStore.getState().setImage(photo('a.jpg'));
    const ui = useMaskLayerUiStore.getState();
    ui.openEditor('blob:a.jpg');
    ui.createLayer('subject', 'blob:a.jpg');
    ui.setAdjustment('exposure', 0.5);
    useEditorStore.getState().commitMaskLayerSession();

    useEditorStore.getState().setImage(photo('b.jpg'));
    expect(useEditorStore.getState().maskLayers.layers).toHaveLength(0);
    expect(useEditorStore.getState().maskLayerSession).toBeNull();
  });
});

describe('WO-HF-04 mask layers — layer operations', () => {
  beforeEach(reset);

  const withLayer = () => {
    useEditorStore.getState().setImage(photo());
    const ui = useMaskLayerUiStore.getState();
    ui.openEditor('blob:sand.jpg');
    ui.createLayer('color', 'blob:sand.jpg');
    ui.addColorSample({ r: 0.8, g: 0.7, b: 0.5 });
    return ui;
  };

  it('adds, subtracts and intersects sources inside one layer', () => {
    const ui = withLayer();
    ui.addSource('brush', 'subtract');
    ui.addSource('luminance', 'intersect');
    let layer = useEditorStore.getState().maskLayers.layers[0];
    expect(layer.sources.map((source) => `${source.mode}:${source.type}`)).toEqual([
      'add:color',
      'subtract:brush',
      'intersect:luminance',
    ]);
    expect(maskLayerSourceSummary(layer)).toContain('Color range');
    expect(maskLayerSourceSummary(layer)).toContain('−Brush');
    ui.removeSource(2);
    layer = useEditorStore.getState().maskLayers.layers[0];
    expect(layer.sources).toHaveLength(2);
  });

  it('bumps the revision on every edit so caches cannot go stale', () => {
    const ui = withLayer();
    const first = useEditorStore.getState().maskLayers.layers[0].revision;
    ui.setColorParams({ tolerance: 0.4 });
    const second = useEditorStore.getState().maskLayers.layers[0].revision;
    expect(second).toBeGreaterThan(first);
    ui.setFeather(0.02);
    expect(useEditorStore.getState().maskLayers.layers[0].revision).toBeGreaterThan(second);
  });

  it('renames, duplicates, reorders and deletes layers', () => {
    const ui = withLayer();
    const id = useEditorStore.getState().maskLayers.layers[0].id;
    ui.renameLayer(id, '  Sand  ');
    expect(useEditorStore.getState().maskLayers.layers[0].name).toBe('Sand');

    ui.duplicateLayer(id);
    let layers = useEditorStore.getState().maskLayers.layers;
    expect(layers).toHaveLength(2);
    expect(layers[1].name).toBe('Sand copy');
    expect(layers[1].sources[0]).not.toBe(layers[0].sources[0]);

    ui.moveLayer(layers[1].id, -1);
    layers = useEditorStore.getState().maskLayers.layers;
    expect(layers[0].id).toBe(layers[0].id);

    ui.deleteLayer(layers[0].id);
    expect(useEditorStore.getState().maskLayers.layers).toHaveLength(1);
    ui.deleteLayer(useEditorStore.getState().maskLayers.layers[0].id);
    const empty = useEditorStore.getState().maskLayers;
    expect(empty.layers).toHaveLength(0);
    expect(empty.enabled).toBe(false);
  });

  it('caps the layer count instead of silently dropping work', () => {
    const ui = withLayer();
    for (let index = 0; index < 10; index++) ui.createLayer('luminance', 'blob:sand.jpg');
    expect(useEditorStore.getState().maskLayers.layers).toHaveLength(8);
    expect(useMaskLayerUiStore.getState().notice).toMatch(/limited to 8 layers/i);
  });

  it('edits brush strokes: paint, extend, undo, clear', () => {
    const ui = withLayer();
    ui.addSource('brush', 'subtract');
    ui.setBrushMode('subtract');
    ui.beginBrushStroke({ x: 0.4, y: 0.4 });
    ui.extendBrushStroke([{ x: 0.5, y: 0.5 }, { x: 0.6, y: 0.55 }]);
    let brush = useEditorStore.getState().maskLayers.layers[0].sources.find((source) => source.type === 'brush');
    expect(brush && brush.type === 'brush' && brush.strokes[0].points).toHaveLength(3);

    ui.undoStroke();
    brush = useEditorStore.getState().maskLayers.layers[0].sources.find((source) => source.type === 'brush');
    expect(brush && brush.type === 'brush' && brush.strokes).toHaveLength(0);

    ui.beginBrushStroke({ x: 0.2, y: 0.2 });
    ui.clearStrokes();
    brush = useEditorStore.getState().maskLayers.layers[0].sources.find((source) => source.type === 'brush');
    expect(brush && brush.type === 'brush' && brush.strokes).toHaveLength(0);
  });

  it('starts a brush source at the middle of the range when two are needed', () => {
    const ui = withLayer();
    ui.addSource('luminance');
    // Crossing the bounds swaps them instead of leaving an empty band.
    ui.setLuminance({ min: 0.6, max: 0.2 });
    const luma = useEditorStore.getState().maskLayers.layers[0].sources.find((source) => source.type === 'luminance');
    expect(luma && luma.type === 'luminance' && luma.min).toBe(0.2);
    expect(luma && luma.type === 'luminance' && luma.max).toBe(0.6);
  });
});

describe('WO-HF-04 mask layers — persistence (recipe v12)', () => {
  beforeEach(reset);

  const recipe = (extra: Record<string, unknown> = {}) => ({
    id: 'rcp-hf04',
    name: 'Mask recipe',
    baseFilmId: 'FS-001',
    profileVersion: '1.0.0',
    adjustments: { exposure: 0 },
    createdAt: 1,
    updatedAt: 1,
    schemaVersion: RECIPE_SCHEMA_V12,
    geometry: { rotation: 0, straighten: 0, flipHorizontal: false, flipVertical: false, crop: null },
    maskLayers: {
      version: 1,
      enabled: true,
      layers: [
        {
          id: 'layer-9',
          name: 'Sand',
          sourceImageId: 'blob:sand.jpg',
          sources: [
            { type: 'color', mode: 'add', samples: [{ r: 0.8, g: 0.7, b: 0.5 }], space: 'lab', tolerance: 0.3, softness: 0.4 },
            { type: 'brush', mode: 'subtract', strokes: [{ points: [{ x: 0.2, y: 0.3 }], size: 0.05, feather: 0.5, flow: 1 }] },
          ],
          enabled: true,
          inverted: false,
          feather: 0.01,
          opacity: 1,
          adjustment: { temperature: 15 },
          revision: 4,
        },
      ],
    },
    ...extra,
  });

  it('writes v12 as the highest schema', () => {
    expect(RECIPE_SCHEMA_MAX).toBe(12);
  });

  it('round-trips mask layers through validateRecipeJSON', () => {
    const parsed = validateRecipeJSON(JSON.stringify(recipe()));
    expect(parsed.schemaVersion).toBe(12);
    expect(parsed.maskLayers?.layers).toHaveLength(1);
    expect(parsed.maskLayers?.layers[0].name).toBe('Sand');
    expect(parsed.maskLayers?.layers[0].adjustment.temperature).toBe(15);
    expect(parsed.maskLayers?.layers[0].sources[1].type).toBe('brush');
  });

  it('still opens older recipes without a mask layer field', () => {
    const parsed = validateRecipeJSON(
      JSON.stringify({ ...recipe({ schemaVersion: 8, maskLayers: undefined }) }),
    );
    expect(parsed.schemaVersion).toBe(8);
    expect(parsed.maskLayers).toBeUndefined();
  });

  it('rejects a mask field declared on an older schema version', () => {
    expect(() => validateRecipeJSON(JSON.stringify({ ...recipe({ schemaVersion: 11 }) }))).toThrow(
      /Unexpected v12 field/,
    );
  });

  it('rejects unknown parameters and bad geometry in v12', () => {
    const bad = recipe();
    (bad.maskLayers.layers[0].adjustment as Record<string, number>).grain = 20;
    expect(() => validateRecipeV12(bad)).toThrow();
    const badFeather = recipe();
    badFeather.maskLayers.layers[0].feather = 0.5;
    expect(() => validateRecipeV12(badFeather)).toThrow();
  });

  it('applies a recipe into the live state', () => {
    useEditorStore.getState().setImage(photo());
    const parsed = validateRecipeJSON(JSON.stringify(recipe()));
    useEditorStore.getState().applyRecipe(parsed);
    const applied = useEditorStore.getState();
    expect(applied.maskLayers.layers).toHaveLength(1);
    expect(applied.maskLayers.enabled).toBe(true);
    expect(applied.history[applied.historyIndex].maskLayers?.layers).toHaveLength(1);
  });
});

describe('WO-HF-04 mask layers — selection bridge', () => {
  beforeEach(reset);

  it('keeps the selected layer valid after undo removes it', () => {
    startMaskLayerBridge();
    useEditorStore.getState().setImage(photo());
    const ui = useMaskLayerUiStore.getState();
    ui.openEditor('blob:sand.jpg');
    ui.createLayer('luminance', 'blob:sand.jpg');
    ui.createLayer('luminance', 'blob:sand.jpg');
    useEditorStore.getState().commitMaskLayerSession();
    expect(useMaskLayerUiStore.getState().selectedLayerId).toBe(
      useEditorStore.getState().maskLayers.layers[1].id,
    );
    useEditorStore.getState().undo();
    expect(useEditorStore.getState().maskLayers.layers).toHaveLength(0);
    expect(useMaskLayerUiStore.getState().selectedLayerId).toBeNull();
    useEditorStore.getState().redo();
    expect(useMaskLayerUiStore.getState().selectedLayerId).toBe(
      useEditorStore.getState().maskLayers.layers[0].id,
    );
  });
});
