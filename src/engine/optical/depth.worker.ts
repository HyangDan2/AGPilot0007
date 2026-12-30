/// <reference lib="webworker" />
/**
 * WO-HF-02 · WO-03 — Depth Anything V2 Small worker.
 *
 * Deliberately smaller than the matte worker: one model (two quantisations), one
 * session, one inference per request, no brush refinement. The lifecycle rules
 * are the ones WO-01 established for the matte and WO-04 restates here:
 *
 *  - weights are verified against the pinned sha256 and cached in Cache Storage;
 *  - the session is kept between photos and released on an explicit request or
 *    when the panel/page goes away — never rebuilt next to un-reclaimed memory;
 *  - a `release` that arrives mid-inference waits for the result to leave;
 *  - every stage is timed so a slow first run reads as one stage, not a freeze.
 */
import { importOrt, type OrtModuleLike, type OrtSessionLike } from './matteInference';
import { loadMatteWeights, MatteModelError, type MatteCacheStorageLike } from './matteModel';
import { depthInputSizeFor, resolveDepthModel, type DepthModelSpec } from './depthModels';
import {
  depthOutputSize,
  normalizeDepthField,
  prepareDepthInput,
  refineDepthFieldEdgeAware,
} from './depthInference';
import {
  EMPTY_DEPTH_TIMINGS,
  type DepthStageTimings,
  type DepthWorkerProgress,
  type DepthWorkerRequest,
  type DepthWorkerResponse,
} from './depthProtocol';

const scope = self as unknown as DedicatedWorkerGlobalScope;

interface ReadyState {
  ort: OrtModuleLike;
  session: OrtSessionLike;
  spec: DepthModelSpec;
  inputSize: number;
  createMs: number;
  warmupMs: number;
  build: DepthStageTimings;
}

let ready: ReadyState | null = null;
let initPromise: Promise<ReadyState> | null = null;
let running = 0;
let releasePending = false;
/** WO-HF-05 · FIX-02 — release acks that wait for the running inference. */
const releaseWaiters: number[] = [];
let initOrtUrl: string | undefined;
let initModelUrl: string | undefined;
let initQuality: boolean | undefined;
let initMobile: boolean | undefined;

function post(message: DepthWorkerResponse, transfer?: Transferable[]): void {
  scope.postMessage(message, transfer ?? []);
}

const PROGRESS_INTERVAL_MS = 100;
let lastProgressAt = 0;
let lastProgressRatio = -1;

function progress(id: number, phase: DepthWorkerProgress): void {
  const now = performance.now();
  const ratio = phase.ratio ?? (phase.total ? (phase.loaded ?? 0) / phase.total : -1);
  const byTime = now - lastProgressAt >= PROGRESS_INTERVAL_MS;
  const byRatio = ratio >= 0 && Math.abs(ratio - lastProgressRatio) >= 0.02;
  if (!byTime && !byRatio && ratio < 1) return;
  lastProgressAt = now;
  lastProgressRatio = ratio;
  post({ id, type: 'progress', progress: { ...phase, ...(ratio >= 0 ? { ratio } : {}) } });
}

function errorCode(error: unknown): 'network' | 'integrity' | 'unsupported' | 'runtime' {
  if (error instanceof MatteModelError) return error.code;
  const message = (error as Error)?.message ?? '';
  if (/webgpu|gpu adapter|navigator\.gpu/i.test(message)) return 'unsupported';
  return 'runtime';
}

function fail(id: number, error: unknown, timings?: DepthStageTimings): void {
  post({
    id,
    type: 'error',
    code: errorCode(error),
    message: (error as Error)?.message ?? String(error),
    ...(timings ? { timings } : {}),
  });
}

async function releaseReady(): Promise<{ releaseMs: number; ok: boolean; message?: string }> {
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
    const message = (error as Error)?.message ?? String(error);
    console.warn('[Depth] session release failed:', message);
    return { releaseMs: Math.round((performance.now() - started) * 10) / 10, ok: false, message };
  }
}

async function flushReleaseWaiters(force = false): Promise<void> {
  if (!force && releaseWaiters.length === 0) return;
  const ids = releaseWaiters.splice(0);
  releasePending = false;
  const report = await releaseReady();
  for (const id of ids) post({ id, type: 'released', ...report });
}

function sameOriginWeightsUrl(spec: DepthModelSpec): string {
  try {
    return new URL(spec.weights.sameOrigin, scope.location.href).href;
  } catch {
    return spec.weights.sameOrigin;
  }
}

async function loadWeights(
  id: number,
  spec: DepthModelSpec,
  modelUrl: string,
  timings: DepthStageTimings,
): Promise<Uint8Array> {
  const cacheStorage = (scope as unknown as { caches?: MatteCacheStorageLike }).caches;
  const onProgress = (event: { phase: 'download' | 'verify' | 'ready' | 'cache-hit'; loaded: number; total: number }) => {
    if (event.phase === 'cache-hit') progress(id, { phase: 'cache', loaded: event.loaded, total: event.total });
    else if (event.phase === 'verify') progress(id, { phase: 'verify', loaded: event.loaded, total: event.total });
    else if (event.phase === 'download') progress(id, { phase: 'download', loaded: event.loaded, total: event.total });
  };
  const onTimings = (loaded: { cacheMs: number; downloadMs: number; verifyMs: number }) => {
    timings.cacheMs += loaded.cacheMs;
    timings.downloadMs += loaded.downloadMs;
    timings.verifyMs += loaded.verifyMs;
  };
  const options = {
    cacheStorage,
    onProgress,
    onTimings,
    model: { url: modelUrl, bytes: spec.weights.bytes, sha256: spec.weights.sha256 },
  };
  try {
    return await loadMatteWeights(options);
  } catch (error) {
    const upstream = spec.weights.url;
    if (!(error instanceof MatteModelError) || error.code !== 'network' || !upstream || upstream === modelUrl) {
      throw error;
    }
    // Local test copy absent: retry the pinned upstream export (same sha256).
    progress(id, { phase: 'download', loaded: 0, total: spec.weights.bytes, ratio: 0 });
    return loadMatteWeights({ ...options, model: { url: upstream, bytes: spec.weights.bytes, sha256: spec.weights.sha256 } });
  }
}

async function initialize(
  id: number,
  ortUrl?: string,
  modelUrl?: string,
  quality?: boolean,
  mobile?: boolean,
): Promise<ReadyState> {
  if (ready) return ready;
  if (initPromise) return initPromise;
  initOrtUrl = ortUrl ?? initOrtUrl;
  initModelUrl = modelUrl ?? initModelUrl;
  initQuality = quality ?? initQuality;
  initMobile = mobile ?? initMobile;
  initPromise = (async () => {
    const started = performance.now();
    const timings: DepthStageTimings = { ...EMPTY_DEPTH_TIMINGS };
    if (!initOrtUrl) throw new Error('onnxruntime-web URL was not provided');
    const spec = resolveDepthModel(
      initQuality ? 'depth-anything-v2-small-fp16' : 'depth-anything-v2-small-q4f16',
    );
    const inputSize = depthInputSizeFor(spec, { mobile: initMobile });

    progress(id, { phase: 'module', ratio: 0 });
    const moduleStart = performance.now();
    const ort = await importOrt(initOrtUrl);
    timings.moduleMs += performance.now() - moduleStart;

    const url = initModelUrl ?? sameOriginWeightsUrl(spec);
    const weights = await loadWeights(id, spec, url, timings);
    progress(id, { phase: 'create', ratio: 1 });
    const createStart = performance.now();
    const session = await ort.InferenceSession.create(weights, {
      executionProviders: ['wasm'],
      graphOptimizationLevel: 'all',
    });
    const createMs = performance.now() - createStart;
    timings.sessionMs = createMs;

    // Cheap warm-up on a 126² grid: compiles the kernels without paying a full
    // 392² pass before the user's first photo.
    progress(id, { phase: 'warmup', ratio: 0.5 });
    const warmupStart = performance.now();
    const warmupGrid = 126;
    const black = new Uint8ClampedArray(warmupGrid * warmupGrid * 4);
    for (let index = 3; index < black.length; index += 4) black[index] = 255;
    const tensor = new ort.Tensor('float32', prepareDepthInput(black, spec, warmupGrid), [
      1,
      3,
      warmupGrid,
      warmupGrid,
    ]) as { dispose?: () => void };
    try {
      const outputs = await session.run({ [session.inputNames[0]]: tensor });
      for (const key of Object.keys(outputs)) outputs[key]?.dispose?.();
    } finally {
      tensor.dispose?.();
    }
    const warmupMs = performance.now() - warmupStart;
    timings.warmupMs = warmupMs;
    timings.totalMs = performance.now() - started;
    ready = { ort, session, spec, inputSize, createMs, warmupMs, build: timings };
    console.info(
      '[Depth] session ready',
      JSON.stringify({
        model: spec.id,
        provider: 'wasm',
        grid: inputSize,
        createMs: Math.round(createMs),
        warmupMs: Math.round(warmupMs),
        cacheMs: Math.round(timings.cacheMs),
        downloadMs: Math.round(timings.downloadMs),
      }),
    );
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

async function handleRun(
  id: number,
  bitmap: ImageBitmap,
  size: number,
  ortUrl?: string,
  modelUrl?: string,
  quality?: boolean,
  mobile?: boolean,
): Promise<void> {
  running += 1;
  const timings: DepthStageTimings = { ...EMPTY_DEPTH_TIMINGS };
  const started = performance.now();
  try {
    const state = await initialize(id, ortUrl, modelUrl, quality, mobile);
    const grid = size > 0 ? size : state.inputSize;
    progress(id, { phase: 'infer', ratio: 0.25 });
    const pixels = squareRgba(bitmap, grid);
    const tensor = new state.ort.Tensor('float32', prepareDepthInput(pixels, state.spec, grid), [
      1,
      3,
      grid,
      grid,
    ]) as { dispose?: () => void };
    const inferStart = performance.now();
    let values: ArrayLike<number>;
    let dims: readonly number[] | undefined;
    try {
      const outputs = await state.session.run({ [state.session.inputNames[0]]: tensor });
      const output = outputs[state.session.outputNames[0]];
      values = output.data;
      dims = output.dims;
      for (const key of Object.keys(outputs)) {
        if (outputs[key] !== output) outputs[key]?.dispose?.();
      }
    } finally {
      tensor.dispose?.();
    }
    timings.inferMs = performance.now() - inferStart;

    progress(id, { phase: 'normalize', ratio: 0.75 });
    const normalizeStart = performance.now();
    const { width, height } = depthOutputSize(dims, grid);
    if (values.length < width * height) {
      throw new Error(`Depth output has ${values.length} values for a ${width}x${height} grid`);
    }
    const normalized = normalizeDepthField(values, width, height, {
      inverted: state.spec.output === 'inverse-depth',
    });
    const field = refineDepthFieldEdgeAware(normalized.field, pixels, grid, grid);
    timings.normalizeMs = performance.now() - normalizeStart;
    timings.totalMs = performance.now() - started;

    post(
      {
        id,
        type: 'result',
        depth: field.data,
        width: field.width,
        height: field.height,
        modelId: state.spec.id,
        inputSize: grid,
        inferMs: timings.inferMs,
        timings,
      },
      [field.data.buffer as ArrayBuffer],
    );
    console.info(
      '[Depth] run',
      JSON.stringify({
        model: state.spec.id,
        grid,
        size: `${width}x${height}`,
        ...Object.fromEntries(Object.entries(timings).map(([key, value]) => [key, Math.round(value)])),
      }),
    );
  } catch (error) {
    fail(id, error, timings);
  } finally {
    bitmap.close();
    running -= 1;
    if (releasePending) await flushReleaseWaiters();
  }
}

scope.onmessage = (event: MessageEvent<DepthWorkerRequest>) => {
  const message = event.data;
  if (message.type === 'run') {
    void handleRun(
      message.id,
      message.bitmap,
      message.size,
      message.ortUrl,
      message.modelUrl,
      message.quality,
      message.mobile,
    );
    return;
  }
  if (message.type === 'init') {
    running += 1;
    initialize(message.id, message.ortUrl, message.modelUrl, message.quality, message.mobile)
      .then((state) =>
        post({
          id: message.id,
          type: 'ready',
          modelId: state.spec.id,
          provider: 'wasm',
          createMs: state.createMs,
          warmupMs: state.warmupMs,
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
    releaseWaiters.push(message.id);
    if (running > 0) {
      releasePending = true;
      return;
    }
    void flushReleaseWaiters(true);
  }
};
