import { beforeEach, describe, expect, it } from 'vitest';
import { useEditorStore, type EditorSnapshot } from '../src/stores/editorStore';
import {
  MAX_SNAPSHOTS_PER_PHOTO,
  describeHistoryEntry,
  jumpToHistoryIndex,
  useSnapshotStore,
} from '../src/stores/snapshotStore';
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

function resetEditorState(): void {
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
}

describe('snapshotStore & history helpers', () => {
  beforeEach(() => {
    resetEditorState();
    useSnapshotStore.setState({ byPhoto: {} });
  });

  it('creates deep-cloned snapshots isolated from subsequent editor edits', () => {
    const editor = useEditorStore.getState();
    editor.setFilm('FS-003');
    editor.setAdjustment('exposure', 0.75);
    editor.setCurve('white', [
      [0, 0],
      [0.5, 0.7],
      [1, 1],
    ]);

    const snap = useSnapshotStore.getState().createSnapshot('photo-1', 'Warm Morning');
    expect(snap.name).toBe('Warm Morning');
    expect(snap.photoKey).toBe('photo-1');
    expect(snap.state.activeFilmId).toBe('FS-003');
    expect(snap.state.adjustments.exposure).toBe(0.75);
    expect(snap.state.curves.white[1][1]).toBeCloseTo(0.7, 4);

    // Mutate editor state afterwards — stored snapshot must remain unchanged.
    useEditorStore.getState().setFilm('FS-007');
    useEditorStore.getState().setAdjustment('exposure', -1.5);
    useEditorStore.getState().setCurve('white', [
      [0, 0],
      [0.5, 0.3],
      [1, 1],
    ]);

    const stored = useSnapshotStore.getState().byPhoto['photo-1'][0];
    expect(stored.state.activeFilmId).toBe('FS-003');
    expect(stored.state.adjustments.exposure).toBe(0.75);
    expect(stored.state.curves.white[1][1]).toBeCloseTo(0.7, 4);
  });

  it('applies a snapshot cleanly as a single undoable history step', () => {
    useEditorStore.getState().setFilm('FS-002');
    useEditorStore.getState().setAdjustment('exposure', 0.5);
    useEditorStore.getState().setLensBlur({ enabled: true, aperture: 2.0, blurAmount: 1.4 });

    const snap = useSnapshotStore.getState().createSnapshot('photo-1', 'Look A');

    // Make further changes
    useEditorStore.getState().setFilm('FS-005');
    useEditorStore.getState().setAdjustment('exposure', -1.0);
    useEditorStore.getState().setLensBlur({ enabled: false, aperture: 8.0, blurAmount: 1.0 });

    const beforeApplyLen = useEditorStore.getState().history.length;
    const beforeApplyIndex = useEditorStore.getState().historyIndex;

    useSnapshotStore.getState().applySnapshot('photo-1', snap.id);

    const afterApply = useEditorStore.getState();
    expect(afterApply.activeFilmId).toBe('FS-002');
    expect(afterApply.adjustments.exposure).toBe(0.5);
    expect(afterApply.lensBlur.enabled).toBe(true);
    expect(afterApply.lensBlur.aperture).toBe(2.0);
    expect(afterApply.lensBlur.blurAmount).toBe(1.4);
    expect(afterApply.history.length).toBe(beforeApplyLen + 1);
    expect(afterApply.historyIndex).toBe(beforeApplyIndex + 1);
    expect(afterApply.canUndo).toBe(true);

    // Single Undo reverts back to the pre-snapshot state
    useEditorStore.getState().undo();
    const afterUndo = useEditorStore.getState();
    expect(afterUndo.activeFilmId).toBe('FS-005');
    expect(afterUndo.adjustments.exposure).toBe(-1.0);
    expect(afterUndo.lensBlur.enabled).toBe(false);
  });

  it('renames, deletes, and clears snapshots per photo without cross-photo leakage', () => {
    const store = useSnapshotStore.getState();
    const s1 = store.createSnapshot('photo-a', 'Initial');
    const s2 = store.createSnapshot('photo-a');
    const sB = store.createSnapshot('photo-b', 'Photo B Look');

    expect(s2.name).toBe('Snapshot 2');
    expect(useSnapshotStore.getState().byPhoto['photo-a']).toHaveLength(2);
    expect(useSnapshotStore.getState().byPhoto['photo-b']).toHaveLength(1);

    useSnapshotStore.getState().renameSnapshot('photo-a', s1.id, 'Final Cut');
    expect(
      useSnapshotStore.getState().byPhoto['photo-a'].find((s) => s.id === s1.id)?.name,
    ).toBe('Final Cut');

    // Empty rename is ignored
    useSnapshotStore.getState().renameSnapshot('photo-a', s1.id, '   ');
    expect(
      useSnapshotStore.getState().byPhoto['photo-a'].find((s) => s.id === s1.id)?.name,
    ).toBe('Final Cut');

    useSnapshotStore.getState().deleteSnapshot('photo-a', s1.id);
    expect(useSnapshotStore.getState().byPhoto['photo-a']).toHaveLength(1);
    expect(useSnapshotStore.getState().byPhoto['photo-a'][0].id).toBe(s2.id);

    useSnapshotStore.getState().clearPhotoSnapshots('photo-a');
    expect(useSnapshotStore.getState().byPhoto['photo-a']).toBeUndefined();
    expect(useSnapshotStore.getState().byPhoto['photo-b']).toHaveLength(1);
    expect(useSnapshotStore.getState().byPhoto['photo-b'][0].id).toBe(sB.id);
  });

  it('enforces a maximum of 20 snapshots per photo', () => {
    for (let i = 1; i <= 25; i++) {
      useSnapshotStore.getState().createSnapshot('photo-cap', `Snap ${i}`);
    }
    const list = useSnapshotStore.getState().byPhoto['photo-cap'];
    expect(list).toHaveLength(MAX_SNAPSHOTS_PER_PHOTO);
    expect(list[0].name).toBe('Snap 25');
    expect(list[MAX_SNAPSHOTS_PER_PHOTO - 1].name).toBe('Snap 6');
  });

  it('produces concise Lightroom-style labels with describeHistoryEntry', () => {
    const base = makeBaseSnapshot();

    expect(describeHistoryEntry(base)).toBe('Import / Reset');
    expect(describeHistoryEntry(makeBaseSnapshot({ activeFilmId: 'FS-002' }), base)).toBe('Film: FS-002');
    expect(
      describeHistoryEntry(
        makeBaseSnapshot({ adjustments: { ...DEFAULT_ADJUSTMENTS, exposure: 0.5 } }),
        base,
      ),
    ).toBe('Exposure +0.50');
    expect(
      describeHistoryEntry(
        makeBaseSnapshot({ adjustments: { ...DEFAULT_ADJUSTMENTS, exposure: -1.25 } }),
        base,
      ),
    ).toBe('Exposure -1.25');

    const withCurve = makeBaseSnapshot({
      curves: {
        ...defaultCurves(),
        white: [
          [0, 0],
          [0.5, 0.7],
          [1, 1],
        ],
      },
    });
    expect(describeHistoryEntry(withCurve, base)).toBe('Tone Curve');

    const withColorLab = makeBaseSnapshot({
      colorMixer: { ...defaultColorMixer(), enabled: !defaultColorMixer().enabled },
    });
    expect(describeHistoryEntry(withColorLab, base)).toBe('Color Lab');

    const withMasks = makeBaseSnapshot({
      maskLayers: {
        ...emptyMaskLayerState(),
        enabled: true,
        layers: [
          {
            id: 'layer-1',
            name: 'Subject',
            sourceImageId: 'photo-1',
            sources: [{ type: 'subject', mode: 'add' }],
            enabled: true,
            inverted: false,
            feather: 0,
            opacity: 1,
            adjustment: { exposure: 0.4 },
            revision: 1,
            adjustmentRevision: 1,
          },
        ],
      },
    });
    expect(describeHistoryEntry(withMasks, base)).toBe('Mask Layers');

    const withUpright = makeBaseSnapshot({
      guidedUpright: { ...EMPTY_GUIDED_UPRIGHT, mode: 'horizontal', guides: [] },
    });
    expect(describeHistoryEntry(withUpright, base)).toBe('Guided Upright');

    const withBlur = makeBaseSnapshot({
      lensBlur: normalizeLensBlur({ enabled: true, aperture: 2.0 }),
    });
    expect(describeHistoryEntry(withBlur, base)).toBe('Lens Blur');

    const withSharpening = makeBaseSnapshot({
      sharpening: { ...DEFAULT_SHARPENING, amount: 65 },
    });
    expect(describeHistoryEntry(withSharpening, base)).toBe('Sharpening');

    expect(describeHistoryEntry(makeBaseSnapshot(), base)).toBe('Edit');
  });

  it('jumps backward and forward across history entries without corrupting the stack', () => {
    useEditorStore.getState().setAdjustment('exposure', 0.5);   // idx 1
    useEditorStore.getState().setAdjustment('contrast', 20);    // idx 2
    useEditorStore.getState().setFilm('FS-004');                // idx 3
    useEditorStore.getState().setAdjustment('saturation', -15); // idx 4

    expect(useEditorStore.getState().history).toHaveLength(5);
    expect(useEditorStore.getState().historyIndex).toBe(4);

    // Jump backward to index 1
    jumpToHistoryIndex(1);
    expect(useEditorStore.getState().historyIndex).toBe(1);
    expect(useEditorStore.getState().adjustments.exposure).toBe(0.5);
    expect(useEditorStore.getState().adjustments.contrast).toBe(0);
    expect(useEditorStore.getState().activeFilmId).toBe('FS-001');
    expect(useEditorStore.getState().history).toHaveLength(5);
    expect(useEditorStore.getState().canUndo).toBe(true);
    expect(useEditorStore.getState().canRedo).toBe(true);

    // Jump forward to index 4
    jumpToHistoryIndex(4);
    expect(useEditorStore.getState().historyIndex).toBe(4);
    expect(useEditorStore.getState().activeFilmId).toBe('FS-004');
    expect(useEditorStore.getState().adjustments.saturation).toBe(-15);
    expect(useEditorStore.getState().canRedo).toBe(false);

    // Jump to index 0 (initial state)
    jumpToHistoryIndex(0);
    expect(useEditorStore.getState().historyIndex).toBe(0);
    expect(useEditorStore.getState().adjustments.exposure).toBe(0);
    expect(useEditorStore.getState().canUndo).toBe(false);
    expect(useEditorStore.getState().canRedo).toBe(true);

    // Out-of-bounds indices are safe no-ops
    jumpToHistoryIndex(-1);
    expect(useEditorStore.getState().historyIndex).toBe(0);
    jumpToHistoryIndex(99);
    expect(useEditorStore.getState().historyIndex).toBe(0);
    jumpToHistoryIndex(1.5);
    expect(useEditorStore.getState().historyIndex).toBe(0);
  });
});
