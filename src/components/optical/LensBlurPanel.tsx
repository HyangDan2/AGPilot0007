import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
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
import { planMatteRuntime, matteRuntimeModeOverride } from '../../engine/optical/matteRuntimePolicy';
import { installMatteSessionRelease } from '../../engine/optical/matteLifecycle';
import { softEdgeRatio } from '../../engine/optical/subjectMatte';
import { isMobileDevice, shouldPrewarmMatte } from '../../engine/platform/deviceProfile';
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

const rowClass = 'flex items-center gap-2';
const labelClass = 'w-24 shrink-0 text-[11px] text-[color:var(--ui-text-8a94a6)]';
const valueClass = 'w-12 shrink-0 text-right text-[11px] tabular-nums text-[color:var(--ui-text-c8cfda)]';
const rangeClass = 'h-1 min-w-0 flex-1 accent-[var(--ui-accent)]';
const chipClass = 'rounded border px-2 py-0.5 text-[11px] transition-colors disabled:opacity-40';
const activeChip = 'border-[color:var(--ui-accent)] text-[color:var(--ui-accent)]';
const idleChip =
  'border-[color:var(--ui-border-1e2430)] text-[color:var(--ui-text-c8cfda)] hover:border-[color:var(--ui-accent)]';

const percent = (value: number): string => `${Math.round(value * 100)}%`;

/**
 * WO-HF-01.3 — clean lens blur panel. Only the subject matte controls and the
 * three photographic controls the product exposes are rendered; the internal
 * engine parameters (focus plane/range, blades, rotation, highlight boost,
 * quality, edge feather, halo suppression) stay in the state contract with
 * their defaults so recipes keep loading, but are no longer reachable.
 *
 * WO-HF-01 (kept): when the panel first becomes visible the weights download
 * and the WebGPU session warm up in idle time, so the first "Auto subject"
 * click is warm. User-initiated only — never at boot.
 *
 * P0 HOTFIX (iOS crash): that idle warm-up is desktop-only now. On a
 * phone-class device the panel only probes the adapter, and nothing of the model
 * (94–183 MiB graph, ONNX runtime, GPU session) is fetched or built until the
 * user presses "Auto subject" — the panel becoming visible while the mobile
 * adjustments sheet opens used to be enough to kill the tab.
 */
const MATTE_NOTICE_KEY = 'agpilot0007.matte.notice.v1';
const MATTE_NOTICE_TEXT = 'First use downloads a browser-compatible model (~94–183 MiB), or a lightweight CPU fallback (~4.4 MiB), and caches it on this device.';
/** P0.1: a phone-class device only ever fetches the lightweight model. */
const MATTE_MOBILE_NOTICE_TEXT =
  'First use downloads a lightweight model (~4.4 MiB) and caches it on this device. No WebGPU required.';

type WebGpuState = 'unknown' | 'ready' | 'unavailable';

const probeWebGpu = (): Promise<boolean> => {
  const gpu = (navigator as { gpu?: { requestAdapter(): Promise<unknown> } }).gpu;
  if (!gpu) return Promise.resolve(false);
  try {
    return gpu.requestAdapter().then(
      (adapter) => Boolean(adapter),
      () => false,
    );
  } catch {
    return Promise.resolve(false);
  }
};

const readNoticeDismissed = (): boolean => {
  try {
    return window.localStorage.getItem(MATTE_NOTICE_KEY) === '1';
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

/** P0.1 diagnostics rows: every pipeline stage the worker times (ms). */
const MATTE_STAGE_ROWS: { key: keyof MatteStageTimings; label: string }[] = [
  { key: 'cacheMs', label: 'Cache lookup' },
  { key: 'downloadMs', label: 'Download' },
  { key: 'verifyMs', label: 'Verify (SHA-256)' },
  { key: 'moduleMs', label: 'Runtime module' },
  { key: 'sessionMs', label: 'Session build' },
  { key: 'warmupMs', label: 'Warm-up' },
  { key: 'inferMs', label: 'Inference' },
  { key: 'cleanMs', label: 'Matte cleanup' },
  { key: 'refineMs', label: 'Edge refine' },
  { key: 'releaseMs', label: 'Release' },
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
  const lensBrushRadius = useMaskUiStore((store) => store.lensBrushRadius);
  const setLensPaintMode = useMaskUiStore((store) => store.setLensPaintMode);
  const setLensBrushRadius = useMaskUiStore((store) => store.setLensBrushRadius);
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
  // Matte-scoped history controls: one brush stroke is one undo entry, so the
  // panel exposes the editor history right next to the correction tools.
  const undo = useEditorStore((store) => store.undo);
  const redo = useEditorStore((store) => store.redo);
  const canUndo = useEditorStore((store) => store.canUndo);
  const canRedo = useEditorStore((store) => store.canRedo);
  const [prewarmState, setPrewarmState] = useState<'idle' | 'warming' | 'ready'>('idle');
  const [prewarmProgress, setPrewarmProgress] = useState<number | null>(null);
  const [gpuState, setGpuState] = useState<WebGpuState>('unknown');
  const [visible, setVisible] = useState(false);
  const [noticeDismissed, setNoticeDismissed] = useState(readNoticeDismissed);
  // Phone-class device: no idle prewarm, model loads on the Auto subject click.
  const mobile = useMemo(() => isMobileDevice(), []);
  const prewarmStarted = useRef(false);
  const panelRef = useRef<HTMLDivElement>(null);
  // Composition state the displayed alpha was last refined from: the model base
  // and how many strokes were in the stack. Together they dedupe the effect
  // when nothing changed — including the case where the last stroke was removed,
  // which must re-refine so the brush result stops being displayed.
  const compositionBaseRef = useRef<Uint8Array | null>(null);
  const compositionStrokesRef = useRef(0);

  // WO-HF-02 · WO-03/04 — depth map state and the residency registration that
  // lets the depth runner release this runner's session (and vice versa).
  const depthField = useDepthUiStore((store) => store.field);
  const depthStatus = useDepthUiStore((store) => store.status);
  const depthProgress = useDepthUiStore((store) => store.progress);
  const depthPhase = useDepthUiStore((store) => store.phase);
  const depthFailure = useDepthUiStore((store) => store.failure);
  const depthError = useDepthUiStore((store) => store.error);
  const depthTimings = useDepthUiStore((store) => store.timings);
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

  useEffect(() => {
    const node = panelRef.current;
    if (!node || typeof IntersectionObserver === 'undefined') {
      setVisible(true);
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) setVisible(true);
      },
      { threshold: 0.05 },
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, []);

  // Adapter probe only after the panel is visible: no GPU work at boot.
  useEffect(() => {
    if (!visible || gpuState !== 'unknown') return;
    let cancelled = false;
    void probeWebGpu().then((ok) => {
      if (!cancelled) setGpuState(ok ? 'ready' : 'unavailable');
    });
    return () => {
      cancelled = true;
    };
  }, [visible, gpuState]);

  // User-initiated idle prewarm: fetch + session create + warmup off the click path.
  // Desktop only — see the P0 iOS crash note at the top of this file.
  useEffect(() => {
    if (!shouldPrewarmMatte({ mobile })) return;
    if (!visible || !image || gpuState !== 'ready' || prewarmStarted.current) return;
    prewarmStarted.current = true;
    setPrewarmState('warming');
    setPrewarmProgress(0);
    let started = false;
    const start = () => {
      if (started) return;
      started = true;
      getSubjectMatteRunner()
        .prewarm((progress) => {
          if (progress.phase === 'download' && progress.total) {
            setPrewarmProgress(Math.min(1, (progress.loaded ?? 0) / progress.total));
          } else if (progress.phase !== 'module') {
            setPrewarmProgress(1);
          }
        })
        .then(() => {
          setPrewarmState('ready');
          setPrewarmProgress(null);
        })
        .catch((error: unknown) => {
          prewarmStarted.current = false;
          setPrewarmState('idle');
          setPrewarmProgress(null);
          if (error instanceof MatteRunError && error.message !== 'Cancelled') {
            setMatteFailure(error.code, error.message);
          }
        });
    };
    const idleWindow = window as Window & {
      requestIdleCallback?: (callback: () => void, options?: { timeout: number }) => number;
      cancelIdleCallback?: (handle: number) => void;
    };
    let idleHandle: number | null = null;
    let timeoutHandle: number | null = null;
    if (idleWindow.requestIdleCallback) {
      idleHandle = idleWindow.requestIdleCallback(start, { timeout: 1500 });
    } else {
      timeoutHandle = window.setTimeout(start, 200);
    }
    return () => {
      if (idleHandle != null) idleWindow.cancelIdleCallback?.(idleHandle);
      if (timeoutHandle != null) window.clearTimeout(timeoutHandle);
      // An idle callback cancelled before it ran must not leave Auto subject locked.
      // In particular React StrictMode replays effects during development.
      if (!started) {
        prewarmStarted.current = false;
        setPrewarmState('idle');
        setPrewarmProgress(null);
      }
    };
  }, [visible, image, gpuState, setMatteFailure, mobile]);

  // WO-HF-01.3: the matte belongs to one photo. Switching photos stashes the
  // live matte and restores the target photo's own matte (or none), so a mask
  // never leaks across photos.
  const photoKey = image?.workspaceKey ?? image?.sourceUrl ?? null;
  useEffect(() => {
    activateMattePhoto(photoKey);
    // WO-HF-02 · WO-03: the depth map belongs to one photo as well.
    activateDepthPhoto(photoKey);
    setMatteTimings(null, null);
    compositionBaseRef.current = null;
    compositionStrokesRef.current = 0;
    // P0.1: a photo switch is a natural release point — the next press rebuilds
    // one session instead of holding the previous photo's arenas next to it.
    if (mobile) void getSubjectMatteRunner().releaseSession('photo-change');
    // The depth session is heavier than its cache is useful: drop it on a photo
    // switch for every device class.
    void getDepthRunner().releaseSession('photo-change');
  }, [photoKey, activateMattePhoto, activateDepthPhoto, mobile, setMatteTimings]);

  // WO-HF-02 · WO-01: a backgrounded/navigated-away phone tab releases the
  // session instead of carrying it into the next visit (see matteLifecycle.ts).
  useEffect(
    () => installMatteSessionRelease(getSubjectMatteRunner(), { mobile }),
    [mobile],
  );

  const softRatio = useMemo(
    () => (matteAlpha ? softEdgeRatio(matteAlpha) : 0),
    [matteAlpha, matteVersion],
  );

  const cancelPrewarm = useCallback(() => {
    getSubjectMatteRunner().cancel();
    prewarmStarted.current = false;
    setPrewarmState('idle');
    setPrewarmProgress(null);
  }, []);

  const dismissNotice = useCallback(() => {
    setNoticeDismissed(true);
    try {
      window.localStorage.setItem(MATTE_NOTICE_KEY, '1');
    } catch {
      // Private mode: the notice simply reappears next session.
    }
  }, []);

  // Model this device will (or did) run, for the cache key and the diagnostics.
  // Desktop is the shipped 512 policy; mobile defaults to U2-Netp on WASM.
  const runtimePlan = useMemo(
    () =>
      planMatteRuntime({
        mobile,
        mode: mobile ? matteRuntimeModeOverride() : 'auto',
        hasShaderF16: true,
      }),
    [mobile],
  );

  /**
   * P0.1 item 8: pressing `Auto subject` on a photo that already has a valid
   * result applies it without inference; only `Regenerate` (`force`) runs the
   * model again. That is what keeps a phone from paying a second session build.
   */
  const runAutoSubject = useCallback(
    (force: boolean) => {
      if (!image || disabled) return;
      // Mobile runs U2-Netp on the WASM provider: no WebGPU adapter is needed.
      if (!mobile && gpuState !== 'ready') return;
      if (matteStatus === 'loading' || matteStatus === 'running') return;
      const runner = getSubjectMatteRunner();
      const key = image.workspaceKey ?? image.sourceUrl ?? null;
      if (!force) {
        const cached = readMatteResult(key, matteModel?.id ?? runner.expectedModelId);
        if (cached) {
          setMatteAlpha(cached.alpha, {
            width: cached.width,
            height: cached.height,
            lowAlpha: cached.lowAlpha,
          });
          setMatteTimings(null, {
            id: cached.modelId,
            provider: mobile ? 'wasm' : 'webgpu',
            sessionReused: true,
          });
          compositionBaseRef.current = cached.lowAlpha;
          setPrewarmState('ready');
          return;
        }
      }
      beginMatte();
      let phaseShown = false;
      const onProgress = (progress: MatteWorkerProgress) => {
        setMattePhase(progress.phase);
        if (progress.total) {
          const ratio = progress.ratio ?? Math.min(1, (progress.loaded ?? 0) / progress.total);
          setMatteProgress(ratio, { loaded: progress.loaded ?? 0, total: progress.total });
        }
        // Anything past the download is inference: switch the bar to "running".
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
      // Mobile sends the preview canvas (≤1024 px) instead of the full-resolution
      // decode: the model squashes to its grid anyway, and createImageBitmap on
      // a 48 MP element is another allocation iOS cannot afford next to the model.
      const source = mobile ? image.previewCanvas : image.originalElement;
      // WO-HF-02 · WO-04: a depth session must not stay resident while the
      // matte graph is built (sequential execution, previous model released).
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
          return runner.segment(source, onProgress, image.previewCanvas);
        })
        .then((result) => {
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
          setPrewarmState('ready');
        })
        .catch((error: unknown) => {
          // Never leave a half-built state behind: the previous alpha (or none)
          // stays applied, so the viewport keeps showing the original preview and
          // the panel keeps an actionable message (P0 item 8).
          const code = error instanceof MatteRunError ? error.code : 'runtime';
          setMatteFailure(code, (error as Error)?.message ?? String(error));
          setPrewarmState('idle');
          setPrewarmProgress(null);
        });
    },
    [
      image,
      disabled,
      gpuState,
      mobile,
      matteStatus,
      matteModel,
      beginMatte,
      setMattePhase,
      setMatteProgress,
      setMatteRunning,
      setMatteAlpha,
      setMatteTimings,
      setMatteFailure,
    ],
  );

  // Manual refinement (recipe v10 additive fields): Add/Remove strokes land in
  // matteAdd/matteErase with one undo entry per stroke. Composed alpha is
  // clamp(auto + added − erased) on the model grid, then re-refined edge-aware
  // so the preview reflects the correction immediately (150 ms debounce).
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
    // Debounce: a stroke commits per pointer frame; refine once it settles.
    const timer = window.setTimeout(() => {
      // Composition (stroke rasterization) and the edge-aware upsample both run
      // in the worker: a brush action no longer blocks the UI thread — the 512
      // grid cost 1.7 s per 200-point stroke on the main thread.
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

  // WO-HF-02 · WO-03 — depth map: inference is per photo and explicit; the
  // planner never re-runs the model for an aperture/bokeh change (WO-04).
  const depthBusy = depthStatus === 'loading' || depthStatus === 'running';
  const depthTierOfField = depthModelInfo ? depthQualityTierOf(depthModelInfo.id) : null;

  const runDepth = useCallback(() => {
    if (!image || disabled || depthBusy) return;
    const runner = getDepthRunner({ mobile, quality: depthQuality });
    const key = image.workspaceKey ?? image.sourceUrl ?? null;
    const modelId = depthModelIdForTier(depthQuality);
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
      // A tier switch needs a fresh session: the worker keeps the one it built.
      if (runner.hasSession && depthTierOfField && depthTierOfField !== depthQuality) {
        await runner.releaseSession('manual');
      }
      return runner.run(source, { quality: depthQuality, onProgress });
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

  // Focus plane the engine would use for the live photo.
  //
  // This is the auto-focus link the work order asks for: the plane is a function
  // of the depth field *and* the current subject matte, so a matte that arrives
  // after `Analyze depth` (the `Auto subject` flow) recomputes it here with no
  // user action — the sliders, the source label and the render all move to the
  // subject's own depth. `matteAlpha` is the store's composed matte, so a brush
  // correction re-derives the plane the same way. While `depthFocus` is null the
  // engine derives the same plane on its own for the render (see
  // `planLensStage`), which is what keeps the label and the picture in step.
  const autoFocus = useMemo(() => {
    if (!depthField) return null;
    const alpha = matteAlpha ? { width: matteWidth, height: matteHeight, data: matteAlpha } : null;
    return selectFocusPlane(depthField, alpha);
  }, [depthField, depthVersion, matteAlpha, matteWidth, matteHeight]);

  // Which plane the panel is reporting: the subject's, the scene's (no matte),
  // or the user's own focus point.
  const focusLabelState = { selection: autoFocus, manualDepth: state.depthFocus != null };
  const focusSource = focusLabelSource(focusLabelState);
  const focusLabel = focusSourceLabel(focusLabelState);
  const focusHint = focusSourceHint(focusSource);

  const depthFailureText = (() => {
    switch (depthFailure) {
      case 'network':
        return 'Depth model download failed. Check the connection and retry.';
      case 'integrity':
        return 'Depth model checksum mismatch; the download was rejected. Retry.';
      case 'unsupported':
        return 'Depth inference failed. The subject blur is used instead.';
      case 'runtime':
        return 'Depth analysis failed. The subject blur is used instead.';
      default:
        return null;
    }
  })();

  const matteFailureText = (() => {
    if (gpuState === 'unavailable' && !mobile) return 'WebGPU adapter unavailable. Use Chrome/Edge with hardware acceleration and HTTPS or localhost.';
    switch (matteFailure) {
      case 'network':
        return 'Model download failed. Check the connection and retry.';
      case 'integrity':
        return 'Model checksum mismatch; the download was rejected. Retry.';
      case 'unsupported':
        return 'Inference failed. See the GPU/CPU runtime error below.';
      case 'runtime':
        return 'Segmentation failed. Retry or paint the subject manually.';
      default:
        return null;
    }
  })();

  const phaseLabel = (phase: MatteWorkerPhase | null, transfer: { loaded: number; total: number } | null) => {
    const megabytes = (bytes: number) => (bytes / (1024 * 1024)).toFixed(1);
    const ratio = matteProgress != null ? ` ${Math.round(matteProgress * 100)}%` : '';
    const bytesText = transfer ? ` (${megabytes(transfer.loaded)} / ${megabytes(transfer.total)} MB)` : '';
    switch (phase) {
      case 'cache':
        return 'Checking cached model…';
      case 'module':
        return 'Loading runtime…';
      case 'download':
        return `Downloading model${ratio}${bytesText}`;
      case 'verify':
        return `Verifying model${ratio}`;
      case 'create':
        return 'Preparing session…';
      case 'warmup':
        return 'Warming up model…';
      case 'infer':
        return 'Analyzing subject…';
      case 'retry':
        return 'Analyzing subject (crop retry)…';
      case 'clean':
        return 'Cleaning matte…';
      case 'refine':
        return 'Refining edges…';
      case 'release':
        return 'Releasing model…';
      default:
        return matteProgress != null ? `Loading model ${Math.round(matteProgress * 100)}%` : 'Loading model…';
    }
  };

  const matteStatusText = (() => {
    if (matteStatus === 'loading') return phaseLabel(mattePhase, matteTransfer);
    if (matteStatus === 'running') return phaseLabel(mattePhase ?? 'infer', matteTransfer);
    if (matteStatus === 'ready') return `Ready · ${(softRatio * 100).toFixed(1)}% soft edge`;
    if (matteStatus === 'error') return 'Failed';
    if (!mobile && gpuState === 'unavailable') return 'WebGPU unavailable';
    if (!mobile && gpuState === 'unknown') return 'Checking WebGPU…';
    if (prewarmState === 'warming') {
      return prewarmProgress != null ? `Preparing model ${Math.round(prewarmProgress * 100)}%` : 'Preparing model…';
    }
    if (prewarmState === 'ready') return 'Model ready';
    // Mobile holds nothing until the click: say so instead of implying a load.
    if (mobile) return 'Loads on Auto subject';
    return 'Not generated';
  })();

  const matteBusy = matteStatus === 'loading' || matteStatus === 'running' || prewarmState === 'warming';
  const matteRunDisabled = disabled || !image || matteBusy || (!mobile && gpuState !== 'ready');

  const blurAmount = state.blurAmount ?? 1;
  const blurMode = state.blurMode ?? 'subject';

  const depthStatusText = (() => {
    const ratio = depthProgress != null ? ` ${Math.round(depthProgress * 100)}%` : '';
    if (depthStatus === 'loading') {
      switch (depthPhase) {
        case 'cache':
          return 'Checking cached model…';
        case 'module':
          return 'Loading runtime…';
        case 'download':
          return `Downloading depth model${ratio}`;
        case 'verify':
          return `Verifying depth model${ratio}`;
        case 'create':
          return 'Preparing depth session…';
        case 'warmup':
          return 'Warming up depth model…';
        default:
          return 'Loading depth model…';
      }
    }
    if (depthStatus === 'running') {
      return depthPhase === 'normalize' ? 'Normalizing depth…' : 'Estimating depth…';
    }
    if (depthStatus === 'ready' && depthModelInfo) {
      return `Ready · ${depthModelInfo.grid} grid${depthModelInfo.inferMs > 0 ? ` · ${(depthModelInfo.inferMs / 1000).toFixed(2)} s` : ''}`;
    }
    if (depthStatus === 'error') return 'Failed';
    return 'Not analyzed';
  })();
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
    compositionBaseRef.current = null;
    compositionStrokesRef.current = 0;
    dropMatteResults(photoKey);
    if (mobile) void getSubjectMatteRunner().releaseSession('clear');
    committed({ matteAdd: null, matteErase: null });
  };

  return (
    <div ref={panelRef} className={`flex flex-col gap-3 p-3 ${className}`} data-testid="lens-blur-panel">
      <div className={rowClass}>
        <span className={labelClass}>Lens blur</span>
        <label className="flex items-center gap-2 text-[11px] text-[color:var(--ui-text-c8cfda)]">
          <input
            type="checkbox"
            data-testid="lens-blur-enabled"
            className="accent-[var(--ui-accent)]"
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
          Enabled
        </label>
        <span className="ml-auto text-[11px] text-[color:var(--ui-text-8a94a6)]">
          f/{state.aperture.toFixed(1)}
        </span>
      </div>

      {!matteAlpha && (
        <p className="pl-24 text-[11px] leading-snug text-[color:var(--ui-text-8a94a6)]" data-testid="lens-blur-hint">
          Generate a subject matte to blur the background. Lens blur stays off while no matte exists.
        </p>
      )}

      {/* WO-HF-02 · WO-05: blur mode. Subject = shipped matte defocus;
          Depth = hybrid optical engine (relative depth + matte). */}
      <div className={rowClass}>
        <span className={labelClass}>Blur mode</span>
        <div className="flex flex-1 items-center gap-1">
          <button
            type="button"
            data-testid="lens-blur-mode-subject"
            aria-pressed={blurMode === 'subject'}
            disabled={disabled}
            onClick={() => {
              if (blurMode === 'subject') return;
              committed({ blurMode: 'subject' });
              // WO-04: leaving depth mode hands the depth session back.
              void getDepthRunner().releaseSession('mode');
            }}
            className={`${chipClass} ${blurMode === 'subject' ? activeChip : idleChip}`}
            title="Blur everything outside the subject matte (shipped behaviour)"
          >
            Subject
          </button>
          <button
            type="button"
            data-testid="lens-blur-mode-depth"
            aria-pressed={blurMode === 'depth'}
            disabled={disabled}
            onClick={() => committed({ blurMode: 'depth' })}
            className={`${chipClass} ${blurMode === 'depth' ? activeChip : idleChip}`}
            title="Optical depth of field: the matte picks the focus plane, the depth map sets each pixel's defocus"
          >
            Depth
          </button>
        </div>
      </div>

      {blurMode === 'depth' && (
        <div className="flex flex-col gap-2 rounded border border-[color:var(--ui-border-1e2430)] p-2" data-testid="depth-section">
          <div className={rowClass}>
            <span className="text-[11px] text-[color:var(--ui-text-8a94a6)]">Depth map</span>
            <span
              className="min-w-0 flex-1 truncate text-right text-[11px] tabular-nums text-[color:var(--ui-text-c8cfda)]"
              data-testid="depth-status"
            >
              {depthStatusText}
            </span>
          </div>
          <div className={rowClass}>
            <button
              type="button"
              data-testid={depthField ? 'depth-regenerate' : 'depth-analyze'}
              disabled={disabled || !image || depthBusy}
              onClick={runDepth}
              className={`${chipClass} ${depthField ? 'border-[color:var(--ui-border-1e2430)]' : 'border-[color:var(--ui-accent)]'} text-[color:var(--ui-text-c8cfda)] hover:border-[color:var(--ui-accent)]`}
              title="Estimate the relative depth map for this photo (one inference, cached)"
            >
              {depthField ? 'Re-analyze depth' : 'Analyze depth'}
            </button>
            {depthField && (
              <button
                type="button"
                data-testid="depth-clear"
                disabled={disabled || depthBusy}
                onClick={clearDepth}
                className={`${chipClass} ${idleChip}`}
              >
                Clear depth
              </button>
            )}
            <span className="flex-1" />
            {depthField && depthTimings && (
              <span className="text-[11px] tabular-nums text-[color:var(--ui-text-8a94a6)]" data-testid="depth-timing">
                {(depthTimings.inferMs / 1000).toFixed(2)} s infer
              </span>
            )}
          </div>
          {!depthField && !depthBusy && (
            <p className="text-[10px] leading-snug text-[color:var(--ui-text-8a94a6)]" data-testid="depth-hint">
              {`First use downloads Depth Anything V2 Small (~${depthModelMegabytes()} MiB, quality tier ~49 MiB) and caches it on this device. Until then the subject blur is shown.`}
            </p>
          )}
          <div className={rowClass}>
            <span className={labelClass}>Quality</span>
            <select
              data-testid="depth-quality"
              className="flex-1 rounded border border-[color:var(--ui-border-1e2430)] bg-[var(--ui-bg-11141a)] px-2 py-1 text-[11px] text-[color:var(--ui-text-c8cfda)]"
              value={depthQuality}
              disabled={disabled || depthBusy}
              onChange={(event) => setDepthQuality(event.target.value === 'quality' ? 'quality' : 'default')}
            >
              <option value="default">Standard (q4f16, ~19 MiB)</option>
              <option value="quality">Quality (fp16, ~50 MiB)</option>
            </select>
          </div>
          {depthBusy && (
            <div className="h-1 w-full overflow-hidden rounded bg-[var(--ui-bg-11141a)]" data-testid="depth-progress">
              <div
                className="h-full bg-[var(--ui-accent)] transition-[width] duration-150"
                style={{ width: `${Math.round((depthProgress ?? 0) * 100)}%` }}
              />
            </div>
          )}
          {depthFailureText && (
            <span
              className="text-[11px] text-[color:var(--ui-text-red-400,#f87171)]"
              data-testid="depth-error"
              title={depthError ?? undefined}
            >
              {depthFailureText}
            </span>
          )}
          {depthField && (
            <>
              <div className={rowClass}>
                <span className={labelClass}>Focus point</span>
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
                <span className={valueClass} data-testid="depth-focus-value">
                  {state.depthFocus == null ? 'Auto' : percent(state.depthFocus)}
                </span>
              </div>
              <div className={rowClass}>
                <span className={labelClass}>Focus range</span>
                <input
                  type="range"
                  data-testid="depth-focus-range"
                  className={rangeClass}
                  min={0.04}
                  max={0.6}
                  step={0.01}
                  value={state.depthFocusRange ?? autoFocus?.range ?? 0.12}
                  disabled={disabled || !depthField}
                  {...commit}
                  onChange={(event) => patch({ depthFocusRange: Number(event.target.value) })}
                />
                <span className={valueClass} data-testid="depth-focus-range-value">
                  {state.depthFocusRange == null ? 'Auto' : percent(state.depthFocusRange)}
                </span>
              </div>
              <div className={rowClass}>
                <span
                  className="flex-1 text-[10px] leading-snug text-[color:var(--ui-text-8a94a6)]"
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
                  className={`${chipClass} ${idleChip}`}
                >
                  Subject
                </button>
              </div>
              {focusHint && (
                <p
                  className="pl-24 text-[10px] leading-snug text-[color:var(--ui-text-8a94a6)]"
                  data-testid="depth-focus-fallback-hint"
                >
                  {focusHint}
                </p>
              )}
            </>
          )}
        </div>
      )}

      <div className="flex flex-col gap-2 rounded border border-[color:var(--ui-border-1e2430)] p-2" data-testid="matte-section">
        <div className={rowClass}>
          <span className="text-[11px] text-[color:var(--ui-text-8a94a6)]">Subject matte</span>
          <span
            className="min-w-0 flex-1 truncate text-right text-[11px] tabular-nums text-[color:var(--ui-text-c8cfda)]"
            data-testid="matte-status"
          >
            {matteStatusText}
          </span>
        </div>
        {!noticeDismissed &&
          (mobile || gpuState === 'ready') &&
          (prewarmState === 'warming' || prewarmState === 'ready' || matteStatus === 'loading') && (
            <div
              className="flex items-start gap-2 rounded border border-[color:var(--ui-border-1e2430)] px-2 py-1"
              data-testid="matte-size-notice"
            >
              <span className="flex-1 text-[10px] leading-snug text-[color:var(--ui-text-8a94a6)]">
                {mobile ? MATTE_MOBILE_NOTICE_TEXT : MATTE_NOTICE_TEXT}
              </span>
              <button
                type="button"
                data-testid="matte-notice-dismiss"
                onClick={dismissNotice}
                className={chipClass}
              >
                OK
              </button>
            </div>
          )}
        <div className={rowClass}>
          <button
            type="button"
            data-testid={matteAlpha ? 'matte-regenerate' : 'matte-auto'}
            disabled={matteRunDisabled}
            onClick={() => runAutoSubject(matteAlpha !== null)}
            className={`${chipClass} ${matteAlpha ? 'border-[color:var(--ui-border-1e2430)]' : 'border-[color:var(--ui-accent)]'} text-[color:var(--ui-text-c8cfda)] hover:border-[color:var(--ui-accent)]`}
            title={
              matteAlpha
                ? 'Run the model again on this photo (replaces the current matte)'
                : 'Generate the subject matte (reuses a cached result when one exists)'
            }
          >
            {matteAlpha ? 'Regenerate' : 'Auto subject'}
          </button>
          {prewarmState === 'warming' && (
            <button
              type="button"
              data-testid="matte-cancel"
              onClick={cancelPrewarm}
              className={`${chipClass} ${idleChip}`}
            >
              Cancel
            </button>
          )}
          {matteAlpha && (
            <button
              type="button"
              data-testid="matte-clear"
              disabled={disabled || matteStatus === 'running'}
              onClick={clearSubject}
              className={`${chipClass} ${idleChip}`}
            >
              Clear subject
            </button>
          )}
          <span className="flex-1" />
          {matteAlpha && matteTimings && (
            <span className="text-[11px] tabular-nums text-[color:var(--ui-text-8a94a6)]" data-testid="matte-timing">
              {(matteTimings.inferMs / 1000).toFixed(2)} s infer
              {matteTimings.refineMs > 0 && ` · ${(matteTimings.refineMs / 1000).toFixed(2)} s refine`}
              {(matteModel?.retryCrops ?? 0) > 0 && ` · crop retry ×${matteModel?.retryCrops}`}
              {' · '}
              {matteLowAlpha ? Math.round(Math.sqrt(matteLowAlpha.length)) : '—'} grid
            </span>
          )}
        </div>
        {(matteStatus === 'loading' || matteStatus === 'running' || prewarmState === 'warming') && (
          <div
            className="h-1 w-full overflow-hidden rounded bg-[var(--ui-bg-11141a)]"
            data-testid="matte-progress"
          >
            <div
              className={`h-full bg-[var(--ui-accent)] transition-[width] duration-150 ${
                matteStatus === 'running' && matteProgress == null ? 'animate-pulse' : ''
              }`}
              style={{
                width: `${
                  matteStatus === 'loading' || matteStatus === 'running'
                    ? Math.round((matteProgress ?? (matteStatus === 'running' ? 1 : 0)) * 100)
                    : Math.round((prewarmProgress ?? 0) * 100)
                }%`,
              }}
            />
          </div>
        )}
        {matteFailureText && (
          <span
            className="text-[11px] text-[color:var(--ui-text-red-400,#f87171)]"
            data-testid="matte-error"
            title={matteError ?? undefined}
          >
            {matteFailureText}
            {matteError && <span className="mt-1 block break-all select-text">{matteError}</span>}
          </span>
        )}

        {(matteTimings || matteModel || matteAlpha) && (
          <details
            className="rounded border border-[color:var(--ui-border-1e2430)] px-2 py-1"
            data-testid="matte-diagnostics"
          >
            <summary className="cursor-pointer text-[10px] text-[color:var(--ui-text-8a94a6)]">
              Diagnostics
              <span className="ml-1 tabular-nums" data-testid="matte-diagnostics-model">
                {matteModel?.id ?? runtimePlan.expectedModelId} ·{' '}
                {(matteModel?.provider ?? runtimePlan.candidates[0]?.provider ?? 'wasm').toUpperCase()}
                {matteModel?.sessionReused ? ' · session reused' : ''}
              </span>
            </summary>
            {matteTimings ? (
              <table className="mt-1 w-full text-[10px] tabular-nums text-[color:var(--ui-text-8a94a6)]">
                <tbody>
                  {MATTE_STAGE_ROWS.map((row) => (
                    <tr key={row.key}>
                      <td>{row.label}</td>
                      <td className="text-right text-[color:var(--ui-text-c8cfda)]" data-testid={`matte-ms-${row.key}`}>
                        {Math.round(matteTimings[row.key])} ms
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            ) : (
              <p className="mt-1 text-[10px] text-[color:var(--ui-text-8a94a6)]" data-testid="matte-cache-note">
                Cached result reused — no model inference was run.
              </p>
            )}
          </details>
        )}

        {matteAlpha && (
          <>
            <div className={rowClass}>
              <span className={labelClass}>Brush</span>
              <div className="flex flex-1 items-center gap-1">
                <button
                  type="button"
                  data-testid="lens-paint-mode-subject"
                  aria-pressed={paintActive && lensPaintMode === 'subject'}
                  disabled={disabled}
                  onClick={() => toggleBrush('subject')}
                  className={`${chipClass} ${paintActive && lensPaintMode === 'subject' ? activeChip : idleChip}`}
                >
                  Add
                </button>
                <button
                  type="button"
                  data-testid="lens-paint-mode-erase"
                  aria-pressed={paintActive && lensPaintMode === 'erase'}
                  disabled={disabled}
                  onClick={() => toggleBrush('erase')}
                  className={`${chipClass} ${paintActive && lensPaintMode === 'erase' ? activeChip : idleChip}`}
                >
                  Remove
                </button>
                <span className="flex-1" />
                <button
                  type="button"
                  data-testid="matte-undo"
                  className={`${chipClass} ${idleChip}`}
                  disabled={disabled || !canUndo}
                  onClick={() => undo()}
                  title="Undo the last matte stroke"
                >
                  Undo
                </button>
                <button
                  type="button"
                  data-testid="matte-redo"
                  className={`${chipClass} ${idleChip}`}
                  disabled={disabled || !canRedo}
                  onClick={() => redo()}
                  title="Redo the last undone matte stroke"
                >
                  Redo
                </button>
              </div>
            </div>
            {paintActive && (
              <div className={rowClass}>
                <span className={labelClass}>Brush size</span>
                <input
                  type="range"
                  data-testid="lens-brush-size"
                  className={rangeClass}
                  min={0.02}
                  max={0.4}
                  step={0.01}
                  value={lensBrushRadius}
                  disabled={disabled}
                  onChange={(event) => setLensBrushRadius(Number(event.target.value))}
                />
                <span className={valueClass} data-testid="lens-brush-size-value">
                  {percent(lensBrushRadius)}
                </span>
              </div>
            )}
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
            />
          </>
        )}
      </div>

      <div className={rowClass}>
        <span className={labelClass}>Blur amount</span>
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
        <span className={valueClass} data-testid="lens-blur-amount-value">
          {blurAmount.toFixed(2)}
        </span>
      </div>

      <div className={rowClass}>
        <span className={labelClass}>Aperture</span>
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
        <span className={valueClass} data-testid="lens-aperture-value">
          f/{state.aperture.toFixed(1)}
        </span>
      </div>

      <div className={rowClass}>
        <span className={labelClass}>Bokeh shape</span>
        <select
          data-testid="lens-bokeh-shape"
          className="flex-1 rounded border border-[color:var(--ui-border-1e2430)] bg-[var(--ui-bg-11141a)] px-2 py-1 text-[11px] text-[color:var(--ui-text-c8cfda)]"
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
  );
};
