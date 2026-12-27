/**
 * WO-HF-05 · FIX-02/FIX-03 — semantic worker reliability.
 *
 * These pin the contracts the correction added:
 *  - the semantic graph claims the single-resident slot before it is built and
 *    refuses to load when a previous release failed,
 *  - one job per photo+grid is posted at a time (no duplicate inference),
 *  - a queued latest-wins request is dropped when the in-flight answer was
 *    already accepted for that key,
 *  - a release resolves only after the worker acknowledges it, and a refused
 *    release keeps the owner resident,
 *  - solved class maps survive a photo switch (FIX-02 cache rule).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SemanticClassMaps } from '../src/engine/local/semanticInference';
import { MASK_SEMANTIC_CLASSES } from '../src/engine/contracts/maskLayers';
import {
  discardSemanticInFlight,
  requestSemanticCoverage,
  resetSemanticCoverageForTests,
  semanticCoverageState,
} from '../src/engine/local/semanticSolveAsync';
import {
  releaseSemanticSolveWorker,
  semanticWorkerDiagnostics,
  startSemanticSolveWorker,
  stopSemanticSolveWorker,
} from '../src/engine/local/semanticSolveClient';
import { ModelResidency } from '../src/engine/optical/modelResidency';
import type { SemanticWorkerRequest, SemanticWorkerResponse } from '../src/engine/local/semanticSolveProtocol';

class FakeWorker {
  requests: SemanticWorkerRequest[] = [];
  terminated = 0;
  onmessage: ((event: MessageEvent<SemanticWorkerResponse>) => void) | null = null;
  onerror: ((event: { message?: string }) => void) | null = null;
  postMessage(message: SemanticWorkerRequest): void {
    this.requests.push(message);
  }
  terminate(): void {
    this.terminated += 1;
  }
  respond(message: SemanticWorkerResponse): void {
    this.onmessage?.({ data: message } as MessageEvent<SemanticWorkerResponse>);
  }
}

const maps = (grid: { width: number; height: number }): SemanticClassMaps =>
  Object.fromEntries(
    MASK_SEMANTIC_CLASSES.map((id) => [id, new Float32Array(grid.width * grid.height)]),
  ) as SemanticClassMaps;

const grid = { width: 8, height: 8 };
const pixels = { width: 8, height: 8, data: new Uint8ClampedArray(8 * 8 * 4) };
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

const solveRequest = (worker: FakeWorker) => worker.requests.find((request) => request.type === 'solve');

let worker: FakeWorker;

beforeEach(() => {
  resetSemanticCoverageForTests();
  stopSemanticSolveWorker();
  worker = new FakeWorker();
});

describe('semantic worker — residency (FIX-02)', () => {
  it('claims the semantic slot and releases the matte session before posting the job', async () => {
    const residency = new ModelResidency();
    const events: string[] = [];
    let matteHolds = true;
    residency.register('matte', {
      release: async () => {
        events.push('matte-released');
        matteHolds = false;
      },
      holds: () => matteHolds,
    });
    startSemanticSolveWorker({ workerFactory: () => worker as unknown as Worker, residency });
    requestSemanticCoverage({ key: 'p::8x8', photoKey: 'p', grid, pixels, modelId: 'semantic' });
    await tick();
    expect(events).toEqual(['matte-released']);
    expect(solveRequest(worker)).toBeTruthy();
  });

  it('does not post the job when a previous release failed', async () => {
    const residency = new ModelResidency();
    residency.register('matte', {
      release: async () => ({ ok: false, message: 'arena stuck' }),
      holds: () => true,
    });
    startSemanticSolveWorker({ workerFactory: () => worker as unknown as Worker, residency });
    requestSemanticCoverage({ key: 'p::8x8', photoKey: 'p', grid, pixels, modelId: 'semantic' });
    await tick();
    expect(solveRequest(worker)).toBeUndefined();
    const entry = semanticCoverageState('p::8x8');
    expect(entry?.state).toBe('failed');
    expect(entry?.message).toContain('could not release its memory');
  });
});

describe('semantic worker — serialization and latest-wins (FIX-03)', () => {
  it('posts one inference per photo and drops the queued request when its answer lands', async () => {
    startSemanticSolveWorker({ workerFactory: () => worker as unknown as Worker, residency: new ModelResidency() });
    const first = requestSemanticCoverage({ key: 'p::8x8', photoKey: 'p', grid, pixels, modelId: 'semantic' });
    expect(first.state).toBe('solving');
    // A second request for the same photo+grid while solving is not scheduled.
    const second = requestSemanticCoverage({ key: 'p::8x8', photoKey: 'p', grid, pixels, modelId: 'semantic' });
    expect(second.state).toBe('solving');
    await tick();
    const jobs = worker.requests.filter((request) => request.type === 'solve');
    expect(jobs).toHaveLength(1);
    const job = jobs[0] as Extract<SemanticWorkerRequest, { type: 'solve' }>;
    worker.respond({
      type: 'result',
      id: job.id,
      epoch: job.epoch,
      key: job.key,
      ok: true,
      maps: maps(grid),
      stats: null,
      failure: 'none',
      message: null,
      workerMilliseconds: 5,
    });
    expect(semanticCoverageState('p::8x8')?.state).toBe('ready');
    await tick();
    expect(worker.requests.filter((request) => request.type === 'solve')).toHaveLength(1);
  });

  it('drops an in-flight answer for an abandoned epoch (cancel / photo switch)', async () => {
    startSemanticSolveWorker({ workerFactory: () => worker as unknown as Worker, residency: new ModelResidency() });
    requestSemanticCoverage({ key: 'p::8x8', photoKey: 'p', grid, pixels, modelId: 'semantic' });
    await tick();
    const job = solveRequest(worker) as Extract<SemanticWorkerRequest, { type: 'solve' }>;
    const { invalidateAllSemanticCoverage } = await import('../src/engine/local/semanticSolveAsync');
    invalidateAllSemanticCoverage();
    worker.respond({
      type: 'result',
      id: job.id,
      epoch: job.epoch,
      key: job.key,
      ok: true,
      maps: maps(grid),
      stats: null,
      failure: 'none',
      message: null,
      workerMilliseconds: 5,
    });
    expect(semanticCoverageState('p::8x8')).toBeNull();
  });

  it('keeps solved class maps across a photo switch (FIX-02 cache)', async () => {
    startSemanticSolveWorker({ workerFactory: () => worker as unknown as Worker, residency: new ModelResidency() });
    requestSemanticCoverage({ key: 'p::8x8', photoKey: 'p', grid, pixels, modelId: 'semantic' });
    await tick();
    const job = solveRequest(worker) as Extract<SemanticWorkerRequest, { type: 'solve' }>;
    worker.respond({
      type: 'result',
      id: job.id,
      epoch: job.epoch,
      key: job.key,
      ok: true,
      maps: maps(grid),
      stats: null,
      failure: 'none',
      message: null,
      workerMilliseconds: 5,
    });
    discardSemanticInFlight();
    // The next photo's compile must not pay for another inference for this photo.
    const again = requestSemanticCoverage({ key: 'p::8x8', photoKey: 'p', grid, pixels, modelId: 'semantic' });
    expect(again.state).toBe('ready');
    expect(worker.requests.filter((request) => request.type === 'solve')).toHaveLength(1);
  });
});

describe('semantic worker — release and memory reclamation (FIX-02)', () => {
  it('resolves a release only after the worker acknowledges it', async () => {
    startSemanticSolveWorker({ workerFactory: () => worker as unknown as Worker, residency: new ModelResidency() });
    requestSemanticCoverage({ key: 'p::8x8', photoKey: 'p', grid, pixels, modelId: 'semantic' });
    await tick();
    const job = solveRequest(worker) as Extract<SemanticWorkerRequest, { type: 'solve' }>;
    worker.respond({
      type: 'result',
      id: job.id,
      epoch: job.epoch,
      key: job.key,
      ok: true,
      maps: maps(grid),
      stats: null,
      failure: 'none',
      message: null,
      workerMilliseconds: 5,
    });
    expect(semanticWorkerDiagnostics().sessionAlive).toBe(true);
    const released = vi.fn();
    void releaseSemanticSolveWorker('manual').then(released);
    const request = worker.requests[worker.requests.length - 1];
    expect(request.type).toBe('release');
    await tick();
    expect(released).not.toHaveBeenCalled();
    worker.respond({ type: 'released', id: (request as { id: number }).id, ok: true, releaseMs: 4 });
    await tick();
    expect(released).toHaveBeenCalledWith(expect.objectContaining({ ok: true, releaseMs: 4 }));
    expect(semanticWorkerDiagnostics().sessionAlive).toBe(false);
  });

  it('keeps the owner resident when the worker refuses to release', async () => {
    startSemanticSolveWorker({ workerFactory: () => worker as unknown as Worker, residency: new ModelResidency() });
    requestSemanticCoverage({ key: 'p::8x8', photoKey: 'p', grid, pixels, modelId: 'semantic' });
    await tick();
    const job = solveRequest(worker) as Extract<SemanticWorkerRequest, { type: 'solve' }>;
    worker.respond({
      type: 'result',
      id: job.id,
      epoch: job.epoch,
      key: job.key,
      ok: true,
      maps: maps(grid),
      stats: null,
      failure: 'none',
      message: null,
      workerMilliseconds: 5,
    });
    const pending = releaseSemanticSolveWorker('manual');
    const request = worker.requests[worker.requests.length - 1] as { id: number };
    worker.respond({ type: 'released', id: request.id, ok: false, message: 'refused', releaseMs: 0 });
    const result = await pending;
    expect(result.ok).toBe(false);
    expect(semanticWorkerDiagnostics().sessionAlive).toBe(true);
  });

  it('terminates the worker as the last resort and reports the release', async () => {
    vi.useFakeTimers();
    try {
      startSemanticSolveWorker({ workerFactory: () => worker as unknown as Worker, residency: new ModelResidency() });
      requestSemanticCoverage({ key: 'p::8x8', photoKey: 'p', grid, pixels, modelId: 'semantic' });
      // Flush the residency claim chain under fake timers.
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(0);
      const job = solveRequest(worker) as Extract<SemanticWorkerRequest, { type: 'solve' }>;
      worker.respond({
        type: 'result',
        id: job.id,
        epoch: job.epoch,
        key: job.key,
        ok: true,
        maps: maps(grid),
        stats: null,
        failure: 'none',
        message: null,
        workerMilliseconds: 5,
      });
      const pending = releaseSemanticSolveWorker('manual');
      await vi.advanceTimersByTimeAsync(31000);
      const result = await pending;
      expect(result.ok).toBe(true);
      expect(result.terminated).toBe(true);
      expect(worker.terminated).toBe(1);
      expect(semanticWorkerDiagnostics().sessionAlive).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });
});
