import { beforeEach, describe, expect, it } from 'vitest';
import { useMaskUiStore, MATTE_CACHE_LIMIT } from '../src/stores/maskUiStore';
import { useEditorStore } from '../src/stores/editorStore';
const alphaBytes = (value: number, size = 4): Uint8Array => new Uint8Array(size * size).fill(value);

const resetMaskStore = () => {
  useMaskUiStore.setState({
    matteAlpha: null,
    matteLowAlpha: null,
    matteStatus: 'idle',
    matteProgress: null,
    matteError: null,
    matteFailure: null,
    mattePhotoKey: null,
    matteByPhoto: {},
    mattePhotoOrder: [],
    matteInspectorOpen: false,
    matteRefining: false,
    matteWidth: 1024,
    matteHeight: 1024,
  });
};

describe('per-photo alpha matte state (WO-HF-01.3 / WO-04)', () => {
  beforeEach(resetMaskStore);

  it('stashes the live matte and restores it when the photo is reopened', () => {
    const store = useMaskUiStore.getState();
    store.activateMattePhoto('photo-a');
    store.setMatteAlpha(alphaBytes(255), { width: 4, height: 4, lowAlpha: alphaBytes(255) });
    expect(useMaskUiStore.getState().matteAlpha).not.toBeNull();

    useMaskUiStore.getState().activateMattePhoto('photo-b');
    // A new photo must not inherit the previous photo's mask.
    expect(useMaskUiStore.getState().matteAlpha).toBeNull();
    expect(useMaskUiStore.getState().matteStatus).toBe('idle');

    useMaskUiStore.getState().activateMattePhoto('photo-a');
    const restored = useMaskUiStore.getState();
    expect(restored.matteAlpha?.[0]).toBe(255);
    expect(restored.matteWidth).toBe(4);
    expect(restored.matteStatus).toBe('ready');
  });

  it('keeps each photo on its own matte', () => {
    useMaskUiStore.getState().activateMattePhoto('one');
    useMaskUiStore.getState().setMatteAlpha(alphaBytes(100), { width: 4, height: 4 });
    useMaskUiStore.getState().activateMattePhoto('two');
    useMaskUiStore.getState().setMatteAlpha(alphaBytes(200), { width: 4, height: 4 });

    useMaskUiStore.getState().activateMattePhoto('one');
    expect(useMaskUiStore.getState().matteAlpha?.[0]).toBe(100);
    useMaskUiStore.getState().activateMattePhoto('two');
    expect(useMaskUiStore.getState().matteAlpha?.[0]).toBe(200);
  });

  it('drops the oldest photo once the cache is full', () => {
    for (let index = 0; index < MATTE_CACHE_LIMIT + 2; index++) {
      useMaskUiStore.getState().activateMattePhoto(`photo-${index}`);
      useMaskUiStore.getState().setMatteAlpha(alphaBytes(index), { width: 4, height: 4 });
    }
    const state = useMaskUiStore.getState();
    expect(Object.keys(state.matteByPhoto).length).toBeLessThanOrEqual(MATTE_CACHE_LIMIT);
    expect(state.matteByPhoto['photo-0']).toBeUndefined();
  });

  it('forgets a photo on request', () => {
    useMaskUiStore.getState().activateMattePhoto('gone');
    useMaskUiStore.getState().setMatteAlpha(alphaBytes(255), { width: 4, height: 4 });
    useMaskUiStore.getState().activateMattePhoto('next');
    useMaskUiStore.getState().forgetMattePhoto('gone');
    useMaskUiStore.getState().activateMattePhoto('gone');
    expect(useMaskUiStore.getState().matteAlpha).toBeNull();
  });
});

describe('matte strokes stay in editor history (WO-04 undo/redo)', () => {
  beforeEach(() => {
    useEditorStore.setState({ lensBlur: { ...useEditorStore.getState().lensBlur, enabled: true, matteAdd: null, matteErase: null } });
  });

  it('records one history entry per brush commit and restores it on undo', () => {
    const stroke = {
      id: 'lens-matte-add',
      name: 'Matte add',
      enabled: true,
      blend: 'add' as const,
      opacity: 1,
      inverted: false,
      kind: 'brush' as const,
      strokes: [{ points: [{ x: 0.4, y: 0.4 }], radius: 0.1, hardness: 0.6, flow: 1 }],
    };
    const before = useEditorStore.getState().lensBlur.matteAdd;
    useEditorStore.getState().setLensBlur({ matteAdd: [stroke] }, true);
    expect(useEditorStore.getState().lensBlur.matteAdd).toHaveLength(1);
    useEditorStore.getState().undo();
    expect(useEditorStore.getState().lensBlur.matteAdd).toEqual(before);
    useEditorStore.getState().redo();
    expect(useEditorStore.getState().lensBlur.matteAdd).toHaveLength(1);
  });
});
