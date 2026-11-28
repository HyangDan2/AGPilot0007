import { Aperture, Crop, Layers, Thermometer } from 'lucide-react';
import { GeometryPanel } from './geometry/GeometryPanel';
import { LensBlurPanel } from './optical/LensBlurPanel';
import { DevelopPanel } from './raw/DevelopPanel';
import { MaskControls } from './masks/MasksWorkspace';
import { useEditorStore } from '../stores/editorStore';

const sectionHeader =
  'flex items-center gap-1.5 border-b border-[color:var(--ui-border-1b212c)] pb-1 text-xs font-semibold uppercase tracking-wider text-[color:var(--ui-text-amber-400)]/90';
const toggleBase =
  'rounded border px-2 py-0.5 text-[10px] normal-case tracking-normal transition-colors';

/**
 * Phase-1 editing blocks (geometry, lens blur, RAW develop, masks) shared by the
 * desktop AdjustmentPanel and the mobile tools sheet. Edit state and the commit
 * path stay in the editor store; this component only lays the blocks out.
 */
export function PhaseTools() {
  const {
    image,
    geometry,
    optical,
    setGeometry,
    setOptical,
    isCropEditing,
    setCropEditing,
    lensBlur,
    setLensBlur,
    isLensBlurDepthEditing,
    setLensBlurDepthEditing,
    rawDevelop,
    develop,
    setDevelop,
  } = useEditorStore();

  const asShot = rawDevelop?.report?.asShotTemperatureK != null
    ? { temperatureK: rawDevelop.report.asShotTemperatureK, tint: 0 }
    : null;

  return (
    <div data-testid="phase-tools" className="space-y-6">
      {image && (
        <section className="space-y-2">
          <div className={sectionHeader}>
            <Crop className="w-3.5 h-3.5" />
            <span className="flex-1">Geometry</span>
            <button
              type="button"
              data-testid="geometry-crop-toggle"
              aria-pressed={isCropEditing}
              aria-label="Toggle crop editing"
              onClick={() => setCropEditing(!isCropEditing)}
              className={`${toggleBase} ${isCropEditing ? 'border-[color:var(--ui-accent)] text-[color:var(--ui-accent)]' : 'border-[color:var(--ui-border-1e2430)] text-[color:var(--ui-text-c8cfda)] hover:border-[color:var(--ui-accent)]'}`}
            >
              Crop
            </button>
          </div>
          <GeometryPanel
            className="p-0"
            geometry={geometry}
            optical={optical}
            onGeometryChange={(patch) =>
              setGeometry({ ...useEditorStore.getState().geometry, ...patch }, false)
            }
            onOpticalChange={(next) => setOptical(next, false)}
            onCommitEnd={() => {
              const state = useEditorStore.getState();
              state.applyParameterGroups({ geometry: state.geometry, optical: state.optical });
            }}
          />
        </section>
      )}
      {image && (
        <section className="space-y-2" data-testid="lens-blur-section">
          <div className={sectionHeader}>
            <Aperture className="w-3.5 h-3.5" />
            <span className="flex-1">Lens blur</span>
            <button
              type="button"
              data-testid="lens-depth-toggle"
              aria-pressed={isLensBlurDepthEditing}
              disabled={!lensBlur.enabled}
              onClick={() => setLensBlurDepthEditing(!isLensBlurDepthEditing)}
              className={`${toggleBase} disabled:opacity-40 ${isLensBlurDepthEditing ? 'border-[color:var(--ui-accent)] text-[color:var(--ui-accent)]' : 'border-[color:var(--ui-border-1e2430)] text-[color:var(--ui-text-c8cfda)] hover:border-[color:var(--ui-accent)]'}`}
            >
              Paint depth
            </button>
          </div>
          <LensBlurPanel
            state={lensBlur}
            onChange={(patch) => {
              setLensBlur(patch);
              if (patch.enabled === false) setLensBlurDepthEditing(false);
            }}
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
      {image && (
        <section className="space-y-2">
          <div className={sectionHeader}>
            <Layers className="w-3.5 h-3.5" />
            <span className="flex-1">Masks</span>
          </div>
          <MaskControls className="max-w-full" />
        </section>
      )}
    </div>
  );
}