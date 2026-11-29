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
  alpha: Uint8Array;
  inferMs: number;
  createMs: number;
  warmupMs: number;
}

export type MatteProgressHandler = (progress: MatteWorkerProgress) => void;

interface Pending {
  resolve: (result: MatteRunResult) => void;
  reject: (error: Error) => void;
  onProgress?: MatteProgressHandler;
}

interface RunnerOptions {
  workerFactory?: () => Worker;
  ortUrl?: string;
}

/**
 * Main-thread facade for the segmentation worker. The worker (and therefore
 * onnxruntime-web, the weights and the GPU session) is created only on the
 * first call, so app boot requests stay unchanged.
 */
export class SubjectMatteRunner {
  private worker: Worker | null = null;
  private nextId = 1;
  private readonly pending = new Map<number, Pending>();
  private queue: Promise<unknown> = Promise.resolve();
  private readonly workerFactory: () => Worker;
  private readonly ortUrl?: string;

  constructor(options: RunnerOptions = {}) {
    this.workerFactory =
      options.workerFactory ??
      (() => new Worker(new URL('./matte.worker.ts', import.meta.url), { type: 'module' }));
    this.ortUrl = options.ortUrl;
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
    pending.resolve({
      alpha: message.type === 'result' ? message.alpha : new Uint8Array(0),
      inferMs: message.type === 'result' ? message.inferMs : 0,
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
    return this.serialize(() => this.send({ id: this.nextId++, type: 'init', ortUrl: this.ortUrl }, [], onProgress));
  }

  /** Runs auto segmentation on the given image source (never leaves the device). */
  segment(source: CanvasImageSource, onProgress?: MatteProgressHandler): Promise<MatteRunResult> {
    return this.serialize(async () => {
      let bitmap: ImageBitmap;
      try {
        bitmap = await createImageBitmap(source);
      } catch (error) {
        throw new MatteRunError('runtime', `Could not read the image: ${(error as Error).message}`);
      }
      return this.send({ id: this.nextId++, type: 'run', bitmap }, [bitmap], onProgress);
    });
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