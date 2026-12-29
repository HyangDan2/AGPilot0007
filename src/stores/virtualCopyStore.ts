import { create } from 'zustand';
import { useEditorStore, type EditorSnapshot } from './editorStore';
import type { SnapshotPayload } from './snapshotStore';
import { useProDevelopStore } from './proDevelopStore';
import type { AdjustmentSettings } from '../types/film';
import { normalizeCamera } from '../types/camera';
import { normalizeCurves } from '../types/curves';
import { normalizeColorMixer } from '../types/colorMixer';
import { normalizeSharpening } from '../types/sharpening';
import { normalizeProDevelop, type ProDevelopSettings } from '../types/proDevelop';
import { normalizeGeometry } from '../engine/contracts/geometry';
import { normalizeOpticalTransform } from '../engine/optical/transform';
import { normalizeLocalAdjustments } from '../engine/contracts/localAdjustments';
import { normalizeMaskLayerState } from '../engine/contracts/maskLayers';
import { normalizeLensBlur } from '../engine/contracts/lensBlur';
import { normalizeDevelop } from '../engine/contracts/develop';
import { normalizeGuidedUpright } from '../engine/contracts/guidedUpright';
import { getMargarinePreset } from '../presets/margarine';

export const MAX_VIRTUAL_COPIES_PER_PHOTO = 12;

export interface VirtualCopy {
  id: string;
  photoKey: string;
  label: string;
  createdAt: number;
  state: SnapshotPayload;
  proDevelop?: ProDevelopSettings;
}

interface VirtualCopyStoreState {
  byPhoto: Record<string, VirtualCopy[]>;
  createVirtualCopy: (photoKey: string, label?: string) => VirtualCopy;
  activateVirtualCopy: (photoKey: string, copyId: string) => boolean;
  renameVirtualCopy: (photoKey: string, copyId: string, label: string) => void;
  deleteVirtualCopy: (photoKey: string, copyId: string) => void;
  clearPhotoVirtualCopies: (photoKey: string) => void;
}

function deepClone<T>(value: T): T {
  if (typeof structuredClone === 'function') {
    try {
      return structuredClone(value);
    } catch {
      // Fall through to JSON clone for plain data structures
    }
  }
  return JSON.parse(JSON.stringify(value)) as T;
}

function captureEditorPayload(): SnapshotPayload {
  const editor = useEditorStore.getState();
  return deepClone<SnapshotPayload>({
    activeFilmId: editor.activeFilmId,
    activePresetId: editor.activePresetId,
    adjustments: { ...editor.adjustments },
    camera: normalizeCamera(editor.camera),
    curves: normalizeCurves(editor.curves),
    colorMixer: normalizeColorMixer(editor.colorMixer),
    sharpening: normalizeSharpening(editor.sharpening),
    geometry: normalizeGeometry(editor.geometry),
    optical: editor.optical ? normalizeOpticalTransform(editor.optical) : null,
    localAdjustments: normalizeLocalAdjustments(editor.localAdjustments),
    maskLayers: normalizeMaskLayerState(editor.maskLayers),
    lensBlur: normalizeLensBlur(editor.lensBlur),
    develop: editor.develop ? normalizeDevelop(editor.develop) : null,
    guidedUpright: normalizeGuidedUpright(editor.guidedUpright),
  });
}

function captureProDevelopPayload(): ProDevelopSettings {
  return deepClone(normalizeProDevelop(useProDevelopStore.getState().settings));
}

function sameEditorSnapshot(a: EditorSnapshot, b: EditorSnapshot | undefined): boolean {
  if (!b) return false;
  const pack = (s: EditorSnapshot) => [
    s.sharpening,
    s.colorMixer,
    s.curves,
    s.camera,
    s.adjustments,
    s.activeFilmId,
    s.activePresetId,
    s.geometry,
    s.optical,
    s.localAdjustments,
    s.lensBlur,
    normalizeMaskLayerState(s.maskLayers),
    normalizeGuidedUpright(s.guidedUpright),
  ];
  return JSON.stringify(pack(a)) === JSON.stringify(pack(b));
}

export const useVirtualCopyStore = create<VirtualCopyStoreState>((set, get) => ({
  byPhoto: {},

  createVirtualCopy: (photoKey, label) => {
    const existing = get().byPhoto[photoKey] ?? [];
    const trimmed = label?.trim();
    const resolvedLabel = trimmed && trimmed.length > 0 ? trimmed : `Copy ${existing.length + 1}`;
    const copy: VirtualCopy = {
      id: `vcopy-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      photoKey,
      label: resolvedLabel,
      createdAt: Date.now(),
      state: captureEditorPayload(),
      proDevelop: captureProDevelopPayload(),
    };

    const nextList = [copy, ...existing].slice(0, MAX_VIRTUAL_COPIES_PER_PHOTO);
    set((prev) => ({
      byPhoto: {
        ...prev.byPhoto,
        [photoKey]: nextList,
      },
    }));
    return copy;
  },

  activateVirtualCopy: (photoKey, copyId) => {
    const list = get().byPhoto[photoKey];
    if (!list) return false;
    const target = list.find((item) => item.id === copyId);
    if (!target) return false;

    const editor = useEditorStore.getState();
    // Respect active transactional editing sessions just like undo/redo and snapshots.
    if (editor.guidedUprightSession || editor.maskLayerSession) return false;

    const cloned = deepClone(target.state);
    const sharpening = normalizeSharpening(cloned.sharpening);
    const colorMixer = normalizeColorMixer(cloned.colorMixer);
    const curves = normalizeCurves(cloned.curves);
    const camera = normalizeCamera(cloned.camera);
    const adjustments: AdjustmentSettings = { ...cloned.adjustments };
    const geometry = normalizeGeometry(cloned.geometry);
    const optical = cloned.optical ? normalizeOpticalTransform(cloned.optical) : null;
    const localAdjustments = normalizeLocalAdjustments(cloned.localAdjustments);
    const maskLayers = normalizeMaskLayerState(cloned.maskLayers);
    const lensBlur = normalizeLensBlur(cloned.lensBlur);
    const guidedUpright = normalizeGuidedUpright(cloned.guidedUpright);
    const activePresetId =
      cloned.activePresetId &&
      getMargarinePreset(cloned.activePresetId)?.baseFilmId === cloned.activeFilmId
        ? cloned.activePresetId
        : null;

    const historyEntry: EditorSnapshot = {
      sharpening,
      colorMixer,
      curves,
      camera,
      adjustments,
      activeFilmId: cloned.activeFilmId,
      activePresetId,
      geometry,
      optical,
      localAdjustments,
      lensBlur,
      maskLayers,
      guidedUpright,
    };

    const currentEntry =
      editor.historyIndex >= 0 && editor.historyIndex < editor.history.length
        ? editor.history[editor.historyIndex]
        : undefined;
    const isUnchanged = sameEditorSnapshot(historyEntry, currentEntry);
    const nextHistory = isUnchanged
      ? editor.history
      : [...editor.history.slice(0, Math.max(0, editor.historyIndex + 1)), historyEntry].slice(-50);
    const nextHistoryIndex = isUnchanged ? editor.historyIndex : nextHistory.length - 1;

    useEditorStore.setState({
      ...historyEntry,
      isCameraEffectsOpen: false,
      sharpeningMask: false,
      isSharpeningDragging: false,
      detailZoomReturn: null,
      mixerPointId: null,
      mixerTool: 'none',
      mixerVisualize: false,
      ...(activePresetId ? { lastPresetId: activePresetId } : {}),
      ...(cloned.activeFilmId === 'FS-010' ? { hasOldSchoolSettings: true } : {}),
      ...(cloned.develop === null ? { develop: null } : {}),
      history: nextHistory,
      historyIndex: nextHistoryIndex,
      canUndo: nextHistoryIndex > 0,
      canRedo: isUnchanged ? editor.canRedo : false,
    });

    if (cloned.develop) {
      useEditorStore.getState().setDevelop(cloned.develop);
    }

    if (target.proDevelop) {
      useProDevelopStore.getState().setAll(deepClone(target.proDevelop));
    }

    return true;
  },

  renameVirtualCopy: (photoKey, copyId, label) => {
    const trimmed = label.trim();
    if (!trimmed) return;
    set((prev) => {
      const list = prev.byPhoto[photoKey];
      if (!list) return prev;
      return {
        byPhoto: {
          ...prev.byPhoto,
          [photoKey]: list.map((item) =>
            item.id === copyId ? { ...item, label: trimmed } : item,
          ),
        },
      };
    });
  },

  deleteVirtualCopy: (photoKey, copyId) => {
    set((prev) => {
      const list = prev.byPhoto[photoKey];
      if (!list) return prev;
      return {
        byPhoto: {
          ...prev.byPhoto,
          [photoKey]: list.filter((item) => item.id !== copyId),
        },
      };
    });
  },

  clearPhotoVirtualCopies: (photoKey) => {
    set((prev) => {
      if (!(photoKey in prev.byPhoto)) return prev;
      const next = { ...prev.byPhoto };
      delete next[photoKey];
      return { byPhoto: next };
    });
  },
}));
