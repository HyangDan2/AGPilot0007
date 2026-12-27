/// <reference lib="webworker" />
/**
 * WO-HF-04.2.1 · FIX-04 — the Object solve worker.
 *
 * It owns no state that matters: the cut, the hole repair and the edge-aware
 * upsample are the same `solveObjectJob` the synchronous path runs, so a worker
 * answer is byte-identical to an inline answer for the same job (which is what
 * the unit tests assert).
 *
 * Messages are handled one at a time, in arrival order. A `cancel` only drops
 * the *queued* jobs — a solve already running cannot be interrupted — and the
 * client additionally discards the answer by epoch/token, so a stale frame can
 * never reach the mask.
 */
import { solveObjectJob } from './objectSelection';
import type { ObjectWorkerRequest, ObjectWorkerResponse } from './objectSelectionProtocol';

const scope = self as unknown as DedicatedWorkerGlobalScope;

/** Pixel buffers kept between jobs of the same photo (≤ 2.8 MB at 1024 px). */
let cachedPixelsKey: string | null = null;
let cachedPixels: { width: number; height: number; data: Uint8ClampedArray } | null = null;
let cancelledEpoch = -1;

scope.onmessage = (event: MessageEvent<ObjectWorkerRequest>) => {
  const message = event.data;
  if (!message) return;
  if (message.type === 'release') {
    cachedPixelsKey = null;
    cachedPixels = null;
    return;
  }
  if (message.type === 'cancel') {
    cancelledEpoch = message.epoch;
    return;
  }
  const { job } = message;
  // A solve for an older epoch than the last cancel is dropped without work.
  if (message.epoch < cancelledEpoch) return;

  let pixels = job.pixels;
  if (!pixels && cachedPixels && cachedPixelsKey === job.pixelsKey) pixels = cachedPixels;
  if (job.pixels && job.pixelsKey) {
    cachedPixels = job.pixels;
    cachedPixelsKey = job.pixelsKey;
  }

  const started = typeof performance !== 'undefined' ? performance.now() : Date.now();
  try {
    const result = solveObjectJob({ ...job, pixels });
    const finished = typeof performance !== 'undefined' ? performance.now() : Date.now();
    const response: ObjectWorkerResponse = {
      type: 'result',
      id: message.id,
      epoch: message.epoch,
      key: message.key,
      ok: result.status === 'ok',
      coverage: result.coverage,
      stats: result.stats,
      failure: result.failure,
      workerMilliseconds: Math.round((finished - started) * 100) / 100,
    };
    scope.postMessage(response, [result.coverage.buffer]);
  } catch (error) {
    const response: ObjectWorkerResponse = {
      type: 'error',
      id: message.id,
      epoch: message.epoch,
      key: message.key,
      failure: 'worker-error',
      message: error instanceof Error ? error.message : String(error),
    };
    scope.postMessage(response);
  }
};
