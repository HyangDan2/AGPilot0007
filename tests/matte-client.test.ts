import { afterEach, describe, expect, it } from 'vitest';
import { MatteRunError, SubjectMatteRunner } from '../src/engine/optical/matteClient';
import type { MatteWorkerRequest, MatteWorkerResponse } from '../src/engine/optical/matteProtocol';

function fakeWorker(respond: (message: MatteWorkerRequest) => MatteWorkerResponse | null) {
  const worker = {
    onmessage: null as ((event: { data: MatteWorkerResponse }) => void) | null,
    onerror: null,
    requests: [] as MatteWorkerRequest[],
    postMessage(message: MatteWorkerRequest, transfer?: Transferable[]) {
      worker.requests.push(message);
      const response = respond(message);
      if (response) queueMicrotask(() => worker.onmessage?.({ data: response }));
      void transfer;
    },
    terminate() {},
  };
  return worker;
}

const guide = { width: 8, height: 8 } as unknown as CanvasImageSource;

const originalCreateImageBitmap = globalThis.createImageBitmap;

afterEach(() => {
  if (originalCreateImageBitmap) globalThis.createImageBitmap = originalCreateImageBitmap;
  else delete (globalThis as { createImageBitmap?: unknown }).createImageBitmap;
});

describe('SubjectMatteRunner.refine', () => {
  it('re-refines a composed alpha through the worker and copies the input buffer', async () => {
    globalThis.createImageBitmap = (async () => ({ width: 8, height: 8, close: () => {} })) as never;
    const worker = fakeWorker((message) =>
      message.type === 'refine'
        ? {
            id: message.id,
            type: 'refined',
            alpha: Uint8Array.from([1, 2, 3, 4]),
            width: message.guideWidth,
            height: message.guideHeight,
          }
        : null,
    );
    const runner = new SubjectMatteRunner({ workerFactory: () => worker as unknown as Worker });
    const base = Uint8Array.from([10, 20, 30, 40]);

    const result = await runner.refine(base, guide);

    expect(result.alpha).toEqual(Uint8Array.from([1, 2, 3, 4]));
    expect(result.width).toBe(8);
    expect(result.height).toBe(8);
    const sent = worker.requests[0];
    expect(sent.type).toBe('refine');
    if (sent.type !== 'refine') throw new Error('expected a refine request');
    expect(sent.lowAlpha).not.toBe(base);
    expect(sent.lowAlpha.buffer).not.toBe(base.buffer);
    expect(Array.from(sent.lowAlpha)).toEqual(Array.from(base));
  });

  it('rejects unsized guides before touching the worker', async () => {
    const worker = fakeWorker(() => null);
    const runner = new SubjectMatteRunner({ workerFactory: () => worker as unknown as Worker });

    await expect(runner.refine(new Uint8Array(4), {} as unknown as CanvasImageSource)).rejects.toThrow(
      'sized guide',
    );
    expect(worker.requests).toHaveLength(0);
  });

  it('surfaces worker errors as MatteRunError', async () => {
    globalThis.createImageBitmap = (async () => ({ width: 8, height: 8, close: () => {} })) as never;
    const worker = fakeWorker((message) =>
      message.type === 'refine'
        ? { id: message.id, type: 'error', code: 'runtime', message: 'refine failed' }
        : null,
    );
    const runner = new SubjectMatteRunner({ workerFactory: () => worker as unknown as Worker });

    const failure = runner.refine(new Uint8Array(4), guide);
    await expect(failure).rejects.toBeInstanceOf(MatteRunError);
    await expect(failure).rejects.toMatchObject({ code: 'runtime', message: 'refine failed' });
  });
});