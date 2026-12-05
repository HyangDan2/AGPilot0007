/**
 * WO-HF-04 · WO-03 — "Select Subject" without a second inference.
 *
 * The mask engine reuses the auto subject matte the lens stage already owns: if
 * the photo has a valid alpha in memory it is used as is, if a cached result for
 * (photo, model) exists it is restored, and only a photo without any matte runs
 * the model — once, exactly like the `Auto subject` button does. The lens blur's
 * own protection strokes (`lensBlur.matteAdd` / `matteErase`) are never read or
 * written here, so the two features cannot erode each other's mask.
 */
import { useEditorStore } from '../../stores/editorStore';
import { useMaskUiStore } from '../../stores/maskUiStore';
import { getSubjectMatteRunner, MatteRunError } from './matteClient';
import { readMatteResult, writeMatteResult } from './matteResultCache';
import { planMatteRuntime, matteRuntimeModeOverride } from './matteRuntimePolicy';
import { getModelResidency } from './modelResidency';
import { isMobileDevice } from '../platform/deviceProfile';

export type EnsureMatteResult = 'ready' | 'busy' | 'started' | 'unavailable';

const probeWebGpu = (): Promise<boolean> => {
  const gpu = (navigator as { gpu?: { requestAdapter(): Promise<unknown> } }).gpu;
  if (!gpu) return Promise.resolve(false);
  try {
    return gpu.requestAdapter().then((adapter) => Boolean(adapter), () => false);
  } catch {
    return Promise.resolve(false);
  }
};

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
  if (store.matteAlpha) return 'ready';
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
    store.setMatteAlpha(cached.alpha, { width: cached.width, height: cached.height, lowAlpha: cached.lowAlpha });
    store.setMatteTimings(null, { id: cached.modelId, provider: mobile ? 'wasm' : 'webgpu', sessionReused: true });
    return 'ready';
  }

  store.beginMatte();
  let phaseShown = false;
  const source = mobile ? image.previewCanvas : image.originalElement;
  void getModelResidency()
    .claim('matte')
    .then(() =>
      runner.segment(
        source,
        (progress) => {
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
      ),
    )
    .then((result) => {
      const current = useMaskUiStore.getState();
      current.setMatteAlpha(result.alpha, { width: result.width, height: result.height, lowAlpha: result.lowAlpha });
      current.setMatteTimings(result.timings, {
        id: result.modelId,
        provider: result.provider,
        sessionReused: result.sessionReused,
        retryCrops: result.retryCrops,
      });
      writeMatteResult(key, result.modelId, result);
    })
    .catch((error: unknown) => {
      const code = error instanceof MatteRunError ? error.code : 'runtime';
      useMaskUiStore.getState().setMatteFailure(code, (error as Error)?.message ?? String(error));
    });
  return 'started';
}
