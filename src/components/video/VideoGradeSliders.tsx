import { useEditorStore } from '../../stores/editorStore';
import { ADJUSTMENT_DEFINITIONS } from '../../types/adjustments';

const GRADE_DEFS = ADJUSTMENT_DEFINITIONS.filter((def) => def.category === 'light' || def.category === 'color');

/** Light & Color controls for the video overlay: the same definitions and EditorStore grade as photos. */
export function VideoGradeSliders() {
  const adjustments = useEditorStore((state) => state.adjustments);
  const setAdjustment = useEditorStore((state) => state.setAdjustment);

  const reset = () => {
    const state = useEditorStore.getState();
    for (const def of GRADE_DEFS) {
      if (state.adjustments[def.key] !== def.defaultValue) state.setAdjustment(def.key, def.defaultValue);
    }
  };

  return (
    <div data-testid="video-grade-sliders" className="space-y-2">
      {GRADE_DEFS.map((def) => {
        const val = adjustments[def.key] ?? def.defaultValue;
        return (
          <div key={def.key} className="space-y-1">
            <div className="flex items-center justify-between text-[11px]">
              <span className="font-medium text-[color:var(--ui-text-slate300)]">{def.label}</span>
              <button
                type="button"
                onClick={() => setAdjustment(def.key, def.defaultValue)}
                aria-label={`Reset ${def.label} to default`}
                className="p-0 font-mono text-[10px] text-[color:var(--ui-text-slate400)]"
              >
                {val > 0 && def.defaultValue === 0 ? `+${val}` : val}
                {def.unit}
              </button>
            </div>
            <input
              data-testid={`video-slider-${def.key}`}
              aria-label={`Video ${def.label}`}
              type="range"
              min={def.min}
              max={def.max}
              step={def.step}
              value={val}
              onChange={(event) => setAdjustment(def.key, parseFloat(event.target.value))}
              className="w-full accent-amber-500"
            />
          </div>
        );
      })}
      <button type="button" data-testid="video-grade-reset" onClick={reset} className="text-[10px] text-[color:var(--ui-text-amber-400)]">
        Reset Light &amp; Color
      </button>
    </div>
  );
}