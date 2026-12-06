/**
 * WO-HF-04.3 — the semantic worker's client side.
 *
 * `startSemanticSolveWorker()` runs once at app start. Without it (unit tests, a
 * browser that cannot start a module worker) `semanticSolveAsync` runs the same
 * job inline, so the feature never depends on the worker for correctness — only
 * for a responsive main thread.
 *
 * Scheduling: one job per photo (key) at a time; a newer request for a photo that
 * is already solving replaces the queued one, so flipping categories while the
 * first answer is still coming does not start a second inference.
 */
import {
  applySemanticSolveResult,
  currentSemanticEpoch,
  failPendingSemanticCoverage,
  setSemanticSolveScheduler,
  type SemanticCoverageJob,
} from './semanticSolveAsync';
import { SEMANTIC_MODEL } from './semanticModel';
import { SEMANTIC_ORT_PATH } from './semanticInferenceRunner';
import type { SemanticWorkerRequest, SemanticWorkerResponse } from './semanticSolveProtocol';

let worker: Worker | null = null;
let started = false;
const inFlight = new Map<string, number>();
const waiting = new Map<string, { job: SemanticCoverageJob; epoch: number; token: number }>();

function resolveUrl(path: string): string {
  const base = typeof document !== 'undefined' ? document.baseURI : 'http://localhost/';
  return new URL(path, base).href;
}

function postJob(job: SemanticCoverageJob, epoch: number, token: number): void {
  inFlight.set(job.key, token);
  const message: SemanticWorkerRequest = {
    type: 'solve',
    id: token,
    epoch,
    key: job.key,
    ortUrl: resolveUrl(SEMANTIC_ORT_PATH),
    modelUrl: resolveUrl(SEMANTIC_MODEL.weights.sameOrigin),
    job: { photoKey: job.photoKey, grid: job.grid, pixels: job.pixels },
  };
  post(message);
}

function ensureWorker(): Worker {
  if (worker) return worker;
  const created = new Worker(new URL('./semanticSolveWorker.ts', import.meta.url), {
    type: 'module',
    name: 'mask-semantic-segmentation',
  });
  created.onmessage = (event: MessageEvent<SemanticWorkerResponse>) => {
    const message = event.data;
    if (!message) return;
    inFlight.delete(message.key);
    const queued = waiting.get(message.key);
    if (queued) {
      waiting.delete(message.key);
      postJob(queued.job, queued.epoch, queued.token);
    }
    applySemanticSolveResult({
      key: message.key,
      epoch: message.epoch,
      token: message.id,
      ok: message.type === 'result' ? message.ok : false,
      maps: message.type === 'result' ? message.maps ?? null : null,
      stats: message.type === 'result' ? message.stats ?? null : null,
      failure: message.failure,
      message: message.message,
    });
  };
  created.onerror = (event) => {
    failPendingSemanticCoverage(event.message || 'The semantic mask engine stopped unexpectedly.');
    worker?.terminate();
    worker = null;
    inFlight.clear();
    waiting.clear();
  };
  worker = created;
  return created;
}

function post(message: SemanticWorkerRequest): void {
  ensureWorker().postMessage(message);
}

/** Installs the worker scheduler. Idempotent (hot reload, second mount). */
export function startSemanticSolveWorker(): void {
  if (started || typeof Worker === 'undefined') return;
  started = true;
  setSemanticSolveScheduler((job, epoch, token) => {
    if (inFlight.has(job.key)) {
      waiting.set(job.key, { job, epoch, token });
      return;
    }
    postJob(job, epoch, token);
  });
}

/** Photo switch / Cancel: drop the queue and the worker's session. */
export function cancelSemanticSolve(): void {
  if (!worker) return;
  post({ type: 'cancel', epoch: currentSemanticEpoch() });
}

/** Frees the session and its WASM arena (photo closed / app teardown). */
export function releaseSemanticSolveWorker(): void {
  if (!worker) return;
  post({ type: 'release' });
}

/** Test / teardown helper. */
export function stopSemanticSolveWorker(): void {
  worker?.terminate();
  worker = null;
  started = false;
  inFlight.clear();
  waiting.clear();
  setSemanticSolveScheduler(null);
}
