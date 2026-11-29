/// <reference lib="webworker" />
import {
  MATTE_RETRY_CROPS,
  MATTE_SIZE,
  SUBJECT_MATTE_MODEL,
  isDegenerateMatte,
  type MatteRetryCrop,
} from './subjectMatte';
import {
  importOrt,
  runMatte,
  type OrtModuleLike,
  type OrtSessionLike,
} from './matteInference';
import { MatteModelError, loadMatteWeights, type MatteCacheStorageLike } from './matteModel';
import { cleanMatteAlpha } from './matteCleanup';
import { refineMatteAlpha } from './matteRefine';
import type { MatteWorkerProgress, MatteWorkerRequest, MatteWorkerResponse } from './matteProtocol';

/**
 * WO-HF-01.2 removed the 3.5 s click-to-alpha budget, so the pipeline is free to
 * trade time for quality. The model itself is still the pinned 512 BiRefNet_lite:
 * swapping it is a PO decision, and the seam for that swap (grid, preprocessing,
 * output semantics, license, blockers) lives in `matteModels.ts`. When a model is
 * chosen there, the 512 assumptions in this file follow `spec.inputSize`:
 * `squareRgba`/`cropRgba`/`mergeCropAlpha` canvases, the `lowSize` passed to
 * `cleanMatteAlpha`/`refineMatteAlpha`, and `alphaFromModelOutput`.
 */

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

/**
 * Squashes an arbitrary source rectangle of the frame into the model input.
 * Used by the subject-crop retry, so the resolution the model sees inside the
 * crop matches a full-frame fit.
 */
function cropRgba(bitmap: ImageBitmap, crop: MatteRetryCrop): Uint8ClampedArray {
  const sourceWidth = bitmap.width;
  const sourceHeight = bitmap.height;
  const cropWidth = Math.max(1, Math.round(sourceWidth * crop.size));
  const cropHeight = Math.max(1, Math.round(sourceHeight * crop.size));
  const x0 = Math.min(Math.max(0, Math.round(sourceWidth * crop.cx - cropWidth / 2)), sourceWidth - cropWidth);
  const y0 = Math.min(Math.max(0, Math.round(sourceHeight * crop.cy - cropHeight / 2)), sourceHeight - cropHeight);
  const canvas = new OffscreenCanvas(MATTE_SIZE, MATTE_SIZE);
  const context = canvas.getContext('2d', { willReadFrequently: true });
  if (!context) throw new Error('OffscreenCanvas 2D context unavailable');
  context.drawImage(bitmap, x0, y0, cropWidth, cropHeight, 0, 0, MATTE_SIZE, MATTE_SIZE);
  return context.getImageData(0, 0, MATTE_SIZE, MATTE_SIZE).data;
}

/**
 * Places a crop alpha back on the frame grid, keeping the stronger of the two
 * values where crops overlap (a crop that saw the subject wins over one that
 * did not).
 */
function mergeCropAlpha(
  target: Uint8Array,
  tile: Uint8Array,
  crop: MatteRetryCrop,
  frameWidth: number,
  frameHeight: number,
): void {
  const gridWidth = MATTE_SIZE;
  const gridHeight = MATTE_SIZE;
  const sourceWidth = frameWidth;
  const sourceHeight = frameHeight;
  const cropWidth = Math.max(1, Math.round(sourceWidth * crop.size));
  const cropHeight = Math.max(1, Math.round(sourceHeight * crop.size));
  const x0 = Math.min(Math.max(0, Math.round(sourceWidth * crop.cx - cropWidth / 2)), sourceWidth - cropWidth);
  const y0 = Math.min(Math.max(0, Math.round(sourceHeight * crop.cy - cropHeight / 2)), sourceHeight - cropHeight);
  const gx0 = Math.round((x0 / sourceWidth) * gridWidth);
  const gy0 = Math.round((y0 / sourceHeight) * gridHeight);
  const gw = Math.max(1, Math.round((cropWidth / sourceWidth) * gridWidth));
  const gh = Math.max(1, Math.round((cropHeight / sourceHeight) * gridHeight));
  for (let y = 0; y < gh; y++) {
    const ty = Math.min(MATTE_SIZE - 1, Math.floor((y * MATTE_SIZE) / gh));
    const targetY = gy0 + y;
    if (targetY >= gridHeight) break;
    for (let x = 0; x < gw; x++) {
      const tx = Math.min(MATTE_SIZE - 1, Math.floor((x * MATTE_SIZE) / gw));
      const targetX = gx0 + x;
      if (targetX >= gridWidth) break;
      const value = tile[ty * MATTE_SIZE + tx];
      const index = targetY * gridWidth + targetX;
      if (value > target[index]) target[index] = value;
    }
  }
}

function nativeRgba(bitmap: ImageBitmap, width: number, height: number): Uint8ClampedArray {
  const canvas = new OffscreenCanvas(width, height);
  const context = canvas.getContext('2d', { willReadFrequently: true });
  if (!context) throw new Error('OffscreenCanvas 2D context unavailable');
  context.drawImage(bitmap, 0, 0);
  return context.getImageData(0, 0, width, height).data;
}

/**
 * Runs the model and returns the frame alpha on the 512 grid.
 *
 * A degenerate first pass (no subject found) is retried on tighter crops of the
 * same frame — the failure is a scale problem, not a missing subject — and the
 * crop results are merged back onto the frame grid. Crops are only paid for
 * when the first pass is empty, so the normal path stays one inference.
 */
async function inferFrameAlpha(
  id: number,
  state: ReadyState,
  bitmap: ImageBitmap,
): Promise<{ lowAlpha: Uint8Array; retryCrops: number }> {
  progress(id, { phase: 'infer' });
  const first = await runMatte(state.ort, state.session, squareRgba(bitmap));
  if (!isDegenerateMatte(first)) return { lowAlpha: first, retryCrops: 0 };

  progress(id, { phase: 'retry' });
  const merged = new Uint8Array(MATTE_SIZE * MATTE_SIZE);
  let retryCrops = 0;
  for (let index = 0; index < MATTE_RETRY_CROPS.length; index++) {
    const crop = MATTE_RETRY_CROPS[index];
    const tile = await runMatte(state.ort, state.session, cropRgba(bitmap, crop));
    mergeCropAlpha(merged, tile, crop, bitmap.width, bitmap.height);
    retryCrops += 1;
    // The centred crop covers the common case; stop as soon as it works.
    if (index === 0 && !isDegenerateMatte(merged)) break;
  }
  return { lowAlpha: isDegenerateMatte(merged) ? first : merged, retryCrops };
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
    const started = performance.now();
    const { lowAlpha: modelAlpha, retryCrops } = await inferFrameAlpha(id, state, bitmap);
    const inferMs = performance.now() - started;

    let lowAlpha = modelAlpha;
    if (guide) {
      // Veil / backdrop residue is removed on the 512 grid before upsampling so
      // the correction stays smooth (no per-pixel speckle at working size).
      progress(id, { phase: 'clean' });
      lowAlpha = cleanMatteAlpha(modelAlpha, squareRgba(guide.bitmap), MATTE_SIZE);
    }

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
    if (lowAlpha !== modelAlpha) transfer.push(modelAlpha.buffer as ArrayBuffer);
    post(
      {
        id,
        type: 'result',
        alpha,
        width,
        height,
        lowAlpha,
        retryCrops,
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
    // The composed alpha already contains the cleaned model base plus the
    // user's strokes: only the edge-aware upsample runs here, so brush work is
    // never suppressed.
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
