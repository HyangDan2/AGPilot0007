import { create } from 'zustand';
import {
  MAX_LOCAL_GROUPS,
  normalizeLocalAdjustments,
  type LocalAdjustmentGroup,
  type LocalAdjustmentKey,
  type LocalAdjustmentState,
} from '../engine/contracts/localAdjustments';
import {
  MAX_MASKS,
  normalizeMasksDetailed,
  type MaskData,
} from '../engine/contracts/masks';
import { DEFAULT_MATTE_GRID_SIZE } from '../engine/optical/matteModels';
import type { MatteStageTimings, MatteWorkerPhase } from '../engine/optical/matteProtocol';

export type MaskKind = MaskData['kind'];

let idCounter = 0;
const nextId = (prefix: string): string => {
  idCounter += 1;
  return `${prefix}-${idCounter}`;
};

const DEFAULT_COLOR_FIELDS = {
  color: { r: 0.9, g: 0.55, b: 0.35 },
  hueRange: 30,
  satRange: 0.35,
  lumRange: 0.35,
  feather: 0.5,
} as const;

/** Fresh mask with valid geometry so it survives contract normalization. */
export function createDefaultMask(kind: MaskKind, index: number): MaskData {
  const base = {
    id: nextId('mask'),
    name: `${kind[0].toUpperCase()}${kind.slice(1)} ${index + 1}`,
    enabled: true,
    blend: 'add' as const,
    opacity: 1,
    inverted: false,
  };
  switch (kind) {
    case 'brush':
      return {
        ...base,
        kind,
        strokes: [{ points: [{ x: 0.5, y: 0.5 }], radius: 0.15, hardness: 0.5, flow: 1 }],
      };
    case 'linear':
      return { ...base, kind, start: { x: 0.5, y: 0.1 }, end: { x: 0.5, y: 0.9 }, feather: 0.5 };
    case 'radial':
      return {
        ...base,
        kind,
        center: { x: 0.5, y: 0.5 },
        radiusX: 0.25,
        radiusY: 0.25,
        rotation: 0,
        feather: 0.5,
      };
    case 'luminance':
      return { ...base, kind, lo: 0.5, hi: 1, feather: 0.3 };
    case 'color':
      return { ...base, kind, ...DEFAULT_COLOR_FIELDS };
    default:
      return { ...base, kind: 'color', ...DEFAULT_COLOR_FIELDS };
  }
}

export function createDefaultGroup(index: number): LocalAdjustmentGroup {
  return {
    id: nextId('group'),
    name: `Adjustment ${index + 1}`,
    enabled: true,
    masks: [],
    adjustment: {},
    opacity: 1,
    blend: 'add',
  };
}

function countDroppedOnImport(value: unknown): { masks: number; strokes: number; points: number } {
  const totals = { masks: 0, strokes: 0, points: 0 };
  if (!value || typeof value !== 'object' || Array.isArray(value)) return totals;
  const groups = (value as { groups?: unknown }).groups;
  if (!Array.isArray(groups)) return totals;
  const keptGroupIds = new Set<string>();
  const keptMaskIds = new Set<string>();
  for (const group of groups.slice(0, MAX_LOCAL_GROUPS)) {
    if (!group || typeof group !== 'object' || Array.isArray(group)) continue;
    const id = (group as { id?: unknown }).id;
    if (typeof id === 'string' && keptGroupIds.has(id)) continue;
    if (typeof id === 'string') keptGroupIds.add(id);
    const { masks, dropped } = normalizeMasksDetailed((group as { masks?: unknown }).masks);
    totals.masks += dropped.masks;
    totals.strokes += dropped.strokes;
    totals.points += dropped.points;
    for (const mask of masks) {
      if (keptMaskIds.has(mask.id)) continue;
      keptMaskIds.add(mask.id);
    }
  }
  return totals;
}

export type LensPaintMode = 'subject' | 'defocus' | 'erase';

export type MatteStatus = 'idle' | 'loading' | 'running' | 'ready' | 'error';
export type MatteView = 'cutout' | 'alpha' | 'edges';
export type MatteFailure =
  | 'network'
  | 'integrity'
  | 'unsupported'
  | 'runtime'
  | null;

/** Per-photo matte kept in memory so switching photos never leaks a matte. */
export interface MatteSnapshot {
  alpha: Uint8Array;
  lowAlpha: Uint8Array | null;
  width: number;
  height: number;
  view: MatteView;
  zoom: 100 | 400;
}

/** Photos whose matte stays cached; oldest is dropped first. */
export const MATTE_CACHE_LIMIT = 8;

export interface MaskUiStore {
  local: LocalAdjustmentState;
  selectedGroupId: string | null;
  selectedMaskId: string | null;
  notice: string | null;
  /** Lens blur subject-focus brush shared by the panel and the viewport overlay. */
  lensPaintMode: LensPaintMode;
  lensBrushRadius: number;
  setLensPaintMode: (mode: LensPaintMode) => void;
  setLensBrushRadius: (radius: number) => void;
  /** Auto subject matte (WO-HF-01 Step 1); lives in memory, regenerable. */
  matteStatus: MatteStatus;
  /** Download progress 0..1 while the lazy weights load; null otherwise. */
  matteProgress: number | null;
  /** P0.1 — which pipeline stage is running (`download`, `create`, `infer`, …). */
  mattePhase: MatteWorkerPhase | null;
  /** P0.1 — bytes transferred for the current download/cache phase. */
  matteTransfer: { loaded: number; total: number } | null;
  /** P0.1 — per-stage timings of the last run (panel diagnostics). */
  matteTimings: MatteStageTimings | null;
  /** Model id + provider the last run used. */
  matteModel: {
    id: string;
    provider: 'webgpu' | 'wasm';
    sessionReused: boolean;
    retryCrops?: number;
  } | null;
  matteError: string | null;
  matteFailure: MatteFailure;
  /** Edge-refined alpha at the editor working resolution. */
  matteAlpha: Uint8Array | null;
  /** Raw low-res model alpha, the base for recomposition after manual refinement. */
  matteLowAlpha: Uint8Array | null;
  /** Working resolution of `matteAlpha` (the guide size, or the model grid without a guide). */
  matteWidth: number;
  matteHeight: number;
  /** Identity counter so previews recompute when a new alpha lands. */
  matteVersion: number;
  /** User-selected model id from the capability-gated dropdown (null = device default). */
  selectedMatteModelId: string | null;
  /** Currently resident model id in the worker session (null = unloaded). */
  loadedMatteModelId: string | null;
  setSelectedMatteModelId: (id: string | null) => void;
  setLoadedMatteModelId: (id: string | null) => void;
  matteZoom: 100 | 400;
  matteView: MatteView;
  matteInspectorOpen: boolean;
  /** While refining, Focus/Defocus/Eraser strokes edit the matte, not the depth guide. */
  matteRefining: boolean;
  /** Photo key owning the live matte (`workspaceKey` or `sourceUrl`). */
  mattePhotoKey: string | null;
  /** Matte per photo; independent of the lens blur state that lives in history. */
  matteByPhoto: Record<string, MatteSnapshot>;
  mattePhotoOrder: string[];
  activateMattePhoto: (key: string | null) => void;
  forgetMattePhoto: (key: string) => void;
  beginMatte: () => void;
  setMatteProgress: (progress: number | null, transfer?: { loaded: number; total: number } | null) => void;
  setMattePhase: (phase: MatteWorkerPhase | null) => void;
  setMatteTimings: (timings: MatteStageTimings | null, model?: MaskUiStore['matteModel']) => void;
  setMatteRunning: () => void;
  setMatteAlpha: (
    alpha: Uint8Array | null,
    meta?: { width: number; height: number; lowAlpha?: Uint8Array | null },
  ) => void;
  setMatteFailure: (failure: MatteFailure, message: string) => void;
  clearMatte: () => void;
  setMatteZoom: (zoom: 100 | 400) => void;
  setMatteView: (view: MatteView) => void;
  setMatteInspectorOpen: (open: boolean) => void;
  setMatteRefining: (refining: boolean) => void;
  setLocal: (local: LocalAdjustmentState) => void;
  setEnabled: (enabled: boolean) => void;
  importLocal: (value: unknown) => void;
  addGroup: () => void;
  removeGroup: (groupId: string) => void;
  selectGroup: (groupId: string) => void;
  updateGroup: (groupId: string, patch: Partial<Omit<LocalAdjustmentGroup, 'id'>>) => void;
  setGroupAdjustment: (groupId: string, key: LocalAdjustmentKey, value: number | null) => void;
  addMask: (groupId: string, kind: MaskKind) => void;
  removeMask: (groupId: string, maskId: string) => void;
  selectMask: (maskId: string | null) => void;
  updateMask: (groupId: string, maskId: string, patch: Partial<MaskData>) => void;
  setMaskEnabled: (groupId: string, maskId: string, enabled: boolean) => void;
  setMaskInverted: (groupId: string, maskId: string, inverted: boolean) => void;
  setMaskBlend: (groupId: string, maskId: string, blend: MaskData['blend']) => void;
  setMaskOpacity: (groupId: string, maskId: string, opacity: number) => void;
  clearNotice: () => void;
}

const emptyLocal: LocalAdjustmentState = { enabled: false, groups: [] };

export const useMaskUiStore = create<MaskUiStore>((set, get) => {
  const patchGroup = (
    groupId: string,
    patch: (group: LocalAdjustmentGroup) => LocalAdjustmentGroup,
  ) =>
    set((store) => ({
      local: {
        ...store.local,
        groups: store.local.groups.map((group) => (group.id === groupId ? patch(group) : group)),
      },
    }));

  return {
    local: emptyLocal,
    selectedGroupId: null,
    selectedMaskId: null,
    notice: null,
    lensPaintMode: 'subject',
    lensBrushRadius: 0.12,
    setLensPaintMode: (mode) => set({ lensPaintMode: mode }),
    setLensBrushRadius: (radius) =>
      set({ lensBrushRadius: Math.min(0.4, Math.max(0.02, radius)) }),
    matteStatus: 'idle',
    matteProgress: null,
    mattePhase: null,
    matteTransfer: null,
    matteTimings: null,
    matteModel: null,
    matteError: null,
    matteFailure: null,
    matteAlpha: null,
    matteLowAlpha: null,
    matteWidth: DEFAULT_MATTE_GRID_SIZE,
    matteHeight: DEFAULT_MATTE_GRID_SIZE,
    matteVersion: 0,
    selectedMatteModelId: null,
    loadedMatteModelId: null,
    setSelectedMatteModelId: (id) => set({ selectedMatteModelId: id }),
    setLoadedMatteModelId: (id) => set({ loadedMatteModelId: id }),
    matteZoom: 100,
    matteView: 'cutout',
    matteInspectorOpen: false,
    matteRefining: false,
    mattePhotoKey: null,
    matteByPhoto: {},
    mattePhotoOrder: [],
    activateMattePhoto: (key) =>
      set((store) => {
        if (store.mattePhotoKey === key) return {};
        // Stash the live matte under the photo that produced it, then restore
        // or clear for the photo being opened: no mask may cross photos.
        let matteByPhoto = store.matteByPhoto;
        let mattePhotoOrder = store.mattePhotoOrder;
        const previous = store.mattePhotoKey;
        if (previous && store.matteAlpha) {
          matteByPhoto = {
            ...matteByPhoto,
            [previous]: {
              alpha: store.matteAlpha,
              lowAlpha: store.matteLowAlpha,
              width: store.matteWidth,
              height: store.matteHeight,
              view: store.matteView,
              zoom: store.matteZoom,
            },
          };
          mattePhotoOrder = [...mattePhotoOrder.filter((entry) => entry !== previous), previous];
          while (mattePhotoOrder.length > MATTE_CACHE_LIMIT) {
            const dropped = mattePhotoOrder[0];
            mattePhotoOrder = mattePhotoOrder.slice(1);
            const trimmed = { ...matteByPhoto };
            delete trimmed[dropped];
            matteByPhoto = trimmed;
          }
        }
        if (!key) {
          return {
            matteByPhoto,
            mattePhotoOrder,
            mattePhotoKey: null,
            matteAlpha: null,
            matteLowAlpha: null,
            matteStatus: 'idle' as MatteStatus,
            matteProgress: null,
            mattePhase: null,
            matteTransfer: null,
            matteError: null,
            matteFailure: null,
            matteInspectorOpen: false,
          };
        }
        const restored = matteByPhoto[key];
        const next: Partial<MaskUiStore> = {
          matteByPhoto,
          mattePhotoOrder,
          mattePhotoKey: key,
          matteAlpha: restored?.alpha ?? null,
          matteLowAlpha: restored?.lowAlpha ?? null,
          matteWidth: restored?.width ?? DEFAULT_MATTE_GRID_SIZE,
          matteHeight: restored?.height ?? DEFAULT_MATTE_GRID_SIZE,
          matteView: restored?.view ?? store.matteView,
          matteZoom: restored?.zoom ?? store.matteZoom,
          matteStatus: restored ? ('ready' as MatteStatus) : ('idle' as MatteStatus),
          matteProgress: null,
          mattePhase: null,
          matteTransfer: null,
          matteError: null,
          matteFailure: null,
          matteInspectorOpen: !!restored,
          matteRefining: false,
        };
        return next;
      }),
    forgetMattePhoto: (key) =>
      set((store) => {
        const matteByPhoto = { ...store.matteByPhoto };
        delete matteByPhoto[key];
        return { matteByPhoto, mattePhotoOrder: store.mattePhotoOrder.filter((entry) => entry !== key) };
      }),
    beginMatte: () =>
      set({
        matteStatus: 'loading',
        matteProgress: null,
        mattePhase: 'cache',
        matteTransfer: null,
        matteError: null,
        matteFailure: null,
      }),
    setMatteProgress: (progress, transfer) =>
      set({ matteProgress: progress, ...(transfer === undefined ? {} : { matteTransfer: transfer }) }),
    setMattePhase: (phase) => set({ mattePhase: phase }),
    setMatteTimings: (timings, model) =>
      set(model === undefined ? { matteTimings: timings } : { matteTimings: timings, matteModel: model }),
    setMatteRunning: () => set({ matteStatus: 'running', matteProgress: null, mattePhase: 'infer' }),
    setMatteAlpha: (alpha, meta) =>
      set((store) => ({
        matteAlpha: alpha,
        matteLowAlpha: alpha ? (meta?.lowAlpha ?? null) : null,
        matteWidth: alpha ? (meta?.width ?? DEFAULT_MATTE_GRID_SIZE) : DEFAULT_MATTE_GRID_SIZE,
        matteHeight: alpha ? (meta?.height ?? DEFAULT_MATTE_GRID_SIZE) : DEFAULT_MATTE_GRID_SIZE,
        matteStatus: alpha ? 'ready' : 'idle',
        matteProgress: null,
        mattePhase: null,
        matteTransfer: null,
        matteError: null,
        matteFailure: null,
        matteVersion: alpha ? store.matteVersion + 1 : store.matteVersion,
        matteInspectorOpen: alpha ? true : store.matteInspectorOpen,
        matteRefining: alpha ? store.matteRefining : false,
      })),
    setMatteFailure: (failure, message) =>
      set({
        matteStatus: 'error',
        matteProgress: null,
        mattePhase: null,
        matteTransfer: null,
        matteFailure: failure,
        matteError: message,
      }),
    clearMatte: () =>
      set({
        matteStatus: 'idle',
        matteProgress: null,
        mattePhase: null,
        matteTransfer: null,
        matteTimings: null,
        matteModel: null,
        matteError: null,
        matteFailure: null,
        matteAlpha: null,
        matteLowAlpha: null,
        matteWidth: DEFAULT_MATTE_GRID_SIZE,
        matteHeight: DEFAULT_MATTE_GRID_SIZE,
        matteInspectorOpen: false,
        matteRefining: false,
      }),
    setMatteZoom: (zoom) => set({ matteZoom: zoom }),
    setMatteView: (view) => set({ matteView: view }),
    setMatteInspectorOpen: (open) => set({ matteInspectorOpen: open }),
    setMatteRefining: (refining) => set({ matteRefining: refining }),

    setLocal: (local) =>
      set((store) => {
        const groups = local.groups;
        const selectedGroupId = groups.some((group) => group.id === store.selectedGroupId)
          ? store.selectedGroupId
          : (groups[0]?.id ?? null);
        const selected = groups.find((group) => group.id === selectedGroupId);
        const selectedMaskId = selected?.masks.some((mask) => mask.id === store.selectedMaskId)
          ? store.selectedMaskId
          : (selected?.masks[0]?.id ?? null);
        return { local, selectedGroupId, selectedMaskId };
      }),

    setEnabled: (enabled) => set((store) => ({ local: { ...store.local, enabled } })),

    importLocal: (value) => {
      const local = normalizeLocalAdjustments(value);
      const dropped = countDroppedOnImport(value);
      const parts = [
        dropped.masks > 0 ? `${dropped.masks} masks` : '',
        dropped.strokes > 0 ? `${dropped.strokes} brush strokes` : '',
        dropped.points ? `${dropped.points} stroke points` : '',
      ].filter(Boolean);
      get().setLocal(local);
      set({
        notice:
          parts.length > 0
            ? `Imported with capacity limits — dropped ${parts.join(', ')}.`
            : null,
      });
    },

    addGroup: () => {
      const store = get();
      if (store.local.groups.length >= MAX_LOCAL_GROUPS) {
        set({ notice: `Local adjustments are limited to ${MAX_LOCAL_GROUPS} groups.` });
        return;
      }
      const group = createDefaultGroup(store.local.groups.length);
      set({
        local: { enabled: true, groups: [...store.local.groups, group] },
        selectedGroupId: group.id,
        selectedMaskId: null,
        notice: null,
      });
    },

    removeGroup: (groupId) =>
      set((store) => {
        const groups = store.local.groups.filter((group) => group.id !== groupId);
        const selectedGroupId =
          store.selectedGroupId === groupId ? (groups[0]?.id ?? null) : store.selectedGroupId;
        const selected = groups.find((group) => group.id === selectedGroupId);
        return {
          local: { enabled: groups.length > 0 && store.local.enabled, groups },
          selectedGroupId,
          selectedMaskId:
            selected?.masks.some((mask) => mask.id === store.selectedMaskId)
              ? store.selectedMaskId
              : (selected?.masks[0]?.id ?? null),
        };
      }),

    selectGroup: (groupId) =>
      set((store) => {
        const group = store.local.groups.find((candidate) => candidate.id === groupId);
        return {
          selectedGroupId: groupId,
          selectedMaskId: group?.masks[0]?.id ?? null,
        };
      }),

    updateGroup: (groupId, patch) => patchGroup(groupId, (group) => ({ ...group, ...patch })),

    setGroupAdjustment: (groupId, key, value) =>
      patchGroup(groupId, (group) => {
        const adjustment = { ...group.adjustment };
        if (value === null || !Number.isFinite(value)) delete adjustment[key];
        else adjustment[key] = value;
        return { ...group, adjustment };
      }),

    addMask: (groupId, kind) => {
      const store = get();
      const group = store.local.groups.find((candidate) => candidate.id === groupId);
      if (!group) return;
      if (group.masks.length >= MAX_MASKS) {
        set({ notice: `Each group is limited to ${MAX_MASKS} masks. Delete one first.` });
        return;
      }
      const mask = createDefaultMask(kind, group.masks.length);
      patchGroup(groupId, (current) => ({ ...current, masks: [...current.masks, mask] }));
      set({ selectedMaskId: mask.id, notice: null });
    },

    removeMask: (groupId, maskId) =>
      set((store) => {
        const groups = store.local.groups.map((group) =>
          group.id === groupId
            ? { ...group, masks: group.masks.filter((mask) => mask.id !== maskId) }
            : group,
        );
        const group = groups.find((candidate) => candidate.id === groupId);
        return {
          local: { ...store.local, groups },
          selectedMaskId:
            store.selectedMaskId === maskId
              ? (group?.masks[0]?.id ?? null)
              : store.selectedMaskId,
        };
      }),

    selectMask: (maskId) => set({ selectedMaskId: maskId }),

    updateMask: (groupId, maskId, patch) =>
      patchGroup(groupId, (group) => ({
        ...group,
        masks: group.masks.map((mask) =>
          mask.id === maskId ? ({ ...mask, ...patch } as MaskData) : mask,
        ),
      })),

    setMaskEnabled: (groupId, maskId, enabled) =>
      get().updateMask(groupId, maskId, { enabled }),

    setMaskInverted: (groupId, maskId, inverted) =>
      get().updateMask(groupId, maskId, { inverted }),

    setMaskBlend: (groupId, maskId, blend) => get().updateMask(groupId, maskId, { blend }),

    setMaskOpacity: (groupId, maskId, opacity) =>
      get().updateMask(groupId, maskId, {
        opacity: Math.min(1, Math.max(0, opacity)),
      }),

    clearNotice: () => set({ notice: null }),
  };
});
