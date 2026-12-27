/**
 * WO-HF-02 · WO-03 — depth worker protocol.
 *
 * The depth session lives in its own worker so the matte worker keeps its
 * shipped lifecycle untouched. WO-04's residency rule is enforced one level up
 * (`depthClient` releases the matte session before it builds a depth session,
 * and the panel releases the depth session before a matte run), so the two
 * models are never resident at the same time.
 */

export type DepthWorkerPhase =
  | 'cache'
  | 'module'
  | 'download'
  | 'verify'
  | 'create'
  | 'warmup'
  | 'infer'
  | 'normalize'
  | 'release';

export interface DepthWorkerProgress {
  phase: DepthWorkerPhase;
  loaded?: number;
  total?: number;
  ratio?: number;
}

export interface DepthStageTimings {
  cacheMs: number;
  downloadMs: number;
  verifyMs: number;
  moduleMs: number;
  sessionMs: number;
  warmupMs: number;
  inferMs: number;
  /** Normalisation + percentile statistics of the graph output. */
  normalizeMs: number;
  releaseMs: number;
  totalMs: number;
}

export const EMPTY_DEPTH_TIMINGS: DepthStageTimings = Object.freeze({
  cacheMs: 0,
  downloadMs: 0,
  verifyMs: 0,
  moduleMs: 0,
  sessionMs: 0,
  warmupMs: 0,
  inferMs: 0,
  normalizeMs: 0,
  releaseMs: 0,
  totalMs: 0,
});

export type DepthWorkerRequest =
  | {
      id: number;
      type: 'init';
      ortUrl: string;
      modelUrl: string;
      /** Quality option (fp16 weights) instead of the default q4f16 tier. */
      quality?: boolean;
      mobile?: boolean;
    }
  | {
      id: number;
      type: 'run';
      bitmap: ImageBitmap;
      /** Grid long edge for this device (multiple of 14). */
      size: number;
      ortUrl?: string;
      modelUrl?: string;
      quality?: boolean;
      mobile?: boolean;
    }
  | { id: number; type: 'release' }
  | { id: number; type: 'dispose' };

export type DepthWorkerResponse =
  | { id: number; type: 'progress'; progress: DepthWorkerProgress }
  | {
      id: number;
      type: 'ready';
      modelId: string;
      provider: 'wasm';
      createMs: number;
      warmupMs: number;
      timings?: DepthStageTimings;
    }
  /** WO-HF-05 · FIX-02 — `ok: false` = the runtime refused to release. */
  | { id: number; type: 'released'; releaseMs: number; ok?: boolean; message?: string }
  | {
      id: number;
      type: 'result';
      /** Relative depth, row-major, 0 = nearest .. 1 = farthest. */
      depth: Float32Array;
      width: number;
      height: number;
      modelId: string;
      /** Grid long edge the model ran at. */
      inputSize: number;
      inferMs: number;
      timings: DepthStageTimings;
    }
  | {
      id: number;
      type: 'error';
      code: 'network' | 'integrity' | 'unsupported' | 'runtime';
      message: string;
      timings?: DepthStageTimings;
    };
