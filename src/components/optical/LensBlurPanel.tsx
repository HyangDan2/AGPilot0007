import React from 'react';
import type { LensBlurState } from '../../engine/contracts/lensBlur';
import { useEditorStore } from '../../stores/editorStore';
import { useMaskUiStore, type LensPaintMode } from '../../stores/maskUiStore';

export interface LensBlurPanelProps {
  state: LensBlurState;
  onChange: (patch: Partial<LensBlurState>) => void;
  /** History grouping hooks; the host owns commit semantics. */
  onCommitStart?: () => void;
  onCommitEnd?: () => void;
  /** Subject paint session in the viewport (host-owned editing flag). */
  painting?: boolean;
  onPaintingChange?: (value: boolean) => void;
  disabled?: boolean;
  className?: string;
}

const rowClass = 'flex items-center gap-2';
const labelClass = 'w-24 shrink-0 text-[11px] text-[color:var(--ui-text-8a94a6)]';
const valueClass = 'w-12 shrink-0 text-right text-[11px] tabular-nums text-[color:var(--ui-text-c8cfda)]';
const rangeClass = 'h-1 min-w-0 flex-1 accent-[var(--ui-accent)]';
const chipClass =
  'rounded border px-2 py-0.5 text-[11px] transition-colors disabled:opacity-40';

const percent = (value: number): string => `${Math.round(value * 100)}%`;

const BOKEH_PRESETS: { value: 'circular' | '5' | '6' | '7' | '8' | '9'; label: string; blades: number }[] = [
  { value: 'circular', label: 'Circular', blades: 9 },
  { value: '5', label: '5 blades', blades: 5 },
  { value: '6', label: '6 blades', blades: 6 },
  { value: '7', label: '7 blades', blades: 7 },
  { value: '8', label: '8 blades', blades: 8 },
  { value: '9', label: '9 blades', blades: 9 },
];

const MODES: { value: LensPaintMode; label: string }[] = [
  { value: 'subject', label: 'Focus' },
  { value: 'defocus', label: 'Defocus' },
  { value: 'erase', label: 'Eraser' },
];

export const LensBlurPanel: React.FC<LensBlurPanelProps> = ({
  state,
  onChange,
  onCommitStart,
  onCommitEnd,
  painting = false,
  onPaintingChange,
  disabled = false,
  className = '',
}) => {
  const lensPaintMode = useMaskUiStore((store) => store.lensPaintMode);
  const lensBrushRadius = useMaskUiStore((store) => store.lensBrushRadius);
  const setLensPaintMode = useMaskUiStore((store) => store.setLensPaintMode);
  const setLensBrushRadius = useMaskUiStore((store) => store.setLensBrushRadius);
  // The host can pass the session flag; otherwise mirror the editor store so
  // the panel's own toggle drives the same viewport overlay.
  const storePainting = useEditorStore((store) => store.isLensBlurDepthEditing);
  const storeSetPainting = useEditorStore((store) => store.setLensBlurDepthEditing);
  const paintActive = onPaintingChange ? painting : painting || storePainting;
  const setPainting = onPaintingChange ?? storeSetPainting;

  const edgeFeather = state.edgeFeather ?? 0.5;
  const haloSuppression = state.haloSuppression ?? 1;
  const blurAmount = state.blurAmount ?? 1;
  const subjectMask = state.subjectMask ?? null;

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

  const subjectStrokes = (subjectMask ?? []).reduce(
    (count, mask) => count + (mask.enabled && mask.kind === 'brush' ? mask.strokes.length : 0),
    0,
  );
  const depthStrokes = (state.depthMask ?? []).reduce(
    (count, mask) => count + (mask.enabled && mask.kind === 'brush' ? mask.strokes.length : 0),
    0,
  );
  const bokehValue = state.bladeCount === 9 ? 'circular' : (String(state.bladeCount) as '5' | '6' | '7' | '8' | '9');

  const togglePainting = () => {
    if (disabled) return;
    if (!state.enabled) patch({ enabled: true });
    setPainting(!paintActive);
  };

  return (
    <div className={`flex flex-col gap-3 p-3 ${className}`} data-testid="lens-blur-panel">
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
            }}
          />
          Enabled
        </label>
        <span className="ml-auto text-[11px] text-[color:var(--ui-text-8a94a6)]">
          f/{state.aperture.toFixed(1)}
        </span>
      </div>

      <div className={rowClass}>
        <span className={labelClass}>Subject</span>
        <button
          type="button"
          data-testid="lens-subject-paint"
          aria-pressed={paintActive}
          disabled={disabled}
          onClick={togglePainting}
          className={`${chipClass} ${paintActive ? 'border-[color:var(--ui-accent)] text-[color:var(--ui-accent)]' : 'border-[color:var(--ui-border-1e2430)] text-[color:var(--ui-text-c8cfda)] hover:border-[color:var(--ui-accent)]'}`}
        >
          {paintActive ? 'Painting' : 'Paint subject'}
        </button>
        <span className="flex-1" />
        <button
          type="button"
          data-testid="lens-depth-clear"
          className={`${chipClass} border-[color:var(--ui-border-1e2430)] text-[color:var(--ui-text-c8cfda)] hover:border-[color:var(--ui-accent)]`}
          disabled={disabled || (!subjectMask && !state.depthMask)}
          onClick={() => committed(subjectMask ? { subjectMask: null } : { depthMask: null })}
        >
          Clear
        </button>
      </div>

      <div className={rowClass}>
        <span className="min-w-0 flex-1 truncate pl-24 text-[11px] text-[color:var(--ui-text-8a94a6)]" data-testid="lens-depth-status">
          {subjectStrokes > 0
            ? `Subject · ${subjectStrokes} stroke${subjectStrokes === 1 ? '' : 's'}`
            : state.depthMask
              ? `Manual depth · ${depthStrokes} stroke${depthStrokes === 1 ? '' : 's'}`
              : 'Not painted'}
        </span>
      </div>

      {paintActive && (
        <div className={rowClass}>
          <span className={labelClass}>Brush</span>
          <div className="flex flex-1 items-center gap-1">
            {MODES.map((mode) => (
              <button
                key={mode.value}
                type="button"
                data-testid={`lens-paint-mode-${mode.value}`}
                aria-pressed={lensPaintMode === mode.value}
                disabled={disabled}
                onClick={() => setLensPaintMode(mode.value)}
                className={`${chipClass} ${lensPaintMode === mode.value ? 'border-[color:var(--ui-accent)] text-[color:var(--ui-accent)]' : 'border-[color:var(--ui-border-1e2430)] text-[color:var(--ui-text-c8cfda)] hover:border-[color:var(--ui-accent)]'}`}
              >
                {mode.label}
              </button>
            ))}
          </div>
        </div>
      )}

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

      <div className={rowClass}>
        <span className={labelClass}>Edge feather</span>
        <input
          type="range"
          data-testid="lens-edge-feather"
          className={rangeClass}
          min={0}
          max={1}
          step={0.01}
          value={edgeFeather}
          disabled={disabled}
          {...commit}
          onChange={(event) => patch({ edgeFeather: Number(event.target.value) })}
        />
        <span className={valueClass} data-testid="lens-edge-feather-value">
          {percent(edgeFeather)}
        </span>
      </div>

      <div className={rowClass}>
        <span className={labelClass}>Halo suppression</span>
        <input
          type="range"
          data-testid="lens-halo-suppression"
          className={rangeClass}
          min={0}
          max={1}
          step={0.01}
          value={haloSuppression}
          disabled={disabled}
          {...commit}
          onChange={(event) => patch({ haloSuppression: Number(event.target.value) })}
        />
        <span className={valueClass} data-testid="lens-halo-suppression-value">
          {percent(haloSuppression)}
        </span>
      </div>

      <details data-testid="lens-advanced" className="rounded border border-[color:var(--ui-border-1e2430)]">
        <summary className="cursor-pointer px-2 py-1 text-[11px] text-[color:var(--ui-text-8a94a6)]">Advanced</summary>
        <div className="flex flex-col gap-3 p-2">
          <div className={rowClass}>
            <span className={labelClass}>Focus plane</span>
            <input
              type="range"
              data-testid="lens-focus-plane"
              className={rangeClass}
              min={0}
              max={1}
              step={0.01}
              value={state.focusPlane}
              disabled={disabled}
              {...commit}
              onChange={(event) => patch({ focusPlane: Number(event.target.value) })}
            />
            <span className={valueClass} data-testid="lens-focus-plane-value">
              {percent(state.focusPlane)}
            </span>
          </div>

          <div className={rowClass}>
            <span className={labelClass}>Focus range</span>
            <input
              type="range"
              data-testid="lens-focus-range"
              className={rangeClass}
              min={0}
              max={1}
              step={0.01}
              value={state.focusRange}
              disabled={disabled}
              {...commit}
              onChange={(event) => patch({ focusRange: Number(event.target.value) })}
            />
            <span className={valueClass} data-testid="lens-focus-range-value">
              {percent(state.focusRange)}
            </span>
          </div>

          <div className={rowClass}>
            <span className={labelClass}>Blades</span>
            <input
              type="range"
              data-testid="lens-blades"
              className={rangeClass}
              min={5}
              max={9}
              step={1}
              value={state.bladeCount}
              disabled={disabled}
              {...commit}
              onChange={(event) => patch({ bladeCount: Number(event.target.value) })}
            />
            <span className={valueClass} data-testid="lens-blades-value">
              {state.bladeCount}
            </span>
          </div>

          <div className={rowClass}>
            <span className={labelClass}>Rotation</span>
            <input
              type="range"
              data-testid="lens-rotation"
              className={rangeClass}
              min={-180}
              max={180}
              step={1}
              value={state.rotationDeg}
              disabled={disabled}
              {...commit}
              onChange={(event) => patch({ rotationDeg: Number(event.target.value) })}
            />
            <span className={valueClass} data-testid="lens-rotation-value">
              {Math.round(state.rotationDeg)}°
            </span>
          </div>

          <div className={rowClass}>
            <span className={labelClass}>Highlight boost</span>
            <input
              type="range"
              data-testid="lens-highlight-boost"
              className={rangeClass}
              min={0}
              max={2}
              step={0.05}
              value={state.highlightBoost}
              disabled={disabled}
              {...commit}
              onChange={(event) => patch({ highlightBoost: Number(event.target.value) })}
            />
            <span className={valueClass} data-testid="lens-highlight-boost-value">
              {state.highlightBoost.toFixed(2)}
            </span>
          </div>

          <div className={rowClass}>
            <span className={labelClass}>Quality</span>
            <select
              data-testid="lens-quality"
              className="flex-1 rounded border border-[color:var(--ui-border-1e2430)] bg-[var(--ui-bg-11141a)] px-2 py-1 text-[11px] text-[color:var(--ui-text-c8cfda)]"
              value={state.quality}
              disabled={disabled}
              onChange={(event) => {
                onCommitStart?.();
                patch({ quality: event.target.value as LensBlurState['quality'] });
                onCommitEnd?.();
              }}
            >
              <option value="preview">Preview (half res)</option>
              <option value="export">Export (full res)</option>
            </select>
          </div>
        </div>
      </details>
    </div>
  );
};