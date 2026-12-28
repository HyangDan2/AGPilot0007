import { create } from 'zustand';

export type PhotoFlag = 'none' | 'pick' | 'reject';
export type ColorLabel = 'none' | 'red' | 'yellow' | 'green' | 'blue' | 'purple';

export interface PhotoCullingMeta {
  rating: number;
  flag: PhotoFlag;
  colorLabel: ColorLabel;
}

export interface CullingFilter {
  minRating: number;
  flag: 'all' | PhotoFlag;
  colorLabel: 'all' | ColorLabel;
  query: string;
}

export const CULLING_STORAGE_KEY = 'hd2lab_film_studio_culling_v1';

export const DEFAULT_CULLING_META: PhotoCullingMeta = {
  rating: 0,
  flag: 'none',
  colorLabel: 'none',
};

export const DEFAULT_CULLING_FILTER: CullingFilter = {
  minRating: 0,
  flag: 'all',
  colorLabel: 'all',
  query: '',
};

const VALID_FLAGS = new Set<PhotoFlag>(['none', 'pick', 'reject']);
const VALID_COLOR_LABELS = new Set<ColorLabel>([
  'none',
  'red',
  'yellow',
  'green',
  'blue',
  'purple',
]);

function clampRating(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(5, Math.round(value)));
}

function normalizeMeta(raw: unknown): PhotoCullingMeta {
  if (!raw || typeof raw !== 'object') {
    return { ...DEFAULT_CULLING_META };
  }
  const obj = raw as Record<string, unknown>;
  const rating = typeof obj.rating === 'number' ? clampRating(obj.rating) : 0;
  const flag: PhotoFlag =
    typeof obj.flag === 'string' && VALID_FLAGS.has(obj.flag as PhotoFlag)
      ? (obj.flag as PhotoFlag)
      : 'none';
  const colorLabel: ColorLabel =
    typeof obj.colorLabel === 'string' && VALID_COLOR_LABELS.has(obj.colorLabel as ColorLabel)
      ? (obj.colorLabel as ColorLabel)
      : 'none';
  return { rating, flag, colorLabel };
}

function loadStoredMeta(): Record<string, PhotoCullingMeta> {
  try {
    const raw = localStorage.getItem(CULLING_STORAGE_KEY);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const result: Record<string, PhotoCullingMeta> = {};
    for (const [photoId, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof photoId === 'string' && photoId.length > 0) {
        result[photoId] = normalizeMeta(value);
      }
    }
    return result;
  } catch {
    return {};
  }
}

function saveStoredMeta(metaByPhoto: Record<string, PhotoCullingMeta>): void {
  try {
    localStorage.setItem(CULLING_STORAGE_KEY, JSON.stringify(metaByPhoto));
  } catch {
    // Storage may be unavailable or full; current session still works.
  }
}

export interface CullingState {
  metaByPhoto: Record<string, PhotoCullingMeta>;
  filter: CullingFilter;
  setRating: (photoId: string, rating: number) => void;
  setFlag: (photoId: string, flag: PhotoFlag) => void;
  setColorLabel: (photoId: string, label: ColorLabel) => void;
  setFilter: (patch: Partial<CullingFilter>) => void;
  resetFilter: () => void;
  getMeta: (photoId: string) => PhotoCullingMeta;
}

export const useCullingStore = create<CullingState>((set, get) => ({
  metaByPhoto: loadStoredMeta(),
  filter: { ...DEFAULT_CULLING_FILTER },

  setRating: (photoId, rating) => {
    const clamped = clampRating(rating);
    const current = get().metaByPhoto[photoId] ?? DEFAULT_CULLING_META;
    const nextMeta: PhotoCullingMeta = { ...current, rating: clamped };
    const metaByPhoto = { ...get().metaByPhoto, [photoId]: nextMeta };
    saveStoredMeta(metaByPhoto);
    set({ metaByPhoto });
  },

  setFlag: (photoId, flag) => {
    const validFlag: PhotoFlag = VALID_FLAGS.has(flag) ? flag : 'none';
    const current = get().metaByPhoto[photoId] ?? DEFAULT_CULLING_META;
    const nextMeta: PhotoCullingMeta = { ...current, flag: validFlag };
    const metaByPhoto = { ...get().metaByPhoto, [photoId]: nextMeta };
    saveStoredMeta(metaByPhoto);
    set({ metaByPhoto });
  },

  setColorLabel: (photoId, label) => {
    const validLabel: ColorLabel = VALID_COLOR_LABELS.has(label) ? label : 'none';
    const current = get().metaByPhoto[photoId] ?? DEFAULT_CULLING_META;
    const nextMeta: PhotoCullingMeta = { ...current, colorLabel: validLabel };
    const metaByPhoto = { ...get().metaByPhoto, [photoId]: nextMeta };
    saveStoredMeta(metaByPhoto);
    set({ metaByPhoto });
  },

  setFilter: (patch) => {
    const prev = get().filter;
    const next: CullingFilter = {
      ...prev,
      ...patch,
      minRating: patch.minRating !== undefined ? clampRating(patch.minRating) : prev.minRating,
    };
    set({ filter: next });
  },

  resetFilter: () => {
    set({ filter: { ...DEFAULT_CULLING_FILTER } });
  },

  getMeta: (photoId) => {
    return get().metaByPhoto[photoId] ?? { ...DEFAULT_CULLING_META };
  },
}));

export function filterWorkspaceEntries<T extends { id: string; name: string }>(
  entries: T[],
  metaByPhoto: Record<string, PhotoCullingMeta>,
  filter: CullingFilter
): T[] {
  const query = filter.query.trim().toLowerCase();
  const minRating = clampRating(filter.minRating);

  return entries.filter((entry) => {
    const meta = metaByPhoto[entry.id] ?? DEFAULT_CULLING_META;

    if (minRating > 0 && meta.rating < minRating) {
      return false;
    }
    if (filter.flag !== 'all' && meta.flag !== filter.flag) {
      return false;
    }
    if (filter.colorLabel !== 'all' && meta.colorLabel !== filter.colorLabel) {
      return false;
    }
    if (query.length > 0 && !entry.name.toLowerCase().includes(query)) {
      return false;
    }
    return true;
  });
}
