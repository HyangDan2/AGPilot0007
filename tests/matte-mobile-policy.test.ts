import { afterEach, describe, expect, it } from 'vitest';
import { MatteRunError, SubjectMatteRunner } from '../src/engine/optical/matteClient';
import type { MatteWorkerRequest, MatteWorkerResponse } from '../src/engine/optical/matteProtocol';

/**
 * P0 iOS crash hotfix — the matte runner's mobile policy:
 *  - `prewarm()` must never touch a worker on a phone-class device,
 *  - a run must ask the worker to release the session and terminate it,
 *  - desktop keeps the worker warm between runs.
 */

function fakeWorker(respond: (message: MatteWorkerRequest) => MatteWorkerResponse | null) {
  const worker = {
    onmessage: null as ((event: { data: MatteWorkerResponse }) => void) | null,
    onerror: null,
    requests: [] as MatteWorkerRequest[],
    terminated: 0,
    postMessage(message: MatteWorkerRequest, transfer?: Transferable[]) {
      worker.requests.push(message);
      if (message.type === 'dispose') return;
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
    createMs: 1,
    warmupMs: 1,
  };
}

describe('SubjectMatteRunner mobile policy', () => {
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

  it('asks the worker to release the session and terminates it after a run', async () => {
    globalThis.createImageBitmap = (async () => ({ width: 8, height: 8, close: () => {} })) as never;
    const worker = fakeWorker((message) => (message.type === 'run' ? result(message) : null));
    const runner = new SubjectMatteRunner({
      mobile: true,
      workerFactory: () => worker as unknown as Worker,
    });

    const output = await runner.segment(guide, undefined, guide);

    expect(output.width).toBe(8);
    const run = worker.requests.find((request) => request.type === 'run');
    expect(run).toMatchObject({ type: 'run', releaseAfterRun: true });
    // Alpha is back and the model's memory is gone: worker terminated, idle true.
    expect(worker.terminated).toBeGreaterThanOrEqual(1);
    expect(runner.isIdle).toBe(true);
  });

  it('releases even when the run fails, so a failed download leaves no worker behind', async () => {
    globalThis.createImageBitmap = (async () => ({ width: 8, height: 8, close: () => {} })) as never;
    const worker = fakeWorker((message) =>
      message.type === 'run'
        ? { id: message.id, type: 'error', code: 'network', message: 'Model download failed' }
        : null,
    );
    const runner = new SubjectMatteRunner({
      mobile: true,
      workerFactory: () => worker as unknown as Worker,
    });

    await expect(runner.segment(guide, undefined, guide)).rejects.toThrow(/download failed/);
    expect(worker.terminated).toBeGreaterThanOrEqual(1);
    expect(runner.isIdle).toBe(true);
  });

  it('keeps the worker warm between runs on desktop', async () => {
    globalThis.createImageBitmap = (async () => ({ width: 8, height: 8, close: () => {} })) as never;
    const worker = fakeWorker((message) => (message.type === 'run' ? result(message) : null));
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
        ? { id: message.id, type: 'ready', createMs: 10, warmupMs: 5 }
        : null,
    );
    const runner = new SubjectMatteRunner({
      mobile: false,
      workerFactory: () => worker as unknown as Worker,
    });

    const ready = await runner.prewarm();
    expect(ready.createMs).toBe(10);
    expect(worker.requests[0]).toMatchObject({ type: 'init' });
  });
});
