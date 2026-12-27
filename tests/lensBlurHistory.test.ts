import { beforeEach, describe, expect, it } from 'vitest';
import { useEditorStore as store } from '../src/stores/editorStore';
import { normalizeLensBlur } from '../src/engine/contracts/lensBlur';

describe('lens blur history (WO-P1-CORRECTIVE host wiring)', () => {
  beforeEach(() => {
    store.setState(store.getInitialState(), true);
  });

  it('records one history entry per committed stroke, not per drag frame', () => {
    const baseline = store.getState().history.length;
    store.getState().setLensBlur({ enabled: true }, false);
    store.getState().setLensBlur({ blurAmount: 0.4 }, false);
    store.getState().setLensBlur({ blurAmount: 0.7 }, false);
    expect(store.getState().lensBlur.blurAmount).toBe(0.7);
    expect(store.getState().history.length).toBe(baseline);

    store.getState().setLensBlur({}, true);
    expect(store.getState().history.length).toBe(baseline + 1);
    expect(store.getState().canUndo).toBe(true);
  });

  it('undo restores the previous lens blur state', () => {
    store.getState().setLensBlur({ enabled: true, blurAmount: 0.6 }, true);
    const edited = store.getState().lensBlur;

    store.getState().undo();
    expect(store.getState().lensBlur).toEqual(normalizeLensBlur({}));
    expect(store.getState().lensBlur).not.toEqual(edited);

    store.getState().redo();
    expect(store.getState().lensBlur).toEqual(edited);
  });

  it('skips history when a commit changes nothing', () => {
    const baseline = store.getState().history.length;
    store.getState().setLensBlur({}, true);
    expect(store.getState().history.length).toBe(baseline);
  });

  it('records one entry per matte refinement stroke and undo drops only that stroke (WO-HF-01)', () => {
    const stroke = (id: string) => ({
      id,
      name: id,
      enabled: true,
      blend: 'add' as const,
      opacity: 1,
      inverted: false,
      kind: 'brush' as const,
      strokes: [{ points: [{ x: 0.2, y: 0.2 }], radius: 0.1, hardness: 0.6, flow: 1 }],
    });
    store.getState().setLensBlur({ enabled: true }, true);
    const baseline = store.getState().history.length;

    // Pointer-down/up per stroke: drag frames commit=false, the release commits.
    store.getState().setLensBlur({ matteAdd: [stroke('add-1')] }, false);
    store.getState().setLensBlur({}, true);
    store.getState().setLensBlur({ matteAdd: [stroke('add-1'), stroke('add-2')] }, false);
    store.getState().setLensBlur({}, true);
    expect(store.getState().history.length).toBe(baseline + 2);
    expect(store.getState().lensBlur.matteAdd?.map((mask) => mask.id)).toEqual(['add-1', 'add-2']);

    store.getState().undo();
    expect(store.getState().lensBlur.matteAdd?.map((mask) => mask.id)).toEqual(['add-1']);
    expect(store.getState().lensBlur.enabled).toBe(true);

    store.getState().setLensBlur({ matteErase: [stroke('erase-1')] }, false);
    store.getState().setLensBlur({}, true);
    expect(store.getState().lensBlur.matteErase?.map((mask) => mask.id)).toEqual(['erase-1']);
    store.getState().undo();
    expect(store.getState().lensBlur.matteErase).toBeNull();
    // The add stroke survives the erase undo.
    expect(store.getState().lensBlur.matteAdd?.map((mask) => mask.id)).toEqual(['add-1']);
  });
});