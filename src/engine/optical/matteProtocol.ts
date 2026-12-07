import type { MaskData } from '../contracts/masks';

export type MatteWorkerPhase =
  | 'cache'
  | 'module'
  | 'download'
  | 'verify'
  | 'create'
  | 'warmup'
  | 'infer'
  | 'retry'
  | 'clean'
  | 'refine'
  | 'release';

export interface MatteWorkerProgress {
  phase: MatteWorkerPhase;
  /** Download bytes (or cached bytes on a cache hit). */
  loaded?: number;
  total?: number;
  /** 0..1 when the phase has a known total. */
  ratio?: number;
}

/**
 * P0.1 — per-stage timings (ms) the worker reports so a slow or crash-prone run
 * can be attributed to one stage instead of "it froze". Cached weights make
 * `downloadMs` 0 and a reused session makes `sessionMs` 0 on later runs.
 */
export interface MatteStageTimings {
  /** Cache Storage lookup + `arrayBuffer()` of the cached graph. */
  cacheMs: number;
  /** Network download of the graph (0 on a cache hit). */
  downloadMs: number;
  /** SHA-256 verification of the graph bytes. */
  verifyMs: number;
  /** Fetch + evaluate of the vendored onnxruntime-web module (0 when reused). */
  moduleMs: number;
  /** `InferenceSession.create` (graph parse, kernel/shader build). */
  sessionMs: number;
  /** One warm-up inference at the model grid. */
  warmupMs: number;
  /** Frame inference(s), including subject-crop retries. */
  inferMs: number;
  /** Matte cleanup on the model grid. */
  cleanMs: number;
  /** Edge-aware upsample to the working resolution. */
  refineMs: number;
  /** Session release (only on the run that released it). */
  releaseMs: number;
  /** Click to alpha, measured in the worker. */
  totalMs: number;
}

export const EMPTY_MATTE_TIMINGS: MatteStageTimings = Object.freeze({
  cacheMs: 0,
  downloadMs: 0,
  verifyMs: 0,
  moduleMs: 0,
  sessionMs: 0,
  warmupMs: 0,
  inferMs: 0,
  cleanMs: 0,
  refineMs: 0,
  releaseMs: 0,
  totalMs: 0,
});

export type MatteWorkerRequest =
  | {
      id: number;
      type: 'init';
      ortUrl?: string;
      modelUrl?: string;
      /** Explicit model id selected by the user from the capability-gated dropdown. */
      modelId?: string;
      provider?: 'webgpu' | 'wasm';
      /** Phone-class policy: U2-Netp on WASM, no WebGPU probe. */
      mobile?: boolean;
      /** UAT override for the mobile chain (`quality` puts the 512 graph first). */
      mode?: 'auto' | 'lite' | 'quality';
    }
  | {
      id: number;
      type: 'run';
      bitmap: ImageBitmap;
      /** Editor working-resolution guide used for edge-aware alpha refinement. */
      guideBitmap?: ImageBitmap;
      guideWidth?: number;
      guideHeight?: number;
      /** Same-origin vendored onnxruntime-web module (set unless prewarmed). */
      ortUrl?: string;
      modelUrl?: string;
      /** Explicit model id selected by the user from the capability-gated dropdown. */
      modelId?: string;
      provider?: 'webgpu' | 'wasm';
      mobile?: boolean;
      mode?: 'auto' | 'lite' | 'quality';
      /**
       * Release the session as soon as this run's alpha is posted. Off by
       * default: rebuilding the graph next to memory the browser has not
       * reclaimed yet is what crashed iOS on the second press (P0.1).
       */
      releaseAfterRun?: boolean;
    }
  /**
   * Re-refines a low-res alpha (manual add/erase strokes).
   *
   * Two payloads are accepted:
   *  - `lowAlpha`: an already composed alpha (legacy callers);
   *  - `baseAlpha` + `add`/`erase`: the model alpha plus the brush stacks. The
   *    worker rasterizes the strokes and composes (WO-HF-02 · WO-01) so the
   *    main thread never runs the coverage rasterization that used to block the
   *    brush for hundreds of ms per stroke.
   *
   * `lowSize` is the model grid edge the alpha lives on (derived from the buffer
   * length when omitted).
   */
  | {
      id: number;
      type: 'refine';
      lowAlpha?: Uint8Array;
      baseAlpha?: Uint8Array;
      lowSize?: number;
      add?: MaskData[] | null;
      erase?: MaskData[] | null;
      guideBitmap: ImageBitmap;
      guideWidth: number;
      guideHeight: number;
    }
  /** Drops the session (weights/kernels/arenas) but keeps the worker + runtime. */
  | { id: number; type: 'release' }
  /** Drops the session and then terminates (client terminates the worker too). */
  | { id: number; type: 'dispose' };

export type MatteWorkerResponse =
  | { id: number; type: 'progress'; progress: MatteWorkerProgress }
  | {
      id: number;
      type: 'ready';
      createMs: number;
      warmupMs: number;
      modelId?: string;
      provider?: 'webgpu' | 'wasm';
      timings?: MatteStageTimings;
    }
  /**
   * WO-HF-05 · FIX-02 — the session is actually gone. `ok: false` means the
   * runtime refused to release (or threw); the client keeps reporting the owner
   * as resident so the next claim does not load on top of a live arena.
   */
  | { id: number; type: 'released'; releaseMs: number; ok?: boolean; message?: string }
  | {
      id: number;
      type: 'result';
      /** Refined alpha at width x height (working resolution). */
      alpha: Uint8Array;
      width: number;
      height: number;
      /**
       * The low-res base alpha used for refinement recomposition: the model
       * alpha with matte cleanup applied (veil/backdrop suppression), or the
       * subject-crop merge when the first pass found no subject.
       */
      lowAlpha: Uint8Array;
      /** Grid edge of `lowAlpha` (the active model's input size). */
      lowSize: number;
      /** Extra subject-crop inferences used to recover a degenerate matte. */
      retryCrops: number;
      inferMs: number;
      refineMs: number;
      createMs: number;
      warmupMs: number;
      modelId?: string;
      provider?: 'webgpu' | 'wasm';
      /** True when this run reused a session that already existed. */
      sessionReused?: boolean;
      timings?: MatteStageTimings;
    }
  | {
      id: number;
      type: 'refined';
      alpha: Uint8Array;
      width: number;
      height: number;
      /** Composed low-res alpha this refinement was built from (when composed here). */
      lowAlpha?: Uint8Array;
      lowSize?: number;
      /** Composition + refinement time in the worker. */
      refineMs?: number;
      composeMs?: number;
    }
  | {
      id: number;
      type: 'error';
      code: 'network' | 'integrity' | 'unsupported' | 'runtime';
      message: string;
      timings?: MatteStageTimings;
    };
