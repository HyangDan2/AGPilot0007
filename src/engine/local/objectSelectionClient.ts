/**
 * WO-HF-04.2.1 · FIX-04 — the worker's client side.
 *
 * `startObjectSolveWorker()` is called once at app start. From then on every
 * object solve is posted to the worker; without it (unit tests, a browser that
 * cannot start a module worker) `objectSelectionAsync` falls back to the inline
 * solve, so the product never depends on the worker existing — it only depends
 * on it for a responsive main thread.
 *
 * Failure handling:
 *  - a `result` with `ok: false` becomes a typed failure on the entry (FIX-05),
 *  - an `error` message and a worker `error` event fail every pending job with
 *    `worker-error` and terminate the worker, so the next request starts a fresh
 *    one,
 *  - a photo switch / Cancel posts `cancel` with the new epoch and drops the
 *    answer by epoch even if it already left the worker.
 */
import {
  applyObjectSolveResult,
  currentObjectEpoch,
  failPendingObjectCoverage,
  setObjectSolveScheduler,
  type ObjectCoverageJob,
} from './objectSelectionAsync';
import { recordObjectWorkerFault, recordObjectWorkerPost } from './maskStageMetrics';
import type { ObjectWorkerRequest, ObjectWorkerResponse } from './objectSelectionProtocol';

let worker: Worker | null = null;
let started = false;
/**
 * One cut per layer at a time. A new box while a cut is running waits here and
 * replaces any earlier waiting box, so dragging the rectangle produces at most
 * one queued solve instead of a queue of them (FIX-04: no duplicate compute).
 */
const inFlight = new Map<string, number>();
const waiting = new Map<string, { job: ObjectCoverageJob; epoch: number; token: number }>();

function layerKeyOf(job: { key: string }): string {
  const index = job.key.lastIndexOf('::object:');
  return index >= 0 ? job.key.slice(0, index) : job.key;
}

function postJob(job: ObjectCoverageJob, epoch: number, token: number): void {
  const layer = layerKeyOf(job);
  inFlight.set(layer, token);
  recordObjectWorkerPost();
  // A function cannot cross `postMessage`, so the serializable projection is
  // what the worker rebuilds the map from. The pixels are copied (not
  // transferred): the main thread keeps them for the colour/luminance sources
  // and the export path.
  post({ type: 'solve', id: token, epoch, key: job.key, job: { ...job, map: undefined }, cachePixels: true });
}

function ensureWorker(): Worker {
  if (worker) return worker;
  const created = new Worker(new URL('./objectSelectionWorker.ts', import.meta.url), {
    type: 'module',
    name: 'mask-object-selection',
  });
  created.onmessage = (event: MessageEvent<ObjectWorkerResponse>) => {
    const message = event.data;
    if (!message) return;
    const layer = layerKeyOf({ key: message.key });
    inFlight.delete(layer);
    const queued = waiting.get(layer);
    if (queued) {
      waiting.delete(layer);
      postJob(queued.job, queued.epoch, queued.token);
    }
    if (message.type === 'error') {
      recordObjectWorkerFault();
      applyObjectSolveResult({
        key: message.key,
        epoch: message.epoch,
        token: message.id,
        ok: false,
        failure: message.failure ?? 'worker-error',
        message: message.message,
      });
      return;
    }
    applyObjectSolveResult({
      key: message.key,
      epoch: message.epoch,
      token: message.id,
      ok: message.ok,
      coverage: message.coverage ?? null,
      stats: message.stats ?? null,
      failure: message.failure,
    });
  };
  created.onerror = (event) => {
    recordObjectWorkerFault();
    failPendingObjectCoverage(event.message || 'The mask worker stopped unexpectedly.');
    worker?.terminate();
    worker = null;
    // A crashed worker never answers, so nothing may stay "in flight": clear the
    // queue or the next box would wait for a reply that cannot come.
    inFlight.clear();
    waiting.clear();
  };
  worker = created;
  return created;
}

function post(message: ObjectWorkerRequest): void {
  ensureWorker().postMessage(message);
}

/**
 * Installs the worker scheduler. Idempotent, so a hot reload or a second mount
 * cannot create a second worker.
 */
export function startObjectSolveWorker(): void {
  if (started || typeof Worker === 'undefined') return;
  started = true;
  setObjectSolveScheduler((job, epoch, token) => {
    const layer = layerKeyOf(job);
    if (inFlight.has(layer)) {
      // Keep only the newest waiting box for this layer.
      waiting.set(layer, { job, epoch, token });
      return;
    }
    postJob(job, epoch, token);
  });
}

/** Drops the worker's cached photo and stops its queue (photo switch). */
export function cancelObjectSolve(): void {
  if (!worker) return;
  post({ type: 'cancel', epoch: currentObjectEpoch() });
}

/** Frees the worker's pixel cache (photo closed). */
export function releaseObjectSolveWorker(): void {
  if (!worker) return;
  post({ type: 'release' });
}

/** Test / teardown helper. */
export function stopObjectSolveWorker(): void {
  worker?.terminate();
  worker = null;
  started = false;
  inFlight.clear();
  waiting.clear();
  setObjectSolveScheduler(null);
}
