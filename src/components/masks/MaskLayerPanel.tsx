/**
 * WO-HF-04 · WO-05 — Mask Layer Manager.
 *
 * One component for both layouts: `full` is the PC / tablet sidebar, `compact`
 * is the bar the mobile editor shows under the photo (the Guided Upright UX the
 * work order asks to reuse: the sheet is gone while editing, the photo keeps the
 * screen, Apply/Cancel/Reset sit within thumb reach, details fold away).
 */
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  Brush,
  ChevronDown,
  CircleDot,
  Copy,
  Eraser,
  Eye,
  Layers,
  Minus,
  Pipette,
  Plus,
  RotateCcw,
  Scan,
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
  MAX_COLOR_SAMPLES,
  type LuminancePreset,
  type MaskSourceMode,
  type MaskSourceType,
} from '../../engine/contracts/maskLayers';
import { ADJUSTMENT_DEFINITIONS } from '../../types/adjustments';

const DEFINITIONS = new Map(ADJUSTMENT_DEFINITIONS.map((definition) => [definition.key, definition]));
const buttonClass =
  'rounded border border-[color:var(--ui-border-2b3548)] px-2 py-1 text-[11px] font-medium text-[color:var(--ui-text-slate200)] transition-colors hover:border-[color:var(--ui-text-amber-400)] disabled:cursor-not-allowed disabled:opacity-40';
const activeButtonClass =
  'border-[color:var(--ui-text-amber-400)] bg-[color:var(--ui-bg-1a1f29)] text-[color:var(--ui-text-amber-300)]';
/** 44px is the smallest reliable touch target. */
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
];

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
}: {
  label: string;
  value: number;
  min: number;
  max: number;
  step: number;
  onChange: (value: number) => void;
  onReset?: () => void;
  testId?: string;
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
        className={sliderClass}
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
  const detailsOpen = compact ? ui.detailsOpen : true;
  const setDetailsOpen = (open: boolean) => ui.setDetailsOpen(open);
  const [renaming, setRenaming] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState('');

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
  }, [layersState, image, geometry, optical, matteAlpha, matteWidth, matteHeight, matteVersion, mattePhotoKey]);

  if (!image) return null;

  const layers = layersState.layers;
  const selected = layers.find((layer) => layer.id === ui.selectedLayerId) ?? layers[0] ?? null;
  const selectedCompiled = selected ? compiled?.layers.find((layer) => layer.id === selected.id) ?? null : null;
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

  const pickMode = (mode: MaskPreviewMode) => {
    ui.setPreviewMode(mode);
  };

  const holdOriginal = (pressed: boolean) => setCompareMode(pressed ? 'original' : 'none');

  const previewRow = (
    <div className="flex flex-wrap gap-1" role="group" aria-label="Mask preview">
      {(
        [
          ['off', 'Off'],
          ['overlay', 'Colour overlay'],
          ['alpha', 'B&W mask'],
        ] as [MaskPreviewMode, string][]
      ).map(([mode, label]) => (
        <button
          key={mode}
          type="button"
          data-testid={`mask-preview-${mode}`}
          aria-pressed={ui.previewMode === mode}
          onClick={() => pickMode(mode)}
          className={`${buttonClass} ${ui.previewMode === mode ? activeButtonClass : ''}`}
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
        className={`${buttonClass} flex items-center gap-1 ${compareMode === 'original' ? activeButtonClass : ''}`}
      >
        <Eye className="h-3 w-3" /> Before/After
      </button>
    </div>
  );

  const layerList = layers.length > 0 && (
    <ul data-testid="mask-layer-list" className="space-y-1">
      {layers.map((layer) => {
        const active = layer.id === selected?.id;
        const compiledLayer = compiled?.layers.find((entry) => entry.id === layer.id) ?? null;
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
                className="h-3.5 w-3.5 shrink-0 accent-amber-400"
              />
              <button
                type="button"
                data-testid={`mask-layer-select-${layer.id}`}
                onClick={() => ui.selectLayer(layer.id)}
                className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
              >
                <MaskThumb layer={compiledLayer} active={active} />
                <span className="min-w-0">
                  <span className="block truncate text-[11px] font-semibold text-[color:var(--ui-text-slate100)]">
                    {layer.name}
                  </span>
                  <span className="block truncate text-[10px] text-[color:var(--ui-text-slate400)]">
                    {maskLayerSourceSummary(layer)}
                    {compiledLayer ? ` · ${Math.round(compiledLayer.coverage * 100)}%` : ''}
                  </span>
                </span>
              </button>
              <button
                type="button"
                aria-label={`Duplicate ${layer.name}`}
                data-testid={`mask-layer-duplicate-${layer.id}`}
                onClick={() => ui.duplicateLayer(layer.id)}
                className="p-1 text-[color:var(--ui-text-slate400)] hover:text-[color:var(--ui-text-amber-300)]"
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
                className="p-1 text-[10px] font-mono text-[color:var(--ui-text-slate400)] hover:text-[color:var(--ui-text-amber-300)]"
              >
                Aa
              </button>
              <button
                type="button"
                aria-label={`Delete ${layer.name}`}
                data-testid={`mask-layer-delete-${layer.id}`}
                onClick={() => ui.deleteLayer(layer.id)}
                className="p-1 text-[color:var(--ui-text-slate400)] hover:text-[color:var(--ui-text-red-300)]"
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
  );

  if (!ui.editing) {
    return (
      <div data-testid="mask-layer-panel" data-variant={variant} className="space-y-2">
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

  const sourceParams = selected && (
    <div className="space-y-2">
      {selected.sources.map((source, index) => (
        <div key={index} className="space-y-1 rounded border border-[color:var(--ui-border-1b212c)] p-1.5">
          <div className={rowClass}>
            <span className="font-mono text-[10px] text-[color:var(--ui-text-amber-300)]">
              {index === 0 ? 'source' : source.mode} · {source.type}
            </span>
            {selected.sources.length > 1 && (
              <button
                type="button"
                aria-label="Remove source"
                onClick={() => ui.removeSource(index)}
                className="p-0.5 text-[color:var(--ui-text-slate400)] hover:text-[color:var(--ui-text-red-300)]"
              >
                <X className="h-3 w-3" />
              </button>
            )}
          </div>
          {source.type === 'color' && (
            <div className="space-y-1">
              <div className="flex flex-wrap items-center gap-1">
                {source.samples.map((sample, sampleIndex) => (
                  <button
                    key={sampleIndex}
                    type="button"
                    title="Remove sample"
                    onClick={() => ui.removeColorSample(sampleIndex)}
                    data-testid={`mask-color-sample-${sampleIndex}`}
                    className="h-4 w-4 rounded-full border border-white/40"
                    style={{ background: `rgb(${Math.round(sample.r * 255)}, ${Math.round(sample.g * 255)}, ${Math.round(sample.b * 255)})` }}
                  />
                ))}
                {source.samples.length < MAX_COLOR_SAMPLES && (
                  <button
                    type="button"
                    data-testid="mask-color-add-sample"
                    aria-pressed={ui.eyedropper}
                    onClick={() => ui.setEyedropper(!ui.eyedropper)}
                    className={`${buttonClass} flex items-center gap-1 ${ui.eyedropper ? activeButtonClass : ''}`}
                  >
                    <Pipette className="h-3 w-3" /> {ui.eyedropper ? 'Tap the photo' : 'Pick colours'}
                  </button>
                )}
              </div>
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
                label="Tolerance"
                testId="mask-color-tolerance"
                value={source.tolerance}
                min={0.02}
                max={0.9}
                step={0.01}
                onChange={(value) => ui.setColorParams({ tolerance: value })}
              />
              <Slider
                label="Soft transition"
                testId="mask-color-softness"
                value={source.softness}
                min={0}
                max={1}
                step={0.02}
                onChange={(value) => ui.setColorParams({ softness: value })}
              />
            </div>
          )}
          {source.type === 'luminance' && (
            <div className="space-y-1">
              <div className="flex gap-1">
                {(Object.keys(LUMINANCE_PRESETS) as LuminancePreset[]).map((preset) => (
                  <button
                    key={preset}
                    type="button"
                    data-testid={`mask-luminance-${preset}`}
                    onClick={() => ui.applyLuminancePreset(preset)}
                    className={`${buttonClass} flex-1 capitalize`}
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
              />
              <Slider
                label="Max luminance"
                testId="mask-luminance-max"
                value={Math.round(source.max * 100)}
                min={0}
                max={100}
                step={1}
                onChange={(value) => ui.setLuminance({ max: value / 100 })}
              />
              <Slider
                label="Soft transition"
                testId="mask-luminance-softness"
                value={source.softness}
                min={0}
                max={1}
                step={0.02}
                onChange={(value) => ui.setLuminance({ softness: value })}
              />
            </div>
          )}
          {source.type === 'brush' && (
            <div className="space-y-1">
              <div className="flex gap-1">
                {(['add', 'subtract'] as const).map((mode) => (
                  <button
                    key={mode}
                    type="button"
                    data-testid={`mask-brush-mode-${mode}`}
                    aria-pressed={ui.brushMode === mode}
                    onClick={() => ui.setBrushMode(mode)}
                    className={`${buttonClass} flex-1 ${ui.brushMode === mode ? activeButtonClass : ''}`}
                  >
                    {mode === 'add' ? 'Add' : 'Remove'}
                  </button>
                ))}
                <button type="button" data-testid="mask-brush-undo" onClick={() => ui.undoStroke()} className={buttonClass} title="Undo stroke">
                  <Undo2 className="h-3 w-3" />
                </button>
                <button type="button" data-testid="mask-brush-clear" onClick={() => ui.clearStrokes()} className={buttonClass}>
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
              />
              <Slider
                label="Brush feather"
                testId="mask-brush-feather"
                value={Math.round(ui.brushFeather * 100)}
                min={0}
                max={100}
                step={1}
                onChange={(value) => ui.setBrush({ feather: value / 100 })}
              />
              <p className="text-[10px] text-[color:var(--ui-text-slate400)]">
                {source.strokes.length} stroke{source.strokes.length === 1 ? '' : 's'} · paint on the photo
              </p>
            </div>
          )}
          {(source.type === 'subject' || source.type === 'background') && (
            <p
              data-testid="mask-matte-source-state"
              className="text-[10px] text-[color:var(--ui-text-slate400)]"
            >
              {selectedCompiled?.matteMissing
                ? matteStatus === 'error'
                  ? 'The subject matte failed, so this layer stays empty until it is retried.'
                  : 'Waiting for the subject matte — this layer stays empty until it is ready.'
                : 'Uses the auto subject matte already in memory — no second inference.'}
            </p>
          )}
          {source.type === 'object' && (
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
              <p
                data-testid="mask-object-rect-state"
                className="text-[10px] text-[color:var(--ui-text-slate400)]"
              >
                {source.rect.width > 0 && source.rect.height > 0
                  ? `Box ${Math.round(source.rect.width * 100)}% × ${Math.round(source.rect.height * 100)}% at ${Math.round(
                      source.rect.x * 100,
                    )}%, ${Math.round(source.rect.y * 100)}% — drag again to redraw, or use a corner handle.`
                  : 'Drag a rectangle around the object on the photo to start.'}
              </p>
              <Slider
                label="Edge sensitivity"
                testId="mask-object-edge"
                value={Math.round(source.edgeSensitivity * 100)}
                min={0}
                max={100}
                step={1}
                onChange={(value) => ui.setObjectParams({ edgeSensitivity: value / 100 })}
              />
              <Slider
                label="Hint brush size"
                testId="mask-object-hint-size"
                value={Math.round(ui.brushSize * 100)}
                min={1}
                max={40}
                step={1}
                onChange={(value) => ui.setBrush({ size: value / 100 })}
              />
              <Slider
                label="Refine passes"
                testId="mask-object-iterations"
                value={source.iterations}
                min={1}
                max={5}
                step={1}
                onChange={(value) => ui.setObjectParams({ iterations: value })}
              />
              <div className="flex flex-wrap items-center gap-1">
                <span
                  data-testid="mask-object-hint-count"
                  className="text-[10px] text-[color:var(--ui-text-slate400)]"
                >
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
              <p className="text-[10px] leading-snug text-[color:var(--ui-text-slate400)]">
                The cut reads the photo's own edges inside the box; paint + / − to pull a missed part in or
                push a stray part out.
              </p>
            </div>
          )}
        </div>
      ))}
      <div className="flex flex-wrap gap-1">
        {(['subject', 'object', 'color', 'luminance', 'brush'] as MaskSourceType[]).map((type) => (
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
      </div>
    </div>
  );

  async function createSource(type: MaskSourceType, mode: MaskSourceMode) {
    if (type === 'subject' || type === 'background') {
      const result = await ensureSubjectMatte();
      if (result === 'unavailable') {
        ui.setNotice('Subject selection needs the auto subject model, which this browser cannot run.');
        return;
      }
    }
    ui.addSource(type, mode);
    if (type === 'brush') ui.setBrushMode(mode === 'subtract' ? 'subtract' : 'add');
  }

  const selectedControls = selected && (
    <div className="space-y-2">
      <div className="grid grid-cols-2 gap-1">
        <label className={rowClass}>
          <span>Invert</span>
          <input
            type="checkbox"
            data-testid="mask-layer-invert"
            checked={selected.inverted}
            onChange={(event) => ui.setInverted(event.target.checked)}
            className="h-3.5 w-3.5 accent-amber-400"
          />
        </label>
        <label className={rowClass}>
          <span>Enabled</span>
          <input
            type="checkbox"
            data-testid="mask-layer-enabled"
            checked={selected.enabled}
            onChange={(event) => ui.setEnabled(event.target.checked)}
            className="h-3.5 w-3.5 accent-amber-400"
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
      />
      <Slider
        label="Mask opacity"
        testId="mask-layer-opacity"
        value={Math.round(selected.opacity * 100)}
        min={0}
        max={100}
        step={1}
        onChange={(value) => ui.setOpacity(value / 100)}
      />
      {sourceParams}
      <div className="space-y-1.5 border-t border-[color:var(--ui-border-1b212c)] pt-1.5">
        <p className="text-[10px] font-semibold uppercase tracking-wider text-[color:var(--ui-text-amber-400)]/90">
          Local adjustments
        </p>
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
            />
          );
        })}
      </div>
    </div>
  );

  // FIX-05 — the model's failure is never hidden behind a generic notice: a
  // layer waiting for a matte the device could not produce has to say so.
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
      <button type="button" data-testid="mask-layer-reset" onClick={() => resetMaskLayers()} className={`${touchButtonClass} flex-none border-[color:var(--ui-border-2b3548)]`}>
        <RotateCcw className="h-3.5 w-3.5" /> Reset
      </button>
      <button type="button" data-testid="mask-layer-cancel" onClick={() => { invalidateSubjectMatteRequests(); cancelSession(); ui.closeEditor(); }} className={`${touchButtonClass} flex-none border-[color:var(--ui-border-2b3548)]`}>
        <X className="h-3.5 w-3.5" /> Cancel
      </button>
      <button type="button" data-testid="mask-layer-apply" onClick={() => { commitSession(); ui.closeEditor(); }} className={`${touchButtonClass} flex-none border-amber-500 bg-amber-600 text-white`}>
        Apply
      </button>
    </div>
  ) : (
    <div className="flex flex-wrap gap-1">
      <button type="button" data-testid="mask-layer-apply" onClick={() => { commitSession(); ui.closeEditor(); }} className={buttonClass}>
        Apply
      </button>
      <button type="button" data-testid="mask-layer-cancel" onClick={() => { invalidateSubjectMatteRequests(); cancelSession(); ui.closeEditor(); }} className={buttonClass}>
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

  if (compact) {
    return (
      <div data-testid="mask-layer-panel" data-variant="compact" className="relative space-y-1.5 px-3 py-2">
        <div className="flex items-center gap-2">
          <span className="flex items-center gap-1.5 text-[11px] font-semibold text-[color:var(--ui-text-slate100)]">
            <Layers className="h-3.5 w-3.5 text-[color:var(--ui-text-amber-400)]" />
            Masks
          </span>
          {/* The theme FAB is fixed to the bottom-right corner of the viewport,
              so the toggle sits on the left of the bar where a thumb still
              reaches it and the FAB cannot cover it. */}
          <button
            type="button"
            data-testid="mask-layer-details-toggle"
            aria-expanded={detailsOpen}
            onClick={() => setDetailsOpen(!detailsOpen)}
            className="flex min-h-[44px] shrink-0 items-center justify-center rounded-lg border border-[color:var(--ui-border-2b3548)] px-2 text-[10px] font-semibold"
          >
            Details
            <ChevronDown className={`ml-1 h-3.5 w-3.5 transition-transform ${detailsOpen ? 'rotate-180' : ''}`} />
          </button>
          <span className="min-w-0 flex-1 truncate text-right text-[10px] text-[color:var(--ui-text-slate400)]">
            {selected ? selected.name : 'Pick a tool to start'}
          </span>
        </div>
        {createRow}
        {actionRow}
        {statusLine}
        {detailsOpen && (
          <div
            data-testid="mask-layer-details"
            className="absolute inset-x-0 bottom-full z-20 max-h-[52dvh] space-y-2 overflow-y-auto rounded-t-xl border border-b-0 border-[color:var(--ui-border-303641)] bg-[var(--ui-bg-11141c)] p-3 shadow-2xl"
          >
            {layerList || <p className="text-[10px] text-[color:var(--ui-text-slate400)]">No mask yet.</p>}
            {previewRow}
            {selectedControls}
          </div>
        )}
      </div>
    );
  }

  return (
    <div data-testid="mask-layer-panel" data-variant={variant} className="space-y-2">
      <p className="text-[10px] leading-snug text-[color:var(--ui-text-slate400)]">
        Every mask lives on the photo, not on the screen: it follows Guided Upright and crop, and the export applies the same coverage.
      </p>
      {createRow}
      {layerList}
      {previewRow}
      {statusLine}
      {selectedControls}
      {adjustmentActive && (
        <p className="text-[10px] text-[color:var(--ui-text-slate400)]">
          Local adjustments apply only inside the mask; everything outside keeps its film rendering.
        </p>
      )}
      {actionRow}
    </div>
  );
}
