/**
 * WO-HF-04.3 — worker message contract for the semantic solve.
 *
 * A job is one photo at one grid; the answer is six class maps at that grid. The
 * model, URLs and progress never travel back over this channel: the worker says
 * "result" or "error" and the client's epoch/token decide whether it is still
 * wanted.
 */
import type { SemanticClassMaps, SemanticFailure, SemanticGrid, SemanticPixels, SemanticSolveStats } from './semanticInference';

export interface SemanticWorkerJob {
  photoKey: string | null;
  grid: SemanticGrid;
  /** Working photo pixels (RGBA). Copied, never transferred: the main thread keeps them. */
  pixels: SemanticPixels | null;
}

export type SemanticWorkerRequest =
  | {
      type: 'solve';
      id: number;
      epoch: number;
      key: string;
      ortUrl: string;
      modelUrl: string;
      job: SemanticWorkerJob;
    }
  | { type: 'cancel'; epoch: number }
  | { type: 'release' };

export type SemanticWorkerResponse =
  | {
      type: 'result';
      id: number;
      epoch: number;
      key: string;
      ok: boolean;
      maps: SemanticClassMaps | null;
      stats: SemanticSolveStats | null;
      failure: SemanticFailure;
      message: string | null;
      workerMilliseconds: number;
    }
  | {
      type: 'error';
      id: number;
      epoch: number;
      key: string;
      failure: SemanticFailure;
      message: string;
    };
