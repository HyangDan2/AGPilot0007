/**
 * WO-HF-04.3 — the semantic solve off the main thread.
 *
 * The rasterizer compiles a layer synchronously, so it cannot await a model. The
 * shape is the one HF-04.2.1 established for object cuts:
 *
 *  - one solve per **photo + grid** (the class maps do not depend on which
 *    categories the user picked, on Confidence, or on the projection),
 *  - a miss returns `solving` and the layer compiles as *pending* (empty, with a
 *    flag the panel shows) — the photo stays interactive,
 *  - a hit returns the six class maps and every layer/threshold change is then a
 *    cheap re-threshold,
 *  - only the latest request per key is applied and only in the current epoch, so
 *    a photo switch or Cancel drops an answer that is already in flight,
 *  - a failure is recorded and Retry drops the entry and asks again.
 *
 * Without a registered scheduler (unit tests, happy-dom) the job runs inline
 * through the same inference module, so there is no test-only branch in product
 * code.
 */
import { semanticMapKey, type SemanticClassMaps, type SemanticFailure, type SemanticGrid, type SemanticPixels, type SemanticSolveStats } from './semanticInference';
import { SEMANTIC_MODEL } from './semanticModel';

/** Solved photos kept in memory (each ≈ 3.5 MB at a 384 px short side). */
const ENTRY_LIMIT = 3;

export type SemanticSolveState = 'idle' | 'solving' | 'ready' | 'failed';

export interface SemanticCoverageJob {
  key: string;
  photoKey: string | null;
  grid: SemanticGrid;
  pixels: SemanticPixels | null;
  modelId: string;
}

export interface SemanticCoverageEntry {
  state: SemanticSolveState;
  maps: SemanticClassMaps | null;
  stats: SemanticSolveStats | null;
  failure: SemanticFailure;
  grid: SemanticGrid;
  message: string | null;
}

export type SemanticSolveScheduler = (job: SemanticCoverageJob, epoch: number, token: number) => void;

const entries = new Map<string, SemanticCoverageEntry>();
const order: string[] = [];
const pending = new Map<string, { job: SemanticCoverageJob; token: number }>();

let scheduler: SemanticSolveScheduler | null = null;
let epoch = 0;
let counter = 0;
let revision = 0;
let notifyHandler: (() => void) | null = null;

export function setSemanticSolveScheduler(next: SemanticSolveScheduler | null): void {
  scheduler = next;
}

export function setSemanticSolveListener(handler: (() => void) | null): void {
  notifyHandler = handler;
}

function notify(): void {
  revision += 1;
  const handler = notifyHandler;
  if (!handler) return;
  // A compile can start a solve from inside a React render; bump the store after
  // that render instead of during it (same rule as the object solve).
  queueMicrotask(handler);
}

/** Bumps whenever a semantic answer changes state (compile-cache identity). */
export function semanticSolveRevision(): number {
  return revision;
}

function remember(key: string, entry: SemanticCoverageEntry): void {
  entries.set(key, entry);
  order.push(key);
  while (order.length > ENTRY_LIMIT) {
    const oldest = order.shift();
    if (oldest === undefined) break;
    entries.delete(oldest);
  }
}

function failedEntry(grid: SemanticGrid, failure: SemanticFailure, message: string | null): SemanticCoverageEntry {
  return { state: 'failed', maps: null, stats: null, failure, grid, message };
}

/**
 * Starts (or resolves) the class maps for one photo. The caller passes the photo
 * pixels only when it has them; a null buffer fails typed instead of running a
 * model on nothing.
 */
export function requestSemanticCoverage(job: SemanticCoverageJob): SemanticCoverageEntry {
  const existing = entries.get(job.key);
  if (existing && existing.state === 'ready' && existing.maps) return existing;
  if (existing && (existing.state === 'solving' || existing.state === 'failed')) return existing;
  if (!job.pixels) {
    const entry = failedEntry(job.grid, 'no-pixels', 'The photo cannot be read on this device.');
    remember(job.key, entry);
    return entry;
  }
  const entry: SemanticCoverageEntry = {
    state: 'solving',
    maps: null,
    stats: null,
    failure: 'none',
    grid: job.grid,
    message: null,
  };
  remember(job.key, entry);
  counter += 1;
  const token = counter;
  pending.set(job.key, { job, token });
  const requestEpoch = epoch;
  if (scheduler) {
    scheduler(job, requestEpoch, token);
    return entry;
  }
  // Inline fallback: run the real graph through the dynamic import path the
  // worker uses. Only exercised by hosts without a worker (unit tests).
  void runInline(job, requestEpoch, token);
  return entry;
}

async function runInline(job: SemanticCoverageJob, requestEpoch: number, token: number): Promise<void> {
  try {
    const { solveSemanticJobInline } = await import('./semanticInferenceRunner');
    const result = await solveSemanticJobInline(job);
    applySemanticSolveResult({
      key: job.key,
      epoch: requestEpoch,
      token,
      ok: result.ok,
      maps: result.maps,
      stats: result.stats,
      failure: result.failure,
      message: result.message,
    });
  } catch (error) {
    applySemanticSolveResult({
      key: job.key,
      epoch: requestEpoch,
      token,
      ok: false,
      failure: 'worker-error',
      message: error instanceof Error ? error.message : String(error),
    });
  }
}

export function applySemanticSolveResult(input: {
  key: string;
  epoch: number;
  token: number;
  ok: boolean;
  maps?: SemanticClassMaps | null;
  stats?: SemanticSolveStats | null;
  failure?: SemanticFailure;
  message?: string | null;
}): boolean {
  const active = pending.get(input.key);
  if (!active || active.token !== input.token) return false;
  return settle(
    active.job,
    input.epoch,
    input.token,
    input.ok,
    input.maps ?? null,
    input.stats ?? null,
    input.failure ?? (input.ok ? 'none' : 'worker-error'),
    input.message ?? null,
  );
}

function settle(
  job: SemanticCoverageJob,
  requestEpoch: number,
  token: number,
  ok: boolean,
  maps: SemanticClassMaps | null,
  stats: SemanticSolveStats | null,
  failure: SemanticFailure,
  message: string | null,
): boolean {
  if (requestEpoch !== epoch || pending.get(job.key)?.token !== token) return false;
  pending.delete(job.key);
  const ready = ok && !!maps;
  remember(
    job.key,
    ready
      ? { state: 'ready', maps, stats, failure: 'none', grid: job.grid, message: null }
      : { state: 'failed', maps: null, stats, failure: failure === 'none' ? 'worker-error' : failure, grid: job.grid, message },
  );
  notify();
  return true;
}

export function semanticCoverageState(key: string): SemanticCoverageEntry | null {
  return entries.get(key) ?? null;
}

/** Restarts a failed solve (the panel's Retry). */
export function retrySemanticCoverage(key: string): void {
  entries.delete(key);
  pending.delete(key);
  notify();
}

/** Photo switch / Cancel: drop every answer and start a new epoch. */
export function invalidateAllSemanticCoverage(): void {
  entries.clear();
  order.length = 0;
  pending.clear();
  epoch += 1;
  notify();
}

/**
 * Photo switch / Cancel without throwing the cache away: in-flight jobs are
 * abandoned (their answers are dropped by epoch), while solved class maps stay
 * for their photo. FIX-02 asks for exactly this — a Semantic map that was
 * already generated is not inferred again when the photo is reopened.
 */
export function discardSemanticInFlight(): void {
  for (const [key, entry] of [...entries]) {
    if (entry.state === 'solving') {
      entries.delete(key);
      const index = order.indexOf(key);
      if (index >= 0) order.splice(index, 1);
    }
  }
  pending.clear();
  epoch += 1;
  notify();
}

/** Retry: forget every failed answer so the next compile asks again. */
export function clearFailedSemanticCoverage(): void {
  for (const [key, entry] of [...entries]) {
    if (entry.state === 'failed') {
      entries.delete(key);
      const index = order.indexOf(key);
      if (index >= 0) order.splice(index, 1);
    }
  }
  pending.clear();
  notify();
}

export function failPendingSemanticCoverage(message: string): void {
  for (const active of [...pending.values()]) {
    settle(active.job, epoch, active.token, false, null, null, 'worker-error', message);
  }
  notify();
}

export function currentSemanticEpoch(): number {
  return epoch;
}

/** What the rasterizer asks for: "give me this photo's six class maps". */
export function semanticMapsForSource(request: {
  photoKey: string | null;
  grid: SemanticGrid;
  pixels: SemanticPixels | null;
}): {
  key: string | null;
  maps: SemanticClassMaps | null;
  pending: boolean;
  failed: boolean;
  failure: SemanticFailure;
  state: SemanticSolveState;
} {
  const key = semanticMapKey(request.photoKey, request.grid);
  if (!key) {
    return { key: null, maps: null, pending: false, failed: true, failure: 'no-pixels', state: 'failed' };
  }
  const entry = requestSemanticCoverage({
    key,
    photoKey: request.photoKey,
    grid: request.grid,
    pixels: request.pixels,
    modelId: SEMANTIC_MODEL.id,
  });
  return {
    key,
    maps: entry.state === 'ready' ? entry.maps : null,
    pending: entry.state === 'solving',
    failed: entry.state === 'failed',
    failure: entry.failure,
    state: entry.state,
  };
}

/**
 * Test seam: put a solved map set in the cache without running the graph, so the
 * rasterizer's union / threshold / projection behaviour can be exercised with a
 * known scene instead of a 24 MB model.
 */
export function primeSemanticCoverageForTests(
  photoKey: string | null,
  grid: SemanticGrid,
  maps: SemanticClassMaps,
): void {
  const key = semanticMapKey(photoKey, grid);
  if (!key) throw new Error('primeSemanticCoverageForTests needs a photo key');
  remember(key, { state: 'ready', maps, stats: null, failure: 'none', grid, message: null });
}

/** Test helper: a fresh module state without a scheduler. */
export function resetSemanticCoverageForTests(): void {
  entries.clear();
  order.length = 0;
  pending.clear();
  epoch = 0;
  counter = 0;
  scheduler = null;
  notifyHandler = null;
  revision = 0;
}
