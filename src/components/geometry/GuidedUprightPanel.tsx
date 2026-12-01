/**
 * WO-HF-03 — Geometry → Guided Upright panel.
 *
 * This is the only Geometry entry point the product exposes. The legacy crop /
 * rotate / straighten / perspective UI stays deleted and
 * `FEATURE_VISIBILITY.geometry` stays off; what the user gets here is the single
 * Guided Upright tool the work order asks for, on PC and (through PhaseTools) in
 * the mobile tools sheet.
 *
 * Flow: arm guide lines → pick vertical/horizontal → draw line 1 (no correction)
 * → draw line 2 (the frame is corrected immediately) → drag a handle to refine,
 * or Apply. Reset removes the guides, the matrix and the crop in one step. Every
 * correction is one undo entry.
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { Crop, Eye, Redo2, RotateCcw, Undo2 } from 'lucide-react';
import { useEditorStore } from '../../stores/editorStore';
import type { GuidedUprightState } from '../../engine/contracts/guidedUpright';
import { guidedUprightFailureText, previewGuidedUprightPlan } from './guidedUprightActions';
import { applyGuidedUprightFromGuides } from './guidedUprightActions';

const rowClass = 'flex items-center justify-between gap-2 text-[11px] text-[color:var(--ui-text-slate300)]';
const buttonClass =
  'rounded border border-[color:var(--ui-border-2b3548)] px-2 py-1 text-[11px] font-medium text-[color:var(--ui-text-slate200)] transition-colors hover:border-[color:var(--ui-text-amber-400)] disabled:cursor-not-allowed disabled:opacity-40';
const activeButtonClass = 'border-[color:var(--ui-text-amber-400)] bg-[color:var(--ui-bg-1a1f29)] text-[color:var(--ui-text-amber-300)]';

interface Baseline {
  geometry: ReturnType<typeof useEditorStore.getState>['geometry'];
  optical: ReturnType<typeof useEditorStore.getState>['optical'];
  guidedUpright: GuidedUprightState;
}

export function GuidedUprightPanel() {
  const image = useEditorStore((s) => s.image);
  const geometry = useEditorStore((s) => s.geometry);
  const optical = useEditorStore((s) => s.optical);
  const guided = useEditorStore((s) => s.guidedUpright);
  const setGuidedUpright = useEditorStore((s) => s.setGuidedUpright);
  const setCompareMode = useEditorStore((s) => s.setCompareMode);
  const compareMode = useEditorStore((s) => s.compareMode);
  const undo = useEditorStore((s) => s.undo);
  const redo = useEditorStore((s) => s.redo);
  const canUndo = useEditorStore((s) => s.canUndo);
  const canRedo = useEditorStore((s) => s.canRedo);
  const baselineRef = useRef<Baseline | null>(null);
  const [beforeAfter, setBeforeAfter] = useState(false);

  // Leaving the photo (or the tool) drops the session baseline.
  useEffect(() => {
    if (!guided.active) baselineRef.current = null;
  }, [guided.active]);

  const solved = useMemo(
    () => (guided.guides.length === 2 ? previewGuidedUprightPlan() : null),
    // Optical/geometry identity changes whenever the correction lands.
    [guided, geometry, optical, image],
  );

  if (!image) return null;

  const arm = () => {
    if (guided.active) return;
    baselineRef.current = { geometry, optical, guidedUpright: guided };
    setGuidedUpright({ active: true }, true);
  };

  const cancel = () => {
    const baseline = baselineRef.current;
    if (baseline) {
      useEditorStore.getState().applyGuidedUpright({
        state: { ...baseline.guidedUpright, active: false },
        optical: baseline.optical,
        crop: baseline.geometry.crop,
        commit: false,
      });
      useEditorStore.setState({ geometry: baseline.geometry });
    } else {
      setGuidedUpright({ active: false }, false);
    }
    baselineRef.current = null;
  };

  const reset = () => {
    useEditorStore.getState().resetGuidedUpright();
    baselineRef.current = null;
  };

  const apply = () => {
    if (guided.guides.length === 2) applyGuidedUprightFromGuides();
    setGuidedUpright({ active: false }, true);
    baselineRef.current = null;
  };

  const holdOriginal = (pressed: boolean) => {
    setBeforeAfter(pressed);
    setCompareMode(pressed ? 'original' : 'none');
  };

  const lineLabel =
    guided.guides.length === 0
      ? 'Draw the first line along an edge that is vertical in the scene.'
      : guided.guides.length === 1
        ? 'Draw the second line. The photo is corrected as soon as it lands.'
        : 'Drag an endpoint to refine, or Reset to start over.';

  const failed = solved && !solved.ok ? solved.reason : null;
  const plan = solved && solved.ok ? solved.plan : null;

  return (
    <div data-testid="guided-upright-panel" className="space-y-2">
      <div className={rowClass}>
        <span className="flex items-center gap-1.5">
          <Crop className="w-3.5 h-3.5 text-[color:var(--ui-text-amber-400)]" />
          <span className="font-semibold text-[color:var(--ui-text-slate100)]">Guided upright</span>
        </span>
        <button
          type="button"
          data-testid="guided-upright-toggle"
          aria-pressed={guided.active}
          onClick={() => (guided.active ? apply() : arm())}
          className={`${buttonClass} ${guided.active ? activeButtonClass : ''}`}
        >
          {guided.active ? 'Guide lines · on' : 'Guide lines'}
        </button>
      </div>

      <div className="flex gap-1" role="group" aria-label="Guide axis">
        {(['vertical', 'horizontal'] as const).map((mode) => (
          <button
            key={mode}
            type="button"
            data-testid={`guided-upright-mode-${mode}`}
            aria-pressed={guided.mode === mode}
            disabled={!guided.active}
            onClick={() => setGuidedUpright({ mode }, true)}
            className={`${buttonClass} flex-1 ${guided.mode === mode ? activeButtonClass : ''}`}
          >
            {mode === 'vertical' ? 'Vertical' : 'Horizontal'}
          </button>
        ))}
      </div>

      {guided.active && (
        <p data-testid="guided-upright-hint" className="text-[10px] leading-snug text-[color:var(--ui-text-slate400)]">
          {lineLabel}
        </p>
      )}

      {failed && (
        <p data-testid="guided-upright-message" className="text-[10px] leading-snug text-[color:var(--ui-text-amber-300)]">
          {guidedUprightFailureText(failed)}
        </p>
      )}

      {plan && (
        <div data-testid="guided-upright-metrics" className="grid grid-cols-2 gap-1 rounded border border-[color:var(--ui-border-1b212c)] px-2 py-1.5 font-mono text-[10px] text-[color:var(--ui-text-slate300)]">
          <span>Line 1</span>
          <span className="text-right text-[color:var(--ui-text-slate100)]">
            {plan.solution.skipped
              ? 'already upright'
              : `${plan.solution.deviationDeg[0].toFixed(2)}° → ${plan.solution.residualDeg[0].toFixed(2)}°`}
          </span>
          <span>Line 2</span>
          <span className="text-right text-[color:var(--ui-text-slate100)]">
            {plan.solution.skipped
              ? 'already upright'
              : `${plan.solution.deviationDeg[1].toFixed(2)}° → ${plan.solution.residualDeg[1].toFixed(2)}°`}
          </span>
          <span>Parallel</span>
          <span className="text-right text-[color:var(--ui-text-slate100)]">
            {plan.solution.parallelismDeg.toFixed(2)}°
          </span>
          <span>Crop kept</span>
          <span className="text-right text-[color:var(--ui-text-slate100)]">
            {Math.round(plan.coverage * 100)}%
          </span>
        </div>
      )}

      <div className="flex flex-wrap gap-1">
        <button
          type="button"
          data-testid="guided-upright-apply"
          disabled={guided.guides.length < 2 || !!failed}
          onClick={apply}
          className={buttonClass}
        >
          Apply
        </button>
        <button
          type="button"
          data-testid="guided-upright-cancel"
          disabled={!guided.active && !guided.guides.length}
          onClick={cancel}
          className={buttonClass}
        >
          Cancel
        </button>
        <button
          type="button"
          data-testid="guided-upright-reset"
          disabled={!guided.guides.length && !optical && !geometry.crop}
          onClick={reset}
          className={`${buttonClass} flex items-center gap-1`}
        >
          <RotateCcw className="w-3 h-3" /> Reset
        </button>
      </div>

      <div className="flex flex-wrap gap-1">
        <button
          type="button"
          data-testid="guided-upright-compare"
          onPointerDown={() => holdOriginal(true)}
          onPointerUp={() => holdOriginal(false)}
          onPointerLeave={() => holdOriginal(false)}
          onPointerCancel={() => holdOriginal(false)}
          className={`${buttonClass} flex items-center gap-1 ${compareMode === 'original' || beforeAfter ? activeButtonClass : ''}`}
        >
          <Eye className="w-3 h-3" /> Before / After
        </button>
        <button
          type="button"
          data-testid="guided-upright-undo"
          disabled={!canUndo}
          onClick={undo}
          className={`${buttonClass} flex items-center gap-1`}
          title="Undo"
        >
          <Undo2 className="w-3 h-3" />
        </button>
        <button
          type="button"
          data-testid="guided-upright-redo"
          disabled={!canRedo}
          onClick={redo}
          className={`${buttonClass} flex items-center gap-1`}
          title="Redo"
        >
          <Redo2 className="w-3 h-3" />
        </button>
      </div>

      <div className="space-y-1 pt-1">
        <label className={rowClass}>
          <span>Constrain crop</span>
          <input
            type="checkbox"
            data-testid="guided-upright-constrain-crop"
            checked={guided.constrainCrop}
            onChange={(event) => {
              setGuidedUpright({ constrainCrop: event.target.checked }, true);
              applyGuidedUprightFromGuides({ state: { ...guided, constrainCrop: event.target.checked } });
            }}
            className="h-3.5 w-3.5 accent-amber-400"
          />
        </label>
        <label className={rowClass}>
          <span>Keep aspect</span>
          <input
            type="checkbox"
            data-testid="guided-upright-keep-aspect"
            checked={guided.keepAspect}
            disabled={!guided.constrainCrop}
            onChange={(event) => {
              setGuidedUpright({ keepAspect: event.target.checked }, true);
              applyGuidedUprightFromGuides({ state: { ...guided, keepAspect: event.target.checked } });
            }}
            className="h-3.5 w-3.5 accent-amber-400"
          />
        </label>
      </div>
    </div>
  );
}
