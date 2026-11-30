import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { LensBlurState } from '../../engine/contracts/lensBlur';
import { useEditorStore } from '../../stores/editorStore';
import { useMaskUiStore } from '../../stores/maskUiStore';
import { MatteRunError, getSubjectMatteRunner } from '../../engine/optical/matteClient';
import type { MatteWorkerProgress } from '../../engine/optical/matteProtocol';
import { composeMatteAlpha, softEdgeRatio, strokeCoverage } from '../../engine/optical/subjectMatte';
import { isMobileDevice, shouldPrewarmMatte } from '../../engine/platform/deviceProfile';
import { MatteInspector } from './MatteInspector';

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
  const [matteTimings, setMatteTimings] = useState<{
    inferMs: number;
    refineMs: number;
    createMs: number;
    retryCrops: number;
  } | null>(null);
  const [prewarmState, setPrewarmState] = useState<'idle' | 'warming' | 'ready'>('idle');
  const [prewarmProgress, setPrewarmProgress] = useState<number | null>(null);
  const [gpuState, setGpuState] = useState<WebGpuState>('unknown');
  const [visible, setVisible] = useState(false);
  const [noticeDismissed, setNoticeDismissed] = useState(readNoticeDismissed);
  // Phone-class device: no idle prewarm, model loads on the Auto subject click.
  const mobile = useMemo(() => isMobileDevice(), []);
  const prewarmStarted = useRef(false);
  const panelRef = useRef<HTMLDivElement>(null);
  // Low-res alpha the displayed composition was last refined from (auto base or
  // composed stroke result); dedupes the effect when nothing changed.
  const compositionBaseRef = useRef<Uint8Array | null>(null);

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
    setMatteTimings(null);
    compositionBaseRef.current = null;
  }, [photoKey, activateMattePhoto]);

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

  const runAutoSubject = useCallback(() => {
    if (!image || disabled || gpuState !== 'ready') return;
    beginMatte();
    let phaseShown = false;
    const onProgress = (progress: MatteWorkerProgress) => {
      if (progress.phase === 'download' && progress.total) {
        setMatteProgress(Math.min(1, (progress.loaded ?? 0) / progress.total));
        return;
      }
      if (!phaseShown) {
        phaseShown = true;
        setMatteRunning();
      }
    };
    // Mobile sends the preview canvas (≤1024 px) instead of the full-resolution
    // decode: the model squashes to its 512 grid anyway, and createImageBitmap on
    // a 48 MP element is another allocation iOS cannot afford next to the model.
    const source = mobile ? image.previewCanvas : image.originalElement;
    getSubjectMatteRunner()
      .segment(source, onProgress, image.previewCanvas)
      .then((result) => {
        setMatteAlpha(result.alpha, {
          width: result.width,
          height: result.height,
          lowAlpha: result.lowAlpha,
        });
        setMatteTimings({
          inferMs: result.inferMs,
          refineMs: result.refineMs,
          createMs: result.createMs,
          retryCrops: result.retryCrops,
        });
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
  }, [
    image,
    disabled,
    gpuState,
    mobile,
    beginMatte,
    setMatteProgress,
    setMatteRunning,
    setMatteAlpha,
    setMatteFailure,
  ]);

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
    // Strokes are normalized; rasterize them on the grid the model alpha uses.
    const gridSize = Math.round(Math.sqrt(matteLowAlpha.length)) || undefined;
    const add = strokeCoverage(matteAdd, gridSize);
    const erase = strokeCoverage(matteErase, gridSize);
    if (!add && !erase && compositionBaseRef.current === matteLowAlpha) return;
    let cancelled = false;
    // Debounce: a stroke commits per pointer frame; refine once it settles.
    const timer = window.setTimeout(() => {
      const low = composeMatteAlpha(matteLowAlpha, add, erase);
      getSubjectMatteRunner()
        .refine(low, image.previewCanvas)
        .then((result) => {
          if (cancelled) return;
          compositionBaseRef.current = low;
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

  const matteFailureText = (() => {
    if (gpuState === 'unavailable') return 'WebGPU adapter unavailable. Use Chrome/Edge with hardware acceleration and HTTPS or localhost.';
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

  const matteStatusText = (() => {
    if (matteStatus === 'loading') {
      return matteProgress != null ? `Loading model ${Math.round(matteProgress * 100)}%` : 'Loading model…';
    }
    if (matteStatus === 'running') return 'Analyzing subject…';
    if (matteStatus === 'ready') return `Ready · ${(softRatio * 100).toFixed(1)}% soft edge`;
    if (matteStatus === 'error') return 'Failed';
    if (gpuState === 'unavailable') return 'WebGPU unavailable';
    if (gpuState === 'unknown') return 'Checking WebGPU…';
    if (prewarmState === 'warming') {
      return prewarmProgress != null ? `Preparing model ${Math.round(prewarmProgress * 100)}%` : 'Preparing model…';
    }
    if (prewarmState === 'ready') return 'Model ready';
    // Mobile holds nothing until the click: say so instead of implying a load.
    if (mobile) return 'Loads on Auto subject';
    return 'Not generated';
  })();

  const blurAmount = state.blurAmount ?? 1;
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
    setMatteTimings(null);
    compositionBaseRef.current = null;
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
          gpuState === 'ready' &&
          (prewarmState === 'warming' || prewarmState === 'ready' || matteStatus === 'loading') && (
            <div
              className="flex items-start gap-2 rounded border border-[color:var(--ui-border-1e2430)] px-2 py-1"
              data-testid="matte-size-notice"
            >
              <span className="flex-1 text-[10px] leading-snug text-[color:var(--ui-text-8a94a6)]">
                {MATTE_NOTICE_TEXT}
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
            data-testid="matte-auto"
            disabled={
              disabled ||
              !image ||
              gpuState !== 'ready' ||
              prewarmState === 'warming' ||
              matteStatus === 'loading' ||
              matteStatus === 'running'
            }
            onClick={runAutoSubject}
            className={`${chipClass} ${matteAlpha ? 'border-[color:var(--ui-border-1e2430)]' : 'border-[color:var(--ui-accent)]'} text-[color:var(--ui-text-c8cfda)] hover:border-[color:var(--ui-accent)]`}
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
              {matteTimings.retryCrops > 0 && ` · crop retry ×${matteTimings.retryCrops}`}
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
              className="h-full bg-[var(--ui-accent)] transition-[width] duration-150"
              style={{
                width: `${Math.round(
                  (matteStatus === 'loading' || matteStatus === 'running' ? matteProgress : prewarmProgress) ?? 0,
                ) * 100}%`,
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
