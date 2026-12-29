import { Crop, Eraser, Layers, Thermometer } from 'lucide-react';
import { CropTransformPanel } from './geometry/CropTransformPanel';
import { GuidedUprightPanel } from './geometry/GuidedUprightPanel';
import { MaskLayerPanel } from './masks/MaskLayerPanel';
import { DevelopPanel } from './raw/DevelopPanel';
import { useEditorStore } from '../stores/editorStore';
import { useSpotHealStore } from '../stores/spotHealStore';
import { isFeatureVisible } from '../config/featureVisibility';

const sectionHeader =
  'flex items-center gap-1.5 border-b border-[color:var(--ui-border-1b212c)] pb-1 text-xs font-semibold uppercase tracking-wider text-[color:var(--ui-text-amber-400)]/90';

/**
 * Photo editing tools shared by the desktop AdjustmentPanel and the mobile
 * tools sheet, so a feature cannot appear in one layout and stay missing in
 * the other.
 *
 * Lens Blur & Subject Matte lives in its own floating overlay
 * (`LensBlurOverlayPanel`) alongside Color Lab, Tone Curve and Camera Effects,
 * keeping the sidebar clean and preserving PC viewport dimensions.
 *
 * HOTFIX — Mobile Legacy UI Removal: the legacy Geometry section (crop / rotate
 * / straighten / perspective) and the legacy Local Masks section (brush /
 * linear / radial / luminance / colour range) have no renderer here; they were
 * deleted, not hidden with CSS. `FEATURE_VISIBILITY` keeps both off for every
 * layout. The geometry engine, its state contracts and recipe compatibility
 * stay intact — old recipes still load and render.
 *
 * Lens blur keeps its own subject-matte correction brush, separate from the
 * local adjustment engine.
 *
 * WO-HF-03 adds one new entry point, `Geometry`, and it contains Guided Upright
 * only: the legacy crop/rotate/straighten/perspective controls stay deleted and
 * `FEATURE_VISIBILITY.geometry` stays false.
 */
export function PhaseTools() {
  const { image, rawDevelop, develop, setDevelop } = useEditorStore();
  const healEditing = useSpotHealStore((s) => s.editing);
  const spotCount = useSpotHealStore((s) => s.state.spots.length);

  const asShot = rawDevelop?.report?.asShotTemperatureK != null
    ? { temperatureK: rawDevelop.report.asShotTemperatureK, tint: 0 }
    : null;

  if (!image) {
    return null;
  }

  return (
    <div data-testid="phase-tools" className="space-y-6">
      {isFeatureVisible('guidedUpright') && (
        <section className="space-y-2" data-testid="geometry-section">
          <div className={sectionHeader}>
            <Crop className="w-3.5 h-3.5" />
            <span className="flex-1">Geometry</span>
          </div>
          <CropTransformPanel />
          <GuidedUprightPanel />
        </section>
      )}
      {isFeatureVisible('localMasksV2') && (
        <section className="space-y-2" data-testid="mask-layer-section">
          <div className={sectionHeader}>
            <Layers className="w-3.5 h-3.5" />
            <span className="flex-1">Local masks</span>
          </div>
          <MaskLayerPanel />
        </section>
      )}
      <section className="space-y-2" data-testid="retouch-section">
        <div className={sectionHeader}>
          <Eraser className="w-3.5 h-3.5" />
          <span className="flex-1">Retouch</span>
          {spotCount > 0 && (
            <span className="text-[10px] font-mono text-[color:var(--ui-text-slate400)]">
              {spotCount}
            </span>
          )}
        </div>
        <button
          type="button"
          data-testid="spot-heal-toggle"
          aria-pressed={healEditing}
          onClick={() => useSpotHealStore.getState().setEditing(!healEditing)}
          title="Toggle Spot Heal / Clone brush (Q)"
          className={`flex w-full items-center justify-center gap-1.5 rounded border px-2.5 py-1.5 text-[11px] font-medium transition-colors cursor-pointer ${
            healEditing
              ? 'border-[color:var(--ui-text-amber-400)] bg-[color:var(--ui-bg-1a1f29)] text-[color:var(--ui-text-amber-300)]'
              : 'border-[color:var(--ui-border-2b3548)] text-[color:var(--ui-text-slate200)] hover:border-[color:var(--ui-text-amber-400)]'
          }`}
        >
          <Eraser className="h-3.5 w-3.5" />
          <span>Spot Heal (Q)</span>
        </button>
      </section>
      {rawDevelop && develop && isFeatureVisible('rawDevelop') && (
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
