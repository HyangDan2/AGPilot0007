/**
 * WO-HF-04.2.1 · FIX-04 — message shapes between the mask worker and its client.
 *
 * The job is plain data (`ObjectCoverageJob`): typed arrays, numbers and the
 * serializable projection. Nothing here is a function, so it survives
 * `postMessage` unchanged.
 */
import type { ObjectCoverageJob } from './objectSelectionAsync';
import type { ObjectFailure, ObjectSolveStats } from './objectSelection';

export interface ObjectWorkerSolveRequest {
  type: 'solve';
  /** Per-key request token; the client also uses it as the message id. */
  id: number;
  epoch: number;
  key: string;
  job: ObjectCoverageJob;
  /** True when the worker may keep the pixel buffer under `job.pixelsKey`. */
  cachePixels: boolean;
}

export interface ObjectWorkerCancelRequest {
  type: 'cancel';
  epoch: number;
}

export interface ObjectWorkerReleaseRequest {
  type: 'release';
}

export type ObjectWorkerRequest =
  | ObjectWorkerSolveRequest
  | ObjectWorkerCancelRequest
  | ObjectWorkerReleaseRequest;

export interface ObjectWorkerResult {
  type: 'result';
  id: number;
  epoch: number;
  key: string;
  ok: boolean;
  coverage?: Float32Array;
  stats?: ObjectSolveStats;
  failure: ObjectFailure;
  /** Wall time inside the worker, for the UAT table. */
  workerMilliseconds?: number;
}

export interface ObjectWorkerError {
  type: 'error';
  id: number;
  epoch: number;
  key: string;
  failure: ObjectFailure;
  message: string;
}

export type ObjectWorkerResponse = ObjectWorkerResult | ObjectWorkerError;
