/// <reference lib="webworker" />
import { MATTE_RETRY_CROPS, isDegenerateMatte, type MatteRetryCrop } from './subjectMatte';
import {
  importOrt,
  runMatte,
  type OrtModuleLike,
  type OrtSessionLike,
} from './matteInference';
import { MatteModelError, loadMatteWeights, type MatteCacheStorageLike } from './matteModel';
import { resolveMatteModel, selectRuntimeMatteModel, type MatteModelSpec } from './matteModels';
import { cleanMatteAlpha } from './matteCleanup';
import { refineMatteAlpha } from './matteRefine';
import type { MatteWorkerProgress, MatteWorkerRequest, MatteWorkerResponse } from './matteProtocol';

/**
 * WO-HF-01.2 removed the 3.5 s click-to-alpha budget, so the pipeline is free to
 * trade time for quality. The model, its grid, its preprocessing and its output
 * semantics come from `matteModels.ts` (`resolveMatteModel()`); nothing here
 * assumes 512 any more. On the `hf-01-2-model-upgrade` branch the default spec is
 * BiRefNet_lite 1024, and the 512 checkpoint stays selectable.
 *
 * Grid-sized work (`squareRgba` / `cropRgba` / `mergeCropAlpha` canvases, the
 * `lowSize` passed to `cleanMatteAlpha` / `refineMatteAlpha`, and the warm-up
 * tensor) all follow `spec.inputSize`.
 */

const scope = self as unknown as DedicatedWorkerGlobalScope;

interface ReadyState {
  ort: OrtModuleLike;
  session: OrtSessionLike;
  spec: MatteModelSpec;
  createMs: number;
  warmupMs: number;
}

let ready: ReadyState | null = null;
let initPromise: Promise<ReadyState> | null = null;
let initOrtUrl: string | undefined;
let initModelUrl: string | undefined;
/** Last spec resolved or loaded, so `refine` knows the grid before a session exists. */
let activeSpec: MatteModelSpec | null = null;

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

function sameOriginWeightsUrl(spec: MatteModelSpec): string {
  try {
    return new URL(spec.weights.sameOrigin, scope.location.href).href;
  } catch {
    return spec.weights.sameOrigin;
  }
}

/**
 * Downloads the active spec's weights once, verifying the pinned SHA-256.
 *
 * The same-origin copy under `public/models/` is the normal path (it is what the
 * app ships). The 114.5 MB 1024 export is deliberately not committed to Git, so
 * a test checkout may not have it; in that case the pinned upstream URL from the
 * registry is tried before failing. Both routes are verified against the same
 * sha256, so a fallback download cannot put unverified weights into the session.
 */
async function loadSpecWeights(
  id: number,
  spec: MatteModelSpec,
  modelUrl: string,
): Promise<Uint8Array> {
  const onProgress = (event: {
    phase: 'download' | 'verify' | 'ready' | 'cache-hit';
    loaded: number;
    total: number;
  }) =>
    progress(id, {
      phase:
        event.phase === 'cache-hit' ? 'download' : event.phase === 'ready' ? 'create' : event.phase,
      loaded: event.loaded,
      total: event.total,
    });
  const cacheStorage = (scope as unknown as { caches?: MatteCacheStorageLike }).caches;

  try {
    return await loadMatteWeights({
      cacheStorage,
      model: { url: modelUrl, bytes: spec.weights.bytes, sha256: spec.weights.sha256 },
      onProgress,
    });
  } catch (error) {
    const upstream = spec.weights.url;
    if (!(error instanceof MatteModelError) || error.code !== 'network' || !upstream || upstream === modelUrl) {
      throw error;
    }
    // Local test copy absent or unreadable: retry the pinned upstream export.
    progress(id, { phase: 'download', loaded: 0, total: spec.weights.bytes });
    return loadMatteWeights({
      cacheStorage,
      model: { url: upstream, bytes: spec.weights.bytes, sha256: spec.weights.sha256 },
      onProgress,
    });
  }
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
    const gpu = (scope.navigator as unknown as { gpu: { requestAdapter(): Promise<{ features: { has(name: string): boolean } } | null> } }).gpu;
    const adapter = await gpu.requestAdapter();
    if (!adapter) throw new MatteModelError('unsupported', 'No WebGPU adapter available in worker');
    let spec = selectRuntimeMatteModel(adapter.features.has('shader-f16'));
    activeSpec = spec;
    progress(id, { phase: 'module' });
    const ort = await importOrt(initOrtUrl);
    const createSession = async (chosen: MatteModelSpec, provider: 'webgpu' | 'wasm' = 'webgpu'): Promise<OrtSessionLike> => {
      // The client supplies the default FP16 URL. Never reuse that URL with FP32 hash/size.
      const defaultUrl = initModelUrl ?? sameOriginWeightsUrl(resolveMatteModel());
      const url = chosen.id === resolveMatteModel().id
        ? defaultUrl
        : new URL(chosen.weights.sameOrigin.replace(/^models\//, ''), new URL('.', defaultUrl)).href;
      progress(id, { phase: 'download', loaded: 0, total: chosen.weights.bytes });
      const weights = await loadSpecWeights(id, chosen, url);
      progress(id, { phase: 'create' });
      return ort.InferenceSession.create(weights, {
        executionProviders: [provider],
        graphOptimizationLevel: 'all',
      });
    };
    const started = performance.now();
    let session: OrtSessionLike;
    try {
      session = await createSession(spec);
    } catch (error) {
      if (spec.id === resolveMatteModel().id && /shader.f16|requires f16|float16.*not support/i.test((error as Error).message)) {
        spec = selectRuntimeMatteModel(false);
        activeSpec = spec;
        try {
          session = await createSession(spec);
        } catch (fallbackError) {
          if (fallbackError instanceof MatteModelError) throw fallbackError;
          throw new Error(`WebGPU FP32 fallback failed: ${(fallbackError as Error).message}`);
        }
      } else {
        if (error instanceof MatteModelError) throw error;
        throw new Error(`WebGPU session creation (${spec.label}) failed: ${(error as Error).message}`);
      }
    }
    let createMs = performance.now() - started;
    progress(id, { phase: 'warmup' });
    const warmupStart = performance.now();
    const grid = spec.inputSize;
    const black = new Uint8ClampedArray(grid * grid * 4);
    for (let index = 3; index < black.length; index += 4) black[index] = 255;
    try {
      await runMatte(ort, session, black, spec);
    } catch (error) {
      const releasable = session as OrtSessionLike & { release?: () => Promise<void> };
      try { await releasable.release?.(); } catch { /* retain original error */ }
      const reason = (error as Error).message;
      if (!/too many storage buffers|maxStorageBuffersPerShaderStage|requires f16|shader.f16/i.test(reason)) {
        throw new Error(`WebGPU warmup (${spec.label}) failed: ${reason}`);
      }
      // A GPU binding-limit failure is not a bad image or a corrupt checkpoint.
      // Retry the verified FP32 checkpoint using the CPU/WASM execution provider.
      console.warn('[Subject matte] WebGPU warmup failed; retrying FP32 WASM:', reason);
      spec = selectRuntimeMatteModel(false);
      activeSpec = spec;
      const fallbackStarted = performance.now();
      try {
        session = await createSession(spec, 'wasm');
        createMs += performance.now() - fallbackStarted;
        progress(id, { phase: 'warmup' });
        await runMatte(ort, session, black, spec);
      } catch (fallbackError) {
        try { await (session as OrtSessionLike & { release?: () => Promise<void> }).release?.(); } catch { /* retain original error */ }
        if (fallbackError instanceof MatteModelError) throw fallbackError;
        throw new Error(`CPU/WASM fallback failed: ${(fallbackError as Error).message}; original GPU error: ${reason}`);
      }
    }
    const warmupMs = performance.now() - warmupStart;
    ready = { ort, session, spec, createMs, warmupMs };
    return ready;
  })();
  try {
    return await initPromise;
  } catch (error) {
    initPromise = null;
    throw error;
  }
}

function squareRgba(bitmap: ImageBitmap, size: number): Uint8ClampedArray {
  const canvas = new OffscreenCanvas(size, size);
  const context = canvas.getContext('2d', { willReadFrequently: true });
  if (!context) throw new Error('OffscreenCanvas 2D context unavailable');
  context.drawImage(bitmap, 0, 0, size, size);
  return context.getImageData(0, 0, size, size).data;
}

/**
 * Squashes an arbitrary source rectangle of the frame into the model input.
 * Used by the subject-crop retry, so the resolution the model sees inside the
 * crop matches a full-frame fit.
 */
function cropRgba(bitmap: ImageBitmap, crop: MatteRetryCrop, size: number): Uint8ClampedArray {
  const sourceWidth = bitmap.width;
  const sourceHeight = bitmap.height;
  const cropWidth = Math.max(1, Math.round(sourceWidth * crop.size));
  const cropHeight = Math.max(1, Math.round(sourceHeight * crop.size));
  const x0 = Math.min(Math.max(0, Math.round(sourceWidth * crop.cx - cropWidth / 2)), sourceWidth - cropWidth);
  const y0 = Math.min(Math.max(0, Math.round(sourceHeight * crop.cy - cropHeight / 2)), sourceHeight - cropHeight);
  const canvas = new OffscreenCanvas(size, size);
  const context = canvas.getContext('2d', { willReadFrequently: true });
  if (!context) throw new Error('OffscreenCanvas 2D context unavailable');
  context.drawImage(bitmap, x0, y0, cropWidth, cropHeight, 0, 0, size, size);
  return context.getImageData(0, 0, size, size).data;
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
  size: number,
): void {
  const gridWidth = size;
  const gridHeight = size;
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
    const ty = Math.min(size - 1, Math.floor((y * size) / gh));
    const targetY = gy0 + y;
    if (targetY >= gridHeight) break;
    for (let x = 0; x < gw; x++) {
      const tx = Math.min(size - 1, Math.floor((x * size) / gw));
      const targetX = gx0 + x;
      if (targetX >= gridWidth) break;
      const value = tile[ty * size + tx];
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
 * Runs the model and returns the frame alpha on the model grid.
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
  const { spec } = state;
  const size = spec.inputSize;
  const first = await runMatte(state.ort, state.session, squareRgba(bitmap, size), spec);
  if (!isDegenerateMatte(first)) return { lowAlpha: first, retryCrops: 0 };

  progress(id, { phase: 'retry' });
  const merged = new Uint8Array(size * size);
  let retryCrops = 0;
  for (let index = 0; index < MATTE_RETRY_CROPS.length; index++) {
    const crop = MATTE_RETRY_CROPS[index];
    const tile = await runMatte(state.ort, state.session, cropRgba(bitmap, crop, size), spec);
    mergeCropAlpha(merged, tile, crop, bitmap.width, bitmap.height, size);
    retryCrops += 1;
    // The centred crop covers the common case; stop as soon as it works.
    if (index === 0 && !isDegenerateMatte(merged)) break;
  }
  return { lowAlpha: isDegenerateMatte(merged) ? first : merged, retryCrops };
}

/**
 * Grid edge of a low-res alpha buffer. `refine` receives only the composed
 * buffer, so its side length is the grid it was built on.
 */
function gridEdgeOf(lowAlpha: Uint8Array): number {
  const edge = Math.round(Math.sqrt(lowAlpha.length));
  if (edge * edge !== lowAlpha.length) throw new Error('Low-res alpha is not a square grid');
  return edge;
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
    const size = state.spec.inputSize;
    const started = performance.now();
    const { lowAlpha: modelAlpha, retryCrops } = await inferFrameAlpha(id, state, bitmap);
    const inferMs = performance.now() - started;

    let lowAlpha = modelAlpha;
    if (guide) {
      // Veil / backdrop residue is removed on the model grid before upsampling
      // so the correction stays smooth (no per-pixel speckle at working size).
      progress(id, { phase: 'clean' });
      lowAlpha = cleanMatteAlpha(modelAlpha, squareRgba(guide.bitmap, size), size);
    }

    let alpha = lowAlpha;
    let width = size;
    let height = size;
    let refineMs = 0;
    if (guide) {
      progress(id, { phase: 'refine' });
      const refineStart = performance.now();
      const refined = refineMatteAlpha({
        guide: nativeRgba(guide.bitmap, guide.width, guide.height),
        width: guide.width,
        height: guide.height,
        lowGuide: squareRgba(guide.bitmap, size),
        lowAlpha,
        lowSize: size,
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
        lowSize: size,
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
  lowSizeHint?: number,
): void {
  try {
    progress(id, { phase: 'refine' });
    // The composed alpha already contains the cleaned model base plus the
    // user's strokes: only the edge-aware upsample runs here, so brush work is
    // never suppressed.
    const lowSize = lowSizeHint ?? (lowAlpha.length > 0 ? gridEdgeOf(lowAlpha) : (activeSpec?.inputSize ?? 0));
    if (lowSize <= 0) throw new Error('Refinement needs the matte grid size');
    const refined = refineMatteAlpha({
      guide: nativeRgba(guide.bitmap, guide.width, guide.height),
      width: guide.width,
      height: guide.height,
      lowGuide: squareRgba(guide.bitmap, lowSize),
      lowAlpha,
      lowSize,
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
    handleRefine(
      message.id,
      message.lowAlpha,
      {
        bitmap: message.guideBitmap,
        width: message.guideWidth,
        height: message.guideHeight,
      },
      message.lowSize,
    );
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
