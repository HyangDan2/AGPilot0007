/**
 * WO-HF-04.1 · FIX-03 — what the local mask stage actually did.
 *
 * The correction work order asks for counts, not impressions: a slider must not
 * recompile alpha, must not rebuild a mask canvas and must not re-upload a
 * texture. Counting at the only two places that can do that work — the compiler
 * in `maskLayerRaster` and the uploader in `webglRenderer` — makes the claim
 * checkable from UAT (`window.__filmMaskMetrics`) and from unit tests, instead
 * of inferring it from timing.
 *
 * The object is a plain mutable counter on `globalThis` so the values survive a
 * hot reload and can be read from the browser console without importing a
 * module. Nothing here is persisted or sent anywhere.
 */
export interface MaskStageMetrics {
  /** Layer alpha buffers produced by `compileMaskLayer` (per layer). */
  alphaCompiles: number;
  /** Mask canvases rasterized from an alpha buffer (grid → RGBA canvas). */
  canvasBuilds: number;
  /** Mask textures uploaded with `texImage2D` by the renderer. */
  textureUploads: number;
  /** Mask textures deleted (plan shrink, photo switch, renderer teardown). */
  textureReleases: number;
  /** Stage plans built (uniform-only rebuilds included). */
  planBuilds: number;
  /** Compiled mask runtime cache hits. */
  runtimeCacheHits: number;
  /** WO-HF-04.2.1 (FIX-04) — object solves started (worker or inline). */
  objectSolves: number;
  /** Object coverage served from the async cache (no second cut). */
  objectSolveHits: number;
  /** Object answers dropped because they were stale (epoch/token). */
  objectSolveDiscards: number;
  /** Worker requests posted. */
  objectWorkerPosts: number;
  /** Worker requests that came back as an error or crash. */
  objectWorkerFaults: number;
}

const METRICS_KEY = '__filmMaskMetrics';

function readMetrics(): MaskStageMetrics {
  const scope = globalThis as unknown as Record<string, MaskStageMetrics | undefined>;
  let metrics = scope[METRICS_KEY];
  if (!metrics) {
    metrics = {
      alphaCompiles: 0,
      canvasBuilds: 0,
      textureUploads: 0,
      textureReleases: 0,
      planBuilds: 0,
      runtimeCacheHits: 0,
      objectSolves: 0,
      objectSolveHits: 0,
      objectSolveDiscards: 0,
      objectWorkerPosts: 0,
      objectWorkerFaults: 0,
    };
    scope[METRICS_KEY] = metrics;
  }
  return metrics;
}

export function maskStageMetrics(): MaskStageMetrics {
  return { ...readMetrics() };
}

export function recordAlphaCompiles(count = 1): void {
  if (count > 0) readMetrics().alphaCompiles += count;
}

export function recordCanvasBuild(count = 1): void {
  if (count > 0) readMetrics().canvasBuilds += count;
}

export function recordTextureUpload(count = 1): void {
  if (count > 0) readMetrics().textureUploads += count;
}

export function recordTextureReleases(count = 1): void {
  if (count > 0) readMetrics().textureReleases += count;
}

export function recordPlanBuild(count = 1): void {
  if (count > 0) readMetrics().planBuilds += count;
}

export function recordRuntimeCacheHit(count = 1): void {
  if (count > 0) readMetrics().runtimeCacheHits += count;
}

export function recordObjectSolve(count = 1): void {
  if (count > 0) readMetrics().objectSolves += count;
}

export function recordObjectSolveHit(count = 1): void {
  if (count > 0) readMetrics().objectSolveHits += count;
}

export function recordObjectSolveDiscard(count = 1): void {
  if (count > 0) readMetrics().objectSolveDiscards += count;
}

export function recordObjectWorkerPost(count = 1): void {
  if (count > 0) readMetrics().objectWorkerPosts += count;
}

export function recordObjectWorkerFault(count = 1): void {
  if (count > 0) readMetrics().objectWorkerFaults += count;
}

export function resetMaskStageMetrics(): void {
  const metrics = readMetrics();
  metrics.alphaCompiles = 0;
  metrics.canvasBuilds = 0;
  metrics.textureUploads = 0;
  metrics.textureReleases = 0;
  metrics.planBuilds = 0;
  metrics.runtimeCacheHits = 0;
  metrics.objectSolves = 0;
  metrics.objectSolveHits = 0;
  metrics.objectSolveDiscards = 0;
  metrics.objectWorkerPosts = 0;
  metrics.objectWorkerFaults = 0;
}
