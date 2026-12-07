/// <reference lib="webworker" />
import { MATTE_RETRY_CROPS, isDegenerateMatte, type MatteRetryCrop } from './subjectMatte';
import {
  importOrt,
  runMatte,
  type OrtModuleLike,
  type OrtSessionLike,
} from './matteInference';
import { MatteModelError, loadMatteWeights, type MatteCacheStorageLike } from './matteModel';
import { resolveMatteModel, type MatteModelSpec } from './matteModels';
import { planMatteRuntime, type MatteRuntimeMode } from './matteRuntimePolicy';
import { composeMatteAlpha } from './subjectMatte';
import { composeMaskStack } from '../local/maskRaster';
import type { MaskData } from '../contracts/masks';
import { cleanMatteAlpha } from './matteCleanup';
import { refineMatteAlpha } from './matteRefine';
import {
  EMPTY_MATTE_TIMINGS,
  type MatteStageTimings,
  type MatteWorkerPhase,
  type MatteWorkerProgress,
  type MatteWorkerRequest,
  type MatteWorkerResponse,
} from './matteProtocol';

/**
 * WO-HF-01.2 removed the 3.5 s click-to-alpha budget, so the pipeline is free to
 * trade time for quality. The model, its grid, its preprocessing and its output
 * semantics come from `matteModels.ts` (`resolveMatteModel()`); nothing here
 * assumes 512 any more.
 *
 * P0.1 changed *which* model a phone builds and *when* the session dies:
 *
 *  - The chain comes from `matteRuntimePolicy.planMatteRuntime()`: desktop keeps
 *    the shipped `512 FP16 → 512 FP32 → U2-Netp 320` policy, a phone-class
 *    device builds U2-Netp 320 on WASM only (4.4 MB; no WebGPU device, no
 *    shader compile, no 0.3–0.6 GB arena).
 *  - The session is no longer dropped after every run. `releaseAfterRun` still
 *    exists for callers that ask for it, but the client no longer does on
 *    mobile: terminating the worker and rebuilding the same graph while WebKit
 *    has not returned the old arena was the second-press crash.
 *  - Every stage is timed (`MatteStageTimings`) and progress is throttled, so a
 *    slow first load is visible as one stage instead of a frozen tab.
 */

const scope = self as unknown as DedicatedWorkerGlobalScope;

interface ReadyState {
  ort: OrtModuleLike;
  session: OrtSessionLike;
  spec: MatteModelSpec;
  provider: 'webgpu' | 'wasm';
  createMs: number;
  warmupMs: number;
  /** Timings of the build that produced this session (cache/download/module). */
  build: MatteStageTimings;
}

let ready: ReadyState | null = null;
let initPromise: Promise<ReadyState> | null = null;
/** Runs/refines in flight; a release request waits for them to finish. */
let running = 0;
/** Set when a release arrived mid-run, so the session dies after the alpha is out. */
let releasePending = false;
/**
 * WO-HF-05 · FIX-02 — release acknowledgements that are still waiting for the
 * running inference to leave. The old code answered `released` immediately (ms 0)
 * and the residency coordinator then let the next model load while this arena was
 * still live; the ack now goes out only after `session.release()` has settled.
 */
const releaseWaiters: number[] = [];
let initOrtUrl: string | undefined;
let initModelUrl: string | undefined;
let initMobile: boolean | undefined;
let initMode: MatteRuntimeMode | undefined;
/** Last spec resolved or loaded, so `refine` knows the grid before a session exists. */
let activeSpec: MatteModelSpec | null = null;

function post(message: MatteWorkerResponse, transfer?: Transferable[]): void {
  scope.postMessage(message, transfer ?? []);
}

/** Progress throttle: one message per 100 ms (or per 2 %) instead of per chunk. */
const PROGRESS_INTERVAL_MS = 100;
let lastProgressAt = 0;
let lastProgressPhase: MatteWorkerPhase | null = null;
let lastProgressRatio = -1;

function progress(id: number, phase: MatteWorkerProgress): void {
  const now = performance.now();
  const ratio = phase.ratio ?? (phase.total ? (phase.loaded ?? 0) / phase.total : -1);
  const samePhase = lastProgressPhase === phase.phase;
  if (samePhase) {
    const byTime = now - lastProgressAt >= PROGRESS_INTERVAL_MS;
    const byRatio = ratio >= 0 && Math.abs(ratio - lastProgressRatio) >= 0.02;
    // Completion of a phase always goes out, so the UI never sticks at 98 %.
    if (!byTime && !byRatio && ratio < 1) return;
  }
  lastProgressAt = now;
  lastProgressPhase = phase.phase;
  lastProgressRatio = ratio;
  post({ id, type: 'progress', progress: { ...phase, ...(ratio >= 0 ? { ratio } : {}) } });
}

/**
 * Frees the GPU/WASM session and everything it owns. Weights stay in Cache
 * Storage, so a later run rebuilds the session without re-downloading. The
 * worker itself (and the runtime module it already evaluated) stays alive —
 * that is the cheap half of the teardown, and re-evaluating the runtime is what
 * an iOS tab cannot afford twice.
 */
export interface MatteReleaseReport {
  releaseMs: number;
  ok: boolean;
  message?: string;
}

async function releaseReady(): Promise<MatteReleaseReport> {
  const state = ready;
  if (!state) {
    initPromise = null;
    return { releaseMs: 0, ok: true };
  }
  const started = performance.now();
  try {
    await state.session.release?.();
    ready = null;
    initPromise = null;
    return { releaseMs: Math.round((performance.now() - started) * 10) / 10, ok: true };
  } catch (error) {
    // The arena may still be resident: keep the state so a retry can release it
    // and so the client does not report this owner as gone.
    const message = (error as Error)?.message ?? String(error);
    console.warn('[Subject matte] session release failed:', message);
    return { releaseMs: Math.round((performance.now() - started) * 10) / 10, ok: false, message };
  }
}

/**
 * Answers every release request that arrived while an inference was running,
 * once that inference has left the session. Awaited from both `handleRun` and
 * `handleRefine` finally blocks (the refine path used to leave a pending release
 * unanswered until the next run).
 */
async function flushReleaseWaiters(force = false): Promise<void> {
  if (!force && releaseWaiters.length === 0) return;
  const ids = releaseWaiters.splice(0);
  releasePending = false;
  const report = await releaseReady();
  for (const id of ids) post({ id, type: 'released', ...report });
}

function errorCode(error: unknown): 'network' | 'integrity' | 'unsupported' | 'runtime' {
  if (error instanceof MatteModelError) return error.code;
  const message = (error as Error)?.message ?? '';
  if (/webgpu|gpu adapter|navigator\.gpu/i.test(message)) return 'unsupported';
  return 'runtime';
}

function fail(id: number, error: unknown, timings?: MatteStageTimings): void {
  post({
    id,
    type: 'error',
    code: errorCode(error),
    message: (error as Error)?.message ?? String(error),
    ...(timings ? { timings } : {}),
  });
}

function sameOriginWeightsUrl(spec: MatteModelSpec): string {
  try {
    return new URL(spec.weights.sameOrigin, scope.location.href).href;
  } catch {
    return spec.weights.sameOrigin;
  }
}

/** WebGPU surface of the worker scope, or null when the browser has none. */
function gpuApi(): { requestAdapter(): Promise<{ features: { has(name: string): boolean } } | null> } | null {
  const gpu = (scope.navigator as Navigator & { gpu?: unknown }).gpu;
  return (gpu as { requestAdapter(): Promise<{ features: { has(name: string): boolean } } | null> }) ?? null;
}

let adapterPromise: Promise<{ features: { has(name: string): boolean } } | null> | null = null;

function adapter(): Promise<{ features: { has(name: string): boolean } } | null> {
  const gpu = gpuApi();
  if (!gpu) return Promise.resolve(null);
  adapterPromise ??= gpu.requestAdapter().catch(() => null);
  return adapterPromise;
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
  timings: MatteStageTimings,
): Promise<Uint8Array> {
  const onProgress = (event: {
    phase: 'download' | 'verify' | 'ready' | 'cache-hit';
    loaded: number;
    total: number;
  }) => {
    if (event.phase === 'cache-hit') {
      progress(id, { phase: 'cache', loaded: event.loaded, total: event.total });
      return;
    }
    if (event.phase === 'verify') {
      progress(id, { phase: 'verify', loaded: event.loaded, total: event.total });
      return;
    }
    if (event.phase === 'ready') return;
    progress(id, { phase: 'download', loaded: event.loaded, total: event.total });
  };
  const onTimings = (loaded: { cacheMs: number; downloadMs: number; verifyMs: number }) => {
    timings.cacheMs += loaded.cacheMs;
    timings.downloadMs += loaded.downloadMs;
    timings.verifyMs += loaded.verifyMs;
  };
  const cacheStorage = (scope as unknown as { caches?: MatteCacheStorageLike }).caches;

  try {
    return await loadMatteWeights({
      cacheStorage,
      model: { url: modelUrl, bytes: spec.weights.bytes, sha256: spec.weights.sha256 },
      onProgress,
      onTimings,
    });
  } catch (error) {
    const upstream = spec.weights.url;
    if (!(error instanceof MatteModelError) || error.code !== 'network' || !upstream || upstream === modelUrl) {
      throw error;
    }
    // Local test copy absent or unreadable: retry the pinned upstream export.
    progress(id, { phase: 'download', loaded: 0, total: spec.weights.bytes, ratio: 0 });
    return loadMatteWeights({
      cacheStorage,
      model: { url: upstream, bytes: spec.weights.bytes, sha256: spec.weights.sha256 },
      onProgress,
      onTimings,
    });
  }
}

async function initialize(
  id: number,
  ortUrl?: string,
  modelUrl?: string,
  mobile?: boolean,
  mode?: MatteRuntimeMode,
  requestedModelId?: string,
  requestedProvider?: 'webgpu' | 'wasm',
): Promise<ReadyState> {
  if (ready) {
    if (!requestedModelId || ready.spec.id === requestedModelId) return ready;
    await releaseReady();
  }
  if (initPromise) return initPromise;
  initOrtUrl = ortUrl ?? initOrtUrl;
  initModelUrl = modelUrl ?? initModelUrl;
  initMobile = mobile ?? initMobile;
  initMode = mode ?? initMode;
  initPromise = (async () => {
    const started = performance.now();
    const timings: MatteStageTimings = { ...EMPTY_MATTE_TIMINGS };
    if (!initOrtUrl) throw new Error('onnxruntime-web URL was not provided');

    const wantsWebGpu = requestedProvider
      ? requestedProvider === 'webgpu'
      : requestedModelId
        ? resolveMatteModel(requestedModelId).runtime.provider === 'webgpu'
        : !initMobile || initMode === 'quality';
    const gpuAdapter = wantsWebGpu ? await adapter() : null;

    let candidates: { id: string; provider: 'webgpu' | 'wasm' }[];
    let planReason: string;
    if (requestedModelId) {
      const explicitSpec = resolveMatteModel(requestedModelId);
      const provider = requestedProvider ?? explicitSpec.runtime.provider;
      candidates = [{ id: explicitSpec.id, provider }];
      planReason = `Explicit user selection: ${explicitSpec.id} (${provider})`;
    } else {
      const plan = planMatteRuntime({
        mobile: initMobile === true,
        hasShaderF16: gpuAdapter?.features.has('shader-f16') === true,
        mode: initMode,
      });
      candidates = plan.candidates;
      planReason = plan.reason;
    }

    const createSession = async (chosen: MatteModelSpec, provider: 'webgpu' | 'wasm'): Promise<OrtSessionLike> => {
      if (!ort) throw new Error('onnxruntime-web module is not loaded');
      // The client supplies the default FP16 URL. Never reuse that URL with another spec's hash/size.
      const defaultUrl = initModelUrl ?? sameOriginWeightsUrl(resolveMatteModel());
      const url = chosen.id === resolveMatteModel().id
        ? defaultUrl
        : new URL(chosen.weights.sameOrigin.replace(/^models\//, ''), new URL('.', defaultUrl)).href;
      const weights = await loadSpecWeights(id, chosen, url, timings);
      progress(id, { phase: 'create', ratio: 1 });
      return ort.InferenceSession.create(weights, {
        executionProviders: [provider],
        graphOptimizationLevel: 'all',
      });
    };

    let ort: OrtModuleLike | null = null;
    const errors: string[] = [];
    for (const candidate of candidates) {
      if (candidate.provider === 'webgpu' && !gpuAdapter) {
        errors.push(`${candidate.id} / webgpu: no WebGPU adapter in worker`);
        continue;
      }
      let spec: MatteModelSpec;
      try {
        spec = resolveMatteModel(candidate.id);
      } catch (error) {
        errors.push(`${candidate.id}: ${(error as Error).message}`);
        continue;
      }
      activeSpec = spec;
      let session: OrtSessionLike | undefined;
      try {
        if (!ort) {
          progress(id, { phase: 'module', ratio: 0 });
          const moduleStart = performance.now();
          ort = await importOrt(initOrtUrl);
          timings.moduleMs += performance.now() - moduleStart;
        }
        const createStart = performance.now();
        session = await createSession(spec, candidate.provider);
        const createMs = performance.now() - createStart;
        timings.sessionMs += createMs;
        // Skip the redundant black-image warm-up inference so first click-to-alpha
        // does not pay for two full graph executions back to back.
        const warmupMs = 0;
        timings.warmupMs = 0;
        timings.totalMs = performance.now() - started;
        console.info(
          '[Subject matte] session ready',
          JSON.stringify({
            model: spec.id,
            provider: candidate.provider,
            grid: spec.inputSize,
            createMs: Math.round(createMs),
            warmupMs,
            cacheMs: Math.round(timings.cacheMs),
            downloadMs: Math.round(timings.downloadMs),
            verifyMs: Math.round(timings.verifyMs),
            moduleMs: Math.round(timings.moduleMs),
            plan: planReason,
          }),
        );
        ready = { ort, session, spec, provider: candidate.provider, createMs, warmupMs, build: timings };
        return ready;
      } catch (error) {
        try {
          await (session as (OrtSessionLike & { release?: () => Promise<void> }) | undefined)?.release?.();
        } catch {
          /* retain original error */
        }
        if (error instanceof MatteModelError && error.code === 'integrity') throw error;
        errors.push(`${spec.label} / ${candidate.provider}: ${(error as Error).message}`);
        console.warn('[Subject matte] candidate failed:', errors[errors.length - 1]);
      }
    }
    console.info('[Subject matte] no candidate built a session', JSON.stringify({ plan: planReason, errors }));
    throw new Error(errors.join(' | '));
  })();
  try {
    return await initPromise;
  } catch (error) {
    initPromise = null;
    throw error;
  }
}

let cachedSquareCanvas: OffscreenCanvas | null = null;
let cachedSquareSize = 0;

function squareRgba(bitmap: ImageBitmap, size: number): Uint8ClampedArray {
  if (!cachedSquareCanvas || cachedSquareSize !== size) {
    cachedSquareCanvas = new OffscreenCanvas(size, size);
    cachedSquareSize = size;
  }
  const context = cachedSquareCanvas.getContext('2d', { willReadFrequently: true });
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
  progress(id, { phase: 'infer', ratio: 0.25 });
  const { spec } = state;
  const size = spec.inputSize;
  const first = await runMatte(state.ort, state.session, squareRgba(bitmap, size), spec);
  if (!isDegenerateMatte(first)) return { lowAlpha: first, retryCrops: 0 };

  progress(id, { phase: 'retry', ratio: 0.5 });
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
  mobile?: boolean,
  mode?: MatteRuntimeMode,
  releaseAfterRun = false,
  requestedModelId?: string,
  requestedProvider?: 'webgpu' | 'wasm',
): Promise<void> {
  running += 1;
  const timings: MatteStageTimings = { ...EMPTY_MATTE_TIMINGS };
  const handlerStart = performance.now();
  let sessionReused = false;
  try {
    sessionReused = ready !== null && (!requestedModelId || ready.spec.id === requestedModelId);
    const state = await initialize(
      id,
      ortUrl,
      modelUrl,
      mobile,
      mode,
      requestedModelId,
      requestedProvider,
    );
    if (!sessionReused) {
      // First run of this worker: the build timings belong to this click.
      timings.cacheMs = state.build.cacheMs;
      timings.downloadMs = state.build.downloadMs;
      timings.verifyMs = state.build.verifyMs;
      timings.moduleMs = state.build.moduleMs;
      timings.sessionMs = state.build.sessionMs;
      timings.warmupMs = state.build.warmupMs;
    }
    const size = state.spec.inputSize;
    const inferStart = performance.now();
    const { lowAlpha: modelAlpha, retryCrops } = await inferFrameAlpha(id, state, bitmap);
    timings.inferMs = performance.now() - inferStart;

    let lowAlpha = modelAlpha;
    let lowGuide: Uint8ClampedArray | null = null;
    if (guide) {
      // Compute the model-grid guide once and share it between cleanup and refinement.
      lowGuide = squareRgba(guide.bitmap, size);
      // Veil / backdrop residue is removed on the model grid before upsampling
      // so the correction stays smooth (no per-pixel speckle at working size).
      progress(id, { phase: 'clean', ratio: 0.4 });
      const cleanStart = performance.now();
      lowAlpha = cleanMatteAlpha(modelAlpha, lowGuide, size);
      timings.cleanMs = performance.now() - cleanStart;
    }

    let alpha = lowAlpha;
    let width = size;
    let height = size;
    if (guide && lowGuide) {
      progress(id, { phase: 'refine', ratio: 0.7 });
      const refineStart = performance.now();
      const refined = refineMatteAlpha({
        guide: nativeRgba(guide.bitmap, guide.width, guide.height),
        width: guide.width,
        height: guide.height,
        lowGuide,
        lowAlpha,
        lowSize: size,
      });
      timings.refineMs = performance.now() - refineStart;
      alpha = refined;
      width = guide.width;
      height = guide.height;
    }

    const transfer: Transferable[] = [alpha.buffer as ArrayBuffer];
    if (alpha !== lowAlpha) transfer.push(lowAlpha.buffer as ArrayBuffer);
    if (lowAlpha !== modelAlpha) transfer.push(modelAlpha.buffer as ArrayBuffer);
    timings.totalMs = performance.now() - handlerStart;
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
        inferMs: timings.inferMs,
        refineMs: timings.refineMs,
        createMs: state.createMs,
        warmupMs: state.warmupMs,
        modelId: state.spec.id,
        provider: state.provider,
        sessionReused,
        timings,
      },
      transfer,
    );
    console.info('[Subject matte] run', JSON.stringify({
      model: state.spec.id,
      provider: state.provider,
      sessionReused,
      retryCrops,
      ...Object.fromEntries(Object.entries(timings).map(([key, value]) => [key, Math.round(value)])),
    }));
  } catch (error) {
    fail(id, error, timings);
  } finally {
    bitmap.close();
    guide?.bitmap.close();
    running -= 1;
    if (releaseAfterRun || releasePending) {
      // A release that arrived during the run waits for the alpha to leave.
      const releaseStart = performance.now();
      await flushReleaseWaiters(releaseAfterRun);
      timings.releaseMs = performance.now() - releaseStart;
    }
  }
}

async function handleRefine(
  id: number,
  lowAlpha: Uint8Array | undefined,
  guide: { bitmap: ImageBitmap; width: number; height: number },
  lowSizeHint?: number,
  baseAlpha?: Uint8Array,
  add?: MaskData[] | null,
  erase?: MaskData[] | null,
): Promise<void> {
  // Counted like a run: a `release` that arrives during a refinement must wait,
  // otherwise the session dies under an inference that is still reading it.
  running += 1;
  try {
    progress(id, { phase: 'refine', ratio: 0.5 });
    let composed = lowAlpha;
    let lowSize =
      lowSizeHint ?? (composed && composed.length > 0 ? gridEdgeOf(composed) : (activeSpec?.inputSize ?? 0));
    let composeMs = 0;
    if (baseAlpha && baseAlpha.length > 0) {
      // Brush composition runs here, not on the UI thread (WO-HF-02 · WO-01).
      const composeStart = performance.now();
      const edge = lowSizeHint ?? gridEdgeOf(baseAlpha);
      const addCoverage = add && add.length > 0 ? composeMaskStack(add, edge, edge) : null;
      const eraseCoverage = erase && erase.length > 0 ? composeMaskStack(erase, edge, edge) : null;
      composed = composeMatteAlpha(baseAlpha, addCoverage, eraseCoverage);
      lowSize = edge;
      composeMs = performance.now() - composeStart;
    }
    // The composed alpha already contains the cleaned model base plus the
    // user's strokes: only the edge-aware upsample runs here, so brush work is
    // never suppressed.
    if (!composed || lowSize <= 0) throw new Error('Refinement needs the matte grid size');
    const refineStart = performance.now();
    const refined = refineMatteAlpha({
      guide: nativeRgba(guide.bitmap, guide.width, guide.height),
      width: guide.width,
      height: guide.height,
      lowGuide: squareRgba(guide.bitmap, lowSize),
      lowAlpha: composed,
      lowSize,
    });
    const refineMs = performance.now() - refineStart;
    post(
      {
        id,
        type: 'refined',
        alpha: refined,
        width: guide.width,
        height: guide.height,
        lowAlpha: composed,
        lowSize,
        refineMs,
        composeMs,
      },
      [refined.buffer as ArrayBuffer, composed.buffer as ArrayBuffer],
    );
  } catch (error) {
    fail(id, error);
  } finally {
    guide.bitmap.close();
    running -= 1;
    // FIX-02: a release that arrived during the refinement leaves with it.
    if (releasePending) await flushReleaseWaiters();
  }
}

scope.onmessage = (event: MessageEvent<MatteWorkerRequest>) => {
  const message = event.data;
  if (message.type === 'refine') {
    void handleRefine(
      message.id,
      message.lowAlpha,
      {
        bitmap: message.guideBitmap,
        width: message.guideWidth,
        height: message.guideHeight,
      },
      message.lowSize,
      message.baseAlpha,
      message.add,
      message.erase,
    );
    return;
  }
  if (message.type === 'run') {
    const guide =
      message.guideBitmap && message.guideWidth && message.guideHeight
        ? { bitmap: message.guideBitmap, width: message.guideWidth, height: message.guideHeight }
        : null;
    void handleRun(
      message.id,
      message.bitmap,
      guide,
      message.ortUrl,
      message.modelUrl,
      message.mobile,
      message.mode,
      message.releaseAfterRun === true,
      message.modelId,
      message.provider,
    );
    return;
  }
  if (message.type === 'init') {
    // A prewarm/load build is also "using" the session path: a release must queue
    // behind it instead of clearing `ready` while the graph is being built.
    running += 1;
    initialize(
      message.id,
      message.ortUrl,
      message.modelUrl,
      message.mobile,
      message.mode,
      message.modelId,
      message.provider,
    )
      .then((state) =>
        post({
          id: message.id,
          type: 'ready',
          createMs: state.createMs,
          warmupMs: state.warmupMs,
          modelId: state.spec.id,
          provider: state.provider,
          timings: state.build,
        }),
      )
      .catch((error) => fail(message.id, error))
      .finally(() => {
        running -= 1;
      });
    return;
  }
  if (message.type === 'release' || message.type === 'dispose') {
    // Never release the session under a running inference: queue the ack and let
    // the run/refine `finally` answer it once the session is actually free.
    releaseWaiters.push(message.id);
    if (running > 0) {
      releasePending = true;
      return;
    }
    void flushReleaseWaiters(true);
  }
};
