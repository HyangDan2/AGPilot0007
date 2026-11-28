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
});