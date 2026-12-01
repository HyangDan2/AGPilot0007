/**
 * WO-HF-02 · WO-05 follow-up — what makes a lens plan reusable.
 *
 * The viewport keeps the plan it built for the last frame so a slider drag does
 * not re-plan (and re-upload the CoC field) dozens of times per second. The key
 * is the *identity* of every input the plan was derived from:
 *
 *  - the lens state object (a new state object = a new plan),
 *  - the preview surface size and the renderer's texture ceiling,
 *  - the composed subject matte buffer,
 *  - the depth field's pixel buffer.
 *
 * The matte and the depth field are in the key because the focus plane is
 * derived from them whenever the user has not set a manual focus point: a matte
 * that arrives after `Analyze depth` (the `Auto subject` flow) has to invalidate
 * the scene-focus plan the viewport built while there was no matte, or the
 * preview would keep the old plane until some unrelated edit. Keeping the
 * comparison here rather than inline in the viewport is what lets a unit test
 * pin that behaviour down.
 */
import type { LensBlurPlan } from '../../engine/contracts/lensBlur';

export interface LensStageCacheKey {
  width: number;
  height: number;
  maxTextureSize: number;
  /** Identity of the composed matte (`null` while the photo has none). */
  alpha: Uint8Array | null;
  /** Identity of the depth field's data (`null` while the photo has none). */
  depth: Float32Array | null;
}

export interface LensStageCacheEntry<State = unknown> extends LensStageCacheKey {
  state: State;
  plan: LensBlurPlan | null;
}

export interface LensStageRequest<State = unknown> extends LensStageCacheKey {
  state: State;
}

/** True when the cached plan was built from exactly these inputs. */
export function lensStageCacheMatches<State>(
  cache: LensStageCacheEntry<State> | null,
  request: LensStageRequest<State>,
): cache is LensStageCacheEntry<State> {
  if (!cache) return false;
  return (
    cache.state === request.state &&
    cache.width === request.width &&
    cache.height === request.height &&
    cache.maxTextureSize === request.maxTextureSize &&
    cache.alpha === request.alpha &&
    cache.depth === request.depth
  );
}
