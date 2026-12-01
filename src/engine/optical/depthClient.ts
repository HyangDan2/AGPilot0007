/**
 * WO-HF-02 · WO-03/WO-04 — main-thread facade for the depth worker.
 *
 * Mirrors the matte runner where it matters and drops what depth does not need:
 *
 *  - one inference at a time (`run` is single-flight: a second press shares the
 *    promise instead of queueing another 2 s pass);
 *  - the session is kept between photos and only released explicitly (photo
 *    change, leaving depth mode, page hide, or the residency rule below);
 *  - before a session is built, `ModelResidency.claim('depth')` releases the
 *    subject matte session — WO-04's "never both resident" rule;
 *  - results carry per-stage timings for the panel diagnostics.
 */
import { MATTE_ORT_PATH } from './matteInference';
import {
  depthInputSizeFor,
  depthModelIdForTier,
  resolveDepthModel,
  type DepthQualityTier,
} from './depthModels';
import {
  EMPTY_DEPTH_TIMINGS,
  type DepthStageTimings,
  type DepthWorkerProgress,
  type DepthWorkerRequest,
  type DepthWorkerResponse,
} from './depthProtocol';
import type { DepthField } from './depthInference';
import { getModelResidency, type ModelResidency } from './modelResidency';

export type DepthFailureCode = 'network' | 'integrity' | 'unsupported' | 'runtime';

export class DepthRunError extends Error {
  readonly code: DepthFailureCode;

  constructor(code: DepthFailureCode, message: string) {
    super(message);
    this.name = 'DepthRunError';
    this.code = code;
  }
}

export interface DepthRunResult {
  /** Relative depth, 0 = nearest .. 1 = farthest (never metres). */
  field: DepthField;
  modelId: string;
  /** Grid long edge the graph ran at. */
  inputSize: number;
  provider: 'wasm';
  inferMs: number;
  timings: DepthStageTimings;
  sessionReused: boolean;
}

export type DepthProgressHandler = (progress: DepthWorkerProgress) => void;

export interface DepthRunnerOptions {
  workerFactory?: () => Worker;
  ortUrl?: string;
  /** Test seam; production resolves the same-origin weight under document.baseURI. */
  modelUrl?: string;
  /** Phone-class device: 336² grid instead of 392². */
  mobile?: boolean;
  quality?: DepthQualityTier;
  residency?: ModelResidency;
}

interface Pending {
  resolve: (result: DepthRunResult) => void;
  reject: (error: Error) => void;
  onProgress?: DepthProgressHandler;
}

function defaultModelUrl(quality: DepthQualityTier): string {
  const spec = resolveDepthModel(depthModelIdForTier(quality));
  const base = typeof document !== 'undefined' ? document.baseURI : undefined;
  if (!base) return spec.weights.sameOrigin;
  return new URL(spec.weights.sameOrigin, base).href;
}

function defaultOrtUrl(): string {
  const base = typeof document !== 'undefined' ? document.baseURI : undefined;
  if (!base) return MATTE_ORT_PATH;
  return new URL(MATTE_ORT_PATH, base).href;
}

export class DepthRunner {
  private worker: Worker | null = null;
  private nextId = 1;
  private readonly pending = new Map<number, Pending>();
  private queue: Promise<unknown> = Promise.resolve();
  private inflight: Promise<DepthRunResult> | null = null;
  private readonly workerFactory: () => Worker;
  private readonly ortUrl: string;
  private readonly modelUrl: string;
  private readonly mobile: boolean;
  private readonly quality: DepthQualityTier;
  private readonly residency: ModelResidency;
  private sessionAlive = false;
  private unregister: (() => void) | null = null;

  constructor(options: DepthRunnerOptions = {}) {
    this.workerFactory =
      options.workerFactory ?? (() => new Worker(new URL('./depth.worker.ts', import.meta.url), { type: 'module' }));
    this.ortUrl = options.ortUrl ?? defaultOrtUrl();
    this.quality = options.quality ?? 'default';
    this.modelUrl = options.modelUrl ?? defaultModelUrl(this.quality);
    this.mobile = options.mobile ?? false;
    this.residency = options.residency ?? getModelResidency();
    this.unregister = this.residency.register('depth', {
      release: () => this.releaseSession('residency'),
      holds: () => this.sessionAlive,
    });
  }

  /** Model id a result from this runner will carry. */
  get expectedModelId(): string {
    return depthModelIdForTier(this.quality);
  }

  get gridSize(): number {
    return depthInputSizeFor(resolveDepthModel(this.expectedModelId), { mobile: this.mobile });
  }

  /** True while a depth session is alive (the residency rule's input). */
  get hasSession(): boolean {
    return this.sessionAlive;
  }

  private ensureWorker(): Worker {
    if (this.worker) return this.worker;
    const worker = this.workerFactory();
    worker.onmessage = (event: MessageEvent<DepthWorkerResponse>) => this.handleMessage(event.data);
    worker.onerror = (event) => {
      const error = new DepthRunError('runtime', event.message || 'Depth worker crashed');
      for (const pending of this.pending.values()) pending.reject(error);
      this.pending.clear();
      this.sessionAlive = false;
      this.worker?.terminate();
      this.worker = null;
    };
    this.worker = worker;
    return worker;
  }

  private handleMessage(message: DepthWorkerResponse): void {
    const pending = this.pending.get(message.id);
    if (!pending) return;
    if (message.type === 'progress') {
      pending.onProgress?.(message.progress);
      return;
    }
    this.pending.delete(message.id);
    if (message.type === 'error') {
      pending.reject(new DepthRunError(message.code, message.message));
      return;
    }
    if (message.type === 'result') {
      this.sessionAlive = true;
      pending.resolve({
        field: { width: message.width, height: message.height, data: message.depth },
        modelId: message.modelId,
        inputSize: message.inputSize,
        provider: 'wasm',
        inferMs: message.inferMs,
        timings: message.timings ?? { ...EMPTY_DEPTH_TIMINGS },
        sessionReused: false,
      });
      this.logTimings(message.timings, message.modelId);
      return;
    }
    if (message.type === 'ready') {
      this.sessionAlive = true;
      pending.resolve({
        field: { width: 0, height: 0, data: new Float32Array(0) },
        modelId: message.modelId,
        inputSize: this.gridSize,
        provider: 'wasm',
        inferMs: 0,
        timings: message.timings ?? { ...EMPTY_DEPTH_TIMINGS },
        sessionReused: false,
      });
      return;
    }
    // 'released'
    this.sessionAlive = false;
    pending.resolve({
      field: { width: 0, height: 0, data: new Float32Array(0) },
      modelId: this.expectedModelId,
      inputSize: this.gridSize,
      provider: 'wasm',
      inferMs: 0,
      timings: { ...EMPTY_DEPTH_TIMINGS, releaseMs: message.releaseMs },
      sessionReused: false,
    });
  }

  private logTimings(timings: DepthStageTimings | undefined, modelId: string): void {
    if (!timings) return;
    const rounded = Object.fromEntries(
      Object.entries(timings).map(([key, value]) => [key, Math.round(value as number)]),
    );
    console.info('[Depth] timing(ms)', JSON.stringify({ model: modelId, ...rounded }));
  }

  private send(
    request: DepthWorkerRequest,
    transfer: Transferable[],
    onProgress?: DepthProgressHandler,
  ): Promise<DepthRunResult> {
    const worker = this.ensureWorker();
    return new Promise<DepthRunResult>((resolve, reject) => {
      this.pending.set(request.id, { resolve, reject, onProgress });
      worker.postMessage(request, transfer);
    });
  }

  private serialize<T>(task: () => Promise<T>): Promise<T> {
    const run = this.queue.then(task, task);
    this.queue = run.catch(() => undefined);
    return run;
  }

  /** Builds the session before the click path (desktop only; optional). */
  prewarm(onProgress?: DepthProgressHandler): Promise<DepthRunResult> {
    return this.serialize(async () => {
      await this.residency.claim('depth');
      return this.send(
        {
          id: this.nextId++,
          type: 'init',
          ortUrl: this.ortUrl,
          modelUrl: this.modelUrl,
          quality: this.quality === 'quality',
          mobile: this.mobile,
        },
        [],
        onProgress,
      );
    });
  }

  /**
   * Runs depth inference on one photo. `size` overrides the device grid (tests);
   * the worker snaps it to a multiple of 14.
   */
  run(
    source: CanvasImageSource,
    options: { size?: number; quality?: DepthQualityTier; onProgress?: DepthProgressHandler } = {},
  ): Promise<DepthRunResult> {
    if (this.inflight) return this.inflight;
    const quality = options.quality ?? this.quality;
    const run = this.serialize(async () => {
      const claimed = await this.residency.claim('depth');
      if (claimed.released.length > 0) {
        console.info(
          '[Depth] released before depth session:',
          JSON.stringify({ owners: claimed.released, releasedMs: Math.round(claimed.releasedMs) }),
        );
      }
      let bitmap: ImageBitmap;
      try {
        bitmap = await createImageBitmap(source);
      } catch (error) {
        throw new DepthRunError('runtime', `Could not read the image: ${(error as Error).message}`);
      }
      return this.send(
        {
          id: this.nextId++,
          type: 'run',
          bitmap,
          size: options.size ?? this.gridSize,
          ortUrl: this.ortUrl,
          modelUrl: defaultModelUrl(quality),
          quality: quality === 'quality',
          mobile: this.mobile,
        },
        [bitmap],
        options.onProgress,
      );
    });
    this.inflight = run;
    const clear = () => {
      if (this.inflight === run) this.inflight = null;
    };
    void run.then(clear, clear);
    return run;
  }

  /** Drops the session (weights, kernels, arenas) but keeps the worker. */
  releaseSession(reason: 'idle' | 'clear' | 'photo-change' | 'manual' | 'hidden' | 'residency' | 'mode' = 'manual'): Promise<void> {
    if (!this.worker) return Promise.resolve();
    const worker = this.worker;
    const id = this.nextId++;
    if (this.sessionAlive) console.info('[Depth] releasing session', reason);
    this.sessionAlive = false;
    return new Promise<void>((resolve) => {
      const done = () => resolve();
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
        worker.postMessage({ id, type: 'release' } satisfies DepthWorkerRequest);
      } catch {
        clearTimeout(timer);
        this.pending.delete(id);
        done();
      }
    });
  }

  get isIdle(): boolean {
    return this.worker === null;
  }

  dispose(): void {
    this.unregister?.();
    this.unregister = null;
    this.sessionAlive = false;
    const error = new DepthRunError('runtime', 'Disposed');
    for (const pending of this.pending.values()) pending.reject(error);
    this.pending.clear();
    if (this.worker) {
      try {
        this.worker.postMessage({ id: this.nextId++, type: 'dispose' } satisfies DepthWorkerRequest);
      } catch {
        // Already gone; terminate below is what matters.
      }
      this.worker.terminate();
      this.worker = null;
    }
    this.queue = Promise.resolve();
  }
}

let sharedRunner: DepthRunner | null = null;

export function getDepthRunner(options: DepthRunnerOptions = {}): DepthRunner {
  sharedRunner ??= new DepthRunner(options);
  return sharedRunner;
}

/** Test seam: drop the singleton. */
export function resetDepthRunner(): void {
  sharedRunner?.dispose();
  sharedRunner = null;
}
