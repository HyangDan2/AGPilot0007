import { SharpeningControls } from './Sharpening';
import { ColorMixerButton } from './ColorMixer';
import { ToneCurveButton, CurveToolbar } from './ToneCurve';
import { CameraEffectsButton } from './CameraEffects';
import { LensBlurButton } from './optical/LensBlurOverlayPanel';
import { FilterSetCard } from './FilterSet';
import { PhaseTools } from './PhaseTools';
import { GuidedUprightPanel } from './geometry/GuidedUprightPanel';
import { MaskLayerPanel } from './masks/MaskLayerPanel';
import { useMaskLayerUiStore } from '../stores/maskLayerStore';
import { ResetValueButton } from './ResetValueButton';
import React, { useState, useEffect, useRef } from 'react';
import { useEditorStore } from '../stores/editorStore';
import { FILM_LIST, FILM_PROFILES } from '../films/registry';
import { ADJUSTMENT_DEFINITIONS, AdjustmentCategory } from '../types/adjustments';
import { Sliders, Sun, Droplets, Sparkles, ChevronUp, ChevronDown, RotateCcw, Wrench, X } from 'lucide-react';
import { MargarineCard } from './MargarineCard';
import { getMargarinePreset } from '../presets/margarine';
import { getAssetUrl } from '../utils/assets';

type MobileTab = AdjustmentCategory | 'tools';

const DEFAULT_ACTIVE_PARAM: Record<AdjustmentCategory, string> = {
  film: 'filmStrength',
  light: 'exposure',
  color: 'temperature',
  texture: 'grain',
};

const CATEGORY_ICONS: Record<AdjustmentCategory, React.ReactNode> = {
  film: <Sliders className="w-3 h-3 shrink-0" />,
  light: <Sun className="w-3 h-3 shrink-0" />,
  color: <Droplets className="w-3 h-3 shrink-0" />,
  texture: <Sparkles className="w-3 h-3 shrink-0" />,
};

export const MobileControls: React.FC = () => {
  const {
    activeFilmId,
    activePresetId,
    isMargarineOpen,
    isFilterSetOpen,
    setFilm,
    adjustments,
    setAdjustment,
    resetAdjustments,
    sharpening,
  } = useEditorStore();

  const [isOpen, setIsOpen] = useState(false);
  const [activeTab, setActiveTab] = useState<MobileTab>('light');
  const [activeParamByTab, setActiveParamByTab] = useState<Record<AdjustmentCategory, string>>(DEFAULT_ACTIVE_PARAM);

  // User-purpose labels: Film strength, Light, Color, Detail (texture tools), Tools.
  const tabs: { id: MobileTab; label: string; icon: React.ReactNode }[] = [
    { id: 'film', label: 'Film', icon: CATEGORY_ICONS.film },
    { id: 'light', label: 'Light', icon: CATEGORY_ICONS.light },
    { id: 'color', label: 'Color', icon: CATEGORY_ICONS.color },
    { id: 'texture', label: 'Detail', icon: CATEGORY_ICONS.texture },
    { id: 'tools', label: 'Tools', icon: <Wrench className="w-3 h-3 shrink-0" /> },
  ];
  const activeItems = activeTab !== 'tools'
    ? ADJUSTMENT_DEFINITIONS.filter((d) => d.category === activeTab && d.key !== 'sharpness')
    : [];
  const selectedParamKey = activeTab !== 'tools' ? activeParamByTab[activeTab] : '';
  const activeDef = activeTab !== 'tools' && !(activeTab === 'texture' && selectedParamKey === 'sharpening')
    ? (activeItems.find((d) => d.key === selectedParamKey) ?? activeItems[0])
    : undefined;
  const currentProfile = getMargarinePreset(activePresetId) || FILM_PROFILES[activeFilmId];
  const toggleRef = useRef<HTMLButtonElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const swipeStart = useRef<number | null>(null);
  const closeSheet = () => { setIsOpen(false); toggleRef.current?.focus(); };
  const openTools = () => { setActiveTab('tools'); setIsOpen(true); };
  useEffect(() => {
    if (!isOpen) return;
    closeRef.current?.focus();
    const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape') { setIsOpen(false); toggleRef.current?.focus(); } };
    const media = window.matchMedia('(min-width: 768px)');
    const onResize = () => { if (media.matches) setIsOpen(false); };
    window.addEventListener('keydown', onKey);
    media.addEventListener('change', onResize);
    return () => { window.removeEventListener('keydown', onKey); media.removeEventListener('change', onResize); };
  }, [isOpen]);
  const isLensBlurDepthEditing = useEditorStore((state) => state.isLensBlurDepthEditing);
  useEffect(() => { if (isMargarineOpen || isFilterSetOpen || isLensBlurDepthEditing) setIsOpen(false); }, [isMargarineOpen, isFilterSetOpen, isLensBlurDepthEditing]);

  // WO-HF-03.1 — dedicated Upright editing mode. While the tool is open the
  // adjustment sheet is gone and the photo owns the screen: the bottom area is
  // a slim bar in normal flow, so it shrinks the photo instead of covering it
  // and the guide lines stay fully visible.
  const uprightEditing = useEditorStore((s) => s.guidedUpright.active || s.guidedUprightSession !== null);
  useEffect(() => { if (uprightEditing) setIsOpen(false); }, [uprightEditing]);

  // WO-HF-04 — same dedicated editing mode for local masks: the sheet is gone,
  // the bottom area is a slim bar in normal flow and the photo keeps its height.
  const maskEditing = useMaskLayerUiStore((s) => s.editing);
  useEffect(() => { if (maskEditing) setIsOpen(false); }, [maskEditing]);

  if (maskEditing) {
    return (
      <div
        data-testid="mobile-mask-editor"
        className="flex flex-col bg-[var(--ui-bg-0e1117)] border-t border-[color:var(--ui-border-1d232f)] z-30 flex-shrink-0 select-none pb-[env(safe-area-inset-bottom)] shadow-2xl"
      >
        <MaskLayerPanel variant="compact" />
      </div>
    );
  }

  if (uprightEditing) {
    return (
      <div
        data-testid="mobile-upright-editor"
        className="flex flex-col bg-[var(--ui-bg-0e1117)] border-t border-[color:var(--ui-border-1d232f)] z-30 flex-shrink-0 select-none pb-[env(safe-area-inset-bottom)] shadow-2xl"
      >
        <GuidedUprightPanel variant="compact" />
      </div>
    );
  }

  return (
    <div
      data-testid="mobile-controls"
      className="flex flex-col bg-[var(--ui-bg-0e1117)] border-t border-[color:var(--ui-border-1d232f)] z-30 flex-shrink-0 select-none pb-[env(safe-area-inset-bottom)] shadow-2xl"
    >
      {/* Slim Horizontal Film Carousel */}
      <div data-testid="filter-area" className="relative">
        <div className="absolute z-30 inset-x-3 top-1/2 -translate-y-1/2"><CurveToolbar /></div>
        <div className="py-1 px-2 overflow-x-auto flex items-center space-x-1.5 border-b border-[color:var(--ui-border-1a202c)] scrollbar-none">
          {FILM_LIST.map((profile) => {
            const isSelected = activeFilmId === profile.id && !activePresetId;
            const thumbUrl = getAssetUrl(`thumbnails/${profile.id}.jpg`);

            return (
              <button
                key={profile.id}
                onClick={() => setFilm(profile.id)}
                className={`flex-shrink-0 h-10 flex items-center gap-1.5 px-1.5 pr-2.5 rounded-lg border text-left transition-all ${
                  isSelected
                    ? 'bg-amber-600/20 border-amber-500/80 text-[color:var(--ui-text-amber-300)] ring-1 ring-amber-500/50'
                    : 'bg-[var(--ui-bg-141822)] border-[color:var(--ui-border-222938)] text-[color:var(--ui-text-slate300)] hover:bg-[var(--ui-bg-181d2a)]'
                }`}
              >
                <div className="w-7 h-7 rounded overflow-hidden bg-[var(--ui-bg-181d26)] border border-[color:var(--ui-border-2b3548)] flex-shrink-0 relative flex items-center justify-center">
                  <span className="text-[8px] font-mono text-[color:var(--ui-text-slate500)] select-none">FS</span>
                  <img
                    src={thumbUrl}
                    alt={profile.name}
                    className="absolute inset-0 w-full h-full object-cover"
                    loading="lazy"
                    onError={(e) => {
                      (e.currentTarget as HTMLElement).style.display = 'none';
                    }}
                  />
                </div>
                <div className="min-w-0 flex items-center gap-1">
                  <span className="text-[9px] font-mono font-bold text-[color:var(--ui-text-amber-400)]">
                    {profile.id}
                  </span>
                  <span className="text-xs font-bold whitespace-nowrap">{profile.name}</span>
                </div>
              </button>
            );
          })}
          <MargarineCard compact />
          <FilterSetCard compact />
        </div>
      </div>

      {/* Compact Expand/Collapse Toggle Bar */}
      <div className="flex shrink-0 h-11 items-center justify-between px-2.5 bg-[var(--ui-bg-121620)] border-b border-[color:var(--ui-border-1b212d)]">
        <button
          ref={toggleRef}
          aria-expanded={isOpen}
          aria-controls="mobile-adjustment-sheet"
          onClick={() => setIsOpen(!isOpen)}
          className="min-w-0 flex-1 flex items-center justify-center gap-1.5 text-xs font-semibold text-[color:var(--ui-text-slate300)] hover:text-[color:var(--ui-text-slate100)]"
        >
          <Sliders className="w-3.5 h-3.5 shrink-0 text-[color:var(--ui-text-amber-400)]" />
          <span className="truncate">Adjustments ({currentProfile?.name})</span>
          {isOpen ? <ChevronDown className="w-4 h-4 shrink-0 text-[color:var(--ui-text-amber-400)]" /> : <ChevronUp className="w-4 h-4 shrink-0 text-[color:var(--ui-text-amber-400)]" />}
        </button>
        {!isOpen && (
          <>
            <button
              type="button"
              data-testid="mobile-tools-open"
              aria-label="Open editing tools"
              onClick={openTools}
              className="mr-1 flex h-8 shrink-0 items-center gap-1 rounded-full border border-[color:var(--ui-border-2b3548)] px-2 text-[10px] font-semibold text-[color:var(--ui-text-slate200)] touch-manipulation"
            >
              <Wrench className="w-3.5 h-3.5 text-[color:var(--ui-text-amber-400)]" />
              Tools
            </button>
            <ColorMixerButton onOpen={() => setIsOpen(false)} />
            <ToneCurveButton onOpen={() => setIsOpen(false)} />
            <CameraEffectsButton onOpen={() => setIsOpen(false)} />
            <LensBlurButton onOpen={() => setIsOpen(false)} />
          </>
        )}
      </div>

      {/* Expandable 1-Slider Focus Tray (max 30dvh) / Tools Sheet (max 42dvh) */}
      {isOpen && (
        <section
          id="mobile-adjustment-sheet"
          aria-label="Photo adjustments"
          data-testid="adjustment-sheet"
          className="adjustment-sheet fixed inset-x-0 bottom-0 z-40 bg-[var(--ui-bg-0d0f14)]/92 backdrop-blur-md border-t border-[color:var(--ui-border-303641)] rounded-t-2xl shadow-2xl pb-[env(safe-area-inset-bottom)]"
        >
          <div
            className="flex items-center justify-between px-3 py-2 touch-none cursor-pointer border-b border-[color:var(--ui-border-232b3b)]"
            data-testid="sheet-handle"
            onClick={(e) => { if (!(e.target as HTMLElement).closest('button')) closeSheet(); }}
            onPointerDown={(e) => { const button = (e.target as HTMLElement).closest('button'); if (button && !button.hasAttribute('data-sheet-title')) return; swipeStart.current = e.clientY; }}
            onPointerMove={(e) => { if (swipeStart.current !== null && Math.abs(e.clientY - swipeStart.current) > 6) e.currentTarget.setPointerCapture(e.pointerId); }}
            onPointerUp={(e) => { if (swipeStart.current !== null && e.clientY - swipeStart.current > 60) closeSheet(); swipeStart.current = null; }}
            onPointerCancel={() => { swipeStart.current = null; }}
          >
            <button
              type="button"
              data-sheet-title
              onClick={closeSheet}
              aria-label="Collapse adjustments"
              title="Collapse adjustments"
              aria-expanded="true"
              aria-controls="mobile-adjustment-sheet"
              className="flex min-w-0 flex-1 items-center gap-1.5 self-stretch text-left text-xs font-semibold text-[color:var(--ui-text-slate200)] hover:text-[color:var(--ui-text-slate100)] cursor-pointer"
            >
              <span className="truncate">Adjustments ({currentProfile.name})</span>
              <ChevronDown aria-hidden="true" className="w-4 h-4 text-[color:var(--ui-text-amber-400)] shrink-0" />
            </button>
            <ColorMixerButton onOpen={() => setIsOpen(false)} />
            <ToneCurveButton onOpen={() => setIsOpen(false)} />
            <CameraEffectsButton onOpen={() => setIsOpen(false)} />
            <LensBlurButton onOpen={() => setIsOpen(false)} />
            <div className="flex shrink-0 items-center gap-2 ml-2">
              <button onClick={resetAdjustments} title="Reset" aria-label="Reset adjustments" className="p-1 text-[color:var(--ui-text-slate400)]"><RotateCcw className="w-4 h-4" /></button>
              <button ref={closeRef} onClick={closeSheet} aria-label="Close adjustments" className="p-1 text-[color:var(--ui-text-slate300)]"><X className="w-5 h-5" /></button>
            </div>
          </div>

          <div className={activeTab === 'tools' ? 'p-2.5 space-y-3 max-h-[42dvh] overflow-y-auto overscroll-contain' : 'p-2.5 space-y-2 max-h-[30dvh] overflow-y-auto overscroll-contain'}>
            {/* Subtabs for all categories + editing tools */}
            <div className="grid grid-cols-5 gap-1 bg-[var(--ui-bg-171c26)]/85 p-0.5 rounded-lg border border-[color:var(--ui-border-232b3b)] text-[11px]">
              {tabs.map((tab) => (
                <button
                  key={tab.id}
                  data-testid={`mobile-tab-${tab.id}`}
                  aria-pressed={activeTab === tab.id}
                  onClick={() => setActiveTab(tab.id)}
                  className={`py-1 px-1 min-h-[34px] rounded-md flex items-center justify-center gap-1 font-medium transition-all touch-manipulation ${
                    activeTab === tab.id
                      ? 'bg-amber-600 text-white font-semibold shadow-sm'
                      : 'text-[color:var(--ui-text-slate400)] hover:text-[color:var(--ui-text-slate200)]'
                  }`}
                >
                  {tab.icon}
                  <span className="truncate capitalize">{tab.label}</span>
                </button>
              ))}
            </div>

            {activeTab === 'tools' ? (
              <div data-testid="mobile-tools-panel" className="space-y-3">
                <PhaseTools />
              </div>
            ) : (
              <div className="space-y-2">
                {/* Horizontal scrollable row of compact parameter chips */}
                <div className="flex items-center gap-1.5 overflow-x-auto pb-0.5 scrollbar-none">
                  {activeItems.map((def) => {
                    const val = adjustments[def.key] ?? def.defaultValue;
                    const isChipActive = activeDef?.key === def.key;
                    const isModified = val !== def.defaultValue;
                    const formattedVal = `${val > 0 && def.defaultValue === 0 ? `+${val}` : val}${def.unit}`;
                    return (
                      <button
                        key={def.key}
                        type="button"
                        data-testid={`mobile-param-chip-${def.key}`}
                        aria-pressed={isChipActive}
                        onClick={() => setActiveParamByTab((prev) => ({ ...prev, [activeTab]: def.key }))}
                        className={`shrink-0 flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11px] font-medium whitespace-nowrap transition-colors touch-manipulation cursor-pointer ${
                          isChipActive
                            ? 'bg-amber-600/25 border-amber-500 text-[color:var(--ui-text-amber-300)] font-semibold'
                            : 'bg-[var(--ui-bg-141822)]/90 border-[color:var(--ui-border-232b3b)] text-[color:var(--ui-text-slate300)] hover:bg-[var(--ui-bg-181d2a)]'
                        }`}
                      >
                        <span>{def.label}</span>
                        <span className={`font-mono text-[10px] ${isChipActive || isModified ? 'text-[color:var(--ui-text-amber-400)]' : 'text-[color:var(--ui-text-slate400)]'}`}>
                          {formattedVal}
                        </span>
                      </button>
                    );
                  })}
                  {activeTab === 'texture' && (
                    <button
                      type="button"
                      data-testid="mobile-param-chip-sharpening"
                      aria-pressed={selectedParamKey === 'sharpening'}
                      onClick={() => setActiveParamByTab((prev) => ({ ...prev, texture: 'sharpening' }))}
                      className={`shrink-0 flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11px] font-medium whitespace-nowrap transition-colors touch-manipulation cursor-pointer ${
                        selectedParamKey === 'sharpening'
                          ? 'bg-amber-600/25 border-amber-500 text-[color:var(--ui-text-amber-300)] font-semibold'
                          : 'bg-[var(--ui-bg-141822)]/90 border-[color:var(--ui-border-232b3b)] text-[color:var(--ui-text-slate300)] hover:bg-[var(--ui-bg-181d2a)]'
                      }`}
                    >
                      <span>Sharpening</span>
                      <span className={`font-mono text-[10px] ${selectedParamKey === 'sharpening' || sharpening.amount > 0 ? 'text-[color:var(--ui-text-amber-400)]' : 'text-[color:var(--ui-text-slate400)]'}`}>
                        {sharpening.amount}
                      </span>
                    </button>
                  )}
                </div>

                {/* One precision active slider, or SharpeningControls sub-view in Detail */}
                {activeTab === 'texture' && selectedParamKey === 'sharpening' ? (
                  <SharpeningControls />
                ) : activeDef ? (
                  <div className="space-y-1 pt-0.5">
                    <div className="flex items-center justify-between text-xs">
                      <span className="text-[color:var(--ui-text-slate200)] font-medium">{activeDef.label}</span>
                      <ResetValueButton
                        type="button"
                        onClick={() => setAdjustment(activeDef.key, activeDef.defaultValue)}
                        aria-label={`Reset ${activeDef.label} to default`}
                        className="p-0 rounded-sm text-[color:var(--ui-text-amber-400)] font-mono font-semibold hover:bg-amber-500/10 hover:text-[color:var(--ui-text-amber-300)] focus-visible:outline-2 focus-visible:outline-amber-400 cursor-pointer touch-manipulation transition-colors"
                      >
                        {(adjustments[activeDef.key] ?? activeDef.defaultValue) > 0 && activeDef.defaultValue === 0
                          ? `+${adjustments[activeDef.key] ?? activeDef.defaultValue}`
                          : adjustments[activeDef.key] ?? activeDef.defaultValue}
                        {activeDef.unit}
                      </ResetValueButton>
                    </div>
                    <input
                      type="range"
                      aria-label={activeDef.label}
                      data-testid={`slider-${activeDef.key}`}
                      min={activeDef.min}
                      max={activeDef.max}
                      step={activeDef.step}
                      value={adjustments[activeDef.key] ?? activeDef.defaultValue}
                      onChange={(e) => setAdjustment(activeDef.key, parseFloat(e.target.value))}
                      style={{ height: '28px', paddingBlock: '12px', backgroundClip: 'content-box' }}
                      className="w-full accent-amber-500 cursor-pointer touch-pan-x"
                    />
                  </div>
                ) : null}
              </div>
            )}
          </div>
        </section>
      )}
    </div>
  );
};
