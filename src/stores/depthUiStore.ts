import { create } from 'zustand';
import type { DepthField } from '../engine/optical/depthInference';
import type { DepthStageTimings, DepthWorkerPhase } from '../engine/optical/depthProtocol';
import type { DepthQualityTier } from '../engine/optical/depthModels';

/**
 * WO-HF-02 · WO-03 — depth map state for the editor.
 *
 * Kept separate from `maskUiStore`: the matte store is a shipped, heavily tested
 * surface and the depth field has its own lifecycle (per photo, regenerable,
 * model-tiered). The one thing they share is the editing rule from WO-HF-01.3 —
 * a depth map belongs to exactly one photo and never crosses photos.
 */

export type DepthStatus = 'idle' | 'loading' | 'running' | 'ready' | 'error';
export type DepthFailure = 'network' | 'integrity' | 'unsupported' | 'runtime' | null;

export interface DepthSnapshot {
  field: DepthField;
  modelId: string;
  grid: number;
  inferMs: number;
}

export interface DepthModelInfo {
  id: string;
  grid: number;
  inferMs: number;
}

/** Photos whose depth field stays cached in the store; oldest is dropped first. */
export const DEPTH_PHOTO_CACHE_LIMIT = 4;

/** Persisted opt-in for the fp16 quality tier. */
export const DEPTH_QUALITY_KEY = 'agpilot0007.depth.quality';

export function readDepthQualityTier(): DepthQualityTier {
  try {
    return globalThis.localStorage?.getItem(DEPTH_QUALITY_KEY) === 'quality' ? 'quality' : 'default';
  } catch {
    return 'default';
  }
}

function persistDepthQuality(tier: DepthQualityTier): void {
  try {
    globalThis.localStorage?.setItem(DEPTH_QUALITY_KEY, tier);
  } catch {
    // Private mode: the choice simply does not survive the session.
  }
}

export interface DepthUiStore {
  status: DepthStatus;
  /** Download progress 0..1; null otherwise. */
  progress: number | null;
  phase: DepthWorkerPhase | null;
  transfer: { loaded: number; total: number } | null;
  timings: DepthStageTimings | null;
  model: DepthModelInfo | null;
  error: string | null;
  failure: DepthFailure;
  /** Relative depth (0 nearest, 1 farthest) for the live photo. */
  field: DepthField | null;
  /** Identity counter so previews replan when a new field lands. */
  version: number;
  photoKey: string | null;
  byPhoto: Record<string, DepthSnapshot>;
  photoOrder: string[];
  quality: DepthQualityTier;
  setQuality: (tier: DepthQualityTier) => void;
  activateDepthPhoto: (key: string | null) => void;
  beginDepth: () => void;
  setDepthProgress: (progress: number | null, transfer?: { loaded: number; total: number } | null) => void;
  setDepthPhase: (phase: DepthWorkerPhase | null) => void;
  setDepthRunning: () => void;
  setDepthField: (
    field: DepthField | null,
    meta?: { modelId: string; grid: number; inferMs: number; timings?: DepthStageTimings | null },
  ) => void;
  setDepthFailure: (failure: DepthFailure, message: string) => void;
  clearDepth: () => void;
}

export const useDepthUiStore = create<DepthUiStore>((set) => ({
  status: 'idle',
  progress: null,
  phase: null,
  transfer: null,
  timings: null,
  model: null,
  error: null,
  failure: null,
  field: null,
  version: 0,
  photoKey: null,
  byPhoto: {},
  photoOrder: [],
  quality: readDepthQualityTier(),
  setQuality: (tier) => {
    persistDepthQuality(tier);
    set({ quality: tier });
  },
  activateDepthPhoto: (key) =>
    set((store) => {
      if (store.photoKey === key) return {};
      let byPhoto = store.byPhoto;
      let photoOrder = store.photoOrder;
      const previous = store.photoKey;
      if (previous && store.field) {
        byPhoto = {
          ...byPhoto,
          [previous]: {
            field: store.field,
            modelId: store.model?.id ?? '',
            grid: store.model?.grid ?? 0,
            inferMs: store.model?.inferMs ?? 0,
          },
        };
        photoOrder = [...photoOrder.filter((entry) => entry !== previous), previous];
        while (photoOrder.length > DEPTH_PHOTO_CACHE_LIMIT) {
          const dropped = photoOrder[0];
          photoOrder = photoOrder.slice(1);
          const trimmed = { ...byPhoto };
          delete trimmed[dropped];
          byPhoto = trimmed;
        }
      }
      const restored = key ? byPhoto[key] : undefined;
      return {
        byPhoto,
        photoOrder,
        photoKey: key,
        field: restored?.field ?? null,
        model: restored
          ? { id: restored.modelId, grid: restored.grid, inferMs: restored.inferMs }
          : null,
        status: restored ? 'ready' : 'idle',
        progress: null,
        phase: null,
        transfer: null,
        error: null,
        failure: null,
        timings: null,
        version: restored ? store.version + 1 : store.version,
      };
    }),
  beginDepth: () =>
    set({
      status: 'loading',
      progress: null,
      phase: 'cache',
      transfer: null,
      error: null,
      failure: null,
    }),
  setDepthProgress: (progress, transfer) =>
    set({ progress, ...(transfer === undefined ? {} : { transfer }) }),
  setDepthPhase: (phase) => set({ phase }),
  setDepthRunning: () => set({ status: 'running', progress: null, phase: 'infer' }),
  setDepthField: (field, meta) =>
    set((store) => ({
      field,
      status: field ? 'ready' : 'idle',
      progress: null,
      phase: null,
      transfer: null,
      error: null,
      failure: null,
      timings: meta?.timings ?? (meta ? store.timings : null),
      model: field && meta ? { id: meta.modelId, grid: meta.grid, inferMs: meta.inferMs } : store.model,
      version: field ? store.version + 1 : store.version,
    })),
  setDepthFailure: (failure, message) =>
    set({
      status: 'error',
      progress: null,
      phase: null,
      transfer: null,
      failure,
      error: message,
    }),
  clearDepth: () =>
    set({
      status: 'idle',
      progress: null,
      phase: null,
      transfer: null,
      timings: null,
      model: null,
      error: null,
      failure: null,
      field: null,
    }),
}));
