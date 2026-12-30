import { SharpeningControls } from './Sharpening';
import { HistogramPanel } from './HistogramPanel';
import { ProDevelopPanel } from './ProDevelopPanel';
import { ColorMixerButton } from './ColorMixer';
import { ToneCurveButton } from './ToneCurve';
import { CameraEffectsButton } from './CameraEffects';
import { LensBlurButton } from './optical/LensBlurOverlayPanel';
import { PhaseTools } from './PhaseTools';
import { ResetValueButton } from './ResetValueButton';
import React, { useState } from 'react';
import { useEditorStore } from '../stores/editorStore';
import { ADJUSTMENT_DEFINITIONS, AdjustmentCategory, CATEGORY_LABELS } from '../types/adjustments';
import { Sun, Droplets, Sparkles, Sliders, Crop, Layers, X, ChevronDown, ChevronRight } from 'lucide-react';

type InspectorTab = 'all' | 'light' | 'color' | 'crop' | 'mask' | 'detail';

const CATEGORY_ICONS: Record<AdjustmentCategory, React.ReactNode> = {
  film: <Sliders className="w-3.5 h-3.5" />,
  light: <Sun className="w-3.5 h-3.5" />,
  color: <Droplets className="w-3.5 h-3.5" />,
  texture: <Sparkles className="w-3.5 h-3.5" />,
};

const RAIL_ITEMS: ReadonlyArray<{
  id: InspectorTab;
  label: string;
  title: string;
  icon: React.ReactNode;
}> = [
  { id: 'all', label: 'All', title: 'All Controls', icon: <Sliders className="w-3.5 h-3.5" /> },
  { id: 'light', label: 'Light', title: 'Histogram, Light & Presence', icon: <Sun className="w-3.5 h-3.5" /> },
  { id: 'color', label: 'Color', title: 'Histogram, Color Balance & Grading', icon: <Droplets className="w-3.5 h-3.5" /> },
  { id: 'crop', label: 'Crop', title: 'Crop & Transform + Guided Upright', icon: <Crop className="w-3.5 h-3.5" /> },
  { id: 'mask', label: 'Mask', title: 'Local Masks & Spot Heal', icon: <Layers className="w-3.5 h-3.5" /> },
  { id: 'detail', label: 'Detail', title: 'Sharpening, Grain, Vignette & Denoise', icon: <Sparkles className="w-3.5 h-3.5" /> },
];

interface AdjustmentPanelProps {
  onClose?: () => void;
}

export const AdjustmentPanel: React.FC<AdjustmentPanelProps> = ({ onClose }) => {
  const {
    adjustments,
    setAdjustment,
    resetAdjustments,
  } = useEditorStore();

  const [activeTab, setActiveTab] = useState<InspectorTab>('all');
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
  const toggleSection = (cat: string) =>
    setCollapsed((prev) => ({ ...prev, [cat]: !prev[cat] }));

  const handleSelectTab = (tab: InspectorTab) => {
    setActiveTab((prev) => (tab === 'all' ? 'all' : prev === tab ? 'all' : tab));
  };

  const showHistogram = activeTab === 'all' || activeTab === 'light' || activeTab === 'color';
  const showPhaseTools = activeTab === 'all' || activeTab === 'crop' || activeTab === 'mask';
  const showProDevelop =
    activeTab === 'all' || activeTab === 'light' || activeTab === 'color' || activeTab === 'detail';

  const visibleCategories: AdjustmentCategory[] =
    activeTab === 'all'
      ? ['light', 'color', 'texture']
      : activeTab === 'light'
        ? ['light']
        : activeTab === 'color'
          ? ['color']
          : activeTab === 'detail'
            ? ['texture']
            : [];

  const phaseToolsClassName =
    activeTab === 'crop'
      ? '[&_[data-testid=phase-tools]]:space-y-3 [&_[data-testid=mask-layer-section]]:hidden [&_[data-testid=retouch-section]]:hidden [&_[data-testid=develop-section]]:hidden'
      : activeTab === 'mask'
        ? '[&_[data-testid=phase-tools]]:space-y-3 [&_[data-testid=geometry-section]]:hidden [&_[data-testid=develop-section]]:hidden'
        : '[&_[data-testid=phase-tools]]:space-y-3';

  const proDevelopClassName =
    activeTab === 'light'
      ? '[&_[data-testid=pro-develop-panel]]:space-y-3 [&_[data-testid=pro-develop-section-colorGrading]]:hidden [&_[data-testid=pro-develop-section-denoise]]:hidden [&_[data-testid=pro-develop-section-postCropVignette]]:hidden'
      : activeTab === 'color'
        ? '[&_[data-testid=pro-develop-panel]]:space-y-3 [&_[data-testid=pro-develop-section-presence]]:hidden [&_[data-testid=pro-develop-section-denoise]]:hidden [&_[data-testid=pro-develop-section-postCropVignette]]:hidden'
        : activeTab === 'detail'
          ? '[&_[data-testid=pro-develop-panel]]:space-y-3 [&_[data-testid=pro-develop-section-presence]]:hidden [&_[data-testid=pro-develop-section-colorGrading]]:hidden'
          : '[&_[data-testid=pro-develop-panel]]:space-y-3';

  return (
    <aside className="w-[298px] bg-[var(--ui-bg-0d0f14)] border-l border-[color:var(--ui-border-1e232d)] flex h-full flex-shrink-0 select-none overflow-hidden">
      {/* Main Inspector Column */}
      <div className="flex-1 min-w-0 flex flex-col h-full overflow-hidden">
        {/* Header */}
        <div
          data-testid="adjustment-panel-header"
          onClick={(e) => {
            if (onClose && !(e.target as HTMLElement).closest('button')) onClose();
          }}
          className={`px-2.5 py-2 border-b border-[color:var(--ui-border-1c222c)] space-y-1.5 flex-shrink-0 ${
            onClose ? 'cursor-pointer' : ''
          }`}
        >
          <div className="flex items-center justify-between gap-2">
            <h2
              aria-label="Manual Adjustments"
              className="min-w-0 flex-1 truncate text-[10px] font-semibold uppercase tracking-wider text-[color:var(--ui-text-slate200)]"
            >
              {onClose ? (
                <button
                  type="button"
                  onClick={onClose}
                  aria-label="Collapse adjustments"
                  title="Collapse adjustments"
                  className="flex min-w-0 w-full items-center gap-1 text-left uppercase tracking-wider hover:text-[color:var(--ui-text-slate100)] cursor-pointer"
                >
                  <span className="truncate">Adjustments</span>
                  <ChevronDown aria-hidden="true" className="w-3.5 h-3.5 text-[color:var(--ui-text-amber-400)] shrink-0" />
                </button>
              ) : (
                'Adjustments'
              )}
            </h2>
            <div className="flex shrink-0 items-center gap-1.5">
              <button
                type="button"
                onClick={resetAdjustments}
                className="whitespace-nowrap text-[10px] text-[color:var(--ui-text-amber-400)]/90 hover:text-[color:var(--ui-text-amber-300)] font-mono transition-colors cursor-pointer"
              >
                Reset All
              </button>
              {onClose && (
                <button
                  type="button"
                  onClick={onClose}
                  className="p-0.5 rounded hover:bg-[var(--ui-bg-1a202b)] text-[color:var(--ui-text-slate400)] hover:text-[color:var(--ui-text-slate100)] transition-colors"
                  title="Close panel"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              )}
            </div>
          </div>

          <div className="flex items-center justify-between gap-1">
            <span className="text-[9px] font-mono uppercase tracking-wider text-[color:var(--ui-text-slate500)]">
              Lab
            </span>
            <div className="flex items-center gap-1">
              <ColorMixerButton onOpen={onClose} />
              <ToneCurveButton onOpen={onClose} />
              <CameraEffectsButton onOpen={onClose} />
              <LensBlurButton onOpen={onClose} />
            </div>
          </div>
        </div>

        {/* Docked Histogram (Visible in All, Light, Color) */}
        {showHistogram && (
          <div className="flex-shrink-0">
            <HistogramPanel />
          </div>
        )}

        {/* Adjustments Content */}
        <div className="flex-1 overflow-y-auto px-2.5 py-2 space-y-3 min-h-0 tabular-nums">
          {showPhaseTools && (
            <div className={phaseToolsClassName}>
              <PhaseTools />
            </div>
          )}

          {visibleCategories.map((cat) => {
            const items = ADJUSTMENT_DEFINITIONS.filter((d) => d.category === cat && d.key !== 'sharpness');
            const isCollapsed = activeTab === 'all' ? !!collapsed[cat] : false;
            return (
              <section key={cat} className="space-y-2">
                <button
                  type="button"
                  aria-expanded={!isCollapsed}
                  onClick={() => (activeTab === 'all' ? toggleSection(cat) : undefined)}
                  className={`w-full flex items-center space-x-1.5 text-[11px] font-semibold text-[color:var(--ui-text-amber-400)]/90 uppercase tracking-wider pb-1 border-b border-[color:var(--ui-border-1b212c)] transition-colors ${
                    activeTab === 'all' ? 'cursor-pointer hover:text-[color:var(--ui-text-amber-300)]' : 'cursor-default'
                  }`}
                >
                  {CATEGORY_ICONS[cat]}
                  <span className="flex-1 text-left">{CATEGORY_LABELS[cat]}</span>
                  {activeTab === 'all' &&
                    (isCollapsed ? <ChevronRight className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />)}
                </button>

                {!isCollapsed && (
                  <div className="space-y-2">
                    {cat === 'texture' && <SharpeningControls />}
                    {items.map((def) => {
                      const val = adjustments[def.key] ?? def.defaultValue;
                      return (
                        <div key={def.key} className="space-y-0.5">
                          <div className="flex items-center justify-between text-[11px]">
                            <span className="text-[color:var(--ui-text-slate300)] font-medium">
                              {def.label}
                            </span>
                            <ResetValueButton
                              type="button"
                              onClick={() => setAdjustment(def.key, def.defaultValue)}
                              aria-label={`Reset ${def.label} to default`}
                              className="p-0 rounded-sm font-mono text-[11px] tabular-nums text-[color:var(--ui-text-slate400)] hover:bg-amber-500/10 hover:text-[color:var(--ui-text-amber-300)] focus-visible:outline-2 focus-visible:outline-amber-400 cursor-pointer touch-manipulation transition-colors"
                            >
                              {val > 0 && def.defaultValue === 0 ? `+${val}` : val}
                              {def.unit}
                            </ResetValueButton>
                          </div>
                          <input
                            type="range"
                            aria-label={def.label}
                            data-testid={`slider-${def.key}`}
                            min={def.min}
                            max={def.max}
                            step={def.step}
                            value={val}
                            onChange={(e) =>
                              setAdjustment(def.key, parseFloat(e.target.value))
                            }
                            className="w-full accent-amber-500 cursor-pointer"
                          />
                        </div>
                      );
                    })}
                  </div>
                )}
              </section>
            );
          })}

          {showProDevelop && (
            <div className={proDevelopClassName}>
              <ProDevelopPanel />
            </div>
          )}
        </div>
      </div>

      {/* 38px Right Tool Rail */}
      <nav
        data-testid="inspector-rail"
        aria-label="Inspector tool rail"
        className="w-[38px] flex-shrink-0 border-l border-[color:var(--ui-border-1c222c)] bg-[var(--ui-bg-0b0e14)] flex flex-col items-center py-1.5 gap-1"
      >
        {RAIL_ITEMS.map((item) => {
          const isActive = activeTab === item.id;
          return (
            <button
              key={item.id}
              type="button"
              data-testid={`inspector-rail-${item.id}`}
              aria-pressed={isActive}
              aria-label={item.title}
              title={item.title}
              onClick={() => handleSelectTab(item.id)}
              className={`w-[30px] py-1.5 rounded flex flex-col items-center justify-center gap-0.5 border transition-colors cursor-pointer ${
                isActive
                  ? 'bg-amber-500/15 border-amber-500/50 text-[color:var(--ui-text-amber-300)]'
                  : 'border-transparent text-[color:var(--ui-text-slate400)] hover:bg-[var(--ui-bg-161c28)] hover:text-[color:var(--ui-text-slate200)]'
              }`}
            >
              {item.icon}
              <span className="text-[8px] font-mono uppercase tracking-tight leading-none">
                {item.label}
              </span>
            </button>
          );
        })}
      </nav>
    </aside>
  );
};
