/**
 * WO-HF-04.3 — the semantic worker's client side.
 * WO-HF-05 · FIX-02/FIX-03 — residency, release acknowledgement, dispose.
 *
 * `startSemanticSolveWorker()` runs once at app start. Without it (unit tests, a
 * browser that cannot start a module worker) `semanticSolveAsync` runs the same
 * job inline, so the feature never depends on the worker for correctness — only
 * for a responsive main thread.
 *
 * Scheduling is two-layered:
 *
 *  - here, one *photo+grid* key may have one job in flight; a newer request for
 *    a key that is already solving waits as a single slot (latest wins) instead
 *    of piling up inferences,
 *  - in the worker, every job is strictly serialized (`session.run` is never
 *    called twice at once).
 *
 * FIX-02 puts the semantic graph under the same single-resident policy as the
 * matte and depth models: a job claims `semantic` first (which releases the
 * other owners), and a release is acknowledged only after the worker has
 * actually dropped the session. A failed release keeps the owner resident and
 * the next claim is refused instead of loading a third graph on top of it.
 *
 * FIX-03 closes the lifecycle: cancel drops the waiting slot, a photo switch
 * drops every queued answer (the epoch check does the rest), a hidden phone tab
 * releases the session, and a wedged worker is terminated — the real memory
 * reclaim — with the failure reported.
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
import { getModelResidency, type ModelResidency, type ReleaseOutcome } from '../optical/modelResidency';
import type { SemanticWorkerRequest, SemanticWorkerResponse } from './semanticSolveProtocol';

export interface SemanticReleaseResult extends ReleaseOutcome {
  releaseMs: number;
  /** True when the worker had to be terminated because it stopped answering. */
  terminated: boolean;
}

interface ClientOptions {
  workerFactory?: () => Worker;
  residency?: ModelResidency;
}

let worker: Worker | null = null;
let started = false;
let sessionAlive = false;
let options: ClientOptions = {};
let releaseSeq = 1_000_000;
const releaseWaiters = new Map<number, (result: SemanticReleaseResult) => void>();
const inFlight = new Map<string, number>();
const waiting = new Map<string, { job: SemanticCoverageJob; epoch: number; token: number }>();
let releaseCount = 0;
let terminateCount = 0;
let lastReleaseMs = 0;
let unregisterResidency: (() => void) | null = null;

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
  const factory =
    options.workerFactory ??
    (() =>
      new Worker(new URL('./semanticSolveWorker.ts', import.meta.url), {
        type: 'module',
        name: 'mask-semantic-segmentation',
      }));
  const created = factory();
  created.onmessage = (event: MessageEvent<SemanticWorkerResponse>) => {
    const message = event.data;
    if (!message) return;
    if (message.type === 'released') {
      const waiter = releaseWaiters.get(message.id);
      if (!waiter) return;
      releaseWaiters.delete(message.id);
      const ok = message.ok !== false;
      sessionAlive = !ok;
      lastReleaseMs = message.releaseMs;
      waiter({ ok, message: message.message, releaseMs: message.releaseMs, terminated: false });
      return;
    }
    if (message.type !== 'result' && message.type !== 'error') return;
    if (message.type === 'result' && message.ok) sessionAlive = true;
    inFlight.delete(message.key);
    // FIX-03: apply first, then decide whether the queued latest-wins request is
    // still needed. When the answer was accepted for this key it *is* the answer
    // (the class maps do not depend on categories), so a second inference would
    // be the duplicate run this correction removes.
    const accepted = applySemanticSolveResult({
      key: message.key,
      epoch: message.epoch,
      token: message.id,
      ok: message.type === 'result' ? message.ok : false,
      maps: message.type === 'result' ? message.maps ?? null : null,
      stats: message.type === 'result' ? message.stats ?? null : null,
      failure: message.failure,
      message: message.message,
    });
    const queued = waiting.get(message.key);
    if (queued) {
      waiting.delete(message.key);
      if (!accepted) postJob(queued.job, queued.epoch, queued.token);
    }
  };
  created.onerror = (event) => {
    // A dead worker cannot answer a release: terminating it is the strongest
    // reclaim available, so the queued release waiters are told the owner is gone.
    for (const waiter of releaseWaiters.values()) {
      waiter({ ok: true, message: 'Worker terminated', releaseMs: 0, terminated: true });
    }
    releaseWaiters.clear();
    sessionAlive = false;
    failPendingSemanticCoverage(event.message || 'The semantic mask engine stopped unexpectedly.');
    created.terminate();
    if (worker === created) worker = null;
    inFlight.clear();
    waiting.clear();
    terminateCount += 1;
  };
  worker = created;
  return created;
}

function post(message: SemanticWorkerRequest): void {
  ensureWorker().postMessage(message);
}

/**
 * Installs the worker scheduler and the residency registration. Idempotent
 * (hot reload, second mount).
 */
export function startSemanticSolveWorker(next: ClientOptions = {}): void {
  if (started || (typeof Worker === 'undefined' && !next.workerFactory)) return;
  options = next;
  started = true;
  // FIX-02: the semantic graph is a first-class owner of the single-resident slot.
  unregisterResidency = (options.residency ?? getModelResidency()).register('semantic', {
    release: () => releaseSemanticSolveWorker('residency'),
    // The worker thread itself holds the ORT module (FIX-02 memory rule).
    holds: () => worker !== null,
  });
  setSemanticSolveScheduler((job, epoch, token) => {
    if (inFlight.has(job.key)) {
      waiting.set(job.key, { job, epoch, token });
      return;
    }
    // Claim before the worker may build anything. A failed release keeps the
    // previous arena resident; this job fails typed instead of stacking graphs.
    void (options.residency ?? getModelResidency())
      .claim('semantic')
      .then((claim) => {
        if (!claim.ok) {
          waiting.delete(job.key);
          applySemanticSolveResult({
            key: job.key,
            epoch,
            token,
            ok: false,
            failure: 'worker-error',
            message: `The previous model could not release its memory (${claim.failed.join(', ')}); the scene labels were not computed.`,
          });
          return;
        }
        // A cancel/photo switch may have happened while the claim was awaited.
        if (epoch !== currentSemanticEpoch()) return;
        if (inFlight.has(job.key)) {
          waiting.set(job.key, { job, epoch, token });
          return;
        }
        postJob(job, epoch, token);
      });
  });
}

/** Photo switch / Cancel: drop the queue and tell the worker to abandon its epoch. */
export function cancelSemanticSolve(): void {
  // A queued latest-wins request belongs to the epoch being cancelled.
  waiting.clear();
  if (!worker) return;
  post({ type: 'cancel', epoch: currentSemanticEpoch() });
}

/**
 * Frees the session and its WASM arena. Resolves only after the worker confirms
 * the session is gone (or after it had to be terminated), so the caller — the
 * residency coordinator — never starts the next model on live memory.
 */
export function releaseSemanticSolveWorker(
  _reason: 'residency' | 'hidden' | 'photo-change' | 'manual' | 'dispose' = 'manual',
): Promise<SemanticReleaseResult> {
  if (!worker) return Promise.resolve({ ok: true, releaseMs: 0, terminated: false });
  if (!sessionAlive) {
    // No session was ever built. On a residency handover the thread still owns
    // the runtime module, so it is stopped here too.
    if (_reason === 'residency') {
      try {
        worker.terminate();
      } catch {
        // ignore
      }
      if (worker) worker = null;
      terminateCount += 1;
      return Promise.resolve({ ok: true, releaseMs: 0, terminated: true });
    }
    return Promise.resolve({ ok: true, releaseMs: 0, terminated: false });
  }
  const target = worker;
  const id = releaseSeq++;
  return new Promise<SemanticReleaseResult>((resolve) => {
    const settle = (result: SemanticReleaseResult) => {
      clearTimeout(timer);
      releaseWaiters.delete(id);
      if (result.ok) {
        sessionAlive = false;
        releaseCount += 1;
        if (_reason === 'residency' && !result.terminated) {
          // FIX-02/03 — the session is gone; stop the thread too so the next
          // model's runtime/arena does not share the tab with this one.
          try {
            target.postMessage({ type: 'dispose', id: releaseSeq++ } satisfies SemanticWorkerRequest);
          } catch {
            // ignore
          }
          target.terminate();
          if (worker === target) worker = null;
          terminateCount += 1;
        }
      }
      resolve(result);
    };
    const timer = setTimeout(() => {
      // A worker that does not answer must not leave the next model blocked on
      // memory it may never hand back. Terminate it — the thread and its arena
      // go with it — and report that as the release.
      terminateCount += 1;
      try {
        target.terminate();
      } catch {
        // Already gone; the cleanup below is what matters.
      }
      if (worker === target) worker = null;
      inFlight.clear();
      waiting.clear();
      settle({ ok: true, message: 'The semantic worker stopped answering and was terminated.', releaseMs: 0, terminated: true });
    }, 30000);
    (timer as { unref?: () => void }).unref?.();
    releaseWaiters.set(id, settle);
    try {
      target.postMessage({ type: 'release', id } satisfies SemanticWorkerRequest);
    } catch (error) {
      settle({ ok: false, message: (error as Error)?.message ?? 'The semantic worker is gone.', releaseMs: 0, terminated: false });
    }
  });
}

/** Test / teardown helper: terminate the worker and drop every queue. */
export function stopSemanticSolveWorker(): void {
  worker?.terminate();
  worker = null;
  started = false;
  sessionAlive = false;
  inFlight.clear();
  waiting.clear();
  for (const waiter of releaseWaiters.values()) {
    waiter({ ok: true, message: 'Worker terminated', releaseMs: 0, terminated: true });
  }
  releaseWaiters.clear();
  unregisterResidency?.();
  unregisterResidency = null;
  setSemanticSolveScheduler(null);
  options = {};
}

/** Diagnostics for the panel/UAT: what the semantic model is holding right now. */
export function semanticWorkerDiagnostics(): {
  started: boolean;
  workerAlive: boolean;
  sessionAlive: boolean;
  inFlight: number;
  waiting: number;
  releaseCount: number;
  terminateCount: number;
  lastReleaseMs: number;
} {
  return {
    started,
    workerAlive: worker !== null,
    sessionAlive,
    inFlight: inFlight.size,
    waiting: waiting.size,
    releaseCount,
    terminateCount,
    lastReleaseMs,
  };
}

/**
 * Phone-class tabs release the graph when they are hidden, exactly like the
 * matte session (`matteLifecycle.ts`): the class maps stay cached, the weights
 * stay in Cache Storage, and a returning tab rebuilds without a download.
 */
export function installSemanticSessionRelease(
  hosts: { windowHost?: EventTarget | null; documentHost?: EventTarget | null; mobile?: boolean } = {},
): () => void {
  const mobile =
    hosts.mobile ??
    (typeof navigator !== 'undefined' &&
      typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(pointer: coarse)').matches);
  if (!mobile) return () => undefined;
  const windowHost =
    hosts.windowHost !== undefined ? hosts.windowHost : typeof window !== 'undefined' ? window : null;
  const documentHost =
    hosts.documentHost !== undefined ? hosts.documentHost : typeof document !== 'undefined' ? document : null;
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    void releaseSemanticSolveWorker('hidden');
  };
  const onVisibility = () => {
    const state = (documentHost as unknown as { visibilityState?: string } | null)?.visibilityState;
    if (state === 'hidden') release();
    else if (state === 'visible') released = false;
  };
  windowHost?.addEventListener('pagehide', release);
  documentHost?.addEventListener('visibilitychange', onVisibility);
  return () => {
    windowHost?.removeEventListener('pagehide', release);
    documentHost?.removeEventListener('visibilitychange', onVisibility);
  };
}
