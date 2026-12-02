import { Thermometer } from 'lucide-react';
import { DevelopPanel } from './raw/DevelopPanel';
import { useEditorStore } from '../stores/editorStore';
import { isFeatureVisible } from '../config/featureVisibility';

const sectionHeader =
  'flex items-center gap-1.5 border-b border-[color:var(--ui-border-1b212c)] pb-1 text-xs font-semibold uppercase tracking-wider text-[color:var(--ui-text-amber-400)]/90';

/**
 * Photo editing tools shared by the desktop AdjustmentPanel and the mobile
 * tools sheet. Lens Blur & Subject Matte now lives in its own floating overlay
 * (`LensBlurOverlayPanel`) alongside Color Lab, Tone Curve and Camera Effects,
 * keeping the sidebar clean and preserving PC viewport dimensions.
 */
export function PhaseTools() {
  const { image, rawDevelop, develop, setDevelop } = useEditorStore();

  const asShot = rawDevelop?.report?.asShotTemperatureK != null
    ? { temperatureK: rawDevelop.report.asShotTemperatureK, tint: 0 }
    : null;

  if (!image || !rawDevelop || !develop || !isFeatureVisible('rawDevelop')) {
    return null;
  }

  return (
    <div data-testid="phase-tools" className="space-y-6">
      <section className="space-y-2" data-testid="develop-section">
        <div className={sectionHeader}>
          <Thermometer className="w-3.5 h-3.5" />
          <span className="flex-1">RAW develop</span>
        </div>
        <DevelopPanel state={develop} asShot={asShot} onChange={setDevelop} />
      </section>
    </div>
  );
}
