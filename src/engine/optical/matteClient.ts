import { resolveMatteModel } from './matteModels';
import { MATTE_ORT_PATH } from './matteInference';
import { shouldPrewarmMatte } from '../platform/deviceProfile';
import {
  matteRuntimeModeOverride,
  planMatteRuntime,
  type MatteRuntimeMode,
} from './matteRuntimePolicy';
import {
  EMPTY_MATTE_TIMINGS,
  type MatteStageTimings,
  type MatteWorkerProgress,
  type MatteWorkerRequest,
  type MatteWorkerResponse,
} from './matteProtocol';

export type MatteFailureCode = 'network' | 'integrity' | 'unsupported' | 'runtime';

export class MatteRunError extends Error {
  readonly code: MatteFailureCode;

  constructor(code: MatteFailureCode, message: string) {
    super(message);
    this.name = 'MatteRunError';
    this.code = code;
  }
}

export interface MatteRunResult {
  /** Refined alpha at width x height (working resolution). */
  alpha: Uint8Array;
  width: number;
  height: number;
  /** Low-res base alpha for recomposition (cleaned model alpha, or the subject-crop merge). */
  lowAlpha: Uint8Array;
  /** Grid edge of `lowAlpha` (the active model's input size: 320, 512 or 1024). */
  lowSize: number;
  /** Extra subject-crop inferences spent recovering a degenerate matte (0 = none). */
  retryCrops: number;
  inferMs: number;
  refineMs: number;
  createMs: number;
  warmupMs: number;
  /** Registry id of the model that produced this alpha. */
  modelId: string;
  provider: 'webgpu' | 'wasm';
  /** True when the run reused a session built by an earlier run. */
  sessionReused: boolean;
  /** Per-stage timings in ms (P0.1 diagnostics). */
  timings: MatteStageTimings;
}

export type MatteProgressHandler = (progress: MatteWorkerProgress) => void;

export interface MatteGuide {
  source: CanvasImageSource;
  width: number;
  height: number;
}

interface Pending {
  resolve: (result: MatteRunResult) => void;
  reject: (error: Error) => void;
  onProgress?: MatteProgressHandler;
}

export interface RunnerOptions {
  workerFactory?: () => Worker;
  ortUrl?: string;
  /** Test seam; production resolves the same-origin weight under document.baseURI. */
  modelUrl?: string;
  /**
   * Phone-class device: the model is never prewarmed, the session is built on
   * the first `Auto subject` press and then kept for the next photo. The session
   * is released after this many ms without a run (or explicitly), never between
   * two consecutive runs — rebuilding the graph next to memory the browser has
   * not reclaimed yet is the P0.1 crash.
   */
  mobile?: boolean;
  /** `quality` is a UAT-only override that puts the 512 WebGPU graph first on mobile. */
  mode?: MatteRuntimeMode;
  /** Idle window before a mobile session is released; 0 disables the timer. */
  sessionIdleMs?: number;
}

/** Mobile session idle window: long enough for a second photo, short enough to idle gently. */
export const MOBILE_SESSION_IDLE_MS = 120_000;

function defaultModelUrl(): string {
  const base = typeof document !== 'undefined' ? document.baseURI : undefined;
  const spec = resolveMatteModel();
  if (!base) return spec.weights.url;
  return new URL(spec.weights.sameOrigin, base).href;
}

function defaultOrtUrl(): string {
  const base = typeof document !== 'undefined' ? document.baseURI : undefined;
  if (!base) return MATTE_ORT_PATH;
  return new URL(MATTE_ORT_PATH, base).href;
}

/**
 * Main-thread facade for the segmentation worker. The worker (and therefore
 * onnxruntime-web, the weights and the session) is created only on panel
 * prewarm or the first auto-segmentation call, so app boot requests stay
 * unchanged.
 *
 * P0.1 ownership rules:
 *  - one run at a time: `segment()` is single-flight, a second call while a run
 *    is in flight gets the same promise instead of a second worker/bitmap;
 *  - the worker is not terminated after a run, so the next run reuses the ONNX
 *    runtime module and the session it built;
 *  - the session is released (weights/kernels/arenas) on an explicit request or
 *    after `sessionIdleMs` of inactivity on mobile;
 *  - every run reports per-stage timings for the panel's diagnostics.
 */
export class SubjectMatteRunner {
  private worker: Worker | null = null;
  private nextId = 1;
  private readonly pending = new Map<number, Pending>();
  private queue: Promise<unknown> = Promise.resolve();
  private readonly workerFactory: () => Worker;
  private readonly ortUrl: string;
  private readonly modelUrl: string;
  private readonly mobile: boolean;
  private readonly mode: MatteRuntimeMode;
  private readonly sessionIdleMs: number;
  private inflightSegment: Promise<MatteRunResult> | null = null;
  private inflightPrewarm: Promise<MatteRunResult> | null = null;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private ready = false;

  constructor(options: RunnerOptions = {}) {
    this.workerFactory =
      options.workerFactory ??
      (() => new Worker(new URL('./matte.worker.ts', import.meta.url), { type: 'module' }));
    this.ortUrl = options.ortUrl ?? defaultOrtUrl();
    this.modelUrl = options.modelUrl ?? defaultModelUrl();
    this.mobile = options.mobile ?? !shouldPrewarmMatte();
    this.mode = options.mode ?? (this.mobile ? matteRuntimeModeOverride() : 'auto');
    this.sessionIdleMs = options.sessionIdleMs ?? MOBILE_SESSION_IDLE_MS;
  }

  /** Which model id a result from this runner would carry (for cache keys/labels). */
  get expectedModelId(): string {
    // `hasShaderF16: true` describes the documented first choice; a run reports
    // the model it actually built, and the panel keys the result cache on that.
    return planMatteRuntime({ mobile: this.mobile, mode: this.mode, hasShaderF16: true }).expectedModelId;
  }

  get isMobile(): boolean {
    return this.mobile;
  }

  get runtimeMode(): MatteRuntimeMode {
    return this.mode;
  }

  private ensureWorker(): Worker {
    if (this.worker) return this.worker;
    const worker = this.workerFactory();
    worker.onmessage = (event: MessageEvent<MatteWorkerResponse>) => this.handleMessage(event.data);
    worker.onerror = (event) => {
      const error = new MatteRunError('runtime', event.message || 'Segmentation worker crashed');
      for (const pending of this.pending.values()) pending.reject(error);
      this.pending.clear();
      this.ready = false;
      this.worker?.terminate();
      this.worker = null;
    };
    this.worker = worker;
    this.ready = false;
    return worker;
  }

  private handleMessage(message: MatteWorkerResponse): void {
    const pending = this.pending.get(message.id);
    if (!pending) return;
    if (message.type === 'progress') {
      pending.onProgress?.(message.progress);
      return;
    }
    this.pending.delete(message.id);
    if (message.type === 'error') {
      pending.reject(new MatteRunError(message.code, message.message));
      return;
    }
    if (message.type === 'result') {
      this.ready = true;
      pending.resolve({
        alpha: message.alpha,
        width: message.width,
        height: message.height,
        lowAlpha: message.lowAlpha,
        lowSize: message.lowSize,
        retryCrops: message.retryCrops,
        inferMs: message.inferMs,
        refineMs: message.refineMs,
        createMs: message.createMs,
        warmupMs: message.warmupMs,
        modelId: message.modelId ?? resolveMatteModel().id,
        provider: message.provider ?? 'webgpu',
        sessionReused: message.sessionReused === true,
        timings: message.timings ?? { ...EMPTY_MATTE_TIMINGS },
      });
      this.logTimings(message.timings, message.modelId, message.provider, message.sessionReused);
      return;
    }
    if (message.type === 'refined') {
      pending.resolve({
        alpha: message.alpha,
        width: message.width,
        height: message.height,
        lowAlpha: new Uint8Array(0),
        lowSize: 0,
        retryCrops: 0,
        inferMs: 0,
        refineMs: 0,
        createMs: 0,
        warmupMs: 0,
        modelId: this.expectedModelId,
        provider: 'wasm',
        sessionReused: true,
        timings: { ...EMPTY_MATTE_TIMINGS },
      });
      return;
    }
    if (message.type === 'released') {
      // `release`/`dispose` acknowledgements resolve the small bookkeeping promises below.
      pending.resolve({
        alpha: new Uint8Array(0),
        width: 0,
        height: 0,
        lowAlpha: new Uint8Array(0),
        lowSize: 0,
        retryCrops: 0,
        inferMs: 0,
        refineMs: 0,
        createMs: 0,
        warmupMs: 0,
        modelId: this.expectedModelId,
        provider: 'wasm',
        sessionReused: false,
        timings: { ...EMPTY_MATTE_TIMINGS, releaseMs: message.releaseMs },
      });
      return;
    }
    // `ready` (init/prewarm acknowledgement)
    this.ready = true;
    pending.resolve({
      alpha: new Uint8Array(0),
      width: 0,
      height: 0,
      lowAlpha: new Uint8Array(0),
      lowSize: 0,
      retryCrops: 0,
      inferMs: 0,
      refineMs: 0,
      createMs: message.createMs,
      warmupMs: message.warmupMs,
      modelId: message.modelId ?? this.expectedModelId,
      provider: message.provider ?? 'webgpu',
      sessionReused: false,
      timings: message.timings ?? { ...EMPTY_MATTE_TIMINGS },
    });
  }

  /** One console line per run: the panel shows the same numbers. */
  private logTimings(
    timings: MatteStageTimings | undefined,
    modelId?: string,
    provider?: string,
    sessionReused?: boolean,
  ): void {
    if (!timings) return;
    const rounded = Object.fromEntries(
      Object.entries(timings).map(([key, value]) => [key, Math.round(value as number)]),
    );
    console.info(
      '[Subject matte] timing(ms)',
      JSON.stringify({ model: modelId, provider, sessionReused, ...rounded }),
    );
  }

  private send(
    request: MatteWorkerRequest,
    transfer: Transferable[],
    onProgress?: MatteProgressHandler,
  ): Promise<MatteRunResult> {
    const worker = this.ensureWorker();
    return new Promise<MatteRunResult>((resolve, reject) => {
      this.pending.set(request.id, { resolve, reject, onProgress });
      worker.postMessage(request, transfer);
    });
  }

  private serialize<T>(task: () => Promise<T>): Promise<T> {
    const run = this.queue.then(task, task);
    this.queue = run.catch(() => undefined);
    return run;
  }

  private clearIdleTimer(): void {
    if (this.idleTimer != null) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  /** Releases the session after a quiet period; the worker and runtime stay. */
  private scheduleIdleRelease(): void {
    if (!this.mobile || this.sessionIdleMs <= 0) return;
    this.clearIdleTimer();
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      void this.releaseSession('idle');
    }, this.sessionIdleMs);
    // Node/older browsers: do not keep the process alive for this timer.
    (this.idleTimer as { unref?: () => void } | null)?.unref?.();
  }

  /** Loads module + weights and builds the session before the user asks. */
  prewarm(onProgress?: MatteProgressHandler): Promise<MatteRunResult> {
    // Mobile never warms the model: the graph plus its session is what killed
    // the tab on iOS before the user ever pressed Auto subject.
    if (this.mobile) {
      return Promise.reject(
        new MatteRunError('runtime', 'Model prewarm is disabled on this device'),
      );
    }
    if (this.inflightPrewarm) return this.inflightPrewarm;
    const run = this.serialize(() =>
      this.send(
        { id: this.nextId++, type: 'init', ortUrl: this.ortUrl, modelUrl: this.modelUrl, mode: this.mode },
        [],
        onProgress,
      ),
    );
    this.inflightPrewarm = run;
    void run.finally(() => {
      if (this.inflightPrewarm === run) this.inflightPrewarm = null;
    }).catch(() => undefined);
    return run;
  }

  /**
   * Runs auto segmentation on the given image source (never leaves the device).
   * The optional guide (editor preview canvas) drives edge-aware upsampling of
   * the model alpha to the working resolution.
   *
   * Single-flight: a second call while a run is in flight returns that same
   * promise — the button is also disabled, this is the belt-and-braces layer.
   */
  segment(
    source: CanvasImageSource,
    onProgress?: MatteProgressHandler,
    guide?: CanvasImageSource | null,
  ): Promise<MatteRunResult> {
    if (this.inflightSegment) return this.inflightSegment;
    this.clearIdleTimer();
    const run = this.serialize(async () => {
      let bitmap: ImageBitmap;
      try {
        bitmap = await createImageBitmap(source);
      } catch (error) {
        throw new MatteRunError('runtime', `Could not read the image: ${(error as Error).message}`);
      }
      const guideSize = guide as { width?: number; height?: number } | null | undefined;
      const width = guideSize?.width ?? 0;
      const height = guideSize?.height ?? 0;
      let guideBitmap: ImageBitmap | undefined;
      if (guide && width > 0 && height > 0) {
        try {
          guideBitmap = await createImageBitmap(guide);
        } catch {
          guideBitmap = undefined;
        }
      }
      const transfer: Transferable[] = [bitmap];
      if (guideBitmap) transfer.push(guideBitmap);
      return this.send(
        {
          id: this.nextId++,
          type: 'run',
          bitmap,
          guideBitmap,
          guideWidth: width,
          guideHeight: height,
          ortUrl: this.ortUrl,
          modelUrl: this.modelUrl,
          mobile: this.mobile,
          mode: this.mode,
        },
        transfer,
        onProgress,
      );
    });
    this.inflightSegment = run;
    const clear = () => {
      if (this.inflightSegment === run) this.inflightSegment = null;
      this.scheduleIdleRelease();
    };
    void run.then(clear, clear);
    return run;
  }

  /**
   * Re-refines a composed low-res alpha (auto + manual add/erase) against the
   * working-resolution guide. Pure CPU work in the worker; it does not need the
   * model session, so it costs no inference memory.
   */
  refine(lowAlpha: Uint8Array, guide: CanvasImageSource): Promise<MatteRunResult> {
    const guideSize = guide as { width?: number; height?: number };
    const width = guideSize.width ?? 0;
    const height = guideSize.height ?? 0;
    if (width <= 0 || height <= 0) {
      return Promise.reject(new MatteRunError('runtime', 'Refinement needs a sized guide'));
    }
    const lowSize = Math.round(Math.sqrt(lowAlpha.length));
    if (lowSize <= 0 || lowSize * lowSize !== lowAlpha.length) {
      return Promise.reject(new MatteRunError('runtime', 'Refinement needs a square low-res alpha'));
    }
    return this.serialize(async () => {
      let guideBitmap: ImageBitmap;
      try {
        guideBitmap = await createImageBitmap(guide);
      } catch (error) {
        throw new MatteRunError('runtime', `Could not read the guide: ${(error as Error).message}`);
      }
      // Copy: the transferred buffer is detached and callers keep the store copy.
      const low = new Uint8Array(lowAlpha);
      return this.send(
        {
          id: this.nextId++,
          type: 'refine',
          lowAlpha: low,
          lowSize,
          guideBitmap,
          guideWidth: width,
          guideHeight: height,
        },
        [low.buffer as ArrayBuffer, guideBitmap],
      );
    });
  }

  /**
   * Drops the session (weights, kernels, GPU/WASM arenas) and keeps the worker.
   * Weights stay in Cache Storage, so the next run rebuilds without a download
   * and without paying the runtime-module evaluation again.
   */
  releaseSession(reason: 'idle' | 'clear' | 'photo-change' | 'manual' = 'manual'): Promise<void> {
    this.clearIdleTimer();
    if (!this.worker || !this.ready) return Promise.resolve();
    this.ready = false;
    console.info('[Subject matte] releasing session', reason);
    const worker = this.worker;
    const id = this.nextId++;
    return new Promise<void>((resolve) => {
      const done = () => resolve();
      // The ack is optional: a worker torn down mid-release must not hang callers.
      const timer = setTimeout(() => {
        this.pending.delete(id);
        done();
      }, 2000);
      (timer as { unref?: () => void }).unref?.();
      this.pending.set(id, {
        resolve: () => {
          clearTimeout(timer);
          done();
        },
        reject: () => {
          clearTimeout(timer);
          done();
        },
      });
      try {
        worker.postMessage({ id, type: 'release' } satisfies MatteWorkerRequest);
      } catch {
        clearTimeout(timer);
        this.pending.delete(id);
        done();
        return;
      }
    });
  }

  /** Alias kept for callers that released the idle worker in the P0 hotfix. */
  releaseIdle(): void {
    void this.releaseSession('idle');
  }

  /** Aborts an in-flight download/session build (e.g. the user cancels prewarm). */
  cancel(): void {
    this.clearIdleTimer();
    this.worker?.terminate();
    this.worker = null;
    this.ready = false;
    this.queue = Promise.resolve();
    this.inflightSegment = null;
    this.inflightPrewarm = null;
    const error = new MatteRunError('runtime', 'Cancelled');
    for (const pending of this.pending.values()) pending.reject(error);
    this.pending.clear();
  }

  /** True when no worker is alive. */
  get isIdle(): boolean {
    return this.worker === null;
  }

  dispose(): void {
    this.clearIdleTimer();
    if (this.worker) {
      try {
        this.worker.postMessage({ id: this.nextId++, type: 'dispose' } satisfies MatteWorkerRequest);
      } catch {
        // Already gone; terminate below is what matters.
      }
      this.worker.terminate();
      this.worker = null;
    }
    this.ready = false;
    this.queue = Promise.resolve();
    this.pending.clear();
  }
}

let sharedRunner: SubjectMatteRunner | null = null;

export function getSubjectMatteRunner(): SubjectMatteRunner {
  sharedRunner ??= new SubjectMatteRunner();
  return sharedRunner;
}

/** Test seam: drop the singleton (e.g. after changing the runtime override). */
export function resetSubjectMatteRunner(): void {
  sharedRunner?.dispose();
  sharedRunner = null;
}
