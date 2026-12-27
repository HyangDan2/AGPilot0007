import { afterEach, describe, expect, it, vi } from 'vitest';
import { MatteRunError, SubjectMatteRunner } from '../src/engine/optical/matteClient';
import type { MatteWorkerRequest, MatteWorkerResponse } from '../src/engine/optical/matteProtocol';
import type { MaskData } from '../src/engine/contracts/masks';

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

/** Worker that answers only when the test says so, one message at a time. */
function manualWorker() {
  const worker = {
    onmessage: null as ((event: { data: MatteWorkerResponse }) => void) | null,
    onerror: null,
    requests: [] as MatteWorkerRequest[],
    postMessage(message: MatteWorkerRequest, transfer?: Transferable[]) {
      worker.requests.push(message);
      void transfer;
    },
    terminate() {},
    respond(response: MatteWorkerResponse) {
      worker.onmessage?.({ data: response });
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

const brushMask = (id: string, points: number): MaskData => ({
  id,
  name: id,
  enabled: true,
  blend: 'add',
  opacity: 1,
  inverted: false,
  kind: 'brush',
  strokes: [
    {
      points: Array.from({ length: points }, (_, index) => ({ x: 0.2 + index * 0.02, y: 0.4 })),
      radius: 0.1,
      hardness: 0.6,
      flow: 0.8,
    },
  ],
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
    expect(sent.lowAlpha).toBeDefined();
    expect(sent.lowAlpha).not.toBe(base);
    expect(sent.lowAlpha?.buffer).not.toBe(base.buffer);
    expect(Array.from(sent.lowAlpha ?? [])).toEqual(Array.from(base));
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

describe('SubjectMatteRunner.refineMatte (brush refinement is latest-wins)', () => {
  it('sends the model alpha and the brush stacks so the worker composes them', async () => {
    globalThis.createImageBitmap = (async () => ({ width: 8, height: 8, close: () => {} })) as never;
    const worker = fakeWorker((message) =>
      message.type === 'refine'
        ? {
            id: message.id,
            type: 'refined',
            alpha: Uint8Array.from([9, 9, 9, 9]),
            width: message.guideWidth,
            height: message.guideHeight,
            lowAlpha: Uint8Array.from([1, 1, 1, 1]),
            lowSize: 2,
            refineMs: 3,
          }
        : null,
    );
    const runner = new SubjectMatteRunner({ workerFactory: () => worker as unknown as Worker });
    const base = Uint8Array.from([0, 255, 0, 255]);

    const result = await runner.refineMatte({
      baseAlpha: base,
      add: [brushMask('add', 4)],
      erase: null,
      guide,
    });

    expect(result.alpha).toEqual(Uint8Array.from([9, 9, 9, 9]));
    expect(result.lowAlpha).toEqual(Uint8Array.from([1, 1, 1, 1]));
    expect(result.lowSize).toBe(2);
    const sent = worker.requests[0];
    if (sent.type !== 'refine') throw new Error('expected a refine request');
    expect(sent.baseAlpha).toBeDefined();
    expect(sent.baseAlpha?.buffer).not.toBe(base.buffer);
    expect(sent.lowAlpha).toBeUndefined();
    expect(sent.add?.[0]?.id).toBe('add');
    expect(sent.erase).toBeNull();
  });

  it('drops superseded payloads instead of queueing a backlog of refinements', async () => {
    globalThis.createImageBitmap = (async () => ({ width: 8, height: 8, close: () => {} })) as never;
    const worker = manualWorker();
    const runner = new SubjectMatteRunner({ workerFactory: () => worker as unknown as Worker });
    const base = new Uint8Array(4);

    const first = runner.refineMatte({ baseAlpha: base, add: [brushMask('add-1', 2)], guide });
    // Wait for the first request to reach the worker (it is now in flight).
    await Promise.resolve();
    await Promise.resolve();
    expect(worker.requests).toHaveLength(1);

    const second = runner.refineMatte({ baseAlpha: base, add: [brushMask('add-2', 2)], guide });
    const third = runner.refineMatte({ baseAlpha: base, add: [brushMask('add-3', 2)], guide });
    // Nothing new is posted while the first refinement is running.
    expect(worker.requests).toHaveLength(1);

    const respond = (id: number, value: number) =>
      worker.respond({
        id,
        type: 'refined',
        alpha: Uint8Array.from([value, value, value, value]),
        width: 8,
        height: 8,
      });

    respond(worker.requests[0].id, 1);
    const firstResult = await first;
    expect(firstResult.alpha[0]).toBe(1);

    // Only the newest waiting payload runs; the one in between is gone.
    await vi.waitFor(() => expect(worker.requests).toHaveLength(2));
    const latest = worker.requests[1];
    if (latest.type !== 'refine') throw new Error('expected a refine request');
    expect(latest.add?.[0]?.id).toBe('add-3');

    respond(latest.id, 3);
    await expect(second).resolves.toMatchObject({ alpha: Uint8Array.from([3, 3, 3, 3]) });
    await expect(third).resolves.toMatchObject({ alpha: Uint8Array.from([3, 3, 3, 3]) });
  });

  it('rejects every waiting caller when the runner is disposed mid-refinement', async () => {
    globalThis.createImageBitmap = (async () => ({ width: 8, height: 8, close: () => {} })) as never;
    const worker = manualWorker();
    const runner = new SubjectMatteRunner({ workerFactory: () => worker as unknown as Worker });

    const first = runner.refineMatte({ baseAlpha: new Uint8Array(4), add: [brushMask('a', 2)], guide });
    await Promise.resolve();
    await Promise.resolve();
    const second = runner.refineMatte({ baseAlpha: new Uint8Array(4), add: [brushMask('b', 2)], guide });
    runner.dispose();

    await expect(second).rejects.toBeInstanceOf(MatteRunError);
    // The in-flight request is rejected too (the worker went away with it).
    await expect(first).rejects.toBeInstanceOf(MatteRunError);
  });
});
