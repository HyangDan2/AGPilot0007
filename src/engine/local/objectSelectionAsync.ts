/**
 * WO-HF-04.2.1 · FIX-04 — the Object solve off the main thread.
 *
 * Before this module the rasterizer called `solveObjectJob` inline, so a phone
 * paid 250–400 ms of blocked main thread every time the user finished a box or a
 * hint stroke — no paint on the frame, no scroll, no slider.
 *
 * The shape of the fix keeps the existing contract intact:
 *
 *  - The rasterizer still compiles a layer **synchronously**. It asks this
 *    module for the coverage of one object source by key.
 *  - A **hit** returns the solved buffer. A **miss** starts a job and returns
 *    null: the layer compiles as *pending* (empty coverage, `pending` flag) and
 *    the renderer skips it, exactly like a missing matte.
 *  - When the job lands, the entry becomes *ready*, the listeners fire, and the
 *    components recompile — now hitting the cache. Nothing is solved twice.
 *  - Only the **latest** request per key is applied (the per-key token) and only
 *    in the **current epoch**: a photo switch or a session Cancel bumps the
 *    epoch, so an answer for the previous photo is dropped, not painted.
 *  - FIX-05: a failure is recorded as a failure. The last good coverage for the
 *    layer is kept and can still be shown, the ± hints are never touched, and
 *    Retry just drops the entry and asks again.
 *
 * Without a registered scheduler (unit tests, happy-dom) the same job runs
 * inline, so there is one code path and no test-only branch in product code.
 */
import type { MaskObjectSource } from '../contracts/maskLayers';
import {
  solveObjectJob,
  type ObjectFailure,
  type ObjectProjectionPayload,
  type ObjectSolveJob,
  type ObjectSolveStats,
} from './objectSelection';
import { recordObjectSolve, recordObjectSolveDiscard, recordObjectSolveHit } from './maskStageMetrics';

/** How many solved coverages stay in memory (≈ 0.9 MB each at a 576×384 grid). */
const ENTRY_LIMIT = 8;
/** Last-good entries kept for the "do not blank a mask on a failure" rule. */
const STICKY_LIMIT = 8;

export type ObjectSolveState = 'idle' | 'solving' | 'ready' | 'failed';

export interface ObjectCoverageJob extends ObjectSolveJob {
  /** Stable identity of this solve (the layer's alpha key). */
  key: string;
  /** Layer and photo the answer belongs to (FIX-05 last-good result). */
  layerId: string;
  photoKey: string | null;
  /** Identity of the pixel buffer, so the worker does not copy it every time. */
  pixelsKey: string | null;
}

export type ObjectSolveScheduler = (job: ObjectCoverageJob, epoch: number, token: number) => void;

export interface ObjectCoverageEntry {
  state: ObjectSolveState;
  coverage: Float32Array | null;
  stats: ObjectSolveStats | null;
  failure: ObjectFailure;
  /** Grid the entry belongs to. */
  grid: { width: number; height: number };
  /** Worker crash text or engine message, when there is one. */
  message: string | null;
}

interface StickyEntry {
  coverage: Float32Array;
  stats: ObjectSolveStats | null;
  key: string;
}

interface PendingJob {
  job: ObjectCoverageJob;
  token: number;
}

const entries = new Map<string, ObjectCoverageEntry>();
const entryOrder: string[] = [];
const pending = new Map<string, PendingJob>();
const sticky = new Map<string, StickyEntry>();
const stickyOrder: string[] = [];

let scheduler: ObjectSolveScheduler | null = null;
let epoch = 0;
let requestCounter = 0;
let notifyHandler: (() => void) | null = null;
let revision = 0;

/** Registers how a job is run. `null` falls back to the inline solve. */
export function setObjectSolveScheduler(next: ObjectSolveScheduler | null): void {
  scheduler = next;
}

/** Called whenever an entry changes state, so a store can re-render. */
export function setObjectSolveListener(handler: (() => void) | null): void {
  notifyHandler = handler;
}

function notify(): void {
  revision += 1;
  const handler = notifyHandler;
  if (!handler) return;
  // Deferred on purpose: a compile can *start* a solve from inside a React
  // render (the panel and the overlay both compile), and bumping the store
  // synchronously there is a setState-during-render. A microtask is enough — the
  // version bump only has to arrive after this render finishes.
  queueMicrotask(handler);
}

/** Bumps whenever any object solve changes state (used by compile caches). */
export function objectSolveRevision(): number {
  return revision;
}

function stickyKeyOf(job: ObjectCoverageJob): string {
  return `${job.photoKey ?? 'none'}::${job.layerId}`;
}

function rememberSticky(job: ObjectCoverageJob, coverage: Float32Array, stats: ObjectSolveStats | null): void {
  const key = stickyKeyOf(job);
  sticky.set(key, { coverage, stats, key: job.key });
  stickyOrder.push(key);
  while (stickyOrder.length > STICKY_LIMIT) {
    const oldest = stickyOrder.shift();
    if (oldest === undefined) break;
    sticky.delete(oldest);
  }
}

function rememberEntry(key: string, entry: ObjectCoverageEntry): void {
  entries.set(key, entry);
  entryOrder.push(key);
  while (entryOrder.length > ENTRY_LIMIT) {
    const oldest = entryOrder.shift();
    if (oldest === undefined) break;
    entries.delete(oldest);
  }
}

/**
 * Starts (or resolves) the solve for one job. The returned entry is either
 * `ready` (coverage present), `solving` (this frame shows nothing new yet) or
 * `failed`.
 */
export function requestObjectCoverage(job: ObjectCoverageJob): ObjectCoverageEntry {
  const existing = entries.get(job.key);
  if (existing && existing.state === 'ready' && existing.coverage) {
    recordObjectSolveHit();
    return existing;
  }
  if (existing && (existing.state === 'solving' || existing.state === 'failed')) return existing;

  const entry: ObjectCoverageEntry = {
    state: 'solving',
    coverage: null,
    stats: null,
    failure: 'none',
    grid: job.grid,
    message: null,
  };
  rememberEntry(job.key, entry);
  requestCounter += 1;
  const token = requestCounter;
  pending.set(job.key, { job, token });
  recordObjectSolve();

  const requestEpoch = epoch;
  if (scheduler) {
    scheduler(job, requestEpoch, token);
    return entry;
  }

  // Inline fallback: this host has no worker (unit tests). Same job, same code.
  const result = solveObjectJob(job);
  settle(job, requestEpoch, token, result.status === 'ok', result.coverage, result.stats, result.failure, null);
  return entries.get(job.key) ?? entry;
}

/**
 * A worker answer. The token and the epoch decide whether it is still wanted;
 * anything older is dropped (photo switch, Cancel, a newer box, a newer hint).
 */
export function applyObjectSolveResult(input: {
  key: string;
  epoch: number;
  token: number;
  ok: boolean;
  coverage?: Float32Array | null;
  stats?: ObjectSolveStats | null;
  failure?: ObjectFailure;
  message?: string | null;
}): boolean {
  const active = pending.get(input.key);
  if (!active || active.token !== input.token) {
    recordObjectSolveDiscard();
    return false;
  }
  return settle(
    active.job,
    input.epoch,
    input.token,
    input.ok,
    input.coverage ?? null,
    input.stats ?? null,
    input.failure ?? (input.ok ? 'none' : 'worker-error'),
    input.message ?? null,
  );
}

function settle(
  job: ObjectCoverageJob,
  requestEpoch: number,
  token: number,
  ok: boolean,
  coverage: Float32Array | null,
  stats: ObjectSolveStats | null,
  failure: ObjectFailure,
  message: string | null,
): boolean {
  if (requestEpoch !== epoch || pending.get(job.key)?.token !== token) {
    recordObjectSolveDiscard();
    return false;
  }
  pending.delete(job.key);
  const ready = ok && !!coverage;
  const entry: ObjectCoverageEntry = {
    state: ready ? 'ready' : 'failed',
    coverage: ready ? coverage : null,
    stats,
    failure: ready ? 'none' : failure === 'none' ? 'worker-error' : failure,
    grid: job.grid,
    message,
  };
  rememberEntry(job.key, entry);
  if (ready && coverage) rememberSticky(job, coverage, stats);
  notify();
  return true;
}

/** Current state of a key, for the panel and the overlay. */
export function objectCoverageState(key: string): ObjectCoverageEntry | null {
  return entries.get(key) ?? null;
}

/**
 * The last good coverage for the layer on this photo — what FIX-05 keeps on
 * screen while a failed solve is reported, instead of blanking the mask.
 */
export function lastGoodObjectCoverage(
  layerId: string,
  photoKey: string | null,
): StickyEntry | null {
  return sticky.get(`${photoKey ?? 'none'}::${layerId}`) ?? null;
}

/** Drops one key (Retry, a deleted layer, an edited source). */
export function invalidateObjectCoverage(key: string): void {
  entries.delete(key);
  pending.delete(key);
  notify();
}

/**
 * Drops everything and starts a new epoch: photo switch, session Cancel, or the
 * worker being torn down. Any answer still in flight is discarded on arrival.
 */
export function invalidateAllObjectCoverage(): void {
  entries.clear();
  entryOrder.length = 0;
  pending.clear();
  epoch += 1;
  notify();
}

/** Photo-scoped invalidation: last-good results belong to the old photo. */
export function forgetObjectCoverageForPhoto(photoKey: string | null): void {
  const prefix = `${photoKey ?? 'none'}::`;
  for (const key of [...sticky.keys()]) if (key.startsWith(prefix)) sticky.delete(key);
  for (let index = stickyOrder.length - 1; index >= 0; index--) {
    if (stickyOrder[index].startsWith(prefix)) stickyOrder.splice(index, 1);
  }
}

/** Restarts a failed key's job (the panel's Retry). */
export function retryObjectCoverage(key: string): void {
  invalidateObjectCoverage(key);
}

/**
 * A worker crash: every pending job becomes a `worker-error` entry, so the panel
 * can say what happened and offer Retry instead of waiting for an answer that
 * will not come (FIX-05).
 */
export function failPendingObjectCoverage(message: string): void {
  for (const active of [...pending.values()]) {
    settle(active.job, epoch, active.token, false, null, null, 'worker-error', message);
  }
  notify();
}

export function currentObjectEpoch(): number {
  return epoch;
}

/**
 * Resolves one object source for the rasterizer. This is the only entry point
 * `maskLayerRaster` needs: it starts a job when the key is unknown and returns
 * either the solved coverage, nothing (still working) or the last good coverage
 * plus a failure flag (FIX-05).
 */
export function objectCoverageForSource(request: {
  source: MaskObjectSource;
  ctx: {
    grid: { width: number; height: number };
    map: (point: { x: number; y: number }) => { x: number; y: number };
    pixels: { width: number; height: number; data: Uint8ClampedArray } | null;
    sourceAspect: number;
    projection?: ObjectProjectionPayload | null;
    nodeBudget?: number;
  };
  coords: Float32Array;
  alphaKey: string;
  layerId: string;
  sourceIndex: number;
  photoKey: string | null;
  protect: Float32Array | null;
}): {
  coverage: Float32Array | null;
  pending: boolean;
  failed: boolean;
  failure: ObjectFailure;
  key: string;
  state: ObjectSolveState;
} {
  const key = `${request.alphaKey}::object:${request.sourceIndex}`;
  const job: ObjectCoverageJob = {
    key,
    layerId: request.layerId,
    photoKey: request.photoKey,
    pixelsKey: request.photoKey,
    source: request.source,
    grid: request.ctx.grid,
    coords: request.coords,
    pixels: request.ctx.pixels,
    sourceAspect: request.ctx.sourceAspect,
    projection: request.ctx.projection ?? null,
    map: request.ctx.map,
    protect: request.protect,
    nodeBudget: request.ctx.nodeBudget,
  };
  const entry = requestObjectCoverage(job);
  if (entry.state === 'ready' && entry.coverage) {
    return { coverage: entry.coverage, pending: false, failed: false, failure: 'none', key, state: entry.state };
  }
  // FIX-04/FIX-05 — while a newer solve runs, or after one failed, the layer keeps
  // the last coverage that did solve instead of blinking to empty.
  const sticky = lastGoodObjectCoverage(request.layerId, request.photoKey);
  const coverage =
    sticky && sticky.coverage.length === request.ctx.grid.width * request.ctx.grid.height
      ? sticky.coverage
      : null;
  return {
    coverage,
    pending: entry.state === 'solving',
    failed: entry.state === 'failed',
    failure: entry.failure,
    key,
    state: entry.state,
  };
}

/** Test helper: a fresh module state without a scheduler. */
export function resetObjectCoverageForTests(): void {
  entries.clear();
  entryOrder.length = 0;
  pending.clear();
  sticky.clear();
  stickyOrder.length = 0;
  epoch = 0;
  requestCounter = 0;
  scheduler = null;
  notifyHandler = null;
}

/** Re-exported for the worker client's job type. */
export type { ObjectProjectionPayload, ObjectSolveStats };
export type { MaskObjectSource };
