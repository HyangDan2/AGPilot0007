export type MatteWorkerPhase =
  | 'module'
  | 'download'
  | 'verify'
  | 'create'
  | 'warmup'
  | 'infer'
  | 'refine';

export interface MatteWorkerProgress {
  phase: MatteWorkerPhase;
  loaded?: number;
  total?: number;
}

export type MatteWorkerRequest =
  | { id: number; type: 'init'; ortUrl?: string; modelUrl?: string }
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
    }
  /** Re-refines an already composed 512 alpha (manual add/erase strokes). */
  | {
      id: number;
      type: 'refine';
      lowAlpha: Uint8Array;
      guideBitmap: ImageBitmap;
      guideWidth: number;
      guideHeight: number;
    }
  | { id: number; type: 'dispose' };

export type MatteWorkerResponse =
  | { id: number; type: 'progress'; progress: MatteWorkerProgress }
  | { id: number; type: 'ready'; createMs: number; warmupMs: number }
  | {
      id: number;
      type: 'result';
      /** Refined alpha at width x height (working resolution). */
      alpha: Uint8Array;
      width: number;
      height: number;
      /** The raw 512 model alpha, kept for refinement recomposition. */
      lowAlpha: Uint8Array;
      inferMs: number;
      refineMs: number;
      createMs: number;
      warmupMs: number;
    }
  | { id: number; type: 'refined'; alpha: Uint8Array; width: number; height: number }
  | { id: number; type: 'error'; code: 'network' | 'integrity' | 'unsupported' | 'runtime'; message: string };