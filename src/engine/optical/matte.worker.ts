/// <reference lib="webworker" />
import { MATTE_SIZE, SUBJECT_MATTE_MODEL } from './subjectMatte';
import {
  importOrt,
  runMatte,
  type OrtModuleLike,
  type OrtSessionLike,
} from './matteInference';
import { MatteModelError, loadMatteWeights, type MatteCacheStorageLike } from './matteModel';
import type { MatteWorkerProgress, MatteWorkerRequest, MatteWorkerResponse } from './matteProtocol';

const scope = self as unknown as DedicatedWorkerGlobalScope;

interface ReadyState {
  ort: OrtModuleLike;
  session: OrtSessionLike;
  createMs: number;
  warmupMs: number;
}

let ready: ReadyState | null = null;
let initPromise: Promise<ReadyState> | null = null;
let initOrtUrl: string | undefined;

function post(message: MatteWorkerResponse, transfer?: Transferable[]): void {
  scope.postMessage(message, transfer ?? []);
}

function progress(id: number, phase: MatteWorkerProgress): void {
  post({ id, type: 'progress', progress: phase });
}

function errorCode(error: unknown): 'network' | 'integrity' | 'unsupported' | 'runtime' {
  if (error instanceof MatteModelError) return error.code;
  const message = (error as Error)?.message ?? '';
  if (/webgpu|gpu adapter|navigator\.gpu/i.test(message)) return 'unsupported';
  return 'runtime';
}

function fail(id: number, error: unknown): void {
  post({ id, type: 'error', code: errorCode(error), message: (error as Error)?.message ?? String(error) });
}

async function initialize(id: number, ortUrl?: string): Promise<ReadyState> {
  if (ready) return ready;
  if (initPromise) return initPromise;
  initOrtUrl = ortUrl ?? initOrtUrl;
  initPromise = (async () => {
    if (!(scope.navigator as Navigator & { gpu?: unknown }).gpu) {
      throw new MatteModelError('unsupported', 'WebGPU is not available in this browser');
    }
    progress(id, { phase: 'module' });
    const ort = await importOrt(initOrtUrl);
    progress(id, { phase: 'download', loaded: 0, total: SUBJECT_MATTE_MODEL.bytes });
    const weights = await loadMatteWeights({
      cacheStorage: (scope as unknown as { caches?: MatteCacheStorageLike }).caches,
      onProgress: (event) =>
        progress(id, {
          phase:
            event.phase === 'cache-hit'
              ? 'download'
              : event.phase === 'ready'
                ? 'create'
                : event.phase,
          loaded: event.loaded,
          total: event.total,
        }),
    });
    progress(id, { phase: 'create' });
    const started = performance.now();
    const session = await ort.InferenceSession.create(weights, {
      executionProviders: ['webgpu'],
      graphOptimizationLevel: 'all',
    });
    const createMs = performance.now() - started;
    progress(id, { phase: 'warmup' });
    const warmupStart = performance.now();
    const black = new Uint8ClampedArray(MATTE_SIZE * MATTE_SIZE * 4);
    for (let index = 3; index < black.length; index += 4) black[index] = 255;
    await runMatte(ort, session, black);
    const warmupMs = performance.now() - warmupStart;
    ready = { ort, session, createMs, warmupMs };
    return ready;
  })();
  try {
    return await initPromise;
  } catch (error) {
    initPromise = null;
    throw error;
  }
}

function drawSquare(bitmap: ImageBitmap): Uint8ClampedArray {
  const canvas = new OffscreenCanvas(MATTE_SIZE, MATTE_SIZE);
  const context = canvas.getContext('2d', { willReadFrequently: true });
  if (!context) throw new Error('OffscreenCanvas 2D context unavailable');
  context.drawImage(bitmap, 0, 0, MATTE_SIZE, MATTE_SIZE);
  return context.getImageData(0, 0, MATTE_SIZE, MATTE_SIZE).data;
}

async function handleRun(id: number, bitmap: ImageBitmap): Promise<void> {
  try {
    const state = await initialize(id);
    progress(id, { phase: 'infer' });
    const started = performance.now();
    const alpha = await runMatte(state.ort, state.session, drawSquare(bitmap));
    const inferMs = performance.now() - started;
    post(
      {
        id,
        type: 'result',
        alpha,
        inferMs,
        createMs: state.createMs,
        warmupMs: state.warmupMs,
      },
      [alpha.buffer as ArrayBuffer],
    );
  } catch (error) {
    fail(id, error);
  } finally {
    bitmap.close();
  }
}

scope.onmessage = (event: MessageEvent<MatteWorkerRequest>) => {
  const message = event.data;
  if (message.type === 'run') {
    void handleRun(message.id, message.bitmap);
    return;
  }
  if (message.type === 'init') {
    initialize(message.id, message.ortUrl)
      .then((state) => post({ id: message.id, type: 'ready', createMs: state.createMs, warmupMs: state.warmupMs }))
      .catch((error) => fail(message.id, error));
    return;
  }
  if (message.type === 'dispose') {
    ready = null;
    initPromise = null;
    post({ id: message.id, type: 'ready', createMs: 0, warmupMs: 0 });
  }
};