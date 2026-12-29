import { beforeEach, describe, expect, it } from 'vitest';
import { useEditorStore, type EditorSnapshot } from '../src/stores/editorStore';
import { useProDevelopStore } from '../src/stores/proDevelopStore';
import {
  MAX_VIRTUAL_COPIES_PER_PHOTO,
  useVirtualCopyStore,
} from '../src/stores/virtualCopyStore';
import { DEFAULT_ADJUSTMENTS } from '../src/types/film';
import { DEFAULT_SHARPENING } from '../src/types/sharpening';
import { defaultColorMixer } from '../src/types/colorMixer';
import { defaultCurves } from '../src/types/curves';
import { normalizeCamera } from '../src/types/camera';
import { IDENTITY_GEOMETRY } from '../src/engine/contracts/geometry';
import { normalizeLocalAdjustments } from '../src/engine/contracts/localAdjustments';
import { normalizeLensBlur } from '../src/engine/contracts/lensBlur';
import { emptyMaskLayerState } from '../src/engine/contracts/maskLayers';
import { EMPTY_GUIDED_UPRIGHT } from '../src/engine/contracts/guidedUpright';

function makeBaseSnapshot(overrides: Partial<EditorSnapshot> = {}): EditorSnapshot {
  return {
    sharpening: { ...DEFAULT_SHARPENING },
    colorMixer: defaultColorMixer(),
    curves: defaultCurves(),
    camera: normalizeCamera(),
    adjustments: { ...DEFAULT_ADJUSTMENTS },
    activeFilmId: 'FS-001',
    activePresetId: null,
    geometry: IDENTITY_GEOMETRY,
    optical: null,
    localAdjustments: normalizeLocalAdjustments(undefined),
    lensBlur: normalizeLensBlur({}),
    maskLayers: emptyMaskLayerState(),
    guidedUpright: { ...EMPTY_GUIDED_UPRIGHT, guides: [] },
    ...overrides,
  };
}

function resetStores(): void {
  const initial = makeBaseSnapshot();
  useEditorStore.setState({
    ...initial,
    develop: null,
    rawDevelop: null,
    rawSource: null,
    guidedUprightSession: null,
    maskLayerSession: null,
    history: [initial],
    historyIndex: 0,
    canUndo: false,
    canRedo: false,
  });
  useProDevelopStore.getState().resetAll();
  useVirtualCopyStore.setState({ byPhoto: {} });
}

describe('useVirtualCopyStore', () => {
  beforeEach(() => {
    resetStores();
  });

  it('creates virtual copies capturing editor and proDevelop state without pixel duplication', () => {
    const editor = useEditorStore.getState();
    editor.setFilm('FS-004');
    editor.setAdjustment('exposure', 0.65);
    editor.setAdjustment('contrast', 18);
    useProDevelopStore.getState().setPresence('clarity', 32);
    useProDevelopStore.getState().setColorWheel('shadows', { hue: 215, saturation: 28, luminance: -8 });

    const copy = useVirtualCopyStore.getState().createVirtualCopy('photo-1', 'Editorial Print');
    expect(copy.photoKey).toBe('photo-1');
    expect(copy.label).toBe('Editorial Print');
    expect(copy.id).toMatch(/^vcopy-/);
    expect(copy.createdAt).toBeTypeOf('number');
    expect(copy.state.activeFilmId).toBe('FS-004');
    expect(copy.state.adjustments.exposure).toBe(0.65);
    expect(copy.state.adjustments.contrast).toBe(18);
    expect(copy.proDevelop?.presence.clarity).toBe(32);
    expect(copy.proDevelop?.colorGrading.shadows).toEqual({
      hue: 215,
      saturation: 28,
      luminance: -8,
    });
    expect('image' in copy.state).toBe(false);
    expect('previewCanvas' in copy.state).toBe(false);

    // Default label fallback when omitted or whitespace
    const autoCopy = useVirtualCopyStore.getState().createVirtualCopy('photo-1', '   ');
    expect(autoCopy.label).toBe('Copy 2');
  });

  it('keeps stored virtual copies deep-cloned and isolated from later edits', () => {
    const editor = useEditorStore.getState();
    editor.setFilm('FS-003');
    editor.setAdjustment('exposure', 0.8);
    editor.setCurve('white', [
      [0, 0],
      [0.5, 0.72],
      [1, 1],
    ]);
    useProDevelopStore.getState().setPresence('vibrance', 45);
    useProDevelopStore.getState().setPostCropVignette('amount', -25);

    const copy = useVirtualCopyStore.getState().createVirtualCopy('photo-iso', 'Amber Cut');

    // Mutate both stores after creation
    useEditorStore.getState().setFilm('FS-009');
    useEditorStore.getState().setAdjustment('exposure', -1.25);
    useEditorStore.getState().setCurve('white', [
      [0, 0],
      [0.5, 0.25],
      [1, 1],
    ]);
    useProDevelopStore.getState().setPresence('vibrance', -50);
    useProDevelopStore.getState().setPostCropVignette('amount', 40);

    const stored = useVirtualCopyStore.getState().byPhoto['photo-iso'][0];
    expect(stored.id).toBe(copy.id);
    expect(stored.state.activeFilmId).toBe('FS-003');
    expect(stored.state.adjustments.exposure).toBe(0.8);
    expect(stored.state.curves.white[1][1]).toBeCloseTo(0.72, 4);
    expect(stored.proDevelop?.presence.vibrance).toBe(45);
    expect(stored.proDevelop?.postCropVignette.amount).toBe(-25);
  });

  it('activates a virtual copy onto editorStore as a single undoable step and restores proDevelop', () => {
    useEditorStore.getState().setFilm('FS-002');
    useEditorStore.getState().setAdjustment('exposure', 0.45);
    useEditorStore.getState().setLensBlur({ enabled: true, aperture: 2.8, blurAmount: 1.5 });
    useProDevelopStore.getState().setPresence('dehaze', 24);
    useProDevelopStore.getState().setDenoise('luminance', 18);

    const copy = useVirtualCopyStore.getState().createVirtualCopy('photo-1', 'Variant A');

    // Move to a different state
    useEditorStore.getState().setFilm('FS-006');
    useEditorStore.getState().setAdjustment('exposure', -0.9);
    useEditorStore.getState().setLensBlur({ enabled: false, aperture: 8.0, blurAmount: 1.0 });
    useProDevelopStore.getState().setPresence('dehaze', -10);
    useProDevelopStore.getState().setDenoise('luminance', 0);

    const historyLenBefore = useEditorStore.getState().history.length;
    const historyIndexBefore = useEditorStore.getState().historyIndex;

    const applied = useVirtualCopyStore.getState().activateVirtualCopy('photo-1', copy.id);
    expect(applied).toBe(true);

    const afterActivate = useEditorStore.getState();
    expect(afterActivate.activeFilmId).toBe('FS-002');
    expect(afterActivate.adjustments.exposure).toBe(0.45);
    expect(afterActivate.lensBlur.enabled).toBe(true);
    expect(afterActivate.lensBlur.aperture).toBe(2.8);
    expect(afterActivate.history.length).toBe(historyLenBefore + 1);
    expect(afterActivate.historyIndex).toBe(historyIndexBefore + 1);
    expect(afterActivate.canUndo).toBe(true);

    const proAfterActivate = useProDevelopStore.getState().settings;
    expect(proAfterActivate.presence.dehaze).toBe(24);
    expect(proAfterActivate.denoise.luminance).toBe(18);

    // Single undo reverts editorStore cleanly back to FS-006
    useEditorStore.getState().undo();
    const afterUndo = useEditorStore.getState();
    expect(afterUndo.activeFilmId).toBe('FS-006');
    expect(afterUndo.adjustments.exposure).toBe(-0.9);
    expect(afterUndo.lensBlur.enabled).toBe(false);
  });

  it('returns false when activating missing virtual copies or during active modal sessions', () => {
    const copy = useVirtualCopyStore.getState().createVirtualCopy('photo-1', 'Locked Copy');

    expect(useVirtualCopyStore.getState().activateVirtualCopy('missing-photo', copy.id)).toBe(false);
    expect(useVirtualCopyStore.getState().activateVirtualCopy('photo-1', 'non-existent-id')).toBe(false);

    useEditorStore.setState({
      maskLayerSession: {
        baseline: {
          maskLayers: emptyMaskLayerState(),
          history: useEditorStore.getState().history,
          historyIndex: useEditorStore.getState().historyIndex,
          canUndo: false,
          canRedo: false,
        },
      },
    });
    expect(useVirtualCopyStore.getState().activateVirtualCopy('photo-1', copy.id)).toBe(false);
  });

  it('renames and deletes virtual copies scoped per photo', () => {
    const store = useVirtualCopyStore.getState();
    const c1 = store.createVirtualCopy('photo-a', 'Warm Draft');
    const c2 = store.createVirtualCopy('photo-a', 'Cool Draft');
    const cOther = store.createVirtualCopy('photo-b', 'B&W Master');

    store.renameVirtualCopy('photo-a', c1.id, 'Golden Hour');
    expect(
      useVirtualCopyStore.getState().byPhoto['photo-a'].find((c) => c.id === c1.id)?.label,
    ).toBe('Golden Hour');

    // Blank rename is ignored
    store.renameVirtualCopy('photo-a', c1.id, '   ');
    expect(
      useVirtualCopyStore.getState().byPhoto['photo-a'].find((c) => c.id === c1.id)?.label,
    ).toBe('Golden Hour');

    // Delete from photo-a does not touch photo-b
    useVirtualCopyStore.getState().deleteVirtualCopy('photo-a', c1.id);
    expect(useVirtualCopyStore.getState().byPhoto['photo-a']).toHaveLength(1);
    expect(useVirtualCopyStore.getState().byPhoto['photo-a'][0].id).toBe(c2.id);
    expect(useVirtualCopyStore.getState().byPhoto['photo-b']).toHaveLength(1);
    expect(useVirtualCopyStore.getState().byPhoto['photo-b'][0].id).toBe(cOther.id);
  });

  it('enforces a maximum of 12 virtual copies per photo', () => {
    expect(MAX_VIRTUAL_COPIES_PER_PHOTO).toBe(12);

    for (let i = 1; i <= 15; i++) {
      useVirtualCopyStore.getState().createVirtualCopy('photo-cap', `Variant ${i}`);
    }

    const list = useVirtualCopyStore.getState().byPhoto['photo-cap'];
    expect(list).toHaveLength(12);
    expect(list[0].label).toBe('Variant 15');
    expect(list[11].label).toBe('Variant 4');
  });
});
