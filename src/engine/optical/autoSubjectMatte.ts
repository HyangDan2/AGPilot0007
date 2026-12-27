/**
 * WO-HF-04 · WO-03 — "Select Subject" without a second inference.
 * WO-HF-04.1 · FIX-01 — asynchronous photo isolation.
 *
 * The mask engine reuses the auto subject matte the lens stage already owns: if
 * the photo has a valid alpha in memory it is used as is, if a cached result for
 * (photo, model) exists it is restored, and only a photo without any matte runs
 * the model — once, exactly like the `Auto subject` button does. The lens blur's
 * own protection strokes (`lensBlur.matteAdd` / `matteErase`) are never read or
 * written here, so the two features cannot erode each other's mask.
 *
 * FIX-01 — a run belongs to the photo and the request generation it started
 * with. Inference takes seconds; the user may switch photos, cancel the mask
 * session or ask again in that time. Every progress tick and result therefore
 * has to prove it is still the current request *and* the current photo before it
 * touches the store. A stale result is still written to the per-photo cache (it
 * is valid work for that photo) but never painted onto another photo.
 */
import { useEditorStore } from '../../stores/editorStore';
import { useMaskUiStore } from '../../stores/maskUiStore';
import { getSubjectMatteRunner, MatteRunError } from './matteClient';
import { readMatteResult, writeMatteResult } from './matteResultCache';
import { planMatteRuntime, matteRuntimeModeOverride } from './matteRuntimePolicy';
import { getModelResidency } from './modelResidency';
import { isMobileDevice } from '../platform/deviceProfile';

export type EnsureMatteResult = 'ready' | 'busy' | 'started' | 'unavailable';

/** Bumped by photo switch, session cancel and every new request (FIX-01). */
let requestGeneration = 0;
let activeRequest: { generation: number; photoKey: string | null } | null = null;

const probeWebGpu = (): Promise<boolean> => {
  const gpu = (navigator as { gpu?: { requestAdapter(): Promise<unknown> } }).gpu;
  if (!gpu) return Promise.resolve(false);
  try {
    return gpu.requestAdapter().then((adapter) => Boolean(adapter), () => false);
  } catch {
    return Promise.resolve(false);
  }
};

const photoKeyOfImage = (): string | null => {
  const image = useEditorStore.getState().image;
  return image ? (image.workspaceKey ?? image.sourceUrl ?? image.name ?? null) : null;
};

/**
 * True when `photoKey` is still the photo on screen. The matte store's own key
 * is authoritative when it has one; the editor image is the fallback for the
 * first frame before the store switches.
 */
function isCurrentPhoto(photoKey: string | null): boolean {
  const current = photoKeyOfImage();
  if (current !== photoKey) return false;
  const mattePhotoKey = useMaskUiStore.getState().mattePhotoKey;
  return mattePhotoKey === null || mattePhotoKey === photoKey;
}

/** True when `generation` is still the newest request (FIX-01). */
function isCurrentGeneration(generation: number): boolean {
  return requestGeneration === generation;
}

/**
 * Drops in-flight progress/result delivery: the photo changed, the mask session
 * was cancelled, or a newer request superseded this one. The worker itself may
 * finish — its result is only cached for its own photo.
 */
export function invalidateSubjectMatteRequests(): void {
  requestGeneration += 1;
  activeRequest = null;
}

/** Diagnostics for UAT/unit tests: which request is in flight, if any. */
export function currentSubjectMatteRequest(): { generation: number; photoKey: string | null } | null {
  return activeRequest ? { ...activeRequest } : null;
}

export function hasSubjectMatte(): boolean {
  return !!useMaskUiStore.getState().matteAlpha;
}

/**
 * Returns `ready` when a matte is already available, `busy` while one is
 * running, `started` when inference was kicked off (the panel shows the progress
 * the store reports) and `unavailable` when this device cannot run it.
 */
export async function ensureSubjectMatte(): Promise<EnsureMatteResult> {
  const store = useMaskUiStore.getState();
  const photoKey = photoKeyOfImage();
  // A matte belonging to another photo is not "ready" for this one (FIX-05).
  const ownsLiveMatte =
    !!store.matteAlpha && (store.mattePhotoKey === null || store.mattePhotoKey === photoKey);
  if (ownsLiveMatte) return 'ready';
  if (store.matteStatus === 'loading' || store.matteStatus === 'running') return 'busy';
  const image = useEditorStore.getState().image;
  if (!image) return 'unavailable';

  const mobile = isMobileDevice();
  if (!mobile && !(await probeWebGpu())) return 'unavailable';

  const runner = getSubjectMatteRunner();
  const runtime = planMatteRuntime({
    mobile,
    mode: mobile ? matteRuntimeModeOverride() : 'auto',
    hasShaderF16: true,
  });
  const key = image.workspaceKey ?? image.sourceUrl ?? null;
  const cached = readMatteResult(key, store.matteModel?.id ?? runtime.expectedModelId);
  if (cached) {
    if (!isCurrentPhoto(key)) return 'ready';
    store.setMatteAlpha(cached.alpha, { width: cached.width, height: cached.height, lowAlpha: cached.lowAlpha });
    store.setMatteTimings(null, { id: cached.modelId, provider: mobile ? 'wasm' : 'webgpu', sessionReused: true });
    return 'ready';
  }

  const generation = ++requestGeneration;
  activeRequest = { generation, photoKey: key };
  store.beginMatte();
  let phaseShown = false;
  const source = mobile ? image.previewCanvas : image.originalElement;
  void getModelResidency()
    .claim('matte')
    .then((claim) => {
      // FIX-02: a failed release keeps the previous arena resident; loading the
      // matte graph on top of it is the crash class this rule exists for.
      if (!claim.ok) {
        throw new MatteRunError(
          'runtime',
          `The previous model could not release its memory (${claim.failed.join(', ')}); the subject model was not started.`,
        );
      }
      return runner.segment(
        source,
        (progress) => {
          // A tick from an abandoned request must not repaint the panel.
          if (!isCurrentGeneration(generation) || !isCurrentPhoto(key)) return;
          const current = useMaskUiStore.getState();
          current.setMattePhase(progress.phase);
          if (progress.total) {
            const ratio = progress.ratio ?? Math.min(1, (progress.loaded ?? 0) / progress.total);
            current.setMatteProgress(ratio, { loaded: progress.loaded ?? 0, total: progress.total });
          }
          if (
            !phaseShown &&
            (progress.phase === 'create' ||
              progress.phase === 'warmup' ||
              progress.phase === 'infer' ||
              progress.phase === 'retry')
          ) {
            phaseShown = true;
            current.setMatteRunning();
          }
        },
        image.previewCanvas,
      );
    })
    .then((result) => {
      // The alpha is this photo's own result either way; cache it under its key.
      writeMatteResult(key, result.modelId, result);
      if (activeRequest?.generation === generation) activeRequest = null;
      if (!isCurrentGeneration(generation) || !isCurrentPhoto(key)) return;
      const current = useMaskUiStore.getState();
      current.setMatteAlpha(result.alpha, { width: result.width, height: result.height, lowAlpha: result.lowAlpha });
      current.setMatteTimings(result.timings, {
        id: result.modelId,
        provider: result.provider,
        sessionReused: result.sessionReused,
        retryCrops: result.retryCrops,
      });
    })
    .catch((error: unknown) => {
      if (activeRequest?.generation === generation) activeRequest = null;
      // A cancelled/abandoned run must not put the *new* photo into an error
      // state, nor overwrite a newer request's progress.
      if (!isCurrentGeneration(generation) || !isCurrentPhoto(key)) return;
      const code = error instanceof MatteRunError ? error.code : 'runtime';
      useMaskUiStore.getState().setMatteFailure(code, (error as Error)?.message ?? String(error));
    });
  return 'started';
}

/**
 * FIX-05 — called when a photo with saved mask layers is reopened. A cached
 * matte is restored without inference; only a photo with no cached matte runs
 * the model, once. The caller may ignore the result: the panel shows progress.
 */
export async function ensureSubjectMatteForRestoredLayers(): Promise<EnsureMatteResult> {
  const store = useMaskUiStore.getState();
  const photoKey = photoKeyOfImage();
  if (store.matteAlpha && (store.mattePhotoKey === null || store.mattePhotoKey === photoKey)) return 'ready';
  return ensureSubjectMatte();
}
