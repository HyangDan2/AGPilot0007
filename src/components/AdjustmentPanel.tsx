import {SharpeningControls} from './Sharpening';
import { HistogramPanel } from './HistogramPanel';
import { ProDevelopPanel } from './ProDevelopPanel';
import { ColorMixerButton } from './ColorMixer';
import { ToneCurveButton } from './ToneCurve';
import { CameraEffectsButton } from './CameraEffects';
import { LensBlurButton } from './optical/LensBlurOverlayPanel';
import { PhaseTools } from './PhaseTools';
import { ResetValueButton, RESET_VALUE_HINT } from './ResetValueButton';
import React, { useState } from 'react';
import { useEditorStore } from '../stores/editorStore';
import { ADJUSTMENT_DEFINITIONS, AdjustmentCategory, CATEGORY_LABELS } from '../types/adjustments';
import { Sun, Droplets, Sparkles, Sliders, X, ChevronDown, ChevronRight } from 'lucide-react';

const CATEGORY_ICONS: Record<AdjustmentCategory, React.ReactNode> = {
  film: <Sliders className="w-3.5 h-3.5" />,
  light: <Sun className="w-3.5 h-3.5" />,
  color: <Droplets className="w-3.5 h-3.5" />,
  texture: <Sparkles className="w-3.5 h-3.5" />,
};

interface AdjustmentPanelProps {
  onClose?: () => void;
}

export const AdjustmentPanel: React.FC<AdjustmentPanelProps> = ({ onClose }) => {
  const {
    adjustments,
    setAdjustment,
    resetAdjustments,
  } = useEditorStore();

  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
  const toggleSection = (cat: string) =>
    setCollapsed((prev) => ({ ...prev, [cat]: !prev[cat] }));

  const categories: AdjustmentCategory[] = ['light', 'color', 'texture'];

  return (
    <aside className="w-[310px] bg-[var(--ui-bg-0d0f14)] border-l border-[color:var(--ui-border-1e232d)] flex flex-col h-full flex-shrink-0 select-none overflow-hidden">
      {/* Header */}
      <div data-testid="adjustment-panel-header" onClick={e => { if (onClose && !(e.target as HTMLElement).closest('button')) onClose(); }} className={`px-3 py-3 border-b border-[color:var(--ui-border-1c222c)] flex items-center justify-between flex-shrink-0 ${onClose ? 'cursor-pointer' : ''}`}>
        <div className="flex flex-1 items-center gap-1 min-w-0">
          <h2 aria-label="Manual Adjustments" className="min-w-0 flex-1 truncate text-[10px] font-semibold uppercase tracking-wider text-[color:var(--ui-text-slate200)]">
            {onClose ? <button type="button" onClick={onClose} aria-label="Collapse adjustments" title="Collapse adjustments" className="flex min-w-0 w-full items-center gap-1 text-left uppercase tracking-wider hover:text-[color:var(--ui-text-slate100)] cursor-pointer"><span className="truncate">Adjustments</span><ChevronDown aria-hidden="true" className="w-4 h-4 text-[color:var(--ui-text-amber-400)]" /></button> : 'Adjustments'}
          </h2>
          <ColorMixerButton onOpen={onClose} />
          <ToneCurveButton onOpen={onClose} />
          <CameraEffectsButton onOpen={onClose} />
          <LensBlurButton onOpen={onClose} />
        </div>
        <div className="ml-2 flex shrink-0 items-center space-x-2">
          <button
            onClick={resetAdjustments}
            className="whitespace-nowrap text-[10px] text-[color:var(--ui-text-amber-400)]/90 hover:text-[color:var(--ui-text-amber-300)] font-mono transition-colors cursor-pointer"
          >
            Reset All
          </button>
          {onClose && (
            <button
              onClick={onClose}
              className="p-1 rounded hover:bg-[var(--ui-bg-1a202b)] text-[color:var(--ui-text-slate400)] hover:text-[color:var(--ui-text-slate100)] transition-colors"
              title="Close panel"
            >
              <X className="w-4 h-4" />
            </button>
          )}
        </div>
      </div>

      {/* Persistent Docked Histogram */}
      <div className="px-3 pt-2.5 pb-1 border-b border-[color:var(--ui-border-1c222c)] flex-shrink-0">
        <HistogramPanel />
      </div>

      {/* Adjustments Content */}
      <div className="flex-1 overflow-y-auto p-4 space-y-5 min-h-0">
        <p className="text-[10px] text-[color:var(--ui-text-slate400)]">{RESET_VALUE_HINT}</p>
        <PhaseTools />
        {categories.map((cat) => {
          const items = ADJUSTMENT_DEFINITIONS.filter((d) => d.category === cat && d.key !== 'sharpness');
          const isCollapsed = !!collapsed[cat];
          return (
            <section key={cat} className="space-y-3">
              <button
                type="button"
                aria-expanded={!isCollapsed}
                onClick={() => toggleSection(cat)}
                className="w-full flex items-center space-x-1.5 text-xs font-semibold text-[color:var(--ui-text-amber-400)]/90 uppercase tracking-wider pb-1 border-b border-[color:var(--ui-border-1b212c)] cursor-pointer hover:text-[color:var(--ui-text-amber-300)] transition-colors"
              >
                {CATEGORY_ICONS[cat]}
                <span className="flex-1 text-left">{CATEGORY_LABELS[cat]}</span>
                {isCollapsed ? <ChevronRight className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />}
              </button>

              {!isCollapsed && (
              <div className="space-y-3">
                {cat==='texture'&&<SharpeningControls />}
                {items.map((def) => {
                  const val = adjustments[def.key] ?? def.defaultValue;
                  return (
                    <div key={def.key} className="space-y-1">
                      <div className="flex items-center justify-between text-xs">
                        <span
                          className="text-[color:var(--ui-text-slate300)] font-medium"
                        >
                          {def.label}
                        </span>
                        <ResetValueButton
                          type="button"
                          onClick={() => setAdjustment(def.key, def.defaultValue)}
                          aria-label={`Reset ${def.label} to default`}
                          className="p-0 rounded-sm font-mono text-[11px] text-[color:var(--ui-text-slate400)] hover:bg-amber-500/10 hover:text-[color:var(--ui-text-amber-300)] focus-visible:outline-2 focus-visible:outline-amber-400 cursor-pointer touch-manipulation transition-colors"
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
        <ProDevelopPanel />
      </div>
    </aside>
  );
};
