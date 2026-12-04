/**
 * WO-HF-03 — Geometry → Guided Upright panel.
 *
 * This is the only Geometry entry point the product exposes. The legacy crop /
 * rotate / straighten / perspective UI stays deleted and
 * `FEATURE_VISIBILITY.geometry` stays off; what the user gets here is the single
 * Guided Upright tool the work order asks for, on PC and (through PhaseTools) in
 * the mobile tools sheet.
 *
 * WO-HF-03.1 changes the flow from "the photo is edited as you draw" to a real
 * editing session:
 *
 *   open (transaction starts) → draw/refine guides and switch axis, all of it a
 *   draft → Apply writes one history entry, Cancel puts everything back,
 *   Reset clears the draft inside the session.
 *
 * The panel has two layouts over the same behaviour. `full` is the PC sidebar
 * and tablet slide-over; `compact` is the bar the mobile editor puts under the
 * photo, where Apply/Cancel/Reset sit within thumb reach and the numbers stay
 * folded away until the user asks for them.
 */
import { useMemo, useState } from 'react';
import { ChevronDown, Crop, Eye, Redo2, RotateCcw, Undo2, X } from 'lucide-react';
import { useEditorStore } from '../../stores/editorStore';
import { guidedUprightFailureText, previewGuidedUprightPlan, applyGuidedUprightFromGuides } from './guidedUprightActions';

const rowClass = 'flex items-center justify-between gap-2 text-[11px] text-[color:var(--ui-text-slate300)]';
const buttonClass =
  'rounded border border-[color:var(--ui-border-2b3548)] px-2 py-1 text-[11px] font-medium text-[color:var(--ui-text-slate200)] transition-colors hover:border-[color:var(--ui-text-amber-400)] disabled:cursor-not-allowed disabled:opacity-40';
const activeButtonClass = 'border-[color:var(--ui-text-amber-400)] bg-[color:var(--ui-bg-1a1f29)] text-[color:var(--ui-text-amber-300)]';
/** 44px is the smallest reliable touch target; the compact bar uses it. */
const touchButtonClass =
  'flex min-h-[44px] flex-1 items-center justify-center gap-1 rounded-lg border px-2 py-2 text-xs font-semibold transition-colors disabled:opacity-40';

export interface GuidedUprightPanelProps {
  /**
   * `full` — PC sidebar / tablet slide-over.
   * `compact` — mobile editing bar (numbers folded away, 44px controls).
   */
  variant?: 'full' | 'compact';
}

export function GuidedUprightPanel({ variant = 'full' }: GuidedUprightPanelProps) {
  const image = useEditorStore((s) => s.image);
  const geometry = useEditorStore((s) => s.geometry);
  const optical = useEditorStore((s) => s.optical);
  const guided = useEditorStore((s) => s.guidedUpright);
  const sessionOpen = useEditorStore((s) => s.guidedUprightSession !== null);
  const setGuidedUpright = useEditorStore((s) => s.setGuidedUpright);
  const beginSession = useEditorStore((s) => s.beginGuidedUprightSession);
  const commitSession = useEditorStore((s) => s.commitGuidedUprightSession);
  const cancelSession = useEditorStore((s) => s.cancelGuidedUprightSession);
  const setCompareMode = useEditorStore((s) => s.setCompareMode);
  const compareMode = useEditorStore((s) => s.compareMode);
  const undo = useEditorStore((s) => s.undo);
  const redo = useEditorStore((s) => s.redo);
  const canUndo = useEditorStore((s) => s.canUndo);
  const canRedo = useEditorStore((s) => s.canRedo);
  const [beforeAfter, setBeforeAfter] = useState(false);
  const [detailsOpen, setDetailsOpen] = useState(variant === 'full');
  const compact = variant === 'compact';

  const solved = useMemo(
    () => (guided.guides.length === 2 ? previewGuidedUprightPlan() : null),
    // Optical/geometry identity changes whenever the draft lands.
    [guided, geometry, optical, image],
  );

  if (!image) return null;

  const changeMode = (mode: 'vertical' | 'horizontal') => {
    if (mode === guided.mode) return;
    // The axis is part of the solve, so switching it re-solves the same guides
    // instead of leaving the previous matrix on screen.
    const next = { ...guided, mode };
    setGuidedUpright({ mode }, false);
    if (next.guides.length === 2) applyGuidedUprightFromGuides({ state: next });
  };

  const arm = () => {
    if (sessionOpen) return;
    beginSession();
  };

  const cancel = () => {
    cancelSession();
  };

  const reset = () => {
    useEditorStore.getState().resetGuidedUpright();
  };

  const apply = () => {
    commitSession();
  };

  const holdOriginal = (pressed: boolean) => {
    setBeforeAfter(pressed);
    setCompareMode(pressed ? 'original' : 'none');
  };

  const lineLabel =
    guided.guides.length === 0
      ? 'Draw the first line along an edge that is vertical in the scene.'
      : guided.guides.length === 1
        ? 'Draw the second line. Both lines are straightened together.'
        : 'Drag an endpoint to refine, then Apply.';

  const failed = solved && !solved.ok ? solved.reason : null;
  const plan = solved && solved.ok ? solved.plan : null;
  const approximate = plan?.solution.approximation.applied ? plan.solution.approximation : null;
  const editable = sessionOpen || guided.active;

  const axisButtons = (
    <div className="flex gap-1" role="group" aria-label="Guide axis">
      {(['vertical', 'horizontal'] as const).map((mode) => (
        <button
          key={mode}
          type="button"
          data-testid={`guided-upright-mode-${mode}`}
          aria-pressed={guided.mode === mode}
          disabled={!editable}
          onClick={() => changeMode(mode)}
          className={
            compact
              ? `${touchButtonClass} ${guided.mode === mode ? 'border-amber-400 bg-[color:var(--ui-bg-1a1f29)] text-[color:var(--ui-text-amber-300)]' : 'border-[color:var(--ui-border-2b3548)] text-[color:var(--ui-text-slate200)]'}`
              : `${buttonClass} flex-1 ${guided.mode === mode ? activeButtonClass : ''}`
          }
        >
          {mode === 'vertical' ? 'Vertical' : 'Horizontal'}
        </button>
      ))}
    </div>
  );

  const metrics = plan && (
    <div
      data-testid="guided-upright-metrics"
      className="grid grid-cols-2 gap-1 rounded border border-[color:var(--ui-border-1b212c)] px-2 py-1.5 font-mono text-[10px] text-[color:var(--ui-text-slate300)]"
    >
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
      {approximate && (
        <>
          <span>Mode</span>
          <span
            data-testid="guided-upright-approx"
            className="text-right text-[color:var(--ui-text-amber-300)]"
          >
            Rotate only · approx.
          </span>
        </>
      )}
      <span>Crop kept</span>
      <span className="text-right text-[color:var(--ui-text-slate100)]">
        {Math.round(plan.coverage * 100)}%
      </span>
    </div>
  );

  const message = failed && (
    <p data-testid="guided-upright-message" className="text-[10px] leading-snug text-[color:var(--ui-text-amber-300)]">
      {guidedUprightFailureText(failed)}
    </p>
  );

  /** The rotation approximation says so, with the tilt it removed and what is left. */
  const approximationNote = approximate && plan && (
    <p
      data-testid="guided-upright-approximation"
      className="text-[10px] leading-snug text-[color:var(--ui-text-amber-300)]"
    >
      Near-parallel lines: rotation of {approximate.tiltDeg.toFixed(2)}° applied instead of a
      perspective warp. Residual {plan.solution.residualDeg[0].toFixed(2)}° /{' '}
      {plan.solution.residualDeg[1].toFixed(2)}°.
    </p>
  );

  const cropToggles = (
    <div className="space-y-1 pt-1">
      <label className={rowClass}>
        <span>Constrain crop</span>
        <input
          type="checkbox"
          data-testid="guided-upright-constrain-crop"
          checked={guided.constrainCrop}
          onChange={(event) => {
            const next = { ...guided, constrainCrop: event.target.checked };
            setGuidedUpright({ constrainCrop: event.target.checked }, false);
            applyGuidedUprightFromGuides({ state: next });
          }}
          className="h-4 w-4 accent-amber-400"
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
            const next = { ...guided, keepAspect: event.target.checked };
            setGuidedUpright({ keepAspect: event.target.checked }, false);
            applyGuidedUprightFromGuides({ state: next });
          }}
          className="h-4 w-4 accent-amber-400"
        />
      </label>
    </div>
  );

  const compareRow = (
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
        disabled={!canUndo || sessionOpen}
        onClick={undo}
        className={`${buttonClass} flex items-center gap-1`}
        title="Undo"
      >
        <Undo2 className="w-3 h-3" />
      </button>
      <button
        type="button"
        data-testid="guided-upright-redo"
        disabled={!canRedo || sessionOpen}
        onClick={redo}
        className={`${buttonClass} flex items-center gap-1`}
        title="Redo"
      >
        <Redo2 className="w-3 h-3" />
      </button>
    </div>
  );

  if (compact) {
    return (
      <div data-testid="guided-upright-panel" data-variant="compact" className="relative space-y-1.5 px-3 py-2">
        <div className="flex items-center gap-2">
          <span className="flex items-center gap-1.5 text-[11px] font-semibold text-[color:var(--ui-text-slate100)]">
            <Crop className="h-3.5 w-3.5 text-[color:var(--ui-text-amber-400)]" />
            Guided upright
          </span>
          <span
            data-testid="guided-upright-hint"
            className="min-w-0 flex-1 truncate text-[10px] text-[color:var(--ui-text-slate400)]"
          >
            {lineLabel}
          </span>
          <button
            type="button"
            data-testid="guided-upright-details-toggle"
            aria-expanded={detailsOpen}
            aria-controls="guided-upright-details"
            onClick={() => setDetailsOpen((open) => !open)}
            className="flex min-h-[44px] min-w-[44px] items-center justify-center rounded-lg border border-[color:var(--ui-border-2b3548)] text-[10px] font-semibold text-[color:var(--ui-text-slate200)]"
          >
            <span className="mr-1">Details</span>
            <ChevronDown className={`h-3.5 w-3.5 transition-transform ${detailsOpen ? 'rotate-180' : ''}`} />
          </button>
        </div>

        <div className="flex items-stretch gap-1.5">
          {axisButtons}
          <button
            type="button"
            data-testid="guided-upright-reset"
            disabled={!guided.guides.length && !optical && !geometry.crop}
            onClick={reset}
            className={`${touchButtonClass} flex-none border-[color:var(--ui-border-2b3548)] text-[color:var(--ui-text-slate200)]`}
          >
            <RotateCcw className="h-3.5 w-3.5" /> Reset
          </button>
          <button
            type="button"
            data-testid="guided-upright-cancel"
            onClick={cancel}
            className={`${touchButtonClass} flex-none border-[color:var(--ui-border-2b3548)] text-[color:var(--ui-text-slate200)]`}
          >
            <X className="h-3.5 w-3.5" /> Cancel
          </button>
          <button
            type="button"
            data-testid="guided-upright-apply"
            disabled={guided.guides.length < 2 || !!failed}
            onClick={apply}
            className={`${touchButtonClass} flex-none border-amber-500 bg-amber-600 text-white`}
          >
            Apply
          </button>
        </div>

        {message}

        {detailsOpen && (
          <div
            id="guided-upright-details"
            data-testid="guided-upright-details"
            className="absolute inset-x-0 bottom-full z-20 max-h-[45dvh] space-y-2 overflow-y-auto rounded-t-xl border border-b-0 border-[color:var(--ui-border-303641)] bg-[var(--ui-bg-11141c)] p-3 shadow-2xl"
          >
            {metrics ?? (
              <p data-testid="guided-upright-details-empty" className="text-[10px] text-[color:var(--ui-text-slate400)]">
                Draw two lines to see the residual angle and the crop the correction keeps.
              </p>
            )}
            {approximationNote}
            {compareRow}
            {cropToggles}
          </div>
        )}
      </div>
    );
  }

  return (
    <div data-testid="guided-upright-panel" data-variant="full" className="space-y-2">
      <div className={rowClass}>
        <span className="flex items-center gap-1.5">
          <Crop className="w-3.5 h-3.5 text-[color:var(--ui-text-amber-400)]" />
          <span className="font-semibold text-[color:var(--ui-text-slate100)]">Guided upright</span>
        </span>
        <button
          type="button"
          data-testid="guided-upright-toggle"
          aria-pressed={editable}
          onClick={() => (sessionOpen ? apply() : arm())}
          className={`${buttonClass} ${editable ? activeButtonClass : ''}`}
        >
          {editable ? 'Guide lines · on' : 'Guide lines'}
        </button>
      </div>

      {axisButtons}

      {editable && (
        <p data-testid="guided-upright-hint" className="text-[10px] leading-snug text-[color:var(--ui-text-slate400)]">
          {lineLabel}
        </p>
      )}

      {message}

      <div className="flex flex-wrap gap-1">
        <button
          type="button"
          data-testid="guided-upright-apply"
          disabled={!editable || guided.guides.length < 2 || !!failed}
          onClick={apply}
          className={buttonClass}
        >
          Apply
        </button>
        <button
          type="button"
          data-testid="guided-upright-cancel"
          disabled={!sessionOpen}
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
        <button
          type="button"
          data-testid="guided-upright-details-toggle"
          aria-expanded={detailsOpen}
          aria-controls="guided-upright-details"
          onClick={() => setDetailsOpen((open) => !open)}
          className={`${buttonClass} ml-auto flex items-center gap-1`}
        >
          Details
          <ChevronDown className={`w-3 h-3 transition-transform ${detailsOpen ? 'rotate-180' : ''}`} />
        </button>
      </div>

      {detailsOpen && (
        <div id="guided-upright-details" data-testid="guided-upright-details" className="space-y-2">
          {metrics}
          {approximationNote}
          {compareRow}
          {cropToggles}
        </div>
      )}
    </div>
  );
}
