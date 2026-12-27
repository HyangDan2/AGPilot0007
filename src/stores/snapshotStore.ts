import { create } from 'zustand';
import { useEditorStore, type EditorSnapshot } from './editorStore';
import type { FilmId, AdjustmentSettings } from '../types/film';
import { normalizeCamera, type CameraSettings } from '../types/camera';
import { normalizeCurves, type ToneCurves } from '../types/curves';
import { normalizeColorMixer, type ColorMixerSettings } from '../types/colorMixer';
import { normalizeSharpening, type SharpeningSettings } from '../types/sharpening';
import { normalizeGeometry, type GeometryTransform } from '../engine/contracts/geometry';
import { normalizeOpticalTransform } from '../engine/optical/transform';
import type { OpticalTransform } from '../engine/contracts/optical';
import { normalizeLocalAdjustments, type LocalAdjustmentState } from '../engine/contracts/localAdjustments';
import { normalizeMaskLayerState, type MaskLayerState } from '../engine/contracts/maskLayers';
import { normalizeLensBlur, type LensBlurState } from '../engine/contracts/lensBlur';
import { normalizeDevelop, type RawDevelopState } from '../engine/contracts/develop';
import { normalizeGuidedUpright, type GuidedUprightState } from '../engine/contracts/guidedUpright';
import { getMargarinePreset } from '../presets/margarine';

export const MAX_SNAPSHOTS_PER_PHOTO = 20;

export interface SnapshotPayload {
  activeFilmId: FilmId;
  activePresetId: string | null;
  adjustments: AdjustmentSettings;
  camera: CameraSettings;
  curves: ToneCurves;
  colorMixer: ColorMixerSettings;
  sharpening: SharpeningSettings;
  geometry: GeometryTransform;
  optical: OpticalTransform | null;
  localAdjustments: LocalAdjustmentState;
  maskLayers: MaskLayerState;
  lensBlur: LensBlurState;
  develop: RawDevelopState | null;
  guidedUpright?: GuidedUprightState;
}

export interface EditSnapshot {
  id: string;
  name: string;
  createdAt: number;
  photoKey: string;
  state: SnapshotPayload;
}

interface SnapshotStoreState {
  byPhoto: Record<string, EditSnapshot[]>;
  createSnapshot: (photoKey: string, name?: string) => EditSnapshot;
  applySnapshot: (photoKey: string, snapshotId: string) => void;
  renameSnapshot: (photoKey: string, snapshotId: string, name: string) => void;
  deleteSnapshot: (photoKey: string, snapshotId: string) => void;
  clearPhotoSnapshots: (photoKey: string) => void;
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

export const useSnapshotStore = create<SnapshotStoreState>((set, get) => ({
  byPhoto: {},

  createSnapshot: (photoKey, name) => {
    const existing = get().byPhoto[photoKey] ?? [];
    const trimmed = name?.trim();
    const label = trimmed && trimmed.length > 0 ? trimmed : `Snapshot ${existing.length + 1}`;
    const snapshot: EditSnapshot = {
      id: `snap-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      name: label,
      createdAt: Date.now(),
      photoKey,
      state: captureEditorPayload(),
    };
    const nextList = [snapshot, ...existing].slice(0, MAX_SNAPSHOTS_PER_PHOTO);
    set((prev) => ({
      byPhoto: {
        ...prev.byPhoto,
        [photoKey]: nextList,
      },
    }));
    return snapshot;
  },

  applySnapshot: (photoKey, snapshotId) => {
    const list = get().byPhoto[photoKey];
    if (!list) return;
    const target = list.find((s) => s.id === snapshotId);
    if (!target) return;

    const editor = useEditorStore.getState();
    // Respect active editing sessions just like undo/redo.
    if (editor.guidedUprightSession || editor.maskLayerSession) return;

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
    const activePresetId = cloned.activePresetId && getMargarinePreset(cloned.activePresetId)?.baseFilmId === cloned.activeFilmId
      ? cloned.activePresetId
      : cloned.activePresetId;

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

    const isUnchanged = sameEditorSnapshot(historyEntry, editor.history[editor.historyIndex]);
    const nextHistory = isUnchanged
      ? editor.history
      : [...editor.history.slice(0, editor.historyIndex + 1), historyEntry].slice(-50);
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
  },

  renameSnapshot: (photoKey, snapshotId, name) => {
    const trimmed = name.trim();
    if (!trimmed) return;
    set((prev) => {
      const list = prev.byPhoto[photoKey];
      if (!list) return prev;
      const nextList = list.map((s) => (s.id === snapshotId ? { ...s, name: trimmed } : s));
      return {
        byPhoto: {
          ...prev.byPhoto,
          [photoKey]: nextList,
        },
      };
    });
  },

  deleteSnapshot: (photoKey, snapshotId) => {
    set((prev) => {
      const list = prev.byPhoto[photoKey];
      if (!list) return prev;
      return {
        byPhoto: {
          ...prev.byPhoto,
          [photoKey]: list.filter((s) => s.id !== snapshotId),
        },
      };
    });
  },

  clearPhotoSnapshots: (photoKey) => {
    set((prev) => {
      if (!(photoKey in prev.byPhoto)) return prev;
      const next = { ...prev.byPhoto };
      delete next[photoKey];
      return { byPhoto: next };
    });
  },
}));

const ADJUSTMENT_LABELS: Record<keyof AdjustmentSettings, string> = {
  exposure: 'Exposure',
  contrast: 'Contrast',
  highlights: 'Highlights',
  shadows: 'Shadows',
  whites: 'Whites',
  blacks: 'Blacks',
  temperature: 'Temperature',
  tint: 'Tint',
  saturation: 'Saturation',
  grain: 'Grain',
  sharpness: 'Sharpness',
  vignette: 'Vignette',
  filmStrength: 'Film Strength',
};

function formatAdjustmentDelta(key: keyof AdjustmentSettings, value: number): string {
  const label = ADJUSTMENT_LABELS[key] ?? key;
  if (key === 'exposure') {
    const sign = value > 0 ? '+' : '';
    return `${label} ${sign}${value.toFixed(2)}`;
  }
  if (key === 'filmStrength') {
    return `${label} ${Math.round(value)}%`;
  }
  if (key === 'grain' || key === 'sharpness' || key === 'vignette') {
    return `${label} ${Math.round(value)}`;
  }
  const rounded = Math.round(value);
  const sign = rounded > 0 ? '+' : '';
  return `${label} ${sign}${rounded}`;
}

export function describeHistoryEntry(entry: EditorSnapshot, prevEntry?: EditorSnapshot): string {
  if (!prevEntry) return 'Import / Reset';

  if (entry.activePresetId !== prevEntry.activePresetId && entry.activePresetId) {
    const preset = getMargarinePreset(entry.activePresetId);
    return preset ? `Preset: ${preset.name}` : `Preset: ${entry.activePresetId}`;
  }

  if (entry.activeFilmId !== prevEntry.activeFilmId) {
    return `Film: ${entry.activeFilmId}`;
  }

  if (
    JSON.stringify(normalizeMaskLayerState(entry.maskLayers)) !==
    JSON.stringify(normalizeMaskLayerState(prevEntry.maskLayers))
  ) {
    return 'Mask Layers';
  }

  if (JSON.stringify(entry.localAdjustments) !== JSON.stringify(prevEntry.localAdjustments)) {
    return 'Local Adjustments';
  }

  if (
    JSON.stringify(normalizeGuidedUpright(entry.guidedUpright)) !==
      JSON.stringify(normalizeGuidedUpright(prevEntry.guidedUpright)) ||
    JSON.stringify(entry.optical) !== JSON.stringify(prevEntry.optical)
  ) {
    return 'Guided Upright';
  }

  if (JSON.stringify(entry.geometry) !== JSON.stringify(prevEntry.geometry)) {
    return 'Crop & Geometry';
  }

  if (JSON.stringify(entry.lensBlur) !== JSON.stringify(prevEntry.lensBlur)) {
    return 'Lens Blur';
  }

  if (JSON.stringify(entry.curves) !== JSON.stringify(prevEntry.curves)) {
    return 'Tone Curve';
  }

  if (JSON.stringify(entry.colorMixer) !== JSON.stringify(prevEntry.colorMixer)) {
    return 'Color Lab';
  }

  if (JSON.stringify(entry.sharpening) !== JSON.stringify(prevEntry.sharpening)) {
    return 'Sharpening';
  }

  if (JSON.stringify(entry.camera) !== JSON.stringify(prevEntry.camera)) {
    return 'Camera Effects';
  }

  const adjKeys = Object.keys(ADJUSTMENT_LABELS) as (keyof AdjustmentSettings)[];
  const changedKeys = adjKeys.filter((k) => (entry.adjustments[k] ?? 0) !== (prevEntry.adjustments[k] ?? 0));
  if (changedKeys.length === 1) {
    const key = changedKeys[0];
    return formatAdjustmentDelta(key, entry.adjustments[key] ?? 0);
  }
  if (changedKeys.length > 1) {
    return 'Adjustments';
  }

  return 'Edit';
}

export function jumpToHistoryIndex(targetIndex: number): void {
  const initial = useEditorStore.getState();
  if (initial.guidedUprightSession || initial.maskLayerSession) return;
  if (!Number.isInteger(targetIndex)) return;
  if (targetIndex < 0 || targetIndex >= initial.history.length) return;
  if (targetIndex === initial.historyIndex) return;

  const steps = Math.abs(targetIndex - initial.historyIndex);
  const goBack = targetIndex < initial.historyIndex;

  for (let i = 0; i < steps; i++) {
    const before = useEditorStore.getState().historyIndex;
    if (goBack) {
      useEditorStore.getState().undo();
    } else {
      useEditorStore.getState().redo();
    }
    const after = useEditorStore.getState().historyIndex;
    if (after === before) break;
  }
}
