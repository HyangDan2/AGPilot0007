/// <reference lib="webworker" />
import { MATTE_SIZE, SUBJECT_MATTE_MODEL } from './subjectMatte';
import {
  importOrt,
  runMatte,
  type OrtModuleLike,
  type OrtSessionLike,
} from './matteInference';
import { MatteModelError, loadMatteWeights, type MatteCacheStorageLike } from './matteModel';
import { refineMatteAlpha } from './matteRefine';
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
let initModelUrl: string | undefined;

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

async function initialize(id: number, ortUrl?: string, modelUrl?: string): Promise<ReadyState> {
  if (ready) return ready;
  if (initPromise) return initPromise;
  initOrtUrl = ortUrl ?? initOrtUrl;
  initModelUrl = modelUrl ?? initModelUrl;
  initPromise = (async () => {
    if (!(scope.navigator as Navigator & { gpu?: unknown }).gpu) {
      throw new MatteModelError('unsupported', 'WebGPU is not available in this browser');
    }
    if (!initOrtUrl) throw new Error('onnxruntime-web URL was not provided');
    progress(id, { phase: 'module' });
    const ort = await importOrt(initOrtUrl);
    progress(id, { phase: 'download', loaded: 0, total: SUBJECT_MATTE_MODEL.bytes });
    const weights = await loadMatteWeights({
      cacheStorage: (scope as unknown as { caches?: MatteCacheStorageLike }).caches,
      model: {
        url: initModelUrl ?? SUBJECT_MATTE_MODEL.url,
        bytes: SUBJECT_MATTE_MODEL.bytes,
        sha256: SUBJECT_MATTE_MODEL.sha256,
      },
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

function squareRgba(bitmap: ImageBitmap): Uint8ClampedArray {
  const canvas = new OffscreenCanvas(MATTE_SIZE, MATTE_SIZE);
  const context = canvas.getContext('2d', { willReadFrequently: true });
  if (!context) throw new Error('OffscreenCanvas 2D context unavailable');
  context.drawImage(bitmap, 0, 0, MATTE_SIZE, MATTE_SIZE);
  return context.getImageData(0, 0, MATTE_SIZE, MATTE_SIZE).data;
}

function nativeRgba(bitmap: ImageBitmap, width: number, height: number): Uint8ClampedArray {
  const canvas = new OffscreenCanvas(width, height);
  const context = canvas.getContext('2d', { willReadFrequently: true });
  if (!context) throw new Error('OffscreenCanvas 2D context unavailable');
  context.drawImage(bitmap, 0, 0);
  return context.getImageData(0, 0, width, height).data;
}

async function handleRun(
  id: number,
  bitmap: ImageBitmap,
  guide: { bitmap: ImageBitmap; width: number; height: number } | null,
  ortUrl?: string,
  modelUrl?: string,
): Promise<void> {
  try {
    const state = await initialize(id, ortUrl, modelUrl);
    progress(id, { phase: 'infer' });
    const started = performance.now();
    const lowAlpha = await runMatte(state.ort, state.session, squareRgba(bitmap));
    const inferMs = performance.now() - started;

    let alpha = lowAlpha;
    let width = MATTE_SIZE;
    let height = MATTE_SIZE;
    let refineMs = 0;
    if (guide) {
      progress(id, { phase: 'refine' });
      const refineStart = performance.now();
      const refined = refineMatteAlpha({
        guide: nativeRgba(guide.bitmap, guide.width, guide.height),
        width: guide.width,
        height: guide.height,
        lowGuide: squareRgba(guide.bitmap),
        lowAlpha,
        lowSize: MATTE_SIZE,
      });
      refineMs = performance.now() - refineStart;
      alpha = refined;
      width = guide.width;
      height = guide.height;
    }

    const transfer: Transferable[] = [alpha.buffer as ArrayBuffer];
    if (alpha !== lowAlpha) transfer.push(lowAlpha.buffer as ArrayBuffer);
    post(
      {
        id,
        type: 'result',
        alpha,
        width,
        height,
        lowAlpha,
        inferMs,
        refineMs,
        createMs: state.createMs,
        warmupMs: state.warmupMs,
      },
      transfer,
    );
  } catch (error) {
    fail(id, error);
  } finally {
    bitmap.close();
    guide?.bitmap.close();
  }
}

function handleRefine(
  id: number,
  lowAlpha: Uint8Array,
  guide: { bitmap: ImageBitmap; width: number; height: number },
): void {
  try {
    progress(id, { phase: 'refine' });
    const refined = refineMatteAlpha({
      guide: nativeRgba(guide.bitmap, guide.width, guide.height),
      width: guide.width,
      height: guide.height,
      lowGuide: squareRgba(guide.bitmap),
      lowAlpha,
      lowSize: MATTE_SIZE,
    });
    post({ id, type: 'refined', alpha: refined, width: guide.width, height: guide.height }, [
      refined.buffer as ArrayBuffer,
    ]);
  } catch (error) {
    fail(id, error);
  } finally {
    guide.bitmap.close();
  }
}

scope.onmessage = (event: MessageEvent<MatteWorkerRequest>) => {
  const message = event.data;
  if (message.type === 'refine') {
    handleRefine(message.id, message.lowAlpha, {
      bitmap: message.guideBitmap,
      width: message.guideWidth,
      height: message.guideHeight,
    });
    return;
  }
  if (message.type === 'run') {
    const guide =
      message.guideBitmap && message.guideWidth && message.guideHeight
        ? { bitmap: message.guideBitmap, width: message.guideWidth, height: message.guideHeight }
        : null;
    void handleRun(message.id, message.bitmap, guide, message.ortUrl, message.modelUrl);
    return;
  }
  if (message.type === 'init') {
    initialize(message.id, message.ortUrl, message.modelUrl)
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