/**
 * WO-HF-04 · WO-05 — Mask Layer Manager.
 * WO-HF-04.2.1 · FIX-03 — three editing states instead of one long column.
 *
 * The correction's complaint was that the Mask Layer Manager, the Details Panel
 * and the Create Mask menu were all on screen at once: on a phone that is a
 * wall of controls over the photo, and on the PC it buries the two things the
 * user actually does — pick a mask and refine it.
 *
 * So the session is now exactly one of three states (see `MaskEditingStage`):
 *
 *   STATE A — Mask Manager      list · create · select / duplicate / rename / delete
 *   STATE B — Selection & Refine photo-first: only the tools the selected source
 *                                has, the overlay switch, Reset / Cancel / Apply
 *   STATE C — Local Adjustment  the selected mask's sliders, back to B
 *
 * A menu that does not belong to the current state is **not rendered** (not
 * CSS-hidden), technical parameters live under one Advanced fold, every touch
 * target is ≥ 44 px on mobile, and both layouts read the same state contract.
 * The editing transaction (begin → draft → Apply/Cancel) and the mask coordinate
 * system are untouched.
 */
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  ArrowLeft,
  Brush,
  ChevronDown,
  CircleDot,
  Copy,
  Eraser,
  Sliders,
  Sparkles,
  Eye,
  Layers,
  Minus,
  Mountain,
  Pipette,
  Plus,
  RotateCcw,
  Scan,
  SlidersHorizontal,
  Sun,
  Trash2,
  Undo2,
  X,
} from 'lucide-react';
import { useEditorStore } from '../../stores/editorStore';
import {
  maskLayerSourceSummary,
  useMaskLayerUiStore,
  type MaskPreviewMode,
} from '../../stores/maskLayerStore';
import { useMaskUiStore } from '../../stores/maskUiStore';
import { ensureSubjectMatte, invalidateSubjectMatteRequests } from '../../engine/optical/autoSubjectMatte';
import { compileMaskLayersForPhoto } from '../../engine/local/maskLayerRuntime';
import type { CompiledMaskLayer } from '../../engine/local/maskLayerRaster';
import {
  LUMINANCE_PRESETS,
  MASK_LAYER_ADJUSTMENT_KEYS,
  MASK_SEMANTIC_CLASSES,
  MASK_SEMANTIC_CLASS_LABELS,
  MAX_COLOR_SAMPLES,
  type LuminancePreset,
  type MaskSemanticClass,
  type MaskSourceMode,
  type MaskSourceType,
} from '../../engine/contracts/maskLayers';
import { ADJUSTMENT_DEFINITIONS } from '../../types/adjustments';

const DEFINITIONS = new Map(ADJUSTMENT_DEFINITIONS.map((definition) => [definition.key, definition]));
const buttonClass =
  'rounded border border-[color:var(--ui-border-2b3548)] px-2 py-1 text-[11px] font-medium text-[color:var(--ui-text-slate200)] transition-colors hover:border-[color:var(--ui-text-amber-400)] disabled:cursor-not-allowed disabled:opacity-40';
const activeButtonClass =
  'border-[color:var(--ui-text-amber-400)] bg-[color:var(--ui-bg-1a1f29)] text-[color:var(--ui-text-amber-300)]';
/** 44px is the smallest reliable touch target (FIX-03). */
const touchButtonClass =
  'flex min-h-[44px] flex-1 items-center justify-center gap-1 rounded-lg border px-2 py-2 text-xs font-semibold transition-colors disabled:opacity-40';
const rowClass = 'flex items-center justify-between gap-2 text-[11px] text-[color:var(--ui-text-slate300)]';
const sliderClass = 'w-full accent-amber-500 cursor-pointer';

const SOURCE_MENU: { type: MaskSourceType; label: string; icon: ReactNode }[] = [
  { type: 'subject', label: 'Select subject', icon: <CircleDot className="h-3.5 w-3.5" /> },
  { type: 'background', label: 'Select background', icon: <Layers className="h-3.5 w-3.5" /> },
  { type: 'object', label: 'Object selection', icon: <Scan className="h-3.5 w-3.5" /> },
  { type: 'color', label: 'Color range', icon: <Pipette className="h-3.5 w-3.5" /> },
  { type: 'luminance', label: 'Luminance range', icon: <Sun className="h-3.5 w-3.5" /> },
  { type: 'brush', label: 'Brush', icon: <Brush className="h-3.5 w-3.5" /> },
  // HF-04.3 — the seventh generator: what is in the photo, not where you point.
  { type: 'semantic', label: 'Semantic', icon: <Mountain className="h-3.5 w-3.5" /> },
  { type: 'linear-gradient', label: 'Linear', icon: <Sliders className="h-3.5 w-3.5" /> },
  { type: 'radial-gradient', label: 'Radial', icon: <Sparkles className="h-3.5 w-3.5" /> },
];

const SOURCE_TITLES: Record<MaskSourceType, string> = {
  subject: 'Subject',
  background: 'Background',
  object: 'Object selection',
  color: 'Color range',
  luminance: 'Luminance range',
  brush: 'Brush',
  semantic: 'Semantic',
  'linear-gradient': 'Linear gradient',
  'radial-gradient': 'Radial gradient',
};

/** What STATE B calls itself for a source: the tool name, not an engine noun. */
const REFINE_TITLES: Record<MaskSourceType, string> = {
  subject: 'Subject matte',
  background: 'Background matte',
  object: 'Refine selection',
  color: 'Colour range',
  luminance: 'Luminance band',
  brush: 'Paint',
  semantic: 'Scene selection',
  'linear-gradient': 'Linear gradient',
  'radial-gradient': 'Radial gradient',
};

function MaskThumb({ layer, active }: { layer: CompiledMaskLayer | null; active: boolean }) {
  const ref = useRef<HTMLCanvasElement | null>(null);
  useEffect(() => {
    const canvas = ref.current;
    if (!canvas) return;
    const context = canvas.getContext('2d');
    if (!context) return;
    const sizeX = 26;
    const sizeY = 26;
    canvas.width = sizeX;
    canvas.height = sizeY;
    if (!layer) {
      context.fillStyle = '#11141b';
      context.fillRect(0, 0, sizeX, sizeY);
      return;
    }
    const image = context.createImageData(sizeX, sizeY);
    for (let y = 0; y < sizeY; y++) {
      for (let x = 0; x < sizeX; x++) {
        const gx = Math.min(layer.alpha.width - 1, Math.floor((x + 0.5) / sizeX * layer.alpha.width));
        const gy = Math.min(layer.alpha.height - 1, Math.floor((y + 0.5) / sizeY * layer.alpha.height));
        const value = Math.round(layer.alpha.data[gy * layer.alpha.width + gx] * 255);
        const offset = (y * sizeX + x) * 4;
        image.data[offset] = value;
        image.data[offset + 1] = value;
        image.data[offset + 2] = value;
        image.data[offset + 3] = 255;
      }
    }
    context.putImageData(image, 0, 0);
  }, [layer]);
  return (
    <canvas
      ref={ref}
      data-testid="mask-layer-thumb"
      aria-hidden="true"
      className={`h-[26px] w-[26px] shrink-0 rounded border ${active ? 'border-amber-400' : 'border-[color:var(--ui-border-2b3548)]'}`}
    />
  );
}

function Slider({
  label,
  value,
  min,
  max,
  step,
  onChange,
  onReset,
  testId,
  compact,
}: {
  label: string;
  value: number;
  min: number;
  max: number;
  step: number;
  onChange: (value: number) => void;
  onReset?: () => void;
  testId?: string;
  compact?: boolean;
}) {
  return (
    <div className="space-y-0.5">
      <div className={rowClass}>
        <span>{label}</span>
        <button
          type="button"
          onClick={onReset}
          disabled={!onReset}
          className="font-mono text-[10px] text-[color:var(--ui-text-slate200)] hover:text-[color:var(--ui-text-amber-300)] disabled:opacity-60"
        >
          {Number.isInteger(value) ? value : value.toFixed(2)}
        </button>
      </div>
      <input
        type="range"
        aria-label={label}
        data-testid={testId}
        min={min}
        max={max}
        step={step}
        value={value}
        onChange={(event) => onChange(parseFloat(event.target.value))}
        className={`${sliderClass} ${compact ? 'min-h-[36px]' : ''}`}
      />
    </div>
  );
}

export function MaskLayerPanel({ variant = 'full' }: { variant?: 'full' | 'compact' }) {
  const image = useEditorStore((s) => s.image);
  const geometry = useEditorStore((s) => s.geometry);
  const optical = useEditorStore((s) => s.optical);
  const layersState = useEditorStore((s) => s.maskLayers);
  const compareMode = useEditorStore((s) => s.compareMode);
  const setCompareMode = useEditorStore((s) => s.setCompareMode);
  const commitSession = useEditorStore((s) => s.commitMaskLayerSession);
  const cancelSession = useEditorStore((s) => s.cancelMaskLayerSession);
  const resetMaskLayers = useEditorStore((s) => s.resetMaskLayers);
  const undo = useEditorStore((s) => s.undo);
  const redo = useEditorStore((s) => s.redo);
  const canUndo = useEditorStore((s) => s.canUndo);
  const canRedo = useEditorStore((s) => s.canRedo);
  const matteAlpha = useMaskUiStore((s) => s.matteAlpha);
  const matteWidth = useMaskUiStore((s) => s.matteWidth);
  const matteHeight = useMaskUiStore((s) => s.matteHeight);
  const matteVersion = useMaskUiStore((s) => s.matteVersion);
  const mattePhotoKey = useMaskUiStore((s) => s.mattePhotoKey);
  const matteStatus = useMaskUiStore((s) => s.matteStatus);
  const matteProgress = useMaskUiStore((s) => s.matteProgress);
  const matteError = useMaskUiStore((s) => s.matteError);
  const ui = useMaskLayerUiStore();
  const compact = variant === 'compact';
  const [renaming, setRenaming] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState('');

  // FIX-04 — `objectSolveVersion` is in the dependency list on purpose: a solved
  // cut changes no layer revision, so without it the panel would keep showing
  // the pending state after the worker answered.
  const compiled = useMemo(() => {
    if (!image) return null;
    return compileMaskLayersForPhoto({
      state: layersState,
      image,
      geometry,
      optical,
      matteAlpha,
      matteWidth,
      matteHeight,
      matteVersion,
      mattePhotoKey,
    }).compiled;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [layersState, image, geometry, optical, matteAlpha, matteWidth, matteHeight, matteVersion, mattePhotoKey, ui.objectSolveVersion]);

  if (!image) return null;

  const layers = layersState.layers;
  const selected = layers.find((layer) => layer.id === ui.selectedLayerId) ?? layers[0] ?? null;
  const selectedCompiled = selected ? compiled?.layers.find((layer) => layer.id === selected.id) ?? null : null;
  const stage = ui.stage;
  const sourceIndex = Math.min(Math.max(0, ui.sourceIndex), Math.max(0, (selected?.sources.length ?? 1) - 1));
  const source = selected?.sources[sourceIndex] ?? null;
  const adjustmentActive = layers.some((layer) => Object.keys(layer.adjustment).length > 0);

  const openEditor = () => {
    ui.openEditor(image.workspaceKey ?? image.sourceUrl ?? null);
  };

  const create = async (type: MaskSourceType) => {
    if (type === 'subject' || type === 'background') {
      const result = await ensureSubjectMatte();
      if (result === 'unavailable') {
        ui.setNotice('Subject selection needs the auto subject model, which this browser cannot run.');
        return;
      }
      if (result === 'started' || result === 'busy') {
        ui.setNotice('Preparing the subject matte — the mask appears when it is ready.');
      }
    }
    ui.createLayer(type, image.workspaceKey ?? image.sourceUrl ?? null);
  };

  const createSource = async (type: MaskSourceType, mode: MaskSourceMode) => {
    if (type === 'subject' || type === 'background') {
      const result = await ensureSubjectMatte();
      if (result === 'unavailable') {
        ui.setNotice('Subject selection needs the auto subject model, which this browser cannot run.');
        return;
      }
    }
    ui.addSource(type, mode);
    if (type === 'brush') ui.setBrushMode(mode === 'subtract' ? 'subtract' : 'add');
  };

  /**
   * HF-04.3 — Foreground is the subject matte when one exists, so selecting it
   * must start the matte rather than wait for a model that will never run.
   * The scene analysis itself is started by the rasterizer (worker).
   */
  const toggleSemanticClass = async (id: MaskSemanticClass) => {
    const currentlyOn = source?.type === 'semantic' && source.classes.includes(id);
    if (id === 'foreground' && !currentlyOn) {
      const result = await ensureSubjectMatte();
      if (result === 'unavailable') {
        ui.setNotice('Foreground needs the auto subject model; the scene labels still work without it.');
      }
    }
    ui.toggleSemanticClass(id);
  };

  const holdOriginal = (pressed: boolean) => setCompareMode(pressed ? 'original' : 'none');

  const previewRow = (
    <div className="flex flex-wrap gap-1" role="group" aria-label="Mask preview">
      {(
        [
          ['off', 'Overlay off'],
          ['overlay', 'Colour overlay'],
          ['alpha', 'B&W mask'],
        ] as [MaskPreviewMode, string][]
      ).map(([mode, label]) => (
        <button
          key={mode}
          type="button"
          data-testid={`mask-preview-${mode}`}
          aria-pressed={ui.previewMode === mode}
          onClick={() => ui.setPreviewMode(mode)}
          className={`${compact ? touchButtonClass : buttonClass} ${ui.previewMode === mode ? activeButtonClass : ''}`}
        >
          {label}
        </button>
      ))}
      <button
        type="button"
        data-testid="mask-compare"
        onPointerDown={() => holdOriginal(true)}
        onPointerUp={() => holdOriginal(false)}
        onPointerLeave={() => holdOriginal(false)}
        onPointerCancel={() => holdOriginal(false)}
        className={`${compact ? touchButtonClass : buttonClass} flex items-center gap-1 ${compareMode === 'original' ? activeButtonClass : ''}`}
      >
        <Eye className="h-3 w-3" /> Before/After
      </button>
    </div>
  );

  // ---------------------------------------------------------------------------
  // STATE A — Mask Manager
  // ---------------------------------------------------------------------------
  const layerList = layers.length > 0 ? (
    <ul data-testid="mask-layer-list" className="space-y-1">
      {layers.map((layer) => {
        const active = layer.id === selected?.id;
        const entry = compiled?.layers.find((candidate) => candidate.id === layer.id) ?? null;
        return (
          <li key={layer.id}>
            <div
              className={`flex items-center gap-1.5 rounded border px-1.5 py-1 ${
                active ? 'border-amber-400/70 bg-[color:var(--ui-bg-1a1f29)]' : 'border-[color:var(--ui-border-1e2430)]'
              }`}
            >
              <input
                type="checkbox"
                aria-label={`Enable ${layer.name}`}
                data-testid={`mask-layer-enabled-${layer.id}`}
                checked={layer.enabled}
                onChange={(event) => {
                  ui.selectLayer(layer.id);
                  ui.setEnabled(event.target.checked);
                }}
                className="h-4 w-4 shrink-0 accent-amber-400"
              />
              <button
                type="button"
                data-testid={`mask-layer-select-${layer.id}`}
                onClick={() => ui.selectLayer(layer.id)}
                className="flex min-h-[44px] min-w-0 flex-1 items-center gap-1.5 text-left"
              >
                <MaskThumb layer={entry} active={active} />
                <span className="min-w-0">
                  <span className="block truncate text-[11px] font-semibold text-[color:var(--ui-text-slate100)]">
                    {layer.name}
                  </span>
                  <span className="block truncate text-[10px] text-[color:var(--ui-text-slate400)]">
                    {maskLayerSourceSummary(layer)}
                    {entry ? ` · ${Math.round(entry.coverage * 100)}%` : ''}
                  </span>
                </span>
              </button>
              <button
                type="button"
                aria-label={`Duplicate ${layer.name}`}
                data-testid={`mask-layer-duplicate-${layer.id}`}
                onClick={() => ui.duplicateLayer(layer.id)}
                className="flex h-[44px] w-[36px] items-center justify-center text-[color:var(--ui-text-slate400)] hover:text-[color:var(--ui-text-amber-300)]"
              >
                <Copy className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                aria-label={`Rename ${layer.name}`}
                data-testid={`mask-layer-rename-${layer.id}`}
                onClick={() => {
                  setRenaming(layer.id);
                  setRenameValue(layer.name);
                }}
                className="flex h-[44px] w-[32px] items-center justify-center text-[10px] font-mono text-[color:var(--ui-text-slate400)] hover:text-[color:var(--ui-text-amber-300)]"
              >
                Aa
              </button>
              <button
                type="button"
                aria-label={`Delete ${layer.name}`}
                data-testid={`mask-layer-delete-${layer.id}`}
                onClick={() => ui.deleteLayer(layer.id)}
                className="flex h-[44px] w-[36px] items-center justify-center text-[color:var(--ui-text-slate400)] hover:text-[color:var(--ui-text-red-300)]"
              >
                <Trash2 className="h-3.5 w-3.5" />
              </button>
            </div>
            {renaming === layer.id && (
              <form
                className="mt-1 flex gap-1"
                onSubmit={(event) => {
                  event.preventDefault();
                  ui.renameLayer(layer.id, renameValue);
                  setRenaming(null);
                }}
              >
                <input
                  autoFocus
                  aria-label="Mask layer name"
                  data-testid="mask-layer-name-input"
                  value={renameValue}
                  maxLength={40}
                  onChange={(event) => setRenameValue(event.target.value)}
                  className="min-w-0 flex-1 rounded border border-[color:var(--ui-border-2b3548)] bg-[var(--ui-bg-11141b)] px-1.5 py-1 text-[11px]"
                />
                <button type="submit" className={buttonClass}>
                  Save
                </button>
              </form>
            )}
          </li>
        );
      })}
    </ul>
  ) : (
    <p data-testid="mask-manager-empty" className="text-[10px] leading-snug text-[color:var(--ui-text-slate400)]">
      No mask yet. Pick what should be selected — the photo stays untouched until you Apply.
    </p>
  );

  const createRow = (
    <div className={`grid gap-1 ${compact ? 'grid-cols-3' : 'grid-cols-2'}`}>
      {SOURCE_MENU.map((entry) => (
        <button
          key={entry.type}
          type="button"
          data-testid={`mask-create-${entry.type}`}
          disabled={layers.length >= 8}
          onClick={() => void create(entry.type)}
          className={`${compact ? touchButtonClass : buttonClass} flex items-center justify-center gap-1`}
        >
          {entry.icon}
          <span className={compact ? 'text-[10px]' : ''}>{entry.label}</span>
        </button>
      ))}
    </div>
  );

  const managerBody = (
    <div className="space-y-2" data-testid="mask-stage-manager">
      {createRow}
      {layerList}
      {selected && (
        <div className="grid grid-cols-2 gap-1">
          <button
            type="button"
            data-testid="mask-layer-to-refine"
            onClick={() => ui.setStage('refine')}
            className={`${compact ? touchButtonClass : buttonClass} flex items-center justify-center gap-1 border-amber-500/60`}
          >
            <Scan className="h-3.5 w-3.5" /> Refine selection
          </button>
          <button
            type="button"
            data-testid="mask-layer-to-adjust"
            onClick={() => ui.setStage('adjust')}
            className={`${compact ? touchButtonClass : buttonClass} flex items-center justify-center gap-1`}
          >
            <SlidersHorizontal className="h-3.5 w-3.5" /> Adjust
          </button>
        </div>
      )}
    </div>
  );

  // ---------------------------------------------------------------------------
  // STATE B — Selection & Refinement (photo-first, no adjustment sliders)
  // ---------------------------------------------------------------------------
  const objectFailure = selectedCompiled?.objectFailed ?? false;
  const objectPending = selectedCompiled?.objectPending ?? false;
  const semanticFailure = selectedCompiled?.semanticFailure ?? 'none';
  const semanticFailed = selectedCompiled?.semanticFailed ?? false;
  const semanticPending = selectedCompiled?.semanticPending ?? false;

  const sourceSwitcher = selected && selected.sources.length > 1 && (
    <div className="flex flex-wrap gap-1" role="group" aria-label="Mask sources">
      {selected.sources.map((entry, index) => (
        <button
          key={`${entry.type}-${index}`}
          type="button"
          data-testid={`mask-source-${index}`}
          aria-pressed={sourceIndex === index}
          onClick={() => ui.setSourceIndex(index)}
          className={`${buttonClass} ${sourceIndex === index ? activeButtonClass : ''}`}
        >
          {index === 0 ? '' : entry.mode === 'subtract' ? '− ' : entry.mode === 'intersect' ? '∩ ' : '+ '}
          {SOURCE_TITLES[entry.type]}
        </button>
      ))}
    </div>
  );

  const objectTools = source?.type === 'object' && (
    <div className="space-y-1.5" data-testid="mask-object-controls">
      <div className={`grid gap-1 ${compact ? 'grid-cols-4' : 'grid-cols-2'}`}>
        {(
          [
            ['object-rect', 'Rect', <Scan key="r" className="h-3 w-3" />],
            ['object-foreground', 'Foreground +', <Plus key="f" className="h-3 w-3" />],
            ['object-background', 'Background −', <Minus key="b" className="h-3 w-3" />],
            ['brush', 'Brush', <Brush key="p" className="h-3 w-3" />],
          ] as const
        ).map(([tool, label, icon]) => (
          <button
            key={tool}
            type="button"
            data-testid={`mask-object-tool-${tool}`}
            aria-pressed={ui.photoTool === tool}
            onClick={() => ui.setPhotoTool(tool)}
            className={`${compact ? touchButtonClass : buttonClass} flex items-center justify-center gap-1 ${
              ui.photoTool === tool ? activeButtonClass : ''
            }`}
          >
            {icon}
            <span className={compact ? 'text-[9px]' : ''}>{label}</span>
          </button>
        ))}
      </div>
      <p data-testid="mask-object-rect-state" className="text-[10px] text-[color:var(--ui-text-slate400)]">
        {source.rect.width > 0 && source.rect.height > 0
          ? `Box ${Math.round(source.rect.width * 100)}% × ${Math.round(source.rect.height * 100)}% at ${Math.round(
              source.rect.x * 100,
            )}%, ${Math.round(source.rect.y * 100)}% — drag again to redraw, or use a corner handle.`
          : 'Drag a rectangle around the object on the photo to start.'}
      </p>
      <div className="flex flex-wrap items-center gap-1">
        <span data-testid="mask-object-hint-count" className="text-[10px] text-[color:var(--ui-text-slate400)]">
          {source.foregroundStrokes.length} + · {source.backgroundStrokes.length} − hints
        </span>
        <button
          type="button"
          data-testid="mask-object-hint-undo"
          onClick={() => ui.undoObjectHint()}
          className={buttonClass}
          title="Undo the last hint"
        >
          <Undo2 className="mr-0.5 inline h-3 w-3" />
          Hint
        </button>
        <button
          type="button"
          data-testid="mask-object-hint-clear"
          onClick={() => ui.clearObjectHints()}
          className={buttonClass}
        >
          <Eraser className="mr-0.5 inline h-3 w-3" />
          Hints
        </button>
      </div>
      {objectPending && (
        <p data-testid="mask-object-pending" className="flex items-center gap-1 text-[10px] text-[color:var(--ui-text-slate400)]">
          <span className="inline-block h-2 w-2 animate-pulse rounded-full bg-amber-400" />
          Solving the selection in the background — the photo stays usable.
        </p>
      )}
      {objectFailure && (
        <div
          data-testid="mask-object-failure"
          data-failure={selectedCompiled?.objectFailure ?? 'worker-error'}
          className="space-y-1 rounded border border-red-400/40 bg-red-950/30 p-1.5"
        >
          <p className="text-[10px] leading-snug text-[color:var(--ui-text-red-200)]">
            The selection could not be solved
            {selectedCompiled?.objectFailure === 'no-pixels'
              ? ' — this photo cannot be read on this device.'
              : selectedCompiled?.objectFailure === 'degenerate-trimap'
                ? ' — the box only contains one kind of pixel, so there is nothing to cut.'
                : selectedCompiled?.objectFailure === 'worker-error'
                  ? ' — the mask engine stopped unexpectedly.'
                  : '.'}{' '}
            Your box and ± hints are kept; the previous selection (if any) is still shown.
          </p>
          <button
            type="button"
            data-testid="mask-object-retry"
            onClick={() => ui.retryObjectSolve(selectedCompiled?.objectKey ?? null)}
            className={`${compact ? touchButtonClass : buttonClass} flex items-center justify-center gap-1`}
          >
            <RotateCcw className="h-3 w-3" /> Retry
          </button>
        </div>
      )}
    </div>
  );

  const semanticTools = source?.type === 'semantic' && (
    <div className="space-y-1.5" data-testid="mask-semantic-controls">
      <div className="grid grid-cols-3 gap-1" role="group" aria-label="Semantic categories">
        {MASK_SEMANTIC_CLASSES.map((id) => {
          const on = source.classes.includes(id);
          return (
            <button
              key={id}
              type="button"
              data-testid={`mask-semantic-class-${id}`}
              aria-pressed={on}
              onClick={() => void toggleSemanticClass(id)}
              className={`${compact ? touchButtonClass : buttonClass} flex items-center justify-center gap-1 ${
                on ? activeButtonClass : ''
              }`}
            >
              <span className={compact ? 'text-[10px]' : ''}>{MASK_SEMANTIC_CLASS_LABELS[id]}</span>
              {on && <span aria-hidden="true">✓</span>}
            </button>
          );
        })}
      </div>
      <Slider
        label="Confidence"
        testId="mask-semantic-confidence"
        value={Math.round(source.confidence * 100)}
        min={20}
        max={95}
        step={1}
        onChange={(value) => ui.setSemanticParams({ confidence: value / 100 })}
        compact={compact}
      />
      <Slider
        label="Edge softness"
        testId="mask-semantic-softness"
        value={Math.round(source.softness * 100)}
        min={0}
        max={100}
        step={1}
        onChange={(value) => ui.setSemanticParams({ softness: value / 100 })}
        compact={compact}
      />
      <p data-testid="mask-semantic-summary" className="text-[10px] leading-snug text-[color:var(--ui-text-slate400)]">
        {source.classes.map((id) => MASK_SEMANTIC_CLASS_LABELS[id]).join(' + ')} — categories add up (Sky + Water
        selects both). On-device scene model, nothing leaves the browser.
      </p>
      {semanticPending && (
        <p
          data-testid="mask-semantic-pending"
          className="flex items-center gap-1 text-[10px] text-[color:var(--ui-text-slate400)]"
        >
          <span className="inline-block h-2 w-2 animate-pulse rounded-full bg-amber-400" />
          Reading the scene in the background — the photo stays usable.
        </p>
      )}
      {semanticFailed && (
        <div
          data-testid="mask-semantic-failure"
          data-failure={semanticFailure}
          className="space-y-1 rounded border border-red-400/40 bg-red-950/30 p-1.5"
        >
          <p className="text-[10px] leading-snug text-[color:var(--ui-text-red-200)]">
            The scene could not be analysed
            {semanticFailure === 'no-pixels'
              ? ' — this photo cannot be read on this device.'
              : semanticFailure === 'out-of-memory'
                ? ' — the scene model ran out of memory on this device.'
                : semanticFailure === 'model-unavailable'
                  ? ' — the scene model could not be loaded.'
                  : ' — the mask engine stopped unexpectedly.'}{' '}
            Your categories and thresholds are kept.
          </p>
          <button
            type="button"
            data-testid="mask-semantic-retry"
            onClick={() => ui.retrySemanticSolve()}
            className={`${compact ? touchButtonClass : buttonClass} flex items-center justify-center gap-1`}
          >
            <RotateCcw className="h-3 w-3" /> Retry
          </button>
        </div>
      )}
    </div>
  );

  const refineBody = selected && source ? (
    <div className="space-y-2" data-testid="mask-stage-refine" data-source={source.type}>
      <div className={rowClass}>
        <span className="truncate font-semibold text-[color:var(--ui-text-slate100)]">
          {REFINE_TITLES[source.type]}
        </span>
        <span className="truncate text-[10px] text-[color:var(--ui-text-slate400)]">{selected.name}</span>
      </div>
      {previewRow}
      {sourceSwitcher}
      {source.type === 'object' && objectTools}
      {source.type === 'semantic' && semanticTools}
      {source.type === 'brush' && (
        <div className="space-y-1.5">
          <div className="flex gap-1">
            {(['add', 'subtract'] as const).map((mode) => (
              <button
                key={mode}
                type="button"
                data-testid={`mask-brush-mode-${mode}`}
                aria-pressed={ui.brushMode === mode}
                onClick={() => ui.setBrushMode(mode)}
                className={`${compact ? touchButtonClass : buttonClass} flex-1 ${ui.brushMode === mode ? activeButtonClass : ''}`}
              >
                {mode === 'add' ? 'Add' : 'Remove'}
              </button>
            ))}
            <button
              type="button"
              data-testid="mask-brush-undo"
              onClick={() => ui.undoStroke()}
              className={compact ? touchButtonClass : buttonClass}
              title="Undo stroke"
            >
              <Undo2 className="h-3 w-3" />
            </button>
            <button
              type="button"
              data-testid="mask-brush-clear"
              onClick={() => ui.clearStrokes()}
              className={compact ? touchButtonClass : buttonClass}
            >
              Clear
            </button>
          </div>
          <Slider
            label="Brush size"
            testId="mask-brush-size"
            value={Math.round(ui.brushSize * 100)}
            min={1}
            max={40}
            step={1}
            onChange={(value) => ui.setBrush({ size: value / 100 })}
            compact={compact}
          />
          <p className="text-[10px] text-[color:var(--ui-text-slate400)]">
            {source.strokes.length} stroke{source.strokes.length === 1 ? '' : 's'} · paint on the photo
          </p>
        </div>
      )}
      {source.type === 'color' && (
        <div className="space-y-1.5">
          <div className="flex flex-wrap items-center gap-1">
            {source.samples.map((sample, sampleIndex) => (
              <button
                key={sampleIndex}
                type="button"
                title="Remove sample"
                onClick={() => ui.removeColorSample(sampleIndex)}
                data-testid={`mask-color-sample-${sampleIndex}`}
                className="h-8 w-8 rounded-full border border-white/40"
                style={{ background: `rgb(${Math.round(sample.r * 255)}, ${Math.round(sample.g * 255)}, ${Math.round(sample.b * 255)})` }}
              />
            ))}
            {source.samples.length < MAX_COLOR_SAMPLES && (
              <button
                type="button"
                data-testid="mask-color-add-sample"
                aria-pressed={ui.eyedropper}
                onClick={() => ui.setEyedropper(!ui.eyedropper)}
                className={`${compact ? touchButtonClass : buttonClass} flex items-center gap-1 ${ui.eyedropper ? activeButtonClass : ''}`}
              >
                <Pipette className="h-3 w-3" /> {ui.eyedropper ? 'Tap the photo' : 'Pick colours'}
              </button>
            )}
          </div>
          <Slider
            label="Tolerance"
            testId="mask-color-tolerance"
            value={source.tolerance}
            min={0.02}
            max={0.9}
            step={0.01}
            onChange={(value) => ui.setColorParams({ tolerance: value })}
            compact={compact}
          />
        </div>
      )}
      {source.type === 'luminance' && (
        <div className="space-y-1.5">
          <div className="flex gap-1">
            {(Object.keys(LUMINANCE_PRESETS) as LuminancePreset[]).map((preset) => (
              <button
                key={preset}
                type="button"
                data-testid={`mask-luminance-${preset}`}
                onClick={() => ui.applyLuminancePreset(preset)}
                className={`${compact ? touchButtonClass : buttonClass} flex-1 capitalize`}
              >
                {preset}
              </button>
            ))}
          </div>
          <Slider
            label="Min luminance"
            testId="mask-luminance-min"
            value={Math.round(source.min * 100)}
            min={0}
            max={100}
            step={1}
            onChange={(value) => ui.setLuminance({ min: value / 100 })}
            compact={compact}
          />
          <Slider
            label="Max luminance"
            testId="mask-luminance-max"
            value={Math.round(source.max * 100)}
            min={0}
            max={100}
            step={1}
            onChange={(value) => ui.setLuminance({ max: value / 100 })}
            compact={compact}
          />
        </div>
      )}
      {(source.type === 'subject' || source.type === 'background') && (
        <p data-testid="mask-matte-source-state" className="text-[10px] leading-snug text-[color:var(--ui-text-slate400)]">
          {selectedCompiled?.matteMissing
            ? matteStatus === 'error'
              ? 'The subject matte failed, so this layer stays empty until it is retried.'
              : 'Waiting for the subject matte — this layer stays empty until it is ready.'
            : 'Uses the auto subject matte already in memory — no second inference.'}
        </p>
      )}

      {/* FIX-03 — technical parameters are real but not part of the everyday
          flow, so they live in one fold instead of in the way. */}
      <div className="rounded border border-[color:var(--ui-border-1b212c)]">
        <button
          type="button"
          data-testid="mask-advanced-toggle"
          aria-expanded={ui.advancedOpen}
          onClick={() => ui.setAdvancedOpen(!ui.advancedOpen)}
          className="flex min-h-[44px] w-full items-center justify-between px-2 text-[10px] font-semibold uppercase tracking-wider text-[color:var(--ui-text-slate400)]"
        >
          Advanced
          <ChevronDown className={`h-3.5 w-3.5 transition-transform ${ui.advancedOpen ? 'rotate-180' : ''}`} />
        </button>
        {ui.advancedOpen && (
          <div data-testid="mask-advanced" className="space-y-2 border-t border-[color:var(--ui-border-1b212c)] p-2">
            {source.type === 'object' && (
              <>
                <Slider
                  label="Edge sensitivity"
                  testId="mask-object-edge"
                  value={Math.round(source.edgeSensitivity * 100)}
                  min={0}
                  max={100}
                  step={1}
                  onChange={(value) => ui.setObjectParams({ edgeSensitivity: value / 100 })}
                  compact={compact}
                />
                <Slider
                  label="Refine passes"
                  testId="mask-object-iterations"
                  value={source.iterations}
                  min={1}
                  max={5}
                  step={1}
                  onChange={(value) => ui.setObjectParams({ iterations: value })}
                  compact={compact}
                />
                <Slider
                  label="Hint brush size"
                  testId="mask-object-hint-size"
                  value={Math.round(ui.brushSize * 100)}
                  min={1}
                  max={40}
                  step={1}
                  onChange={(value) => ui.setBrush({ size: value / 100 })}
                  compact={compact}
                />
                <Slider
                  label="GMM components"
                  testId="mask-object-components"
                  value={source.components}
                  min={1}
                  max={8}
                  step={1}
                  onChange={(value) => ui.setObjectParams({ components: value })}
                  compact={compact}
                />
              </>
            )}
            {source.type === 'brush' && (
              <>
                <Slider
                  label="Brush feather"
                  testId="mask-brush-feather"
                  value={Math.round(ui.brushFeather * 100)}
                  min={0}
                  max={100}
                  step={1}
                  onChange={(value) => ui.setBrush({ feather: value / 100 })}
                  compact={compact}
                />
                <Slider
                  label="Brush flow"
                  testId="mask-brush-flow"
                  value={Math.round(ui.brushFlow * 100)}
                  min={5}
                  max={100}
                  step={1}
                  onChange={(value) => ui.setBrush({ flow: value / 100 })}
                  compact={compact}
                />
              </>
            )}
            {source.type === 'color' && (
              <>
                <div className="flex gap-1">
                  {(['hsv', 'lab'] as const).map((space) => (
                    <button
                      key={space}
                      type="button"
                      aria-pressed={source.space === space}
                      onClick={() => ui.setColorParams({ space })}
                      className={`${buttonClass} flex-1 ${source.space === space ? activeButtonClass : ''}`}
                    >
                      {space.toUpperCase()}
                    </button>
                  ))}
                </div>
                <Slider
                  label="Soft transition"
                  testId="mask-color-softness"
                  value={source.softness}
                  min={0}
                  max={1}
                  step={0.02}
                  onChange={(value) => ui.setColorParams({ softness: value })}
                  compact={compact}
                />
              </>
            )}
            {source.type === 'luminance' && (
              <Slider
                label="Soft transition"
                testId="mask-luminance-softness"
                value={source.softness}
                min={0}
                max={1}
                step={0.02}
                onChange={(value) => ui.setLuminance({ softness: value })}
                compact={compact}
              />
            )}
            {source.type === 'semantic' && (
              <div className="space-y-1.5" data-testid="mask-semantic-overrides">
                <p className="text-[10px] font-semibold uppercase tracking-wider text-[color:var(--ui-text-slate400)]">
                  Per-category confidence
                </p>
                {source.classes.map((id) => {
                  const override = source.perClass.find((entry) => entry.id === id);
                  return (
                    <div key={id} data-testid={`mask-semantic-override-${id}`}>
                      <Slider
                        label={MASK_SEMANTIC_CLASS_LABELS[id]}
                        testId={`mask-semantic-confidence-${id}`}
                        value={Math.round((override?.confidence ?? source.confidence) * 100)}
                        min={20}
                        max={95}
                        step={1}
                        onChange={(value) => ui.setSemanticClassSetting(id, { confidence: value / 100 })}
                        onReset={override ? () => ui.resetSemanticClassSetting(id) : undefined}
                        compact={compact}
                      />
                    </div>
                  );
                })}
                <p className="text-[10px] leading-snug text-[color:var(--ui-text-slate400)]">
                  Tap a value to fall back to the source-wide confidence. Edge softness stays one control for the
                  whole selection.
                </p>
              </div>
            )}
            {/* Adding a second source is a refinement, so it belongs here and
                only here — the create menu in STATE A is the single way to make
                a new mask (FIX-03: no duplicate creation menu). */}
            <div className="flex flex-wrap gap-1">
              {(['subject', 'object', 'semantic', 'color', 'luminance', 'brush'] as MaskSourceType[]).map((type) => (
                <button
                  key={`add-${type}`}
                  type="button"
                  data-testid={`mask-add-source-${type}`}
                  onClick={() => void createSource(type, 'add')}
                  className={buttonClass}
                >
                  <Plus className="mr-0.5 inline h-3 w-3" />
                  {type}
                </button>
              ))}
              <button
                type="button"
                data-testid="mask-add-source-subtract-brush"
                onClick={() => void createSource('brush', 'subtract')}
                className={buttonClass}
              >
                − brush
              </button>
              {selected.sources.length > 1 && (
                <button
                  type="button"
                  data-testid="mask-remove-source"
                  onClick={() => ui.removeSource(sourceIndex)}
                  className={buttonClass}
                >
                  <X className="mr-0.5 inline h-3 w-3" /> Remove source
                </button>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  ) : (
    <p data-testid="mask-stage-refine" className="text-[10px] text-[color:var(--ui-text-slate400)]">
      Create a mask first.
    </p>
  );

  // ---------------------------------------------------------------------------
  // STATE C — Local Adjustment
  // ---------------------------------------------------------------------------
  const adjustBody = selected ? (
    <div className="space-y-2" data-testid="mask-stage-adjust">
      <div className={rowClass}>
        <span className="truncate font-semibold text-[color:var(--ui-text-slate100)]">Local adjustments</span>
        <span className="truncate text-[10px] text-[color:var(--ui-text-slate400)]">{selected.name}</span>
      </div>
      <div className="grid grid-cols-2 gap-1">
        <label className={rowClass}>
          <span>Invert</span>
          <input
            type="checkbox"
            data-testid="mask-layer-invert"
            checked={selected.inverted}
            onChange={(event) => ui.setInverted(event.target.checked)}
            className="h-4 w-4 accent-amber-400"
          />
        </label>
        <label className={rowClass}>
          <span>Enabled</span>
          <input
            type="checkbox"
            data-testid="mask-layer-enabled"
            checked={selected.enabled}
            onChange={(event) => ui.setEnabled(event.target.checked)}
            className="h-4 w-4 accent-amber-400"
          />
        </label>
      </div>
      <Slider
        label="Feather"
        testId="mask-layer-feather"
        value={Math.round(selected.feather * 1000) / 10}
        min={0}
        max={8}
        step={0.1}
        onChange={(value) => ui.setFeather(value / 100)}
        compact={compact}
      />
      <Slider
        label="Mask opacity"
        testId="mask-layer-opacity"
        value={Math.round(selected.opacity * 100)}
        min={0}
        max={100}
        step={1}
        onChange={(value) => ui.setOpacity(value / 100)}
        compact={compact}
      />
      {MASK_LAYER_ADJUSTMENT_KEYS.map((key) => {
        const definition = DEFINITIONS.get(key);
        if (!definition) return null;
        return (
          <Slider
            key={key}
            label={definition.label}
            testId={`mask-adjust-${key}`}
            value={selected.adjustment[key] ?? definition.defaultValue}
            min={definition.min}
            max={definition.max}
            step={definition.step}
            onChange={(value) => ui.setAdjustment(key, value)}
            onReset={() => ui.setAdjustment(key, null)}
            compact={compact}
          />
        );
      })}
      {adjustmentActive && (
        <p className="text-[10px] text-[color:var(--ui-text-slate400)]">
          Local adjustments apply only inside the mask; everything outside keeps its film rendering.
        </p>
      )}
      <button
        type="button"
        data-testid="mask-layer-to-refine"
        onClick={() => ui.setStage('refine')}
        className={`${compact ? touchButtonClass : buttonClass} flex w-full items-center justify-center gap-1`}
      >
        <Scan className="h-3.5 w-3.5" /> Back to the selection
      </button>
    </div>
  ) : (
    <p className="text-[10px] text-[color:var(--ui-text-slate400)]">Create a mask first.</p>
  );

  // ---------------------------------------------------------------------------
  // Chrome around the three states
  // ---------------------------------------------------------------------------
  const statusLine = (
    <>
      {matteError ? (
        <p data-testid="mask-matte-error" className="text-[10px] text-[color:var(--ui-text-amber-300)]">
          {matteError}
        </p>
      ) : null}
      {ui.notice ? (
        <p data-testid="mask-layer-notice" className="text-[10px] leading-snug text-[color:var(--ui-text-amber-300)]">
          {ui.notice}
        </p>
      ) : matteStatus === 'loading' || matteStatus === 'running' ? (
        <p data-testid="mask-matte-status" className="text-[10px] text-[color:var(--ui-text-slate400)]">
          Subject matte… {matteProgress != null ? `${Math.round(matteProgress * 100)}%` : ''}
        </p>
      ) : null}
    </>
  );

  const actionRow = compact ? (
    <div className="flex items-stretch gap-1.5">
      <button
        type="button"
        data-testid="mask-layer-reset"
        onClick={() => resetMaskLayers()}
        className={`${touchButtonClass} flex-none border-[color:var(--ui-border-2b3548)]`}
      >
        <RotateCcw className="h-3.5 w-3.5" /> Reset
      </button>
      <button
        type="button"
        data-testid="mask-layer-cancel"
        onClick={() => {
          invalidateSubjectMatteRequests();
          // FIX-04 — Cancel also discards an in-flight cut, so nothing from the
          // abandoned draft can land after the layers went back to the baseline.
          ui.discardObjectSolves();
          cancelSession();
          ui.closeEditor();
        }}
        className={`${touchButtonClass} flex-none border-[color:var(--ui-border-2b3548)]`}
      >
        <X className="h-3.5 w-3.5" /> Cancel
      </button>
      <button
        type="button"
        data-testid="mask-layer-apply"
        onClick={() => {
          commitSession();
          ui.closeEditor();
        }}
        className={`${touchButtonClass} flex-none border-amber-500 bg-amber-600 text-white`}
      >
        Apply
      </button>
    </div>
  ) : (
    <div className="flex flex-wrap gap-1">
      <button
        type="button"
        data-testid="mask-layer-apply"
        onClick={() => {
          commitSession();
          ui.closeEditor();
        }}
        className={buttonClass}
      >
        Apply
      </button>
      <button
        type="button"
        data-testid="mask-layer-cancel"
        onClick={() => {
          invalidateSubjectMatteRequests();
          ui.discardObjectSolves();
          cancelSession();
          ui.closeEditor();
        }}
        className={buttonClass}
      >
        Cancel
      </button>
      <button type="button" data-testid="mask-layer-reset" onClick={() => resetMaskLayers()} className={buttonClass}>
        Reset
      </button>
      <button type="button" data-testid="mask-layer-undo" disabled={!canUndo} onClick={undo} className={buttonClass}>
        Undo
      </button>
      <button type="button" data-testid="mask-layer-redo" disabled={!canRedo} onClick={redo} className={buttonClass}>
        Redo
      </button>
    </div>
  );

  /**
   * Stage strip: where am I, and the one way to each other state. The chips are
   * the navigation — on a narrow PC sidebar there is no room for chips plus two
   * separate buttons, and a clipped chip was exactly the kind of clutter FIX-03
   * removes.
   */
  const stageChip = (entry: 'manager' | 'refine' | 'adjust', label: string, testId: string) => (
    <button
      key={entry}
      type="button"
      data-testid={testId}
      aria-current={stage === entry ? 'step' : undefined}
      disabled={entry !== 'manager' && !selected}
      onClick={() => ui.setStage(entry)}
      className={`shrink-0 whitespace-nowrap rounded px-1.5 text-[9px] font-semibold uppercase tracking-wider transition-colors disabled:opacity-40 ${
        compact ? 'flex min-h-[44px] items-center' : 'py-1'
      } ${
        stage === entry
          ? 'bg-amber-500/20 text-[color:var(--ui-text-amber-300)]'
          : 'text-[color:var(--ui-text-slate400)] hover:text-[color:var(--ui-text-amber-300)]'
      }`}
    >
      {label}
    </button>
  );

  const stageBar = (
    <div className="flex flex-wrap items-center gap-1">
      {stage !== 'manager' && (
        <button
          type="button"
          data-testid="mask-stage-back"
          onClick={() => ui.setStage('manager')}
          className={`${compact ? 'flex min-h-[44px] items-center rounded-lg border px-2' : buttonClass} flex shrink-0 items-center gap-1 border-[color:var(--ui-border-2b3548)]`}
        >
          <ArrowLeft className="h-3.5 w-3.5" /> Masks
        </button>
      )}
      <div className="flex min-w-0 flex-1 items-center gap-1">
        {stageChip('manager', '1 Masks', 'mask-stage-chip-manager')}
        {stageChip('refine', '2 Refine', 'mask-stage-to-refine')}
        {stageChip('adjust', '3 Adjust', 'mask-stage-to-adjust')}
      </div>
    </div>
  );

  if (!ui.editing) {
    return (
      <div data-testid="mask-layer-panel" data-variant={variant} data-stage="closed" className="space-y-2">
        <div className={rowClass}>
          <span className="flex items-center gap-1.5">
            <Layers className="h-3.5 w-3.5 text-[color:var(--ui-text-amber-400)]" />
            <span className="font-semibold text-[color:var(--ui-text-slate100)]">Local masks</span>
          </span>
          <button type="button" data-testid="mask-layers-edit" onClick={openEditor} className={buttonClass}>
            {layers.length > 0 ? `Edit ${layers.length} mask${layers.length > 1 ? 's' : ''}` : 'Create mask'}
          </button>
        </div>
        {layers.length > 0 && (
          <p className="text-[10px] text-[color:var(--ui-text-slate400)]">
            {layers.map((layer) => layer.name).join(' · ')}
          </p>
        )}
      </div>
    );
  }

  const body = stage === 'manager' ? managerBody : stage === 'refine' ? refineBody : adjustBody;

  if (compact) {
    return (
      <div
        data-testid="mask-layer-panel"
        data-variant="compact"
        data-stage={stage}
        className="relative space-y-1.5 px-3 py-2"
      >
        <div className="flex items-center gap-2">
          <span className="flex items-center gap-1.5 text-[11px] font-semibold text-[color:var(--ui-text-slate100)]">
            <Layers className="h-3.5 w-3.5 text-[color:var(--ui-text-amber-400)]" />
            Masks
          </span>
          <span className="min-w-0 flex-1 truncate text-right text-[10px] text-[color:var(--ui-text-slate400)]">
            {selected ? selected.name : 'Pick a tool to start'}
          </span>
        </div>
        {stageBar}
        {/* FIX-03: the tools sit **in flow**, never as a sheet over the photo —
            the frame keeps its full height and stays fit, and the sheet cannot
            swallow a drag that was meant for the image. */}
        <div className="max-h-[44dvh] overflow-y-auto overscroll-contain">{body}</div>
        {actionRow}
        {statusLine}
      </div>
    );
  }

  return (
    <div data-testid="mask-layer-panel" data-variant={variant} data-stage={stage} className="space-y-2">
      <p className="text-[10px] leading-snug text-[color:var(--ui-text-slate400)]">
        Every mask lives on the photo, not on the screen: it follows Guided Upright and crop, and the export applies the same coverage.
      </p>
      {stageBar}
      {body}
      {statusLine}
      {actionRow}
    </div>
  );
}
