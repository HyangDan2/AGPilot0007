import type { MatteRunResult } from './matteClient';

/**
 * P0.1 item 8 — a matte result is reusable, and re-inference is explicit.
 *
 * Re-running the model on a photo that already has a valid matte is pure cost:
 * on a phone it is the same 4.4 MB graph, the same session build and the same
 * peak memory that made the second press dangerous. So a result is kept per
 * (photo, model) pair and `Auto subject` reuses it immediately; only the
 * `Regenerate` button throws it away and runs the model again.
 *
 * The cache is in memory only (alpha at the working resolution is ~1 MB, the
 * low-res base 100 KB at 320² / 256 KB at 512²), which is the same order as the
 * per-photo matte the store already keeps, and it is dropped with the photo.
 */

export interface MatteResultCacheEntry {
  alpha: Uint8Array;
  lowAlpha: Uint8Array;
  width: number;
  height: number;
  lowSize: number;
  modelId: string;
  photoKey: string;
  /** Model grid the alpha was computed on, for the panel's diagnostics. */
  grid: number;
  createdAt: number;
}

/** Photos whose matte result stays in this cache; oldest is dropped first. */
export const MATTE_RESULT_CACHE_LIMIT = 4;

const cache = new Map<string, MatteResultCacheEntry>();

export function matteResultKey(photoKey: string | null, modelId: string): string {
  return `${photoKey ?? 'none'}|${modelId}`;
}

export function readMatteResult(photoKey: string | null, modelId: string): MatteResultCacheEntry | null {
  if (!photoKey) return null;
  const key = matteResultKey(photoKey, modelId);
  const hit = cache.get(key);
  if (!hit) return null;
  // Refresh LRU position.
  cache.delete(key);
  cache.set(key, hit);
  return hit;
}

export function writeMatteResult(
  photoKey: string | null,
  modelId: string,
  result: Pick<MatteRunResult, 'alpha' | 'lowAlpha' | 'width' | 'height' | 'lowSize'>,
): MatteResultCacheEntry | null {
  if (!photoKey || result.alpha.length === 0) return null;
  const key = matteResultKey(photoKey, modelId);
  const entry: MatteResultCacheEntry = {
    alpha: result.alpha,
    lowAlpha: result.lowAlpha,
    width: result.width,
    height: result.height,
    lowSize: result.lowSize,
    modelId,
    photoKey,
    grid: result.lowSize,
    createdAt: Date.now(),
  };
  cache.delete(key);
  cache.set(key, entry);
  while (cache.size > MATTE_RESULT_CACHE_LIMIT) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
  return entry;
}

/** Drops every cached result for a photo (Clear subject / photo removal). */
export function dropMatteResults(photoKey: string | null): void {
  if (!photoKey) return;
  for (const [key, entry] of cache) {
    if (entry.photoKey === photoKey) cache.delete(key);
  }
}

export function clearMatteResults(): void {
  cache.clear();
}

export function matteResultCacheSize(): number {
  return cache.size;
}
