import { afterEach, describe, expect, it } from 'vitest';
import { MatteRunError, MOBILE_SESSION_IDLE_MS, SubjectMatteRunner } from '../src/engine/optical/matteClient';
import type { MatteStageTimings, MatteWorkerRequest, MatteWorkerResponse } from '../src/engine/optical/matteProtocol';

/**
 * P0.1 — the matte runner's device policy.
 *
 * The P0 hotfix terminated the worker after every mobile run; the next press
 * then rebuilt worker + runtime + 190 MB graph next to the memory WebKit had not
 * reclaimed yet, and the tab died. The policy under test here is the opposite:
 *
 *  - mobile builds U2-Netp on WASM once and keeps the worker between runs,
 *  - the session is released on an explicit `release` message (idle, photo
 *    change, Clear subject), never between two consecutive runs,
 *  - a run is single-flight (a second press gets the same promise),
 *  - prewarm stays refused on mobile,
 *  - desktop keeps the shipped warm-worker behaviour.
 */

const TIMINGS: MatteStageTimings = {
  cacheMs: 3,
  downloadMs: 0,
  verifyMs: 4,
  moduleMs: 0,
  sessionMs: 0,
  warmupMs: 0,
  inferMs: 120,
  cleanMs: 5,
  refineMs: 8,
  releaseMs: 2,
  totalMs: 140,
};

function fakeWorker(respond: (message: MatteWorkerRequest) => MatteWorkerResponse | null) {
  const worker = {
    onmessage: null as ((event: { data: MatteWorkerResponse }) => void) | null,
    onerror: null,
    requests: [] as MatteWorkerRequest[],
    terminated: 0,
    postMessage(message: MatteWorkerRequest, transfer?: Transferable[]) {
      worker.requests.push(message);
      const response = respond(message);
      if (response) queueMicrotask(() => worker.onmessage?.({ data: response }));
      void transfer;
    },
    terminate() {
      worker.terminated += 1;
    },
  };
  return worker;
}

const guide = { width: 8, height: 8 } as unknown as CanvasImageSource;
const originalCreateImageBitmap = globalThis.createImageBitmap;

afterEach(() => {
  if (originalCreateImageBitmap) globalThis.createImageBitmap = originalCreateImageBitmap;
  else delete (globalThis as { createImageBitmap?: unknown }).createImageBitmap;
});

function result(message: Extract<MatteWorkerRequest, { type: 'run' }>): MatteWorkerResponse {
  return {
    id: message.id,
    type: 'result',
    alpha: Uint8Array.from([0, 255, 0, 255]),
    width: 8,
    height: 8,
    lowAlpha: Uint8Array.from([0, 0, 0, 0]),
    lowSize: 2,
    retryCrops: 0,
    inferMs: 1,
    refineMs: 1,
    createMs: 0,
    warmupMs: 0,
    modelId: 'u2netp-320-fp32-compat',
    provider: 'wasm',
    sessionReused: true,
    timings: TIMINGS,
  };
}

function respondingWorker() {
  return fakeWorker((message) => {
    if (message.type === 'run') return result(message);
    if (message.type === 'release' || message.type === 'dispose') {
      return { id: message.id, type: 'released', releaseMs: 2 };
    }
    return null;
  });
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('SubjectMatteRunner mobile policy (P0.1)', () => {
  it('refuses to prewarm on a phone-class device without creating a worker', async () => {
    let created = 0;
    const runner = new SubjectMatteRunner({
      mobile: true,
      workerFactory: () => {
        created += 1;
        return fakeWorker(() => null) as unknown as Worker;
      },
    });

    await expect(runner.prewarm()).rejects.toBeInstanceOf(MatteRunError);
    await expect(runner.prewarm()).rejects.toThrow(/prewarm is disabled/i);
    expect(created).toBe(0);
    expect(runner.isIdle).toBe(true);
  });

  it('keeps the worker alive after a mobile run and never asks for a per-run release', async () => {
    globalThis.createImageBitmap = (async () => ({ width: 8, height: 8, close: () => {} })) as never;
    const worker = respondingWorker();
    const runner = new SubjectMatteRunner({
      mobile: true,
      workerFactory: () => worker as unknown as Worker,
      sessionIdleMs: 0,
    });

    const output = await runner.segment(guide, undefined, guide);

    expect(output.width).toBe(8);
    expect(output.timings.inferMs).toBe(120);
    expect(output.modelId).toBe('u2netp-320-fp32-compat');
    expect(output.provider).toBe('wasm');
    const run = worker.requests.find((request) => request.type === 'run');
    // No per-run teardown: the next press must reuse this worker and session.
    expect(run).not.toMatchObject({ releaseAfterRun: true });
    expect(run).toMatchObject({ mobile: true });
    expect(worker.terminated).toBe(0);
    expect(runner.isIdle).toBe(false);
    expect(worker.requests.some((request) => request.type === 'release')).toBe(false);
  });

  it('reuses the same worker and session across repeated runs (no rebuild, no terminate)', async () => {
    globalThis.createImageBitmap = (async () => ({ width: 8, height: 8, close: () => {} })) as never;
    const worker = respondingWorker();
    let created = 0;
    const runner = new SubjectMatteRunner({
      mobile: true,
      sessionIdleMs: 0,
      workerFactory: () => {
        created += 1;
        return worker as unknown as Worker;
      },
    });

    await runner.segment(guide, undefined, guide);
    await runner.segment(guide, undefined, guide);
    await runner.segment(guide, undefined, guide);

    expect(created).toBe(1);
    expect(worker.requests.filter((request) => request.type === 'run')).toHaveLength(3);
    expect(worker.terminated).toBe(0);
  });

  it('collapses a second press into the in-flight run (single-flight)', async () => {
    globalThis.createImageBitmap = (async () => ({ width: 8, height: 8, close: () => {} })) as never;
    const worker = respondingWorker();
    const runner = new SubjectMatteRunner({
      mobile: true,
      sessionIdleMs: 0,
      workerFactory: () => worker as unknown as Worker,
    });

    const first = runner.segment(guide, undefined, guide);
    const second = runner.segment(guide, undefined, guide);

    expect(second).toBe(first);
    await first;
    expect(worker.requests.filter((request) => request.type === 'run')).toHaveLength(1);
  });

  it('releases the session after the idle window while keeping the worker for the next photo', async () => {
    globalThis.createImageBitmap = (async () => ({ width: 8, height: 8, close: () => {} })) as never;
    const worker = respondingWorker();
    const runner = new SubjectMatteRunner({
      mobile: true,
      sessionIdleMs: 10,
      workerFactory: () => worker as unknown as Worker,
    });

    await runner.segment(guide, undefined, guide);
    expect(worker.requests.some((request) => request.type === 'release')).toBe(false);

    await sleep(40);

    expect(worker.requests.some((request) => request.type === 'release')).toBe(true);
    // Session gone, worker (and its evaluated runtime) still there.
    expect(worker.terminated).toBe(0);
    expect(runner.isIdle).toBe(false);
  });

  it('releases the session on an explicit photo change or Clear subject', async () => {
    globalThis.createImageBitmap = (async () => ({ width: 8, height: 8, close: () => {} })) as never;
    const worker = respondingWorker();
    const runner = new SubjectMatteRunner({
      mobile: true,
      sessionIdleMs: MOBILE_SESSION_IDLE_MS,
      workerFactory: () => worker as unknown as Worker,
    });

    await runner.segment(guide, undefined, guide);
    await runner.releaseSession('photo-change');

    expect(worker.requests.some((request) => request.type === 'release')).toBe(true);
    expect(worker.terminated).toBe(0);
  });

  it('keeps the worker after a failed run so a retry does not rebuild the graph', async () => {
    globalThis.createImageBitmap = (async () => ({ width: 8, height: 8, close: () => {} })) as never;
    const worker = fakeWorker((message) =>
      message.type === 'run'
        ? { id: message.id, type: 'error', code: 'network', message: 'Model download failed' }
        : null,
    );
    const runner = new SubjectMatteRunner({
      mobile: true,
      sessionIdleMs: 0,
      workerFactory: () => worker as unknown as Worker,
    });

    await expect(runner.segment(guide, undefined, guide)).rejects.toThrow(/download failed/);
    expect(worker.terminated).toBe(0);
    expect(runner.isIdle).toBe(false);
  });

  it('keeps the worker warm between runs on desktop', async () => {
    globalThis.createImageBitmap = (async () => ({ width: 8, height: 8, close: () => {} })) as never;
    const worker = respondingWorker();
    const runner = new SubjectMatteRunner({
      mobile: false,
      workerFactory: () => worker as unknown as Worker,
    });

    await runner.segment(guide, undefined, guide);
    const run = worker.requests.find((request) => request.type === 'run');
    expect(run).not.toMatchObject({ releaseAfterRun: true });
    expect(worker.terminated).toBe(0);
    expect(runner.isIdle).toBe(false);
  });

  it('prewarms on desktop through the same runner', async () => {
    const worker = fakeWorker((message) =>
      message.type === 'init'
        ? {
            id: message.id,
            type: 'ready',
            createMs: 10,
            warmupMs: 5,
            modelId: 'birefnet-lite-512-fp16',
            provider: 'webgpu',
            timings: TIMINGS,
          }
        : null,
    );
    const runner = new SubjectMatteRunner({
      mobile: false,
      workerFactory: () => worker as unknown as Worker,
    });

    const ready = await runner.prewarm();
    expect(ready.createMs).toBe(10);
    expect(ready.modelId).toBe('birefnet-lite-512-fp16');
    expect(worker.requests[0]).toMatchObject({ type: 'init' });
  });

  it('describes the mobile runtime plan it will use for cache keys', () => {
    const mobile = new SubjectMatteRunner({ mobile: true, workerFactory: () => fakeWorker(() => null) as unknown as Worker });
    const desktop = new SubjectMatteRunner({ mobile: false, workerFactory: () => fakeWorker(() => null) as unknown as Worker });
    expect(mobile.expectedModelId).toBe('u2netp-320-fp32-compat');
    expect(desktop.expectedModelId).toBe('birefnet-lite-512-fp16');
  });
});
