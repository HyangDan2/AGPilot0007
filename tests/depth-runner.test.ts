import { afterEach, describe, expect, it } from 'vitest';
import { DepthRunner } from '../src/engine/optical/depthClient';
import type { DepthWorkerRequest, DepthWorkerResponse } from '../src/engine/optical/depthProtocol';
import { ModelResidency } from '../src/engine/optical/modelResidency';

/**
 * WO-HF-02 · WO-04 — depth runner: one inference at a time, request shape, and
 * the single-resident rule. No browser, no ONNX: a fake worker answers with the
 * messages the real one posts.
 */

const TIMINGS = {
  cacheMs: 1,
  downloadMs: 0,
  verifyMs: 2,
  moduleMs: 10,
  sessionMs: 1200,
  warmupMs: 40,
  inferMs: 2100,
  normalizeMs: 8,
  releaseMs: 0,
  totalMs: 3361,
};

function manualWorker() {
  const worker = {
    onmessage: null as ((event: { data: DepthWorkerResponse }) => void) | null,
    onerror: null,
    requests: [] as DepthWorkerRequest[],
    postMessage(message: DepthWorkerRequest, transfer?: Transferable[]) {
      worker.requests.push(message);
      void transfer;
    },
    terminate() {},
    respond(response: DepthWorkerResponse) {
      worker.onmessage?.({ data: response });
    },
  };
  return worker;
}

const originalCreateImageBitmap = globalThis.createImageBitmap;

function stubBitmap() {
  globalThis.createImageBitmap = (async () => ({ close() {} }) as unknown as ImageBitmap) as typeof createImageBitmap;
}

const source = { width: 16, height: 12 } as unknown as CanvasImageSource;

afterEach(() => {
  if (originalCreateImageBitmap) globalThis.createImageBitmap = originalCreateImageBitmap;
  else delete (globalThis as { createImageBitmap?: unknown }).createImageBitmap;
});

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('DepthRunner', () => {
  it('sends the device grid, the tier and the pinned model url', async () => {
    stubBitmap();
    const worker = manualWorker();
    const runner = new DepthRunner({ workerFactory: () => worker as unknown as Worker, mobile: true });
    const run = runner.run(source, { quality: 'quality' });
    await flush();
    const request = worker.requests[0];
    expect(request.type).toBe('run');
    if (request.type !== 'run') throw new Error('unexpected request');
    expect(request.size).toBe(336);
    expect(request.quality).toBe(true);
    expect(request.mobile).toBe(true);
    // Regression: the run message must carry the ORT module URL itself — the
    // worker only falls back to the URL `init` stored, and a run-first flow has
    // no init, which surfaced as "onnxruntime-web URL was not provided".
    expect(request.ortUrl).toContain('ort/1.31.1/ort.webgpu.min.mjs');
    expect(request.modelUrl).toContain('depth-anything-v2-small-fp16.onnx');
    worker.respond({
      id: request.id,
      type: 'result',
      depth: new Float32Array(4).fill(0.25),
      width: 2,
      height: 2,
      modelId: 'depth-anything-v2-small-fp16',
      inputSize: 336,
      inferMs: 2100,
      timings: TIMINGS,
    });
    const result = await run;
    expect(result.field.width).toBe(2);
    expect(result.field.data[0]).toBeCloseTo(0.25, 5);
    expect(result.modelId).toBe('depth-anything-v2-small-fp16');
    expect(result.inferMs).toBe(2100);
    expect(runner.hasSession).toBe(true);
  });

  it('is single-flight: a second press shares the running inference', async () => {
    stubBitmap();
    const worker = manualWorker();
    const runner = new DepthRunner({ workerFactory: () => worker as unknown as Worker });
    const first = runner.run(source);
    const second = runner.run(source);
    expect(second).toBe(first);
    await flush();
    const request = worker.requests[0];
    if (request.type !== 'run') throw new Error('unexpected request');
    worker.respond({
      id: request.id,
      type: 'result',
      depth: new Float32Array(4),
      width: 2,
      height: 2,
      modelId: 'depth-anything-v2-small-q4f16',
      inputSize: 392,
      inferMs: 2200,
      timings: TIMINGS,
    });
    await expect(first).resolves.toBeTruthy();
    expect(worker.requests).toHaveLength(1);
  });

  it('surfaces worker errors with their code', async () => {
    stubBitmap();
    const worker = manualWorker();
    const runner = new DepthRunner({ workerFactory: () => worker as unknown as Worker });
    const run = runner.run(source);
    await flush();
    const request = worker.requests[0];
    worker.respond({ id: request.id, type: 'error', code: 'network', message: 'offline' });
    await expect(run).rejects.toMatchObject({ code: 'network' });
  });

  it('drops the session on release and reports it as gone', async () => {
    const worker = manualWorker();
    const runner = new DepthRunner({ workerFactory: () => worker as unknown as Worker });
    // Build a session first.
    stubBitmap();
    const run = runner.run(source);
    await flush();
    const request = worker.requests[0];
    worker.respond({
      id: request.id,
      type: 'result',
      depth: new Float32Array(4),
      width: 2,
      height: 2,
      modelId: 'depth-anything-v2-small-q4f16',
      inputSize: 392,
      inferMs: 1000,
      timings: TIMINGS,
    });
    await run;
    expect(runner.hasSession).toBe(true);
    const release = runner.releaseSession('mode');
    const releaseRequest = worker.requests[worker.requests.length - 1];
    expect(releaseRequest.type).toBe('release');
    // FIX-02: the session stays reported as resident until the worker confirms
    // the release, so the next claim cannot load on live memory.
    expect(runner.hasSession).toBe(true);
    worker.respond({ id: releaseRequest.id, type: 'released', releaseMs: 5, ok: true });
    const outcome = await release;
    expect(outcome.ok).toBe(true);
    expect(runner.hasSession).toBe(false);
  });

  it('keeps the session reported as resident when the worker refuses to release', async () => {
    const worker = manualWorker();
    const runner = new DepthRunner({ workerFactory: () => worker as unknown as Worker });
    stubBitmap();
    const run = runner.run(source);
    await flush();
    const request = worker.requests[0];
    worker.respond({
      id: request.id,
      type: 'result',
      depth: new Float32Array(4),
      width: 2,
      height: 2,
      modelId: 'depth-anything-v2-small-q4f16',
      inputSize: 392,
      inferMs: 1000,
      timings: TIMINGS,
    });
    await run;
    const release = runner.releaseSession('mode');
    const releaseRequest = worker.requests[worker.requests.length - 1];
    worker.respond({ id: releaseRequest.id, type: 'released', releaseMs: 1, ok: false, message: 'refused' });
    const outcome = await release;
    expect(outcome.ok).toBe(false);
    expect(runner.hasSession).toBe(true);
  });
});

describe('DepthRunner — residency policy (WO-04)', () => {
  it('releases the matte session before building the depth session', async () => {
    stubBitmap();
    const order: string[] = [];
    const residency = new ModelResidency();
    let matteHolds = true;
    residency.register('matte', {
      release: async () => {
        order.push('matte-released');
        matteHolds = false;
      },
      holds: () => matteHolds,
    });
    const worker = manualWorker();
    const runner = new DepthRunner({ workerFactory: () => worker as unknown as Worker, residency });
    const run = runner.run(source);
    await flush();
    expect(order).toEqual(['matte-released']);
    // FIX-02: the depth worker now exists, so depth is the one resident owner.
    expect(residency.holders()).toEqual(['depth']);
    const request = worker.requests[0];
    worker.respond({
      id: request.id,
      type: 'result',
      depth: new Float32Array(4),
      width: 2,
      height: 2,
      modelId: 'depth-anything-v2-small-q4f16',
      inputSize: 392,
      inferMs: 1000,
      timings: TIMINGS,
    });
    await run;
    expect(residency.holders()).toEqual(['depth']);
  });

  it('lets the matte claim release the depth session instead', async () => {
    const residency = new ModelResidency();
    const order: string[] = [];
    let depthHolds = true;
    residency.register('depth', {
      release: async () => {
        order.push('depth-released');
        depthHolds = false;
      },
      holds: () => depthHolds,
    });
    residency.register('matte', {
      release: async () => {
        order.push('matte-released');
      },
      holds: () => false,
    });
    const claimed = await residency.claim('matte');
    expect(claimed.released).toEqual(['depth']);
    expect(order).toEqual(['depth-released']);
  });

  it('releases sequentially, never in parallel', async () => {
    const residency = new ModelResidency();
    const events: string[] = [];
    residency.register('matte', {
      release: async () => {
        events.push('matte:start');
        await new Promise((resolve) => setTimeout(resolve, 5));
        events.push('matte:end');
      },
      holds: () => true,
    });
    residency.register('depth', {
      release: async () => {
        events.push('depth:start');
        events.push('depth:end');
      },
      holds: () => true,
    });
    await residency.claim('matte');
    expect(events).toEqual(['depth:start', 'depth:end']);
  });

  it('refuses the claim when a release fails (FIX-02)', async () => {
    const residency = new ModelResidency();
    residency.register('matte', {
      release: async () => {
        throw new Error('boom');
      },
      holds: () => true,
    });
    const claimed = await residency.claim('depth');
    // The failed owner is not reported as released, and the claimant must not
    // load: its arena may still be resident.
    expect(claimed.released).toEqual([]);
    expect(claimed.failed).toEqual(['matte']);
    expect(claimed.ok).toBe(false);
  });

  it('treats an explicit ok:false release as a failure', async () => {
    const residency = new ModelResidency();
    residency.register('matte', {
      release: async () => ({ ok: false, message: 'runtime refused' }),
      holds: () => true,
    });
    const claimed = await residency.claim('depth');
    expect(claimed.ok).toBe(false);
    expect(claimed.failed).toEqual(['matte']);
  });

  it('serializes overlapping claims so two features do not tear each other down', async () => {
    const residency = new ModelResidency();
    const events: string[] = [];
    residency.register('matte', {
      release: async () => {
        events.push('matte:release:start');
        await new Promise((resolve) => setTimeout(resolve, 5));
        events.push('matte:release:end');
      },
      holds: () => true,
    });
    residency.register('semantic', {
      release: async () => {
        events.push('semantic:release:start');
        events.push('semantic:release:end');
      },
      holds: () => true,
    });
    await Promise.all([residency.claim('depth'), residency.claim('semantic')]);
    // The second claim starts only after the first claim's releases finished.
    expect(events.indexOf('semantic:release:start')).toBeGreaterThan(events.indexOf('matte:release:end'));
  });
});
