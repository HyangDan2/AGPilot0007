import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Maximize2, SlidersHorizontal, X } from 'lucide-react';
import type { LensBlurState } from '../../engine/contracts/lensBlur';
import { useEditorStore } from '../../stores/editorStore';
import { useMaskUiStore } from '../../stores/maskUiStore';
import { MatteRunError, getSubjectMatteRunner } from '../../engine/optical/matteClient';
import type { MatteWorkerPhase, MatteWorkerProgress, MatteStageTimings } from '../../engine/optical/matteProtocol';
import {
  dropMatteResults,
  readMatteResult,
  writeMatteResult,
} from '../../engine/optical/matteResultCache';
import {
  defaultMatteModelIdFor,
  evaluateMatteModels,
  resolveSelectableMatteCandidate,
  type MatteEnvironment,
} from '../../engine/optical/matteRuntimePolicy';
import { installMatteSessionRelease } from '../../engine/optical/matteLifecycle';
import { softEdgeRatio } from '../../engine/optical/subjectMatte';
import { isMobileDevice } from '../../engine/platform/deviceProfile';
import { getDepthRunner, DepthRunError } from '../../engine/optical/depthClient';
import { getModelResidency } from '../../engine/optical/modelResidency';
import { dropDepthResults, readDepthResult, writeDepthResult } from '../../engine/optical/depthResultCache';
import { depthModelMegabytes, depthModelIdForTier, depthQualityTierOf } from '../../engine/optical/depthModels';
import { selectFocusPlane } from '../../engine/optical/hybridOptics';
import { useDepthUiStore } from '../../stores/depthUiStore';
import type { DepthWorkerProgress } from '../../engine/optical/depthProtocol';
import { MatteInspector } from './MatteInspector';
import { focusLabelSource, focusSourceHint, focusSourceLabel } from './focusLabels';

export interface LensBlurPanelProps {
  state: LensBlurState;
  onChange: (patch: Partial<LensBlurState>) => void;
  /** History grouping hooks; the host owns commit semantics. */
  onCommitStart?: () => void;
  onCommitEnd?: () => void;
  disabled?: boolean;
  className?: string;
}

const cardClass =
  'flex flex-col gap-2.5 rounded-lg border border-[color:var(--ui-border-1e2430)] bg-[var(--ui-bg-0d0f14)]/60 p-2.5';
const sliderHeaderClass = 'flex items-center justify-between gap-2 text-[11px]';
const sliderLabelClass = 'font-medium text-[color:var(--ui-text-slate300)]';
const sliderValueClass = 'font-mono tabular-nums text-[color:var(--ui-text-slate400)]';
const rangeClass = 'w-full h-1.5 accent-[var(--ui-accent)] cursor-pointer';
const btnBase =
  'inline-flex items-center justify-center rounded-md border px-2.5 py-1.5 text-[11px] font-medium transition-colors disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer';
const btnPrimary =
  'border-[color:var(--ui-accent)] bg-[color:var(--ui-accent)]/15 text-[color:var(--ui-accent)] hover:bg-[color:var(--ui-accent)]/25';
const btnSecondary =
  'border-[color:var(--ui-border-2b3548)] text-[color:var(--ui-text-slate200)] hover:border-[color:var(--ui-accent)]';
const selectClass =
  'w-full min-w-0 rounded-md border border-[color:var(--ui-border-2b3548)] bg-[var(--ui-bg-11141a)] px-2 py-1.5 text-[11px] text-[color:var(--ui-text-slate200)] focus:border-[color:var(--ui-accent)] focus:outline-none disabled:opacity-40';

const percent = (value: number): string => `${Math.round(value * 100)}%`;

interface WebGpuProbeResult {
  probed: boolean;
  hasWebGpu: boolean;
  hasShaderF16: boolean;
}

const probeWebGpuCapabilities = async (mobile: boolean): Promise<WebGpuProbeResult> => {
  // Phone-class devices never probe WebGPU so Safari/iOS WebKit never spins up an adapter.
  if (mobile) return { probed: true, hasWebGpu: false, hasShaderF16: false };
  const gpu = (
    navigator as {
      gpu?: { requestAdapter(): Promise<{ features?: { has(name: string): boolean } } | null> };
    }
  ).gpu;
  if (!gpu) return { probed: true, hasWebGpu: false, hasShaderF16: false };
  try {
    const adapter = await gpu.requestAdapter();
    if (!adapter) return { probed: true, hasWebGpu: false, hasShaderF16: false };
    const hasShaderF16 = Boolean(adapter.features?.has?.('shader-f16'));
    return { probed: true, hasWebGpu: true, hasShaderF16 };
  } catch {
    return { probed: true, hasWebGpu: false, hasShaderF16: false };
  }
};

const isDebugDiagnosticsEnabled = (): boolean => {
  try {
    if (typeof window === 'undefined') return false;
    if (new URLSearchParams(window.location.search).get('debug') === '1') return true;
    return window.localStorage.getItem('agpilot0007.debug') === '1';
  } catch {
    return false;
  }
};

const BOKEH_PRESETS: { value: 'circular' | '5' | '6' | '7' | '8' | '9'; label: string; blades: number }[] = [
  { value: 'circular', label: 'Circular', blades: 9 },
  { value: '5', label: '5 blades', blades: 5 },
  { value: '6', label: '6 blades', blades: 6 },
  { value: '7', label: '7 blades', blades: 7 },
  { value: '8', label: '8 blades', blades: 8 },
  { value: '9', label: '9 blades', blades: 9 },
];

const MATTE_STAGE_ROWS: { key: keyof MatteStageTimings; label: string }[] = [
  { key: 'cacheMs', label: 'Cache lookup' },
  { key: 'downloadMs', label: 'Download' },
  { key: 'verifyMs', label: 'Verify (SHA-256)' },
  { key: 'moduleMs', label: 'Runtime module' },
  { key: 'sessionMs', label: 'Session build' },
  { key: 'inferMs', label: 'Inference' },
  { key: 'cleanMs', label: 'Matte cleanup' },
  { key: 'refineMs', label: 'Edge refine' },
  { key: 'totalMs', label: 'Total (worker)' },
];

export const LensBlurPanel: React.FC<LensBlurPanelProps> = ({
  state,
  onChange,
  onCommitStart,
  onCommitEnd,
  disabled = false,
  className = '',
}) => {
  const lensPaintMode = useMaskUiStore((store) => store.lensPaintMode);
  const setLensPaintMode = useMaskUiStore((store) => store.setLensPaintMode);
  const storePainting = useEditorStore((store) => store.isLensBlurDepthEditing);
  const setPainting = useEditorStore((store) => store.setLensBlurDepthEditing);

  const image = useEditorStore((store) => store.image);
  const matteStatus = useMaskUiStore((store) => store.matteStatus);
  const matteProgress = useMaskUiStore((store) => store.matteProgress);
  const mattePhase = useMaskUiStore((store) => store.mattePhase);
  const matteTransfer = useMaskUiStore((store) => store.matteTransfer);
  const matteTimings = useMaskUiStore((store) => store.matteTimings);
  const matteModel = useMaskUiStore((store) => store.matteModel);
  const matteError = useMaskUiStore((store) => store.matteError);
  const matteFailure = useMaskUiStore((store) => store.matteFailure);
  const matteAlpha = useMaskUiStore((store) => store.matteAlpha);
  const matteLowAlpha = useMaskUiStore((store) => store.matteLowAlpha);
  const matteWidth = useMaskUiStore((store) => store.matteWidth);
  const matteHeight = useMaskUiStore((store) => store.matteHeight);
  const matteVersion = useMaskUiStore((store) => store.matteVersion);
  const matteZoom = useMaskUiStore((store) => store.matteZoom);
  const matteView = useMaskUiStore((store) => store.matteView);
  const selectedMatteModelId = useMaskUiStore((store) => store.selectedMatteModelId);
  const loadedMatteModelId = useMaskUiStore((store) => store.loadedMatteModelId);
  const setSelectedMatteModelId = useMaskUiStore((store) => store.setSelectedMatteModelId);
  const setLoadedMatteModelId = useMaskUiStore((store) => store.setLoadedMatteModelId);
  const beginMatte = useMaskUiStore((store) => store.beginMatte);
  const setMatteProgress = useMaskUiStore((store) => store.setMatteProgress);
  const setMattePhase = useMaskUiStore((store) => store.setMattePhase);
  const setMatteTimings = useMaskUiStore((store) => store.setMatteTimings);
  const setMatteRunning = useMaskUiStore((store) => store.setMatteRunning);
  const setMatteAlpha = useMaskUiStore((store) => store.setMatteAlpha);
  const setMatteFailure = useMaskUiStore((store) => store.setMatteFailure);
  const clearMatte = useMaskUiStore((store) => store.clearMatte);
  const setMatteZoom = useMaskUiStore((store) => store.setMatteZoom);
  const setMatteView = useMaskUiStore((store) => store.setMatteView);
  const activateMattePhoto = useMaskUiStore((store) => store.activateMattePhoto);

  const undo = useEditorStore((store) => store.undo);
  const redo = useEditorStore((store) => store.redo);
  const canUndo = useEditorStore((store) => store.canUndo);
  const canRedo = useEditorStore((store) => store.canRedo);

  const mobile = useMemo(() => isMobileDevice(), []);
  const showDebug = useMemo(() => isDebugDiagnosticsEnabled(), []);
  const [gpuProbe, setGpuProbe] = useState<WebGpuProbeResult>(() =>
    mobile
      ? { probed: true, hasWebGpu: false, hasShaderF16: false }
      : { probed: false, hasWebGpu: false, hasShaderF16: false },
  );
  const [modelLoading, setModelLoading] = useState(false);
  const [modelLoadProgress, setModelLoadProgress] = useState<number | null>(null);
  const [modelLoadPhase, setModelLoadPhase] = useState<MatteWorkerPhase | null>(null);
  const [usedCacheResult, setUsedCacheResult] = useState(false);
  const [isModelModalOpen, setIsModelModalOpen] = useState(false);
  const [isInspectorModalOpen, setIsInspectorModalOpen] = useState(false);

  const compositionBaseRef = useRef<Uint8Array | null>(null);
  const compositionStrokesRef = useRef(0);

  // Depth state
  const depthField = useDepthUiStore((store) => store.field);
  const depthStatus = useDepthUiStore((store) => store.status);
  const depthProgress = useDepthUiStore((store) => store.progress);
  const depthPhase = useDepthUiStore((store) => store.phase);
  const depthFailure = useDepthUiStore((store) => store.failure);
  const depthError = useDepthUiStore((store) => store.error);
  const depthModelInfo = useDepthUiStore((store) => store.model);
  const depthVersion = useDepthUiStore((store) => store.version);
  const depthQuality = useDepthUiStore((store) => store.quality);
  const setDepthQuality = useDepthUiStore((store) => store.setQuality);
  const activateDepthPhoto = useDepthUiStore((store) => store.activateDepthPhoto);
  const beginDepth = useDepthUiStore((store) => store.beginDepth);
  const setDepthProgress = useDepthUiStore((store) => store.setDepthProgress);
  const setDepthPhase = useDepthUiStore((store) => store.setDepthPhase);
  const setDepthRunning = useDepthUiStore((store) => store.setDepthRunning);
  const setDepthField = useDepthUiStore((store) => store.setDepthField);
  const setDepthFailure = useDepthUiStore((store) => store.setDepthFailure);
  const clearDepthState = useDepthUiStore((store) => store.clearDepth);

  // FIX-02: the matte runner registers itself with the residency coordinator,
  // so the policy also covers a session built before this panel ever mounted.

  // Lightweight capability probe (no model download, no auto-prewarm).
  useEffect(() => {
    if (gpuProbe.probed) return;
    let cancelled = false;
    void probeWebGpuCapabilities(mobile).then((result) => {
      if (!cancelled) setGpuProbe(result);
    });
    return () => {
      cancelled = true;
    };
  }, [mobile, gpuProbe.probed]);

  // On mobile, ensure depth quality never stays on fp16.
  useEffect(() => {
    if (mobile && depthQuality === 'quality') {
      setDepthQuality('default');
    }
  }, [mobile, depthQuality, setDepthQuality]);

  const env: MatteEnvironment = useMemo(
    () => ({
      mobile,
      hasWebGpu: gpuProbe.hasWebGpu,
      hasShaderF16: gpuProbe.hasShaderF16,
    }),
    [mobile, gpuProbe.hasWebGpu, gpuProbe.hasShaderF16],
  );

  const modelOptions = useMemo(() => evaluateMatteModels(env), [env]);
  const defaultModelId = useMemo(() => defaultMatteModelIdFor(env), [env]);

  // Keep selected model valid for the current environment.
  const activeCandidate = useMemo(
    () => resolveSelectableMatteCandidate(env, selectedMatteModelId ?? defaultModelId),
    [env, selectedMatteModelId, defaultModelId],
  );
  const activeOption = useMemo(
    () => modelOptions.find((option) => option.id === activeCandidate.id) ?? modelOptions[0],
    [modelOptions, activeCandidate.id],
  );
  const isSelectedModelLoaded = loadedMatteModelId === activeCandidate.id;

  // Per-photo matte & depth lifecycle.
  const photoKey = image?.workspaceKey ?? image?.sourceUrl ?? null;
  useEffect(() => {
    activateMattePhoto(photoKey);
    activateDepthPhoto(photoKey);
    setMatteTimings(null, null);
    setUsedCacheResult(false);
    compositionBaseRef.current = null;
    compositionStrokesRef.current = 0;
    if (mobile) {
      void getSubjectMatteRunner()
        .releaseSession('photo-change')
        .then(() => setLoadedMatteModelId(null));
    }
    void getDepthRunner().releaseSession('photo-change');
  }, [photoKey, activateMattePhoto, activateDepthPhoto, mobile, setMatteTimings, setLoadedMatteModelId]);

  useEffect(
    () => installMatteSessionRelease(getSubjectMatteRunner(), { mobile }),
    [mobile],
  );

  const softRatio = useMemo(
    () => (matteAlpha ? softEdgeRatio(matteAlpha) : 0),
    [matteAlpha, matteVersion],
  );

  const handleLoadModel = useCallback(() => {
    if (disabled || modelLoading || matteStatus === 'loading' || matteStatus === 'running') return;
    if (!activeOption.enabled) return;
    const runner = getSubjectMatteRunner();
    setModelLoading(true);
    setModelLoadProgress(0);
    setModelLoadPhase('module');
    getModelResidency()
      .claim('matte')
      .then(() =>
        runner.loadModel(activeCandidate.id, activeCandidate.provider, (progress) => {
          setModelLoadPhase(progress.phase);
          if (progress.total) {
            setModelLoadProgress(progress.ratio ?? Math.min(1, (progress.loaded ?? 0) / progress.total));
          } else if (progress.ratio != null) {
            setModelLoadProgress(progress.ratio);
          }
        }),
      )
      .then((result) => {
        setLoadedMatteModelId(result.modelId);
        setModelLoading(false);
        setModelLoadProgress(null);
        setModelLoadPhase(null);
      })
      .catch((error: unknown) => {
        setModelLoading(false);
        setModelLoadProgress(null);
        setModelLoadPhase(null);
        if (error instanceof MatteRunError && error.message === 'Cancelled') return;
        const code = error instanceof MatteRunError ? error.code : 'runtime';
        setMatteFailure(code, (error as Error)?.message ?? String(error));
      });
  }, [
    disabled,
    modelLoading,
    matteStatus,
    activeOption.enabled,
    activeCandidate.id,
    activeCandidate.provider,
    setLoadedMatteModelId,
    setMatteFailure,
  ]);

  const handleCancelLoad = useCallback(() => {
    getSubjectMatteRunner().cancel();
    setModelLoading(false);
    setModelLoadProgress(null);
    setModelLoadPhase(null);
    setLoadedMatteModelId(null);
  }, [setLoadedMatteModelId]);

  const handleUnloadModel = useCallback(() => {
    if (disabled || modelLoading || matteStatus === 'running') return;
    void getSubjectMatteRunner()
      .releaseSession('manual')
      .then(() => setLoadedMatteModelId(null));
  }, [disabled, modelLoading, matteStatus, setLoadedMatteModelId]);

  const runAutoSubject = useCallback(
    (force: boolean) => {
      if (!image || disabled) return;
      if (modelLoading || matteStatus === 'loading' || matteStatus === 'running') return;
      const runner = getSubjectMatteRunner();
      const key = image.workspaceKey ?? image.sourceUrl ?? null;
      const targetModelId = activeCandidate.id;
      const targetProvider = activeCandidate.provider;

      if (!force) {
        const cached =
          readMatteResult(key, targetModelId) ??
          readMatteResult(key, matteModel?.id ?? runner.expectedModelId);
        if (cached) {
          setMatteAlpha(cached.alpha, {
            width: cached.width,
            height: cached.height,
            lowAlpha: cached.lowAlpha,
          });
          setMatteTimings(null, {
            id: cached.modelId,
            provider: targetProvider,
            sessionReused: true,
          });
          setUsedCacheResult(true);
          compositionBaseRef.current = cached.lowAlpha;
          return;
        }
      }

      setUsedCacheResult(false);
      beginMatte();
      let phaseShown = false;
      const onProgress = (progress: MatteWorkerProgress) => {
        setMattePhase(progress.phase);
        if (progress.total) {
          const ratio = progress.ratio ?? Math.min(1, (progress.loaded ?? 0) / progress.total);
          setMatteProgress(ratio, { loaded: progress.loaded ?? 0, total: progress.total });
        }
        if (
          !phaseShown &&
          (progress.phase === 'create' ||
            progress.phase === 'warmup' ||
            progress.phase === 'infer' ||
            progress.phase === 'retry')
        ) {
          phaseShown = true;
          setMatteRunning();
        }
      };

      const source = mobile ? image.previewCanvas : image.originalElement;
      getModelResidency()
        .claim('matte')
        .then((claim) => {
          // FIX-02: a release that failed means the previous arena may still be
          // resident; do not build the matte session on top of it.
          if (!claim.ok) {
            throw new MatteRunError(
              'runtime',
              `The previous model could not release its memory (${claim.failed.join(', ')}); the subject model was not started.`,
            );
          }
          return runner.segment(source, onProgress, image.previewCanvas, {
            modelId: targetModelId,
            provider: targetProvider,
          });
        })
        .then((result) => {
          setLoadedMatteModelId(result.modelId);
          setMatteAlpha(result.alpha, {
            width: result.width,
            height: result.height,
            lowAlpha: result.lowAlpha,
          });
          setMatteTimings(result.timings, {
            id: result.modelId,
            provider: result.provider,
            sessionReused: result.sessionReused,
            retryCrops: result.retryCrops,
          });
          writeMatteResult(key, result.modelId, result);
          compositionBaseRef.current = result.lowAlpha;
        })
        .catch((error: unknown) => {
          const code = error instanceof MatteRunError ? error.code : 'runtime';
          setMatteFailure(code, (error as Error)?.message ?? String(error));
        });
    },
    [
      image,
      disabled,
      modelLoading,
      matteStatus,
      activeCandidate.id,
      activeCandidate.provider,
      matteModel,
      mobile,
      beginMatte,
      setMattePhase,
      setMatteProgress,
      setMatteRunning,
      setMatteAlpha,
      setMatteTimings,
      setMatteFailure,
      setLoadedMatteModelId,
    ],
  );

  // Manual refinement (Add / Remove brush strokes)
  const matteAdd = state.matteAdd ?? null;
  const matteErase = state.matteErase ?? null;
  const refineStrokes = useMemo(
    () =>
      [...(matteAdd ?? []), ...(matteErase ?? [])].reduce(
        (count, mask) => count + (mask.enabled && mask.kind === 'brush' ? mask.strokes.length : 0),
        0,
      ),
    [matteAdd, matteErase],
  );

  useEffect(() => {
    if (!matteLowAlpha || !image) return;
    const strokeCount =
      (matteAdd?.reduce((total, mask) => total + (mask.kind === 'brush' ? mask.strokes.length : 0), 0) ?? 0) +
      (matteErase?.reduce((total, mask) => total + (mask.kind === 'brush' ? mask.strokes.length : 0), 0) ?? 0);
    if (
      strokeCount === 0 &&
      compositionBaseRef.current === matteLowAlpha &&
      compositionStrokesRef.current === 0
    ) {
      return;
    }
    let cancelled = false;
    const timer = window.setTimeout(() => {
      getSubjectMatteRunner()
        .refineMatte({
          baseAlpha: matteLowAlpha,
          add: matteAdd,
          erase: matteErase,
          guide: image.previewCanvas,
        })
        .then((result) => {
          if (cancelled) return;
          compositionBaseRef.current = matteLowAlpha;
          compositionStrokesRef.current = strokeCount;
          setMatteAlpha(result.alpha, { width: result.width, height: result.height, lowAlpha: matteLowAlpha });
        })
        .catch((error: unknown) => {
          if (cancelled) return;
          setMatteFailure(error instanceof MatteRunError ? error.code : 'runtime', (error as Error).message);
        });
    }, 150);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [matteAdd, matteErase, matteLowAlpha, image, setMatteAlpha, setMatteFailure]);

  // Depth inference
  const depthBusy = depthStatus === 'loading' || depthStatus === 'running';
  const depthTierOfField = depthModelInfo ? depthQualityTierOf(depthModelInfo.id) : null;

  const runDepth = useCallback(() => {
    if (!image || disabled || depthBusy) return;
    const effectiveQuality = mobile ? 'default' : depthQuality;
    const runner = getDepthRunner({ mobile, quality: effectiveQuality });
    const key = image.workspaceKey ?? image.sourceUrl ?? null;
    const modelId = depthModelIdForTier(effectiveQuality);
    const grid = runner.gridSize;
    const cached = readDepthResult(key, modelId, grid);
    if (cached) {
      setDepthField(cached.field, {
        modelId: cached.modelId,
        grid: cached.grid,
        inferMs: cached.inferMs,
        timings: null,
      });
      return;
    }
    beginDepth();
    let phaseShown = false;
    const onProgress = (progress: DepthWorkerProgress) => {
      setDepthPhase(progress.phase);
      if (progress.total) {
        const ratio = progress.ratio ?? Math.min(1, (progress.loaded ?? 0) / progress.total);
        setDepthProgress(ratio, { loaded: progress.loaded ?? 0, total: progress.total });
      }
      if (!phaseShown && (progress.phase === 'create' || progress.phase === 'warmup' || progress.phase === 'infer')) {
        phaseShown = true;
        setDepthRunning();
      }
    };
    const source = mobile ? image.previewCanvas : image.originalElement;
    const start = async () => {
      if (runner.hasSession && depthTierOfField && depthTierOfField !== effectiveQuality) {
        await runner.releaseSession('manual');
      }
      return runner.run(source, { quality: effectiveQuality, onProgress });
    };
    void start()
      .then((result) => {
        setDepthField(result.field, {
          modelId: result.modelId,
          grid: result.inputSize,
          inferMs: result.inferMs,
          timings: result.timings,
        });
        writeDepthResult(key, result.modelId, result.inputSize, result.field, result.inferMs);
      })
      .catch((error: unknown) => {
        const code = error instanceof DepthRunError ? error.code : 'runtime';
        setDepthFailure(code, (error as Error)?.message ?? String(error));
      });
  }, [
    image,
    disabled,
    depthBusy,
    mobile,
    depthQuality,
    depthTierOfField,
    beginDepth,
    setDepthPhase,
    setDepthProgress,
    setDepthRunning,
    setDepthField,
    setDepthFailure,
  ]);

  const clearDepth = useCallback(() => {
    if (disabled) return;
    clearDepthState();
    dropDepthResults(photoKey);
    void getDepthRunner().releaseSession('clear');
    onCommitStart?.();
    onChange({ depthFocus: null, depthFocusRange: null });
    onCommitEnd?.();
  }, [disabled, clearDepthState, photoKey, onCommitStart, onChange, onCommitEnd]);

  const autoFocus = useMemo(() => {
    if (!depthField) return null;
    const alpha = matteAlpha ? { width: matteWidth, height: matteHeight, data: matteAlpha } : null;
    return selectFocusPlane(depthField, alpha);
  }, [depthField, depthVersion, matteAlpha, matteWidth, matteHeight]);

  const focusLabelState = { selection: autoFocus, manualDepth: state.depthFocus != null };
  const focusSource = focusLabelSource(focusLabelState);
  const focusLabel = focusSourceLabel(focusLabelState);
  const focusHint = focusSourceHint(focusSource);

  const depthFailureText = (() => {
    switch (depthFailure) {
      case 'network':
        return 'Depth model download failed. Check the connection and retry.';
      case 'integrity':
        return 'Depth model checksum mismatch; retry.';
      case 'unsupported':
      case 'runtime':
        return 'Depth analysis failed. Subject blur is used instead.';
      default:
        return null;
    }
  })();

  const matteFailureText = (() => {
    switch (matteFailure) {
      case 'network':
        return 'Model download failed. Check your connection and retry.';
      case 'integrity':
        return 'Model checksum mismatch; retry.';
      case 'unsupported':
        return 'This device could not run the selected model. Choose a lighter model.';
      case 'runtime':
        return 'Segmentation failed. Retry or try a lighter model.';
      default:
        return null;
    }
  })();

  const phaseLabel = (
    phase: MatteWorkerPhase | null,
    progressValue: number | null,
    transfer: { loaded: number; total: number } | null,
  ) => {
    const ratio = progressValue != null ? ` ${Math.round(progressValue * 100)}%` : '';
    const bytesText = transfer
      ? ` (${(transfer.loaded / (1024 * 1024)).toFixed(1)}/${(transfer.total / (1024 * 1024)).toFixed(1)} MB)`
      : '';
    switch (phase) {
      case 'cache':
        return 'Loading cached model…';
      case 'module':
        return 'Starting runtime…';
      case 'download':
        return `Downloading${ratio}${bytesText}`;
      case 'verify':
        return `Verifying${ratio}`;
      case 'create':
        return 'Preparing model…';
      case 'infer':
        return 'Extracting subject…';
      case 'retry':
        return 'Refining subject crop…';
      case 'clean':
        return 'Cleaning edges…';
      case 'refine':
        return 'Sharpening edges…';
      default:
        return progressValue != null ? `Loading ${Math.round(progressValue * 100)}%` : 'Working…';
    }
  };

  const matteBusy = matteStatus === 'loading' || matteStatus === 'running' || modelLoading;
  const matteRunDisabled = disabled || !image || matteBusy || !activeOption.enabled;

  const matteStatusText = (() => {
    if (modelLoading) return phaseLabel(modelLoadPhase, modelLoadProgress, null);
    if (matteStatus === 'loading') return phaseLabel(mattePhase, matteProgress, matteTransfer);
    if (matteStatus === 'running') return phaseLabel(mattePhase ?? 'infer', matteProgress, matteTransfer);
    if (matteStatus === 'ready') return `Ready · ${activeOption.shortLabel}`;
    if (matteStatus === 'error') return 'Failed';
    if (isSelectedModelLoaded) return `Loaded · ${activeOption.shortLabel}`;
    return 'Not loaded';
  })();

  const depthStatusText = (() => {
    const ratio = depthProgress != null ? ` ${Math.round(depthProgress * 100)}%` : '';
    if (depthStatus === 'loading') {
      return depthPhase === 'download' ? `Downloading${ratio}` : 'Loading depth model…';
    }
    if (depthStatus === 'running') return 'Estimating depth…';
    if (depthStatus === 'ready' && depthModelInfo) {
      return `Ready · ${depthModelInfo.grid}px`;
    }
    if (depthStatus === 'error') return 'Failed';
    return 'Not analyzed';
  })();

  const blurAmount = state.blurAmount ?? 1;
  const blurMode = state.blurMode ?? 'subject';
  const paintActive = storePainting;

  const patch = (extra: Partial<LensBlurState>) => {
    if (disabled) return;
    onChange(extra);
  };

  const committed = (extra: Partial<LensBlurState>) => {
    if (disabled) return;
    onCommitStart?.();
    patch(extra);
    onCommitEnd?.();
  };

  const commit = {
    onPointerDown: onCommitStart,
    onPointerUp: onCommitEnd,
    onPointerCancel: onCommitEnd,
    onKeyDown: onCommitStart,
    onKeyUp: onCommitEnd,
    onBlur: onCommitEnd,
  };

  const bokehValue = state.bladeCount === 9 ? 'circular' : (String(state.bladeCount) as '5' | '6' | '7' | '8' | '9');

  const toggleBrush = (mode: 'subject' | 'erase') => {
    if (disabled) return;
    if (paintActive && lensPaintMode === mode) {
      setPainting(false);
      return;
    }
    setLensPaintMode(mode);
    setPainting(true);
  };

  const clearSubject = () => {
    if (disabled) return;
    setPainting(false);
    clearMatte();
    setMatteTimings(null, null);
    setUsedCacheResult(false);
    compositionBaseRef.current = null;
    compositionStrokesRef.current = 0;
    dropMatteResults(photoKey);
    if (mobile) {
      void getSubjectMatteRunner()
        .releaseSession('clear')
        .then(() => setLoadedMatteModelId(null));
    }
    committed({ matteAdd: null, matteErase: null });
  };

  const progressFraction = modelLoading
    ? (modelLoadProgress ?? 0)
    : matteStatus === 'loading' || matteStatus === 'running'
      ? (matteProgress ?? (matteStatus === 'running' ? 1 : 0))
      : 0;

  return (
    <div className={`flex flex-col gap-3 ${className}`} data-testid="lens-blur-panel">
      {/* Enable toggle + blur mode */}
      <div className="flex items-center justify-between gap-2">
        <label className="flex items-center gap-2 text-xs font-medium text-[color:var(--ui-text-slate200)] cursor-pointer">
          <input
            type="checkbox"
            data-testid="lens-blur-enabled"
            className="h-3.5 w-3.5 accent-[var(--ui-accent)]"
            checked={state.enabled}
            disabled={disabled}
            onChange={(event) => {
              onCommitStart?.();
              patch({ enabled: event.target.checked });
              onCommitEnd?.();
              if (!event.target.checked) {
                setPainting(false);
                useEditorStore.getState().setLensBlurDepthEditing(false);
              }
            }}
          />
          Enable lens blur
        </label>
        <span className="rounded bg-[var(--ui-bg-141822)] px-1.5 py-0.5 font-mono text-[10px] text-[color:var(--ui-text-slate400)]">
          f/{state.aperture.toFixed(1)}
        </span>
      </div>

      {!matteAlpha && (
        <p className="text-[11px] leading-snug text-[color:var(--ui-text-slate400)]" data-testid="lens-blur-hint">
          Select a model below and extract the subject matte to blur the background.
        </p>
      )}

      {/* Mode segmented toggle */}
      <div className="grid grid-cols-2 gap-1 rounded-lg border border-[color:var(--ui-border-1e2430)] bg-[var(--ui-bg-11141a)] p-0.5">
        <button
          type="button"
          data-testid="lens-blur-mode-subject"
          aria-pressed={blurMode === 'subject'}
          disabled={disabled}
          onClick={() => {
            if (blurMode === 'subject') return;
            committed({ blurMode: 'subject' });
            void getDepthRunner().releaseSession('mode');
          }}
          className={`rounded-md py-1 text-[11px] font-medium transition-colors ${
            blurMode === 'subject'
              ? 'bg-[color:var(--ui-accent)]/20 text-[color:var(--ui-accent)]'
              : 'text-[color:var(--ui-text-slate400)] hover:text-[color:var(--ui-text-slate200)]'
          }`}
        >
          Subject
        </button>
        <button
          type="button"
          data-testid="lens-blur-mode-depth"
          aria-pressed={blurMode === 'depth'}
          disabled={disabled}
          onClick={() => committed({ blurMode: 'depth' })}
          className={`rounded-md py-1 text-[11px] font-medium transition-colors ${
            blurMode === 'depth'
              ? 'bg-[color:var(--ui-accent)]/20 text-[color:var(--ui-accent)]'
              : 'text-[color:var(--ui-text-slate400)] hover:text-[color:var(--ui-text-slate200)]'
          }`}
        >
          Depth
        </button>
      </div>

      {/* Subject Matte Card */}
      <div className={cardClass} data-testid="matte-section">
        <div className="flex items-center justify-between gap-2">
          <span className="text-[11px] font-semibold text-[color:var(--ui-text-slate200)]">
            Subject matte
          </span>
          <span
            className="min-w-0 truncate text-right text-[10px] tabular-nums text-[color:var(--ui-text-slate400)]"
            data-testid="matte-status"
          >
            {matteStatusText}
          </span>
        </div>

        {/* Compact 1-row AI Model Chip -> Opens AI Model Selection Modal */}
        <div className="flex items-center justify-between gap-2 rounded-lg border border-[color:var(--ui-border-1e2430)] bg-[var(--ui-bg-11141a)] px-2.5 py-2">
          <div className="min-w-0">
            <div className="text-[10px] text-[color:var(--ui-text-slate400)]">
              AI model · {mobile ? 'Mobile' : 'PC'} · {activeOption.provider.toUpperCase()}
            </div>
            <div className="truncate text-[11px] font-semibold text-[color:var(--ui-text-slate200)]" data-testid="matte-active-model">
              {activeOption.shortLabel} ({activeOption.megabytes} MB)
              {isSelectedModelLoaded ? ' · Loaded' : ''}
            </div>
          </div>
          <button
            type="button"
            data-testid="matte-open-model-modal"
            disabled={disabled}
            onClick={() => setIsModelModalOpen(true)}
            className={`${btnBase} ${btnSecondary} shrink-0 gap-1 px-2 py-1`}
          >
            <SlidersHorizontal className="h-3 w-3" aria-hidden="true" />
            Model
          </button>
        </div>

        {/* Primary Matte Actions */}
        {!matteAlpha ? (
          <div className="grid grid-cols-1 gap-1.5">
            <button
              type="button"
              data-testid="matte-auto"
              disabled={matteRunDisabled}
              onClick={() => runAutoSubject(false)}
              className={`${btnBase} ${btnPrimary} w-full`}
              title="Extract subject matte (loads selected model if needed)"
            >
              Auto subject
            </button>
          </div>
        ) : (
          <div className="space-y-1.5">
            <div className="grid grid-cols-3 gap-1.5">
              <button
                type="button"
                data-testid="matte-regenerate"
                disabled={matteRunDisabled}
                onClick={() => runAutoSubject(true)}
                className={`${btnBase} ${btnPrimary} px-1.5`}
                title="Re-run segmentation with the selected model"
              >
                Regen
              </button>
              <button
                type="button"
                data-testid="lens-paint-mode-subject"
                aria-pressed={paintActive && lensPaintMode === 'subject'}
                disabled={disabled}
                onClick={() => toggleBrush('subject')}
                className={`${btnBase} ${paintActive ? btnPrimary : btnSecondary} px-1.5`}
                title="Refine subject matte with brush (auto-hides popup)"
              >
                Brush
              </button>
              <button
                type="button"
                data-testid="matte-open-inspector"
                disabled={disabled}
                onClick={() => setIsInspectorModalOpen(true)}
                className={`${btnBase} ${btnSecondary} gap-1 px-1.5`}
                title="Open full-size Cutout / Alpha / Edges inspector"
              >
                <Maximize2 className="h-3 w-3" aria-hidden="true" />
                Inspect
              </button>
            </div>
            <div className="grid grid-cols-3 gap-1.5">
              <button
                type="button"
                data-testid="matte-undo"
                className={`${btnBase} ${btnSecondary} py-1`}
                disabled={disabled || !canUndo}
                onClick={() => undo()}
              >
                Undo
              </button>
              <button
                type="button"
                data-testid="matte-redo"
                className={`${btnBase} ${btnSecondary} py-1`}
                disabled={disabled || !canRedo}
                onClick={() => redo()}
              >
                Redo
              </button>
              <button
                type="button"
                data-testid="matte-clear"
                disabled={disabled || matteStatus === 'running'}
                onClick={clearSubject}
                className={`${btnBase} ${btnSecondary} py-1`}
              >
                Clear
              </button>
            </div>
          </div>
        )}

        {matteBusy && (
          <div
            className="h-1.5 w-full overflow-hidden rounded-full bg-[var(--ui-bg-11141a)]"
            data-testid="matte-progress"
          >
            <div
              className={`h-full bg-[var(--ui-accent)] transition-[width] duration-150 ${
                matteStatus === 'running' && matteProgress == null ? 'animate-pulse' : ''
              }`}
              style={{ width: `${Math.round(progressFraction * 100)}%` }}
            />
          </div>
        )}

        {usedCacheResult && matteAlpha && (
          <p className="text-[10px] text-[color:var(--ui-text-slate400)]" data-testid="matte-cache-note">
            Cached matte applied — click Regen to re-run.
          </p>
        )}

        {matteFailureText && (
          <div
            className="rounded border border-red-500/30 bg-red-500/10 px-2 py-1.5 text-[11px] text-red-400"
            data-testid="matte-error"
            title={matteError ?? undefined}
          >
            {matteFailureText}
          </div>
        )}

        {/* AI Model Selection & Explicit Load Modal */}
        {isModelModalOpen &&
          typeof document !== 'undefined' &&
          createPortal(
            <div
              data-testid="matte-model-modal"
              role="dialog"
              aria-modal="true"
              aria-label="AI Subject Matte Model"
              className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-sm"
              onClick={(e) => {
                if (e.target === e.currentTarget) setIsModelModalOpen(false);
              }}
            >
              <div className="w-full max-w-md overflow-hidden rounded-2xl border border-[color:var(--ui-border-2b3548)] bg-[var(--ui-bg-121722)] text-xs text-[color:var(--ui-text-slate200)] shadow-2xl">
                <div className="flex items-center justify-between border-b border-[color:var(--ui-border-1e2430)] px-4 py-3">
                  <div>
                    <h2 className="text-sm font-semibold text-[color:var(--ui-text-slate100)]">
                      AI Subject Matte Model
                    </h2>
                    <p className="text-[11px] text-[color:var(--ui-text-slate400)]">
                      {mobile
                        ? 'Mobile environment: only memory-safe WASM models are enabled.'
                        : gpuProbe.hasWebGpu && gpuProbe.hasShaderF16
                          ? 'PC (WebGPU f16): all 3 models are available.'
                          : 'PC (CPU/WASM): lightweight models are enabled.'}
                    </p>
                  </div>
                  <button
                    type="button"
                    aria-label="Close model modal"
                    onClick={() => setIsModelModalOpen(false)}
                    className="rounded p-1 text-[color:var(--ui-text-slate400)] hover:text-[color:var(--ui-text-slate100)]"
                  >
                    <X className="h-4 w-4" />
                  </button>
                </div>

                <div className="space-y-2 p-4">
                  <select
                    data-testid="matte-model-select"
                    aria-label="AI model select"
                    className={selectClass}
                    value={activeCandidate.id}
                    disabled={disabled || matteBusy}
                    onChange={(event) => setSelectedMatteModelId(event.target.value)}
                  >
                    {modelOptions.map((option) => (
                      <option key={option.id} value={option.id} disabled={!option.enabled}>
                        {option.enabled
                          ? `${option.label}${option.recommended ? ' ★' : ''}`
                          : `${option.shortLabel} — ${option.disabledReason}`}
                      </option>
                    ))}
                  </select>

                  <div className="space-y-1.5 pt-1">
                    {modelOptions.map((option) => {
                      const selected = option.id === activeCandidate.id;
                      const loaded = option.id === loadedMatteModelId;
                      return (
                        <button
                          key={option.id}
                          type="button"
                          disabled={!option.enabled || matteBusy}
                          onClick={() => setSelectedMatteModelId(option.id)}
                          className={`w-full rounded-xl border p-2.5 text-left transition-colors ${
                            !option.enabled
                              ? 'border-[color:var(--ui-border-1e2430)] bg-[var(--ui-bg-0d0f14)]/50 opacity-50 cursor-not-allowed'
                              : selected
                                ? 'border-indigo-500 bg-indigo-500/10 ring-1 ring-indigo-500/30'
                                : 'border-[color:var(--ui-border-2b3548)] bg-[var(--ui-bg-11141a)] hover:border-indigo-400'
                          }`}
                        >
                          <div className="flex items-center justify-between gap-2">
                            <span className="font-semibold text-[color:var(--ui-text-slate100)]">
                              {option.shortLabel} · {option.megabytes} MB
                            </span>
                            <div className="flex items-center gap-1">
                              {loaded && (
                                <span className="rounded bg-emerald-500/20 px-1.5 py-0.5 text-[10px] font-semibold text-emerald-400">
                                  Loaded
                                </span>
                              )}
                              {option.recommended && option.enabled && (
                                <span className="rounded bg-[color:var(--ui-accent)]/20 px-1.5 py-0.5 text-[10px] font-semibold text-[color:var(--ui-accent)]">
                                  Recommended
                                </span>
                              )}
                            </div>
                          </div>
                          <div className="mt-0.5 text-[10px] text-[color:var(--ui-text-slate400)]">
                            {option.enabled
                              ? `${option.inputSize}×${option.inputSize} grid · ${option.provider.toUpperCase()}`
                              : option.disabledReason}
                          </div>
                        </button>
                      );
                    })}
                  </div>

                  {matteBusy && (
                    <div className="space-y-1 pt-1">
                      <div className="flex justify-between text-[10px] text-[color:var(--ui-text-slate400)]">
                        <span>{matteStatusText}</span>
                        <span>{Math.round(progressFraction * 100)}%</span>
                      </div>
                      <div className="h-1.5 w-full overflow-hidden rounded-full bg-[var(--ui-bg-11141a)]">
                        <div
                          className="h-full bg-[var(--ui-accent)] transition-[width] duration-150"
                          style={{ width: `${Math.round(progressFraction * 100)}%` }}
                        />
                      </div>
                    </div>
                  )}
                </div>

                <div className="flex items-center justify-between gap-2 border-t border-[color:var(--ui-border-1e2430)] px-4 py-3">
                  {modelLoading ? (
                    <button
                      type="button"
                      data-testid="matte-cancel"
                      onClick={handleCancelLoad}
                      className={`${btnBase} ${btnSecondary}`}
                    >
                      Cancel load
                    </button>
                  ) : isSelectedModelLoaded ? (
                    <button
                      type="button"
                      data-testid="matte-unload-model"
                      disabled={disabled || matteBusy}
                      onClick={handleUnloadModel}
                      className={`${btnBase} ${btnSecondary}`}
                    >
                      Unload model
                    </button>
                  ) : (
                    <button
                      type="button"
                      data-testid="matte-load-model"
                      disabled={disabled || matteBusy || !activeOption.enabled}
                      onClick={handleLoadModel}
                      className={`${btnBase} ${btnPrimary}`}
                    >
                      Load ({activeOption.megabytes} MB)
                    </button>
                  )}

                  <button
                    type="button"
                    onClick={() => setIsModelModalOpen(false)}
                    className={`${btnBase} ${btnSecondary}`}
                  >
                    Done
                  </button>
                </div>
              </div>
            </div>,
            document.body,
          )}

        {/* Full-Size Cutout / Alpha / Edges Inspector Lightbox Modal */}
        {isInspectorModalOpen &&
          matteAlpha &&
          typeof document !== 'undefined' &&
          createPortal(
            <div
              data-testid="matte-inspector-modal"
              role="dialog"
              aria-modal="true"
              aria-label="Inspect Subject Matte"
              className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4 backdrop-blur-sm"
              onClick={(e) => {
                if (e.target === e.currentTarget) setIsInspectorModalOpen(false);
              }}
            >
              <div className="flex max-h-[90dvh] w-full max-w-4xl flex-col overflow-hidden rounded-2xl border border-[color:var(--ui-border-2b3548)] bg-[var(--ui-bg-121722)] text-xs text-[color:var(--ui-text-slate200)] shadow-2xl">
                <div className="flex items-center justify-between border-b border-[color:var(--ui-border-1e2430)] px-4 py-3">
                  <h2 className="text-sm font-semibold text-[color:var(--ui-text-slate100)]">
                    Subject Matte Inspector
                  </h2>
                  <button
                    type="button"
                    aria-label="Close inspector"
                    onClick={() => setIsInspectorModalOpen(false)}
                    className="rounded p-1 text-[color:var(--ui-text-slate400)] hover:text-[color:var(--ui-text-slate100)]"
                  >
                    <X className="h-4 w-4" />
                  </button>
                </div>
                <div className="flex-1 overflow-auto p-4">
                  <MatteInspector
                    alpha={matteAlpha}
                    width={matteWidth}
                    height={matteHeight}
                    image={image?.previewCanvas ?? null}
                    view={matteView}
                    zoom={matteZoom}
                    strokes={refineStrokes}
                    onViewChange={setMatteView}
                    onZoomChange={setMatteZoom}
                    viewportClassName="max-h-[65dvh]"
                  />
                </div>
                <div className="flex items-center justify-between gap-2 border-t border-[color:var(--ui-border-1e2430)] px-4 py-2.5">
                  <span className="text-[11px] text-[color:var(--ui-text-slate400)]">
                    Check hair & edge transitions at 400%, then refine with the brush if needed.
                  </span>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => {
                        setIsInspectorModalOpen(false);
                        toggleBrush('subject');
                      }}
                      className={`${btnBase} ${btnPrimary}`}
                    >
                      Refine with brush
                    </button>
                    <button
                      type="button"
                      onClick={() => setIsInspectorModalOpen(false)}
                      className={`${btnBase} ${btnSecondary}`}
                    >
                      Close
                    </button>
                  </div>
                </div>
              </div>
            </div>,
            document.body,
          )}

        {/* Developer diagnostics hidden unless ?debug=1 or localStorage flag is set */}
        {showDebug && matteTimings && (
          <details
            className="rounded border border-[color:var(--ui-border-1e2430)] px-2 py-1"
            data-testid="matte-diagnostics"
          >
            <summary className="cursor-pointer text-[10px] text-[color:var(--ui-text-slate400)]">
              Debug timings · {matteModel?.id ?? activeCandidate.id} ({(softRatio * 100).toFixed(1)}% soft)
            </summary>
            <table className="mt-1 w-full text-[10px] tabular-nums text-[color:var(--ui-text-slate400)]">
              <tbody>
                {MATTE_STAGE_ROWS.map((row) => (
                  <tr key={row.key}>
                    <td>{row.label}</td>
                    <td className="text-right text-[color:var(--ui-text-slate200)]">
                      {Math.round(matteTimings[row.key])} ms
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </details>
        )}
      </div>

      {/* Depth Mode Card */}
      {blurMode === 'depth' && (
        <div className={cardClass} data-testid="depth-section">
          <div className="flex items-center justify-between gap-2">
            <span className="text-[11px] font-semibold text-[color:var(--ui-text-slate200)]">
              Depth map
            </span>
            <span
              className="min-w-0 truncate text-right text-[10px] tabular-nums text-[color:var(--ui-text-slate400)]"
              data-testid="depth-status"
            >
              {depthStatusText}
            </span>
          </div>

          <div className="space-y-1">
            <label htmlFor="depth-quality" className="text-[10px] text-[color:var(--ui-text-slate400)]">
              Depth model
            </label>
            <select
              id="depth-quality"
              data-testid="depth-quality"
              className={selectClass}
              value={mobile ? 'default' : depthQuality}
              disabled={disabled || depthBusy}
              onChange={(event) => setDepthQuality(event.target.value === 'quality' ? 'quality' : 'default')}
            >
              <option value="default">Standard · DA V2 Small q4f16 (~{depthModelMegabytes()} MB)</option>
              <option value="quality" disabled={mobile}>
                {mobile
                  ? 'Quality · DA V2 fp16 — Disabled on mobile'
                  : 'Quality · DA V2 Small fp16 (~50 MB)'}
              </option>
            </select>
          </div>

          <div className="grid grid-cols-2 gap-1.5">
            <button
              type="button"
              data-testid={depthField ? 'depth-regenerate' : 'depth-analyze'}
              disabled={disabled || !image || depthBusy}
              onClick={runDepth}
              className={`${btnBase} ${btnPrimary} ${depthField ? '' : 'col-span-2'}`}
            >
              {depthField ? 'Re-analyze' : 'Analyze depth'}
            </button>
            {depthField && (
              <button
                type="button"
                data-testid="depth-clear"
                disabled={disabled || depthBusy}
                onClick={clearDepth}
                className={`${btnBase} ${btnSecondary}`}
              >
                Clear depth
              </button>
            )}
          </div>

          {!depthField && !depthBusy && (
            <p className="text-[10px] leading-snug text-[color:var(--ui-text-slate400)]" data-testid="depth-hint">
              {`Downloads Depth Anything V2 Small (~${depthModelMegabytes()} MiB) once and caches it locally.`}
            </p>
          )}

          {depthBusy && (
            <div className="h-1.5 w-full overflow-hidden rounded-full bg-[var(--ui-bg-11141a)]" data-testid="depth-progress">
              <div
                className="h-full bg-[var(--ui-accent)] transition-[width] duration-150"
                style={{ width: `${Math.round((depthProgress ?? 0) * 100)}%` }}
              />
            </div>
          )}

          {depthFailureText && (
            <div
              className="rounded border border-red-500/30 bg-red-500/10 px-2 py-1.5 text-[11px] text-red-400"
              data-testid="depth-error"
              title={depthError ?? undefined}
            >
              {depthFailureText}
            </div>
          )}

          {depthField && (
            <div className="space-y-2.5 border-t border-[color:var(--ui-border-1e2430)] pt-2">
              <div className="space-y-1">
                <div className={sliderHeaderClass}>
                  <span className={sliderLabelClass}>Relative focus point</span>
                  <span className={sliderValueClass} data-testid="depth-focus-value">
                    {state.depthFocus == null ? 'Auto' : percent(state.depthFocus)}
                  </span>
                </div>
                <input
                  type="range"
                  data-testid="depth-focus"
                  className={rangeClass}
                  min={0}
                  max={1}
                  step={0.01}
                  value={state.depthFocus ?? autoFocus?.depth ?? 0.5}
                  disabled={disabled || !depthField}
                  {...commit}
                  onChange={(event) => patch({ depthFocus: Number(event.target.value) })}
                />
              </div>

              <div className="space-y-1">
                <div className={sliderHeaderClass}>
                  <span className={sliderLabelClass}>Focus range</span>
                  <span className={sliderValueClass} data-testid="depth-focus-range-value">
                    {state.depthFocusRange == null ? 'Auto' : percent(state.depthFocusRange)}
                  </span>
                </div>
                <input
                  type="range"
                  data-testid="depth-focus-range"
                  className={rangeClass}
                  min={0.04}
                  max={1}
                  step={0.01}
                  value={state.depthFocusRange ?? autoFocus?.range ?? 0.12}
                  disabled={disabled || !depthField}
                  {...commit}
                  onChange={(event) => patch({ depthFocusRange: Number(event.target.value) })}
                />
              </div>

              <div className="flex items-center justify-between gap-2">
                <span
                  className="min-w-0 flex-1 text-[10px] leading-snug text-[color:var(--ui-text-slate400)]"
                  data-testid="depth-focus-source"
                  data-focus-source={focusSource}
                >
                  {focusLabel}
                </span>
                <button
                  type="button"
                  data-testid="depth-focus-auto"
                  disabled={disabled || (state.depthFocus == null && state.depthFocusRange == null)}
                  onClick={() => committed({ depthFocus: null, depthFocusRange: null })}
                  className={`${btnBase} ${btnSecondary} shrink-0 py-1`}
                >
                  Auto
                </button>
              </div>
              {focusHint && (
                <p
                  className="text-[10px] leading-snug text-[color:var(--ui-text-slate400)]"
                  data-testid="depth-focus-fallback-hint"
                >
                  {focusHint}
                </p>
              )}
            </div>
          )}
        </div>
      )}

      {/* Bokeh Sliders (Unified 2-line slider layout) */}
      <div className="space-y-2.5">
        <div className="space-y-1">
          <div className={sliderHeaderClass}>
            <span className={sliderLabelClass}>Blur amount</span>
            <span className={sliderValueClass} data-testid="lens-blur-amount-value">
              {blurAmount.toFixed(2)}
            </span>
          </div>
          <input
            type="range"
            data-testid="lens-blur-amount"
            className={rangeClass}
            min={0}
            max={2}
            step={0.05}
            value={blurAmount}
            disabled={disabled}
            {...commit}
            onChange={(event) => patch({ blurAmount: Number(event.target.value) })}
          />
        </div>

        <div className="space-y-1">
          <div className={sliderHeaderClass}>
            <span className={sliderLabelClass}>Aperture</span>
            <span className={sliderValueClass} data-testid="lens-aperture-value">
              f/{state.aperture.toFixed(1)}
            </span>
          </div>
          <input
            type="range"
            data-testid="lens-aperture"
            className={rangeClass}
            min={1}
            max={22}
            step={0.1}
            value={state.aperture}
            disabled={disabled}
            {...commit}
            onChange={(event) => patch({ aperture: Number(event.target.value) })}
          />
        </div>

        <div className="space-y-1">
          <label htmlFor="lens-bokeh-shape" className={sliderLabelClass + ' block text-[11px]'}>
            Bokeh shape
          </label>
          <select
            id="lens-bokeh-shape"
            data-testid="lens-bokeh-shape"
            className={selectClass}
            value={bokehValue}
            disabled={disabled}
            onChange={(event) => {
              const preset = BOKEH_PRESETS.find((candidate) => candidate.value === event.target.value);
              if (preset) committed({ bladeCount: preset.blades, rotationDeg: 0 });
            }}
          >
            {BOKEH_PRESETS.map((preset) => (
              <option key={preset.value} value={preset.value}>
                {preset.label}
              </option>
            ))}
          </select>
        </div>
      </div>
    </div>
  );
};
