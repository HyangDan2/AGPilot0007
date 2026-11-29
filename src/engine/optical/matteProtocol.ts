export type MatteWorkerPhase = 'module' | 'download' | 'verify' | 'create' | 'warmup' | 'infer';

export interface MatteWorkerProgress {
  phase: MatteWorkerPhase;
  loaded?: number;
  total?: number;
}

export type MatteWorkerRequest =
  | { id: number; type: 'init'; ortUrl?: string }
  | { id: number; type: 'run'; bitmap: ImageBitmap }
  | { id: number; type: 'dispose' };

export type MatteWorkerResponse =
  | { id: number; type: 'progress'; progress: MatteWorkerProgress }
  | { id: number; type: 'ready'; createMs: number; warmupMs: number }
  | {
      id: number;
      type: 'result';
      alpha: Uint8Array;
      inferMs: number;
      createMs: number;
      warmupMs: number;
    }
  | { id: number; type: 'error'; code: 'network' | 'integrity' | 'unsupported' | 'runtime'; message: string };