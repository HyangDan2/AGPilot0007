import type { DepthField } from './depthInference';

/**
 * WO-HF-02 · WO-04 — depth field cache: inference is per photo, not per edit.
 *
 * The depth model costs ~2 s and a few hundred MB of session memory, while
 * aperture, bokeh shape, blur amount and the focus sliders only re-map a field
 * that does not change. So the field is cached per (photo, model, grid) and the
 * planner reads it from here; changing the aperture or bokeh can never trigger
 * another inference. Same shape as the matte result cache (in memory, per photo,
 * LRU by photo).
 */

export interface DepthResultCacheEntry {
  field: DepthField;
  modelId: string;
  /** Grid long edge the model ran at. */
  grid: number;
  photoKey: string;
  inferMs: number;
  createdAt: number;
}

/** Photos whose depth field stays cached; oldest is dropped first. */
export const DEPTH_RESULT_CACHE_LIMIT = 4;

const cache = new Map<string, DepthResultCacheEntry>();

export function depthResultKey(photoKey: string | null, modelId: string, grid: number): string {
  return `${photoKey ?? 'none'}|${modelId}|${grid}`;
}

export function readDepthResult(
  photoKey: string | null,
  modelId: string,
  grid: number,
): DepthResultCacheEntry | null {
  if (!photoKey) return null;
  const key = depthResultKey(photoKey, modelId, grid);
  const hit = cache.get(key);
  if (!hit) return null;
  cache.delete(key);
  cache.set(key, hit);
  return hit;
}

export function writeDepthResult(
  photoKey: string | null,
  modelId: string,
  grid: number,
  field: DepthField,
  inferMs = 0,
): DepthResultCacheEntry | null {
  if (!photoKey || field.data.length === 0) return null;
  const key = depthResultKey(photoKey, modelId, grid);
  const entry: DepthResultCacheEntry = {
    field,
    modelId,
    grid,
    photoKey,
    inferMs,
    createdAt: Date.now(),
  };
  cache.delete(key);
  cache.set(key, entry);
  while (cache.size > DEPTH_RESULT_CACHE_LIMIT) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
  return entry;
}

/** Drops every cached field for a photo (Clear depth / photo removal). */
export function dropDepthResults(photoKey: string | null): void {
  if (!photoKey) return;
  for (const [key, entry] of cache) {
    if (entry.photoKey === photoKey) cache.delete(key);
  }
}

export function clearDepthResults(): void {
  cache.clear();
}

export function depthResultCacheSize(): number {
  return cache.size;
}
