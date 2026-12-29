import { create } from 'zustand';
import {
  EMPTY_SPOT_HEAL_STATE,
  MAX_SPOT_HEALS,
  normalizeSpotHealState,
  type SpotHealEntry,
  type SpotHealMode,
  type SpotHealPoint,
  type SpotHealState,
} from '../engine/local/spotHeal';

export const SPOT_HEAL_MIN_BRUSH_RADIUS = 0.005;
export const SPOT_HEAL_MAX_BRUSH_RADIUS = 0.2;
export const SPOT_HEAL_DEFAULT_BRUSH_RADIUS = 0.03;
export const SPOT_HEAL_DEFAULT_FEATHER = 0.5;
export const SPOT_HEAL_DEFAULT_OPACITY = 1;
const DEFAULT_SOURCE_OFFSET_MULTIPLIER = 2.4;

let spotCounter = 0;

function nextSpotId(existing: readonly SpotHealEntry[]): string {
  const used = new Set(existing.map((spot) => spot.id));
  let candidate = '';
  do {
    spotCounter += 1;
    candidate = `spot-${spotCounter}`;
  } while (used.has(candidate));
  return candidate;
}

function clampRange(value: number, min: number, max: number, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, value));
}

function clampPoint(
  point: SpotHealPoint,
  fallback: SpotHealPoint = { x: 0.5, y: 0.5 },
): SpotHealPoint {
  return {
    x: clampRange(point.x, 0, 1, fallback.x),
    y: clampRange(point.y, 0, 1, fallback.y),
  };
}

export interface SpotHealStoreState {
  state: SpotHealState;
  editing: boolean;
  activeMode: SpotHealMode;
  brushRadius: number;
  feather: number;
  opacity: number;
  selectedSpotId: string | null;

  setEditing: (editing: boolean) => void;
  setActiveMode: (mode: SpotHealMode) => void;
  setBrushRadius: (radius: number) => void;
  setFeather: (feather: number) => void;
  setOpacity: (opacity: number) => void;
  addSpot: (target: SpotHealPoint, source?: SpotHealPoint) => string | null;
  moveSpotTarget: (id: string, target: SpotHealPoint) => void;
  moveSpotSource: (id: string, source: SpotHealPoint) => void;
  deleteSpot: (id: string) => void;
  selectSpot: (id: string | null) => void;
  setEnabled: (enabled: boolean) => void;
  resetAll: () => void;
  loadState: (next?: Partial<SpotHealState> | null) => void;
}

export const useSpotHealStore = create<SpotHealStoreState>((set, get) => ({
  state: EMPTY_SPOT_HEAL_STATE,
  editing: false,
  activeMode: 'heal',
  brushRadius: SPOT_HEAL_DEFAULT_BRUSH_RADIUS,
  feather: SPOT_HEAL_DEFAULT_FEATHER,
  opacity: SPOT_HEAL_DEFAULT_OPACITY,
  selectedSpotId: null,

  setEditing: (editing) => set({ editing: Boolean(editing) }),

  setActiveMode: (mode) =>
    set({ activeMode: mode === 'clone' ? 'clone' : 'heal' }),

  setBrushRadius: (radius) =>
    set({
      brushRadius: clampRange(
        radius,
        SPOT_HEAL_MIN_BRUSH_RADIUS,
        SPOT_HEAL_MAX_BRUSH_RADIUS,
        SPOT_HEAL_DEFAULT_BRUSH_RADIUS,
      ),
    }),

  setFeather: (feather) =>
    set({
      feather: clampRange(feather, 0, 1, SPOT_HEAL_DEFAULT_FEATHER),
    }),

  setOpacity: (opacity) =>
    set({
      opacity: clampRange(opacity, 0, 1, SPOT_HEAL_DEFAULT_OPACITY),
    }),

  addSpot: (target, source) => {
    const current = get();
    if (current.state.spots.length >= MAX_SPOT_HEALS) {
      return null;
    }

    const clampedTarget = clampPoint(target);
    const defaultSource: SpotHealPoint = {
      x: clampRange(
        clampedTarget.x + current.brushRadius * DEFAULT_SOURCE_OFFSET_MULTIPLIER,
        0,
        1,
        clampedTarget.x,
      ),
      y: clampedTarget.y,
    };
    const clampedSource = source ? clampPoint(source, defaultSource) : defaultSource;
    const id = nextSpotId(current.state.spots);

    const entry: SpotHealEntry = {
      id,
      mode: current.activeMode,
      target: clampedTarget,
      source: clampedSource,
      radius: current.brushRadius,
      feather: current.feather,
      opacity: current.opacity,
      enabled: true,
    };

    set({
      state: {
        enabled: true,
        spots: [...current.state.spots, entry],
      },
      selectedSpotId: id,
    });

    return id;
  },

  moveSpotTarget: (id, target) =>
    set((current) => {
      const idx = current.state.spots.findIndex((spot) => spot.id === id);
      if (idx < 0) return current;
      const existing = current.state.spots[idx];
      const nextTarget = clampPoint(target, existing.target);
      const nextSpots = current.state.spots.slice();
      nextSpots[idx] = { ...existing, target: nextTarget };
      return {
        state: {
          ...current.state,
          spots: nextSpots,
        },
      };
    }),

  moveSpotSource: (id, source) =>
    set((current) => {
      const idx = current.state.spots.findIndex((spot) => spot.id === id);
      if (idx < 0) return current;
      const existing = current.state.spots[idx];
      const nextSource = clampPoint(source, existing.source);
      const nextSpots = current.state.spots.slice();
      nextSpots[idx] = { ...existing, source: nextSource };
      return {
        state: {
          ...current.state,
          spots: nextSpots,
        },
      };
    }),

  deleteSpot: (id) =>
    set((current) => {
      const nextSpots = current.state.spots.filter((spot) => spot.id !== id);
      if (nextSpots.length === current.state.spots.length) return current;
      return {
        state: {
          ...current.state,
          spots: nextSpots,
        },
        selectedSpotId: current.selectedSpotId === id ? null : current.selectedSpotId,
      };
    }),

  selectSpot: (id) =>
    set((current) => {
      if (id === null) return { selectedSpotId: null };
      const exists = current.state.spots.some((spot) => spot.id === id);
      return { selectedSpotId: exists ? id : null };
    }),

  setEnabled: (enabled) =>
    set((current) => ({
      state: {
        ...current.state,
        enabled: Boolean(enabled),
      },
    })),

  resetAll: () =>
    set({
      state: EMPTY_SPOT_HEAL_STATE,
      selectedSpotId: null,
    }),

  loadState: (next) =>
    set((current) => {
      const normalized = normalizeSpotHealState(next);
      const keepSelection =
        current.selectedSpotId !== null &&
        normalized.spots.some((spot) => spot.id === current.selectedSpotId);
      return {
        state: normalized,
        selectedSpotId: keepSelection ? current.selectedSpotId : null,
      };
    }),
}));
