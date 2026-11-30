import { Aperture, Thermometer } from 'lucide-react';
import { LensBlurPanel } from './optical/LensBlurPanel';
import { DevelopPanel } from './raw/DevelopPanel';
import { useEditorStore } from '../stores/editorStore';

const sectionHeader =
  'flex items-center gap-1.5 border-b border-[color:var(--ui-border-1b212c)] pb-1 text-xs font-semibold uppercase tracking-wider text-[color:var(--ui-text-amber-400)]/90';

/**
 * Phase-1 editing blocks shared by the desktop AdjustmentPanel and the mobile
 * tools sheet.
 *
 * WO-HF-01.3: the legacy Geometry panel (crop / rotate / straighten /
 * perspective) and the legacy Local Masks panel (brush / linear / radial /
 * luminance / color range) are no longer rendered in either layout. The
 * geometry engine, its state contracts and recipe compatibility stay intact —
 * old recipes still load and render, only the entry points are hidden.
 * Lens blur keeps its own subject-matte correction brush, separate from the
 * local adjustment engine.
 */
export function PhaseTools() {
  const { image, lensBlur, setLensBlur, rawDevelop, develop, setDevelop } = useEditorStore();

  const asShot = rawDevelop?.report?.asShotTemperatureK != null
    ? { temperatureK: rawDevelop.report.asShotTemperatureK, tint: 0 }
    : null;

  return (
    <div data-testid="phase-tools" className="space-y-6">
      {image && (
        <section className="space-y-2" data-testid="lens-blur-section">
          <div className={sectionHeader}>
            <Aperture className="w-3.5 h-3.5" />
            <span className="flex-1">Lens blur</span>
          </div>
          <LensBlurPanel
            state={lensBlur}
            onChange={(patch) => {
              setLensBlur(patch, false);
              if (patch.enabled === false) useEditorStore.getState().setLensBlurDepthEditing(false);
            }}
            onCommitStart={() => setLensBlur({}, false)}
            onCommitEnd={() => setLensBlur({}, true)}
          />
        </section>
      )}
      {image && rawDevelop && develop && (
        <section className="space-y-2" data-testid="develop-section">
          <div className={sectionHeader}>
            <Thermometer className="w-3.5 h-3.5" />
            <span className="flex-1">RAW develop</span>
          </div>
          <DevelopPanel state={develop} asShot={asShot} onChange={setDevelop} />
        </section>
      )}
    </div>
  );
}
