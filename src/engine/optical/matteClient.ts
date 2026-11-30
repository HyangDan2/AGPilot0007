import { resolveMatteModel } from './matteModels';
import { MATTE_ORT_PATH } from './matteInference';
import { shouldPrewarmMatte } from '../platform/deviceProfile';
import type { MatteWorkerProgress, MatteWorkerRequest, MatteWorkerResponse } from './matteProtocol';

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
  /** Grid edge of `lowAlpha` (the active model's input size: 512 or 1024). */
  lowSize: number;
  /** Extra subject-crop inferences spent recovering a degenerate matte (0 = none). */
  retryCrops: number;
  inferMs: number;
  refineMs: number;
  createMs: number;
  warmupMs: number;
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

interface RunnerOptions {
  workerFactory?: () => Worker;
  ortUrl?: string;
  /** Test seam; production resolves the same-origin weight under document.baseURI. */
  modelUrl?: string;
  /**
   * Phone-class device: the model is never prewarmed, the session is released
   * after every run, and the worker is terminated once the alpha is back so the
   * ONNX runtime's GPU/WASM arenas do not sit in an idle page (iOS crash hotfix).
   */
  mobile?: boolean;
}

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
 * onnxruntime-web, the weights and the GPU session) is created only on panel
 * prewarm or the first auto-segmentation call, so app boot requests stay
 * unchanged.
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

  constructor(options: RunnerOptions = {}) {
    this.workerFactory =
      options.workerFactory ??
      (() => new Worker(new URL('./matte.worker.ts', import.meta.url), { type: 'module' }));
    this.ortUrl = options.ortUrl ?? defaultOrtUrl();
    this.modelUrl = options.modelUrl ?? defaultModelUrl();
    this.mobile = options.mobile ?? !shouldPrewarmMatte();
  }

  private ensureWorker(): Worker {
    if (this.worker) return this.worker;
    const worker = this.workerFactory();
    worker.onmessage = (event: MessageEvent<MatteWorkerResponse>) => this.handleMessage(event.data);
    worker.onerror = (event) => {
      const error = new MatteRunError('runtime', event.message || 'Segmentation worker crashed');
      for (const pending of this.pending.values()) pending.reject(error);
      this.pending.clear();
      this.worker?.terminate();
      this.worker = null;
    };
    this.worker = worker;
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
      });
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
      });
      return;
    }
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
    });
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

  /** Loads module + weights and builds the GPU session before the user asks. */
  prewarm(onProgress?: MatteProgressHandler): Promise<MatteRunResult> {
    // Mobile never warms the model: the graph (94–183 MiB) plus its session is
    // what killed the tab on iOS before the user ever pressed Auto subject.
    if (this.mobile) {
      return Promise.reject(
        new MatteRunError('runtime', 'Model prewarm is disabled on this device'),
      );
    }
    return this.serialize(() =>
      this.send({ id: this.nextId++, type: 'init', ortUrl: this.ortUrl, modelUrl: this.modelUrl }, [], onProgress),
    );
  }

  /**
   * Runs auto segmentation on the given image source (never leaves the device).
   * The optional guide (editor preview canvas) drives edge-aware upsampling of
   * the model alpha to the working resolution.
   */
  segment(
    source: CanvasImageSource,
    onProgress?: MatteProgressHandler,
    guide?: CanvasImageSource | null,
  ): Promise<MatteRunResult> {
    return this.serialize(async () => {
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
      try {
        return await this.send(
          {
            id: this.nextId++,
            type: 'run',
            bitmap,
            guideBitmap,
            guideWidth: width,
            guideHeight: height,
            ortUrl: this.ortUrl,
            modelUrl: this.modelUrl,
            ...(this.mobile ? { releaseAfterRun: true } : {}),
          },
          transfer,
          onProgress,
        );
      } finally {
        // The run is over (result or failure): on mobile the session and the
        // worker itself go away now, so an idle editor holds no model memory.
        if (this.mobile) this.releaseIdle();
      }
    });
  }

  /**
   * Re-refines a composed low-res alpha (auto + manual add/erase) against the
   * working-resolution guide, reusing the already-created GPU session. The grid
   * edge is taken from the buffer, so 512 and 1024 mattes both work.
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

  /** Aborts an in-flight download/session build (e.g. the user cancels prewarm). */
  cancel(): void {
    this.worker?.terminate();
    this.worker = null;
    this.queue = Promise.resolve();
    const error = new MatteRunError('runtime', 'Cancelled');
    for (const pending of this.pending.values()) pending.reject(error);
    this.pending.clear();
  }

  /**
   * Drops the worker and with it the ONNX runtime, its WebGPU device and its
   * WASM heap. Weights stay in Cache Storage, so the next Auto subject press
   * rebuilds the session without a second download.
   */
  releaseIdle(): void {
    const worker = this.worker;
    if (!worker) return;
    this.worker = null;
    try {
      worker.postMessage({ id: this.nextId++, type: 'dispose' } satisfies MatteWorkerRequest);
    } catch {
      // A worker already torn down throws; terminate below is enough.
    }
    worker.terminate();
    this.queue = Promise.resolve();
  }

  /** True when no worker is alive (mobile keeps this true between runs). */
  get isIdle(): boolean {
    return this.worker === null;
  }

  dispose(): void {
    if (this.worker) {
      this.worker.postMessage({ id: this.nextId++, type: 'dispose' } satisfies MatteWorkerRequest);
      this.worker.terminate();
      this.worker = null;
    }
    this.queue = Promise.resolve();
    this.pending.clear();
  }
}

let sharedRunner: SubjectMatteRunner | null = null;

export function getSubjectMatteRunner(): SubjectMatteRunner {
  sharedRunner ??= new SubjectMatteRunner();
  return sharedRunner;
}