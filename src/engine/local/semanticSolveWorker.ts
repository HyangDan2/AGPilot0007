/// <reference lib="webworker" />
/**
 * WO-HF-04.3 — the semantic solve worker.
 *
 * It owns the graph session (the expensive 24 MB load and the WASM arena) and
 * runs one job at a time in arrival order. `cancel` only drops queued work — a
 * forward pass already running cannot be interrupted — and the client drops the
 * answer by epoch/token, so a photo switch can never paint the old scene.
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

scope.onmessage = (event: MessageEvent<SemanticWorkerRequest>) => {
  const message = event.data;
  if (!message) return;
  if (message.type === 'release') {
    runtime?.then((session) => session.session.release?.()).catch(() => undefined);
    runtime = null;
    runtimeKey = '';
    return;
  }
  if (message.type === 'cancel') {
    cancelledEpoch = message.epoch;
    return;
  }
  if (message.epoch < cancelledEpoch) return;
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
    return;
  }
  const started = typeof performance !== 'undefined' ? performance.now() : Date.now();
  void (async () => {
    try {
      const session = await runtimeFor(message.ortUrl, message.modelUrl);
      const { maps, stats } = await runSemanticInference(session, message.job.pixels!, message.job.grid);
      const finished = typeof performance !== 'undefined' ? performance.now() : Date.now();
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
};
