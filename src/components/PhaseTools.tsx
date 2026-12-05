import { Aperture, Crop, Layers, Thermometer } from 'lucide-react';
import { LensBlurPanel } from './optical/LensBlurPanel';
import { GuidedUprightPanel } from './geometry/GuidedUprightPanel';
import { MaskLayerPanel } from './masks/MaskLayerPanel';
import { DevelopPanel } from './raw/DevelopPanel';
import { useEditorStore } from '../stores/editorStore';
import { isFeatureVisible } from '../config/featureVisibility';

const sectionHeader =
  'flex items-center gap-1.5 border-b border-[color:var(--ui-border-1b212c)] pb-1 text-xs font-semibold uppercase tracking-wider text-[color:var(--ui-text-amber-400)]/90';

/**
 * Photo editing tools shared by the desktop AdjustmentPanel and the mobile
 * tools sheet, so a feature cannot appear in one layout and stay missing in
 * the other.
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
  const { image, lensBlur, setLensBlur, rawDevelop, develop, setDevelop } = useEditorStore();

  const asShot = rawDevelop?.report?.asShotTemperatureK != null
    ? { temperatureK: rawDevelop.report.asShotTemperatureK, tint: 0 }
    : null;

  return (
    <div data-testid="phase-tools" className="space-y-6">
      {image && isFeatureVisible('guidedUpright') && (
        <section className="space-y-2" data-testid="geometry-section">
          <div className={sectionHeader}>
            <Crop className="w-3.5 h-3.5" />
            <span className="flex-1">Geometry</span>
          </div>
          <GuidedUprightPanel />
        </section>
      )}
      {image && isFeatureVisible('localMasksV2') && (
        <section className="space-y-2" data-testid="mask-layer-section">
          <div className={sectionHeader}>
            <Layers className="w-3.5 h-3.5" />
            <span className="flex-1">Local masks</span>
          </div>
          <MaskLayerPanel />
        </section>
      )}
      {image && isFeatureVisible('subjectMatteLensBlur') && (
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
      {image && rawDevelop && develop && isFeatureVisible('rawDevelop') && (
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
