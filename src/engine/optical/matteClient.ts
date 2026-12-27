import { resolveMatteModel } from './matteModels';
import { MATTE_ORT_PATH } from './matteInference';
import { shouldPrewarmMatte } from '../platform/deviceProfile';
import { getModelResidency, type ModelResidency } from './modelResidency';
import type { MaskData } from '../contracts/masks';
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

/**
 * WO-HF-05 · FIX-02 — what a release actually achieved. `ok: false` means the
 * runtime refused to free the session (or never answered); the residency
 * coordinator then keeps this owner listed and refuses to load the next model.
 */
export interface SessionReleaseResult {
  ok: boolean;
  message?: string;
  releaseMs: number;
}

/**
 * One brush-refinement request. `baseAlpha` + `add`/`erase` compose inside the
 * worker (WO-HF-02 · WO-01); `lowAlpha` is the legacy pre-composed form.
 */
export interface MatteRefineInput {
  baseAlpha?: Uint8Array;
  lowAlpha?: Uint8Array;
  add?: MaskData[] | null;
  erase?: MaskData[] | null;
  guide: CanvasImageSource;
}

interface RefineWaiter {
  resolve: (result: MatteRunResult) => void;
  reject: (error: Error) => void;
}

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
  /** Test seam; production shares the app-wide coordinator. */
  residency?: ModelResidency;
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
  private readonly residency: ModelResidency;
  private unregisterResidency: (() => void) | null = null;
  /** Pending release acknowledgements, keyed by request id (FIX-02). */
  private readonly releaseWaiters = new Map<number, (result: SessionReleaseResult) => void>();
  private inflightSegment: Promise<MatteRunResult> | null = null;
  private inflightPrewarm: Promise<MatteRunResult> | null = null;
  /**
   * Brush refinement is latest-wins: while one refinement runs, a newer request
   * replaces the waiting payload (and inherits its waiters) instead of queueing
   * another full-resolution pass. Painting quickly used to build a backlog of
   * stale refinements that kept the worker busy for seconds.
   */
  private refineWaiting: { input: MatteRefineInput; waiters: RefineWaiter[] } | null = null;
  private refineRunning: Promise<void> | null = null;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private ready = false;
  private activeModelId: string | null = null;
  private activeProvider: 'webgpu' | 'wasm' | null = null;

  constructor(options: RunnerOptions = {}) {
    this.workerFactory =
      options.workerFactory ??
      (() => new Worker(new URL('./matte.worker.ts', import.meta.url), { type: 'module' }));
    this.ortUrl = options.ortUrl ?? defaultOrtUrl();
    this.modelUrl = options.modelUrl ?? defaultModelUrl();
    this.mobile = options.mobile ?? !shouldPrewarmMatte();
    this.mode = options.mode ?? (this.mobile ? matteRuntimeModeOverride() : 'auto');
    this.sessionIdleMs = options.sessionIdleMs ?? MOBILE_SESSION_IDLE_MS;
    // FIX-02 — every model owner registers in one place. The panel used to do
    // this while it was mounted, which left the runner unregistered after a
    // layout switch even though the worker and its session were still alive.
    this.residency = options.residency ?? getModelResidency();
    this.unregisterResidency = this.residency.register('matte', {
      release: () => this.releaseSession('residency'),
      // A live worker holds the runtime module even after its session is gone,
      // so it counts as resident until the next model asks for the slot.
      holds: () => this.worker !== null,
    });
  }

  /** Which model id a result from this runner would carry (for cache keys/labels). */
  get expectedModelId(): string {
    if (this.activeModelId) return this.activeModelId;
    // `hasShaderF16: true` describes the documented first choice; a run reports
    // the model it actually built, and the panel keys the result cache on that.
    return planMatteRuntime({ mobile: this.mobile, mode: this.mode, hasShaderF16: true }).expectedModelId;
  }

  get loadedModelId(): string | null {
    return this.ready ? this.activeModelId : null;
  }

  get loadedProvider(): 'webgpu' | 'wasm' | null {
    return this.ready ? this.activeProvider : null;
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
      this.activeModelId = null;
      this.activeProvider = null;
      // A terminated worker is the strongest release this side can perform.
      for (const waiter of this.releaseWaiters.values()) {
        waiter({ ok: true, message: 'Worker terminated', releaseMs: 0 });
      }
      this.releaseWaiters.clear();
      this.worker?.terminate();
      this.worker = null;
    };
    this.worker = worker;
    this.ready = false;
    return worker;
  }

  private handleMessage(message: MatteWorkerResponse): void {
    if (message.type === 'released') {
      // FIX-02: the worker answers only after the session is actually gone.
      const waiter = this.releaseWaiters.get(message.id);
      if (waiter) {
        this.releaseWaiters.delete(message.id);
        const ok = message.ok !== false;
        this.ready = !ok;
        // A confirmed release drops the resident model, so the panel stops showing it as loaded.
        if (ok) {
          this.activeModelId = null;
          this.activeProvider = null;
        }
        waiter({ ok, message: message.message, releaseMs: message.releaseMs });
        return;
      }
    }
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
      this.activeModelId = message.modelId ?? resolveMatteModel().id;
      this.activeProvider = message.provider ?? 'webgpu';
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
        modelId: this.activeModelId,
        provider: this.activeProvider,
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
        lowAlpha: message.lowAlpha ?? new Uint8Array(0),
        lowSize: message.lowSize ?? 0,
        retryCrops: 0,
        inferMs: 0,
        refineMs: message.refineMs ?? 0,
        createMs: 0,
        warmupMs: 0,
        modelId: this.expectedModelId,
        provider: 'wasm',
        sessionReused: true,
        timings: { ...EMPTY_MATTE_TIMINGS, refineMs: message.refineMs ?? 0 },
      });
      return;
    }
    if (message.type === 'released') {
      this.ready = false;
      this.activeModelId = null;
      this.activeProvider = null;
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
    if (message.type !== 'ready') return;
    this.ready = true;
    this.activeModelId = message.modelId ?? this.expectedModelId;
    this.activeProvider = message.provider ?? 'webgpu';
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
      modelId: this.activeModelId,
      provider: this.activeProvider,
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

  /** Loads module + weights and builds the session before the user asks (desktop-only legacy hook). */
  prewarm(onProgress?: MatteProgressHandler): Promise<MatteRunResult> {
    // Mobile never warms the model: the graph plus its session is what killed
    // the tab on iOS before the user ever pressed Auto subject.
    if (this.mobile) {
      return Promise.reject(
        new MatteRunError('runtime', 'Model prewarm is disabled on this device'),
      );
    }
    if (this.inflightPrewarm) return this.inflightPrewarm;
    const run = this.serialize(async () => {
      // FIX-02: a prewarm builds the same session as a run, so it claims the
      // single-resident slot first (and refuses when a release failed).
      const claimed = await this.residency.claim('matte');
      if (!claimed.ok) {
        throw new MatteRunError(
          'runtime',
          `The previous model could not release its memory (${claimed.failed.join(', ')}); the subject model was not prepared.`,
        );
      }
      return this.send(
        { id: this.nextId++, type: 'init', ortUrl: this.ortUrl, modelUrl: this.modelUrl, mode: this.mode },
        [],
        onProgress,
      );
    });
    this.inflightPrewarm = run;
    void run.finally(() => {
      if (this.inflightPrewarm === run) this.inflightPrewarm = null;
    }).catch(() => undefined);
    return run;
  }

  /**
   * Explicitly loads a user-selected, capability-gated model into the worker.
   * Allowed on both mobile and desktop because the user initiates it and the
   * model option is already gated to what this device can run safely.
   */
  loadModel(
    modelId: string,
    provider: 'webgpu' | 'wasm',
    onProgress?: MatteProgressHandler,
  ): Promise<MatteRunResult> {
    this.clearIdleTimer();
    if (this.ready && this.activeModelId === modelId) {
      return Promise.resolve({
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
        modelId,
        provider: this.activeProvider ?? provider,
        sessionReused: true,
        timings: { ...EMPTY_MATTE_TIMINGS },
      });
    }
    const run = this.serialize(() =>
      this.send(
        {
          id: this.nextId++,
          type: 'init',
          ortUrl: this.ortUrl,
          modelUrl: this.modelUrl,
          mobile: this.mobile,
          mode: this.mode,
          modelId,
          provider,
        },
        [],
        onProgress,
      ),
    );
    const schedule = () => this.scheduleIdleRelease();
    void run.then(schedule, schedule);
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
    options?: { modelId?: string; provider?: 'webgpu' | 'wasm' },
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
          ...(options?.modelId ? { modelId: options.modelId } : {}),
          ...(options?.provider ? { provider: options.provider } : {}),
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
   * Re-refines a composed low-res alpha against the working-resolution guide.
   * Pure CPU work in the worker; it does not need the model session, so it costs
   * no inference memory. Kept for callers that already composed the strokes;
   * `refineMatte` is the main-thread-free form.
   */
  refine(lowAlpha: Uint8Array, guide: CanvasImageSource): Promise<MatteRunResult> {
    const lowSize = Math.round(Math.sqrt(lowAlpha.length));
    if (lowSize <= 0 || lowSize * lowSize !== lowAlpha.length) {
      return Promise.reject(new MatteRunError('runtime', 'Refinement needs a square low-res alpha'));
    }
    return this.submitRefine({ lowAlpha, guide });
  }

  /**
   * Composes the brush stacks onto the model alpha and re-refines, all in the
   * worker. Latest-wins: the promise resolves with the result of the most
   * recently submitted payload, so a burst of strokes never builds a backlog.
   */
  refineMatte(input: MatteRefineInput): Promise<MatteRunResult> {
    const base = input.baseAlpha;
    if (base && base.length > 0) {
      this.validateSquare(base);
    } else if (input.lowAlpha && input.lowAlpha.length > 0) {
      this.validateSquare(input.lowAlpha);
    } else {
      return Promise.reject(new MatteRunError('runtime', 'Refinement needs a low-res alpha'));
    }
    const guideSize = input.guide as { width?: number; height?: number };
    const width = guideSize?.width ?? 0;
    const height = guideSize?.height ?? 0;
    if (width <= 0 || height <= 0) {
      return Promise.reject(new MatteRunError('runtime', 'Refinement needs a sized guide'));
    }
    return this.submitRefine(input);
  }

  private validateSquare(alpha: Uint8Array): void {
    const edge = Math.round(Math.sqrt(alpha.length));
    if (edge <= 0 || edge * edge !== alpha.length) {
      throw new MatteRunError('runtime', 'Refinement needs a square low-res alpha');
    }
  }

  /** Coalescing queue: at most one refinement runs, and only the newest waits. */
  private submitRefine(input: MatteRefineInput): Promise<MatteRunResult> {
    const guideSize = input.guide as { width?: number; height?: number } | null | undefined;
    if ((guideSize?.width ?? 0) <= 0 || (guideSize?.height ?? 0) <= 0) {
      return Promise.reject(new MatteRunError('runtime', 'Refinement needs a sized guide'));
    }
    return new Promise<MatteRunResult>((resolve, reject) => {
      if (this.refineWaiting) {
        // Supersede the payload; the earlier callers receive the newer result.
        this.refineWaiting.input = input;
        this.refineWaiting.waiters.push({ resolve, reject });
      } else {
        this.refineWaiting = { input, waiters: [{ resolve, reject }] };
      }
      this.pumpRefine();
    });
  }

  private pumpRefine(): void {
    if (this.refineRunning || !this.refineWaiting) return;
    const batch = this.refineWaiting;
    this.refineWaiting = null;
    const run = this.serialize(async () => {
      const { input } = batch;
      const guideSize = input.guide as { width?: number; height?: number };
      const width = guideSize.width ?? 0;
      const height = guideSize.height ?? 0;
      let guideBitmap: ImageBitmap;
      try {
        guideBitmap = await createImageBitmap(input.guide);
      } catch (error) {
        throw new MatteRunError('runtime', `Could not read the guide: ${(error as Error).message}`);
      }
      // Copies: the buffers are transferred, and callers keep their own copies.
      const baseAlpha = input.baseAlpha && input.baseAlpha.length > 0 ? new Uint8Array(input.baseAlpha) : undefined;
      const lowAlpha = input.lowAlpha && input.lowAlpha.length > 0 ? new Uint8Array(input.lowAlpha) : undefined;
      const transfer: Transferable[] = [guideBitmap];
      if (baseAlpha) transfer.push(baseAlpha.buffer as ArrayBuffer);
      if (lowAlpha) transfer.push(lowAlpha.buffer as ArrayBuffer);
      return this.send(
        {
          id: this.nextId++,
          type: 'refine',
          lowAlpha,
          baseAlpha,
          add: input.add ?? null,
          erase: input.erase ?? null,
          guideBitmap,
          guideWidth: width,
          guideHeight: height,
        },
        transfer,
      );
    });
    this.refineRunning = run.then(
      (result) => {
        for (const waiter of batch.waiters) waiter.resolve(result);
      },
      (error) => {
        for (const waiter of batch.waiters) waiter.reject(error);
      },
    );
    void this.refineRunning.finally(() => {
      this.refineRunning = null;
      this.pumpRefine();
    });
  }

  /**
   * Drops the session (weights, kernels, GPU/WASM arenas) and keeps the worker.
   * Weights stay in Cache Storage, so the next run rebuilds without a download
   * and without paying the runtime-module evaluation again.
   */
  releaseSession(
    reason: 'idle' | 'clear' | 'photo-change' | 'manual' | 'hidden' | 'residency' = 'manual',
  ): Promise<SessionReleaseResult> {
    this.clearIdleTimer();
    if (!this.worker) return Promise.resolve({ ok: true, releaseMs: 0 });
    if (!this.ready) {
      // Nothing built, but the worker still owns the runtime module + arena.
      if (reason === 'residency') this.terminateWorker();
      return Promise.resolve({ ok: true, releaseMs: 0 });
    }
    console.info('[Subject matte] releasing session', reason);
    const worker = this.worker;
    const id = this.nextId++;
    // FIX-02: `ready` stays true until the worker confirms the session is gone,
    // so a failed release leaves this owner visible to the next claim (and the
    // next claim is refused instead of stacking a second arena on top of it).
    return new Promise<SessionReleaseResult>((resolve) => {
      const settle = (result: SessionReleaseResult) => {
        clearTimeout(timer);
        this.releaseWaiters.delete(id);
        if (result.ok && reason === 'residency') {
          // FIX-02/03 — hand the whole worker (ORT module + arena) back after the
          // session is gone, so the next model does not load next to it. The
          // weights stay in Cache Storage; the next run rebuilds from there.
          this.terminateWorker();
        }
        resolve(result);
      };
      // A run or refinement may be in front of the release: the worker answers
      // only after it has left the session. The timeout is a failure, not a
      // silent success — a hung teardown must not let the next model load.
      const timer = setTimeout(() => {
        settle({ ok: false, message: 'The subject model did not confirm its release in time.', releaseMs: 0 });
      }, 30000);
      (timer as { unref?: () => void }).unref?.();
      this.releaseWaiters.set(id, settle);
      try {
        worker.postMessage({ id, type: 'release' } satisfies MatteWorkerRequest);
      } catch (error) {
        settle({ ok: false, message: (error as Error)?.message ?? 'The subject worker is gone.', releaseMs: 0 });
      }
    });
  }

  /** Stops the worker thread after a confirmed release (residency handover). */
  private terminateWorker(): void {
    const worker = this.worker;
    this.worker = null;
    this.ready = false;
    this.queue = Promise.resolve();
    try {
      worker?.postMessage({ id: this.nextId++, type: 'dispose' } satisfies MatteWorkerRequest);
    } catch {
      // Already gone; terminate below is what matters.
    }
    worker?.terminate();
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
    for (const waiter of this.releaseWaiters.values()) {
      waiter({ ok: false, message: 'Cancelled', releaseMs: 0 });
    }
    this.releaseWaiters.clear();
    const error = new MatteRunError('runtime', 'Cancelled');
    this.rejectRefineWaiters(error);
    for (const pending of this.pending.values()) pending.reject(error);
    this.pending.clear();
  }

  private rejectRefineWaiters(error: Error): void {
    const waiting = this.refineWaiting;
    this.refineWaiting = null;
    waiting?.waiters.forEach((waiter) => waiter.reject(error));
  }

  /** True when no worker is alive. */
  get isIdle(): boolean {
    return this.worker === null;
  }

  /** True while the worker holds a built session (residency policy input). */
  get hasSession(): boolean {
    return this.ready;
  }

  dispose(): void {
    this.clearIdleTimer();
    this.unregisterResidency?.();
    this.unregisterResidency = null;
    for (const waiter of this.releaseWaiters.values()) {
      waiter({ ok: false, message: 'Disposed', releaseMs: 0 });
    }
    this.releaseWaiters.clear();
    const error = new MatteRunError('runtime', 'Disposed');
    this.rejectRefineWaiters(error);
    // Settle everything still in flight: a terminated worker never answers, and
    // a pending promise that never rejects leaves the panel "running" forever.
    for (const pending of this.pending.values()) pending.reject(error);
    this.pending.clear();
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
