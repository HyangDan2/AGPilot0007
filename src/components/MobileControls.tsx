import {SharpeningControls} from './Sharpening';
import { ColorMixerButton } from './ColorMixer';
import { ToneCurveButton, CurveToolbar } from './ToneCurve';
import { CameraEffectsButton } from './CameraEffects';
import { LensBlurButton } from './optical/LensBlurOverlayPanel';
import { FilterSetCard } from './FilterSet';
import { PhaseTools } from './PhaseTools';
import { GuidedUprightPanel } from './geometry/GuidedUprightPanel';
import { MaskLayerPanel } from './masks/MaskLayerPanel';
import { useMaskLayerUiStore } from '../stores/maskLayerStore';
import { ResetValueButton, RESET_VALUE_HINT } from './ResetValueButton';
import React, { useState, useEffect, useRef } from 'react';
import { useEditorStore } from '../stores/editorStore';
import { FILM_LIST, FILM_PROFILES } from '../films/registry';
import { ADJUSTMENT_DEFINITIONS, AdjustmentCategory } from '../types/adjustments';
import { Sliders, Sun, Droplets, Sparkles, ChevronUp, ChevronDown, RotateCcw, Wrench, Film, Image as ImageIcon } from 'lucide-react';
import { MargarineCard } from './MargarineCard';
import { getMargarinePreset } from '../presets/margarine';
import { X } from 'lucide-react';
import { getAssetUrl } from '../utils/assets';
import { useWorkspaceStore } from '../stores/workspaceStore';
import { useUIStore } from '../stores/uiStore';
import { requestThumbnail } from '../engine/image/thumbnails';
import type { WorkspaceEntry } from '../engine/image/workspace';
import { FolderOpen } from 'lucide-react';

type MobileTab = AdjustmentCategory | 'tools';

function MobileWorkspaceEntry({ entry, active }: { entry: WorkspaceEntry; active: boolean }) {
  const [url, setUrl] = useState<string | null>(null);
  const video = entry.kind === 'video';
  useEffect(() => {
    if (video || entry.kind !== 'photo') return;
    const controller = new AbortController();
    requestThumbnail(entry, controller.signal).then((value) => {
      if (!controller.signal.aborted) setUrl(value);
    });
    return () => controller.abort();
  }, [entry, video]);
  return (
    <button
      type="button"
      data-testid="mobile-workspace-entry"
      data-kind={video ? 'video' : 'photo'}
      data-active={active ? 'true' : 'false'}
      aria-label={`Open ${entry.name}`}
      aria-pressed={active}
      onClick={() => useWorkspaceStore.getState().clickThumbnail(entry.id)}
      className={`flex w-20 shrink-0 flex-col items-start gap-1 rounded border p-1 text-left ${active ? 'border-amber-400' : 'border-[color:var(--ui-border-1e2430)]'}`}
    >
      <span className="flex h-12 w-full items-center justify-center overflow-hidden rounded bg-black">
        {video ? <Film className="h-5 w-5 text-[color:var(--ui-text-amber-400)]" /> : url ? <img src={url} alt="" className="h-full w-full object-cover" /> : <ImageIcon className="h-5 w-5 text-[color:var(--ui-text-slate500)]" />}
      </span>
      <span className="w-full truncate text-[10px] text-[color:var(--ui-text-slate300)]">{entry.name}</span>
    </button>
  );
}

function MobileWorkspaceSection() {
  const name = useWorkspaceStore((state) => state.name);
  const entries = useWorkspaceStore((state) => state.entries);
  const activeId = useWorkspaceStore((state) => state.activeId);
  const setOpenDialog = useUIStore((state) => state.setOpenDialog);
  if (!name || !entries.length) {
    return (
      <section data-testid="mobile-workspace-section" className="space-y-2">
        <div className="flex items-center gap-1.5 border-b border-[color:var(--ui-border-1b212c)] pb-1 text-xs font-semibold uppercase tracking-wider text-[color:var(--ui-text-amber-400)]/90">
          <Film className="w-3.5 h-3.5" />
          <span className="flex-1">Workspace</span>
        </div>
        <button
          type="button"
          data-testid="mobile-open-workspace"
          onClick={() => setOpenDialog(true)}
          className="flex w-full items-center justify-center gap-2 rounded-lg border border-[color:var(--ui-border-2b3548)] px-3 py-2 text-xs font-semibold text-[color:var(--ui-text-slate200)]"
        >
          <FolderOpen className="h-4 w-4 text-[color:var(--ui-text-amber-400)]" />
          Open photo folder
        </button>
      </section>
    );
  }
  const photos = entries.filter((entry) => entry.kind !== 'video').length;
  const videos = entries.length - photos;
  return (
    <section data-testid="mobile-workspace-section" className="space-y-2">
      <div className="flex items-center gap-1.5 border-b border-[color:var(--ui-border-1b212c)] pb-1 text-xs font-semibold uppercase tracking-wider text-[color:var(--ui-text-amber-400)]/90">
        <Film className="w-3.5 h-3.5" />
        <span className="flex-1 truncate">Workspace · {name}</span>
        <span className="text-[10px] normal-case tracking-normal text-[color:var(--ui-text-slate400)]">{photos} photos{videos ? ` · ${videos} videos` : ''}</span>
      </div>
      <div className="flex gap-2 overflow-x-auto pb-1 scrollbar-none">
        {entries.map((entry) => (
          <MobileWorkspaceEntry key={entry.id} entry={entry} active={entry.id === activeId} />
        ))}
      </div>
    </section>
  );
}

const CATEGORY_ICONS: Record<AdjustmentCategory, React.ReactNode> = {
  film: <Sliders className="w-3.5 h-3.5" />,
  light: <Sun className="w-3.5 h-3.5" />,
  color: <Droplets className="w-3.5 h-3.5" />,
  texture: <Sparkles className="w-3.5 h-3.5" />,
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
  } = useEditorStore();

  const [isOpen, setIsOpen] = useState(false);
  const [activeTab, setActiveTab] = useState<MobileTab>('light');

  // User-purpose labels: Film strength, Light, Color, Detail (texture tools), Tools.
  const tabs: { id: MobileTab; label: string; icon: React.ReactNode }[] = [
    { id: 'film', label: 'Film', icon: CATEGORY_ICONS.film },
    { id: 'light', label: 'Light', icon: CATEGORY_ICONS.light },
    { id: 'color', label: 'Color', icon: CATEGORY_ICONS.color },
    { id: 'texture', label: 'Detail', icon: CATEGORY_ICONS.texture },
    { id: 'tools', label: 'Tools', icon: <Wrench className="w-3.5 h-3.5" /> },
  ];
  const activeItems = activeTab !== 'tools'
    ? ADJUSTMENT_DEFINITIONS.filter((d) => d.category === activeTab && d.key !== 'sharpness')
    : [];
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
    <div className="flex flex-col bg-[var(--ui-bg-0e1117)] border-t border-[color:var(--ui-border-1d232f)] z-30 flex-shrink-0 select-none pb-[env(safe-area-inset-bottom)] shadow-2xl">
      {/* Horizontal Film Carousel */}
      <div data-testid="filter-area" className="relative">
      <div className="absolute z-30 inset-x-3 top-1/2 -translate-y-1/2"><CurveToolbar /></div>
      <div className="py-2 px-2.5 overflow-x-auto flex space-x-2 border-b border-[color:var(--ui-border-1a202c)] scrollbar-none">
        {FILM_LIST.map((profile) => {
          const isSelected = activeFilmId === profile.id && !activePresetId;
          const thumbUrl = getAssetUrl(`thumbnails/${profile.id}.jpg`);

          return (
            <button
              key={profile.id}
              onClick={() => setFilm(profile.id)}
              className={`flex-shrink-0 flex items-center space-x-2 p-1.5 pr-2.5 rounded-lg border text-left transition-all ${
                isSelected
                  ? 'bg-amber-600/20 border-amber-500/80 text-[color:var(--ui-text-amber-300)] ring-1 ring-amber-500/50'
                  : 'bg-[var(--ui-bg-141822)] border-[color:var(--ui-border-222938)] text-[color:var(--ui-text-slate300)] hover:bg-[var(--ui-bg-181d2a)]'
              }`}
            >
              <div className="w-9 h-7 rounded overflow-hidden bg-[var(--ui-bg-181d26)] border border-[color:var(--ui-border-2b3548)] flex-shrink-0 relative flex items-center justify-center">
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
              <div className="min-w-0">
                <div className="flex items-center space-x-1">
                  <span className="text-[9px] font-mono font-bold text-[color:var(--ui-text-amber-400)]">
                    {profile.id}
                  </span>
                  <span className="text-xs font-bold truncate">{profile.name}</span>
                </div>
                <div className="text-[9px] text-[color:var(--ui-text-slate400)] truncate max-w-[80px]">
                  {profile.style}
                </div>
              </div>
            </button>
          );
        })}
        <MargarineCard compact />
        <FilterSetCard compact />
      </div>

      </div>
      {/* Expand/Collapse Toggle Handle */}
      <div className="flex shrink-0 h-[47px] items-center justify-between px-3 py-2 bg-[var(--ui-bg-121620)] border-b border-[color:var(--ui-border-1b212d)]">
        <button
          ref={toggleRef}
          aria-expanded={isOpen}
          aria-controls="mobile-adjustment-sheet"
          onClick={() => setIsOpen(!isOpen)}
          className="min-w-0 flex-1 flex items-center justify-center space-x-1.5 text-xs font-semibold text-[color:var(--ui-text-slate300)] hover:text-[color:var(--ui-text-slate100)]"
        >
          <Sliders className="w-3.5 h-3.5 text-[color:var(--ui-text-amber-400)]" />
          <span className="truncate">Adjustments ({currentProfile?.name})</span>
          {isOpen ? <ChevronDown className="w-4 h-4 text-[color:var(--ui-text-amber-400)]" /> : <ChevronUp className="w-4 h-4 text-[color:var(--ui-text-amber-400)]" />}
        </button>
        {!isOpen && <><button
          type="button"
          data-testid="mobile-tools-open"
          aria-label="Open editing tools"
          onClick={openTools}
          className="mr-1 flex h-9 shrink-0 items-center gap-1 rounded-full border border-[color:var(--ui-border-2b3548)] px-2 text-[10px] font-semibold text-[color:var(--ui-text-slate200)] touch-manipulation"
        >
          <Wrench className="w-3.5 h-3.5 text-[color:var(--ui-text-amber-400)]" />
          Tools
        </button><ColorMixerButton onOpen={()=>setIsOpen(false)} /><ToneCurveButton onOpen={()=>setIsOpen(false)} />
        <CameraEffectsButton onOpen={()=>setIsOpen(false)} /><LensBlurButton onOpen={()=>setIsOpen(false)} /></>}
      </div>


      {/* Expandable Adjustment Drawer (Max 45% viewport height) */}
      {isOpen && (
        <section id="mobile-adjustment-sheet" aria-label="Photo adjustments" data-testid="adjustment-sheet"
          className="adjustment-sheet fixed inset-x-0 bottom-0 z-40 bg-[var(--ui-bg-11141c)] border-t border-[color:var(--ui-border-303641)] rounded-t-2xl shadow-2xl pb-[env(safe-area-inset-bottom)]">
          <div className="flex items-center justify-between px-4 py-3 touch-none cursor-pointer border-b border-[color:var(--ui-border-232b3b)]"
            data-testid="sheet-handle"
            onClick={e => { if (!(e.target as HTMLElement).closest('button')) closeSheet(); }}
            onPointerDown={e => { const button = (e.target as HTMLElement).closest('button'); if (button && !button.hasAttribute('data-sheet-title')) return; swipeStart.current = e.clientY; }}
            onPointerMove={e => { if (swipeStart.current !== null && Math.abs(e.clientY - swipeStart.current) > 6) e.currentTarget.setPointerCapture(e.pointerId); }}
            onPointerUp={e => { if (swipeStart.current !== null && e.clientY - swipeStart.current > 60) closeSheet(); swipeStart.current = null; }}
            onPointerCancel={() => { swipeStart.current = null; }}>
            <button type="button" data-sheet-title onClick={closeSheet} aria-label="Collapse adjustments" title="Collapse adjustments" aria-expanded="true" aria-controls="mobile-adjustment-sheet" className="flex min-w-0 flex-1 items-center gap-2 self-stretch text-left text-xs font-semibold text-[color:var(--ui-text-slate200)] hover:text-[color:var(--ui-text-slate100)] cursor-pointer"><span className="truncate">Adjustments ({currentProfile.name})</span><ChevronDown aria-hidden="true" className="w-4 h-4 text-[color:var(--ui-text-amber-400)] shrink-0" /></button>
            <ColorMixerButton onOpen={()=>setIsOpen(false)} />
            <ToneCurveButton onOpen={()=>setIsOpen(false)} />
            <CameraEffectsButton onOpen={()=>setIsOpen(false)} />
            <LensBlurButton onOpen={()=>setIsOpen(false)} />
            <div className="flex shrink-0 items-center gap-3 ml-3">
              <button onClick={resetAdjustments} title="Reset" aria-label="Reset adjustments" className="p-1 text-[color:var(--ui-text-slate400)]"><RotateCcw className="w-4 h-4" /></button>
              <button ref={closeRef} onClick={closeSheet} aria-label="Close adjustments" className="p-1 text-[color:var(--ui-text-slate300)]"><X className="w-5 h-5" /></button>
            </div>
          </div>
          <div className="p-3 space-y-3 max-h-[42dvh] overflow-y-auto overscroll-contain">
          {/* Subtabs for all categories + editing tools */}
          <div className="grid grid-cols-5 gap-1 bg-[var(--ui-bg-171c26)] p-1 rounded-lg border border-[color:var(--ui-border-232b3b)] text-xs">
            {tabs.map((tab) => (
              <button
                key={tab.id}
                data-testid={`mobile-tab-${tab.id}`}
                aria-pressed={activeTab === tab.id}
                onClick={() => setActiveTab(tab.id)}
                className={`py-1.5 min-h-[44px] rounded-md flex items-center justify-center space-x-1 font-medium transition-all ${
                  activeTab === tab.id
                    ? 'bg-amber-600 text-white font-semibold shadow-sm'
                    : 'text-[color:var(--ui-text-slate400)] hover:text-[color:var(--ui-text-slate200)]'
                }`}
              >
                {tab.icon}
                <span className="capitalize">{tab.label}</span>
              </button>
            ))}
          </div>

          {/* Sliders in active category, or the phase-1 editing tools */}
          {activeTab === 'tools' ? (
            <div data-testid="mobile-tools-panel" className="space-y-4">
              <MobileWorkspaceSection />
              <PhaseTools />
            </div>
          ) : (
          <div className="space-y-3.5 pt-1">
            {activeTab==='texture'&&<SharpeningControls />}
            {activeItems.map((def) => {
              const val = adjustments[def.key] ?? def.defaultValue;
              return (
                <div key={def.key} className="space-y-1.5">
                  <div className="flex items-center justify-between text-xs">
                    <span className="text-[color:var(--ui-text-slate200)] font-medium">{def.label}</span>
                    <ResetValueButton
                      type="button"
                      onClick={() => setAdjustment(def.key, def.defaultValue)}
                      aria-label={`Reset ${def.label} to default`}
                      className="p-0 rounded-sm text-[color:var(--ui-text-amber-400)] font-mono font-semibold hover:bg-amber-500/10 hover:text-[color:var(--ui-text-amber-300)] focus-visible:outline-2 focus-visible:outline-amber-400 cursor-pointer touch-manipulation transition-colors"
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
                    onChange={(e) => setAdjustment(def.key, parseFloat(e.target.value))}
                    className="w-full accent-amber-500 h-6 cursor-pointer touch-pan-x"
                  />
                </div>
              );
            })}
          </div>
          )}
          </div>
          <p className="px-3 pb-3 text-[10px] text-[color:var(--ui-text-slate400)]">{RESET_VALUE_HINT}</p>
        </section>
      )}
    </div>
  );
};
