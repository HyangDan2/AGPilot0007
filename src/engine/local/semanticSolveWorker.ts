/// <reference lib="webworker" />
/**
 * WO-HF-04.3 — the semantic solve worker.
 * WO-HF-05 · FIX-02/FIX-03 — serialization, release acknowledgement, disposal.
 *
 * It owns the graph session (the expensive 24 MB load and the WASM arena) and
 * runs exactly one job at a time. FIX-03 removed the race the first version had:
 *
 *  - `onmessage` used to start an async IIFE per message, so two `solve`
 *    messages could call `session.run` concurrently on the same session. Jobs now
 *    go through a single promise chain (arrival order, latest epoch wins for the
 *    client, which drops stale answers by token).
 *  - A `release` that arrives mid-inference must not answer `released` until the
 *    forward pass has left the session and `session.release()` has resolved;
 *    otherwise the residency coordinator would let the next model load while
 *    this arena is still live (FIX-02). The ack carries `ok: false` when the
 *    runtime refuses to release.
 *  - `dispose` releases and then closes the worker, so the client can reclaim
 *    the whole thread (the last resort when a release times out).
 *
 * `cancel` only sets the epoch: a forward pass already running cannot be
 * interrupted, and the client drops its answer by epoch/token.
 */
import type { SemanticWorkerRequest, SemanticWorkerResponse } from './semanticSolveProtocol';
import {
  createSemanticSession,
  runSemanticInference,
  type SemanticSession,
} from './semanticInferenceRunner';
import type { SemanticFailure } from './semanticInference';

const scope = self as unknown as DedicatedWorkerGlobalScope;

let runtime: Promise<SemanticSession> | null = null;
let runtimeKey = '';
let cancelledEpoch = -1;
/** Serializes jobs: one inference at a time on one session (FIX-03). */
let queue: Promise<void> = Promise.resolve();
/** Release requests that wait for the running inference to leave (FIX-02). */
const releaseWaiters: Array<{ id: number; dispose: boolean }> = [];

function failureOf(error: unknown): SemanticFailure {
  const message = error instanceof Error ? error.message : String(error);
  return /memory|allocation|out of memory/i.test(message) ? 'out-of-memory' : 'worker-error';
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function runtimeFor(ortUrl: string, modelUrl: string): Promise<SemanticSession> {
  const key = `${ortUrl}|${modelUrl}`;
  if (runtime && runtimeKey === key) return runtime;
  runtimeKey = key;
  const cacheStorage = (scope as unknown as { caches?: CacheStorage }).caches ?? null;
  runtime = createSemanticSession({ ortUrl, modelUrl, cacheStorage });
  // A failed session must not be cached, or every Retry would replay the error.
  runtime.catch(() => {
    runtime = null;
    runtimeKey = '';
  });
  return runtime;
}

async function releaseSession(): Promise<{ ok: boolean; message?: string; releaseMs: number }> {
  const pending = runtime;
  const previousKey = runtimeKey;
  runtime = null;
  runtimeKey = '';
  if (!pending) return { ok: true, releaseMs: 0 };
  const started = typeof performance !== 'undefined' ? performance.now() : Date.now();
  try {
    const session = await pending;
    await session.session.release?.();
    return { ok: true, releaseMs: Math.round((now() - started) * 10) / 10 };
  } catch (error) {
    const message = messageOf(error);
    // Keep the failed session so a retry can actually release it (and so the
    // client keeps reporting this owner as resident).
    runtime = pending;
    runtimeKey = previousKey;
    return { ok: false, message, releaseMs: Math.round((now() - started) * 10) / 10 };
  }
}

async function flushReleaseWaiters(): Promise<void> {
  const waiters = releaseWaiters.splice(0);
  if (waiters.length === 0) return;
  const report = await releaseSession();
  for (const waiter of waiters) {
    const response: SemanticWorkerResponse = { type: 'released', id: waiter.id, ...report };
    scope.postMessage(response);
    if (waiter.dispose) {
      // The session is gone; the thread can go too. The client terminates it as
      // well, but closing here covers a client that lost the message.
      setTimeout(() => scope.close(), 0);
    }
  }
}

function runJob(message: Extract<SemanticWorkerRequest, { type: 'solve' }>): Promise<void> {
  if (message.epoch < cancelledEpoch) {
    // A job queued before the cancel: answer it so the client's in-flight slot
    // is freed instead of blocking the next request for this photo.
    const response: SemanticWorkerResponse = {
      type: 'error',
      id: message.id,
      epoch: message.epoch,
      key: message.key,
      failure: 'worker-error',
      message: 'Cancelled',
    };
    scope.postMessage(response);
    return Promise.resolve();
  }
  if (!message.job.pixels) {
    const response: SemanticWorkerResponse = {
      type: 'result',
      id: message.id,
      epoch: message.epoch,
      key: message.key,
      ok: false,
      maps: null,
      stats: null,
      failure: 'no-pixels',
      message: 'The photo cannot be read on this device.',
      workerMilliseconds: 0,
    };
    scope.postMessage(response);
    return Promise.resolve();
  }
  const started = now();
  return (async () => {
    try {
      const session = await runtimeFor(message.ortUrl, message.modelUrl);
      const { maps, stats } = await runSemanticInference(session, message.job.pixels!, message.job.grid);
      const finished = now();
      const response: SemanticWorkerResponse = {
        type: 'result',
        id: message.id,
        epoch: message.epoch,
        key: message.key,
        ok: true,
        maps,
        stats,
        failure: 'none',
        message: null,
        workerMilliseconds: Math.round((finished - started) * 10) / 10,
      };
      const buffers = Object.values(maps).map((map) => map.buffer);
      scope.postMessage(response, buffers as Transferable[]);
    } catch (error) {
      const response: SemanticWorkerResponse = {
        type: 'error',
        id: message.id,
        epoch: message.epoch,
        key: message.key,
        failure: failureOf(error),
        message: messageOf(error),
      };
      scope.postMessage(response);
    }
  })();
}

scope.onmessage = (event: MessageEvent<SemanticWorkerRequest>) => {
  const message = event.data;
  if (!message) return;
  if (message.type === 'cancel') {
    cancelledEpoch = message.epoch;
    return;
  }
  if (message.type === 'release' || message.type === 'dispose') {
    // Queue the ack behind any running inference: the residency rule needs the
    // session actually gone, not merely asked to leave.
    releaseWaiters.push({ id: message.id, dispose: message.type === 'dispose' });
    queue = queue.then(() => flushReleaseWaiters()).catch(() => undefined);
    return;
  }
  if (message.type === 'solve') {
    // Strict arrival-order serialization (FIX-03): the next job starts only
    // after the previous one has posted its answer.
    queue = queue.then(() => runJob(message)).catch(() => undefined);
  }
};

const now = (): number => (typeof performance !== 'undefined' ? performance.now() : Date.now());
