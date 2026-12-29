import { useState } from 'react';
import {
  ArrowLeftRight,
  Crop,
  FlipHorizontal2,
  FlipVertical2,
  RotateCcw,
  RotateCw,
} from 'lucide-react';
import {
  MAX_STRAIGHTEN_DEGREES,
  MIN_CROP_EDGE,
  geometryIsIdentity,
  type CropRect,
  type RotationQuarter,
} from '../../engine/contracts/geometry';
import { useEditorStore } from '../../stores/editorStore';
import { useUIStore } from '../../stores/uiStore';
import { ResetValueButton } from '../ResetValueButton';

export interface AspectRatioPreset {
  id: string;
  label: string;
  /** Target width/height ratio in pixel space, or null for Original / Free. */
  ratio: number | null;
}

export const ASPECT_RATIO_PRESETS: readonly AspectRatioPreset[] = [
  { id: 'original', label: 'Original', ratio: null },
  { id: 'free', label: 'Free', ratio: null },
  { id: '1-1', label: '1:1', ratio: 1 },
  { id: '4-5', label: '4:5', ratio: 4 / 5 },
  { id: '3-2', label: '3:2', ratio: 3 / 2 },
  { id: '4-3', label: '4:3', ratio: 4 / 3 },
  { id: '16-9', label: '16:9', ratio: 16 / 9 },
] as const;

const EPSILON = 1e-9;

/**
 * Computes a normalized [0..1] centered CropRect matching `targetRatio`
 * (width / height) in image pixel space.
 */
export function computeCenteredCropForAspect(
  imageWidth: number,
  imageHeight: number,
  targetRatio: number,
): CropRect {
  if (
    !Number.isFinite(imageWidth) ||
    !Number.isFinite(imageHeight) ||
    !Number.isFinite(targetRatio) ||
    imageWidth <= 0 ||
    imageHeight <= 0 ||
    targetRatio <= 0
  ) {
    return { x: 0, y: 0, width: 1, height: 1 };
  }

  const imageAspect = imageWidth / imageHeight;
  if (Math.abs(imageAspect - targetRatio) <= EPSILON) {
    return { x: 0, y: 0, width: 1, height: 1 };
  }

  if (imageAspect > targetRatio) {
    const width = Math.min(1, Math.max(MIN_CROP_EDGE, targetRatio / imageAspect));
    return { x: (1 - width) / 2, y: 0, width, height: 1 };
  }

  const height = Math.min(1, Math.max(MIN_CROP_EDGE, imageAspect / targetRatio));
  return { x: 0, y: (1 - height) / 2, width: 1, height };
}

const buttonClass =
  'rounded border border-[color:var(--ui-border-2b3548)] px-2 py-1 text-[11px] font-medium text-[color:var(--ui-text-slate200)] transition-colors hover:border-[color:var(--ui-text-amber-400)] disabled:cursor-not-allowed disabled:opacity-40 cursor-pointer';
const activeButtonClass =
  'border-[color:var(--ui-text-amber-400)] bg-[color:var(--ui-bg-1a1f29)] text-[color:var(--ui-text-amber-300)]';

export function CropTransformPanel() {
  const image = useEditorStore((s) => s.image);
  const geometry = useEditorStore((s) => s.geometry);
  const setGeometry = useEditorStore((s) => s.setGeometry);
  const resetGeometry = useEditorStore((s) => s.resetGeometry);
  const cropOverlayOpen = useUIStore((s) => s.cropOverlayOpen);

  const [activePresetId, setActivePresetId] = useState<string>('original');
  const [swapped, setSwapped] = useState(false);

  if (!image) return null;

  const quarterSwapped = geometry.rotation === 90 || geometry.rotation === 270;
  const effectiveWidth = quarterSwapped ? image.originalHeight : image.originalWidth;
  const effectiveHeight = quarterSwapped ? image.originalWidth : image.originalHeight;

  const displayedPresetId =
    geometry.crop === null && activePresetId !== 'free' ? 'original' : activePresetId;
  const isIdentity = geometryIsIdentity(geometry);

  const handleSelectPreset = (preset: AspectRatioPreset) => {
    setActivePresetId(preset.id);
    setSwapped(false);
    if (preset.id === 'original') {
      setGeometry({ ...geometry, crop: null }, true);
      return;
    }
    if (preset.ratio === null) {
      return;
    }
    const crop = computeCenteredCropForAspect(effectiveWidth, effectiveHeight, preset.ratio);
    setGeometry({ ...geometry, crop }, true);
  };

  const handleSwapOrientation = () => {
    const preset = ASPECT_RATIO_PRESETS.find((p) => p.id === displayedPresetId);
    if (preset && preset.ratio !== null) {
      const nextSwapped = !swapped;
      setSwapped(nextSwapped);
      const targetRatio = nextSwapped ? 1 / preset.ratio : preset.ratio;
      const crop = computeCenteredCropForAspect(effectiveWidth, effectiveHeight, targetRatio);
      setGeometry({ ...geometry, crop }, true);
      return;
    }

    const currentW = (geometry.crop?.width ?? 1) * effectiveWidth;
    const currentH = (geometry.crop?.height ?? 1) * effectiveHeight;
    if (currentW <= 0 || currentH <= 0) return;
    setSwapped((prev) => !prev);
    const crop = computeCenteredCropForAspect(effectiveWidth, effectiveHeight, currentH / currentW);
    setGeometry({ ...geometry, crop }, true);
  };

  const handleRotate = (delta: 90 | 270) => {
    const nextRotation = ((geometry.rotation + delta) % 360) as RotationQuarter;
    setGeometry({ ...geometry, rotation: nextRotation }, true);
  };

  const handleFlipH = () => {
    setGeometry({ ...geometry, flipHorizontal: !geometry.flipHorizontal }, true);
  };

  const handleFlipV = () => {
    setGeometry({ ...geometry, flipVertical: !geometry.flipVertical }, true);
  };

  const commitGeometry = () => {
    const state = useEditorStore.getState();
    state.setGeometry(state.geometry, true);
  };

  const handleResetAll = () => {
    setActivePresetId('original');
    setSwapped(false);
    resetGeometry();
  };

  const formattedStraighten = `${geometry.straighten > 0 ? '+' : ''}${geometry.straighten.toFixed(1)}°`;

  return (
    <div
      data-testid="crop-transform-panel"
      className="space-y-2.5 border-b border-[color:var(--ui-border-1b212c)] pb-3"
    >
      <div className="flex items-center justify-between gap-2 text-[11px] text-[color:var(--ui-text-slate300)]">
        <span className="font-semibold text-[color:var(--ui-text-slate100)]">
          Crop &amp; Transform
        </span>
        <div className="flex items-center gap-1">
          <button
            type="button"
            data-testid="crop-overlay-toggle"
            aria-pressed={cropOverlayOpen}
            onClick={() => useUIStore.getState().setCropOverlayOpen(!cropOverlayOpen)}
            title="Toggle interactive 3×3 Crop overlay (R)"
            className={`${buttonClass} flex items-center gap-1 ${cropOverlayOpen ? activeButtonClass : ''}`}
          >
            <Crop className="h-3 w-3" />
            Drag crop (R)
          </button>
          <button
            type="button"
            data-testid="transform-reset"
            disabled={isIdentity}
            onClick={handleResetAll}
            className={`${buttonClass} flex items-center gap-1`}
          >
            <RotateCcw className="h-3 w-3" />
            Reset
          </button>
        </div>
      </div>

      {/* Aspect ratio presets + swap orientation */}
      <div className="space-y-1.5">
        <div className="flex items-center justify-between text-[10px] text-[color:var(--ui-text-slate400)]">
          <span>Aspect ratio</span>
          <button
            type="button"
            data-testid="crop-swap-orientation"
            aria-pressed={swapped}
            onClick={handleSwapOrientation}
            title="Swap crop orientation"
            className={`${buttonClass} flex items-center gap-1 px-1.5 py-0.5 text-[10px] ${swapped ? activeButtonClass : ''}`}
          >
            <ArrowLeftRight className="h-3 w-3" />
            Swap
          </button>
        </div>
        <div className="flex flex-wrap gap-1" role="group" aria-label="Aspect ratio presets">
          {ASPECT_RATIO_PRESETS.map((preset) => {
            const isActive = displayedPresetId === preset.id;
            return (
              <button
                key={preset.id}
                type="button"
                data-testid={`crop-ratio-${preset.id}`}
                aria-pressed={isActive}
                onClick={() => handleSelectPreset(preset)}
                className={`${buttonClass} ${isActive ? activeButtonClass : ''}`}
              >
                {preset.label}
              </button>
            );
          })}
        </div>
      </div>

      {/* Rotate 90° & Flip */}
      <div className="grid grid-cols-4 gap-1" role="group" aria-label="Rotate and flip">
        <button
          type="button"
          data-testid="transform-rotate-ccw"
          onClick={() => handleRotate(270)}
          title="Rotate 90° CCW"
          aria-label="Rotate 90° counter-clockwise"
          className={`${buttonClass} flex items-center justify-center gap-1`}
        >
          <RotateCcw className="h-3 w-3" />
          <span>-90°</span>
        </button>
        <button
          type="button"
          data-testid="transform-rotate-cw"
          onClick={() => handleRotate(90)}
          title="Rotate 90° CW"
          aria-label="Rotate 90° clockwise"
          className={`${buttonClass} flex items-center justify-center gap-1`}
        >
          <RotateCw className="h-3 w-3" />
          <span>+90°</span>
        </button>
        <button
          type="button"
          data-testid="transform-flip-h"
          aria-pressed={geometry.flipHorizontal}
          onClick={handleFlipH}
          title="Flip Horizontal"
          aria-label="Flip horizontal"
          className={`${buttonClass} flex items-center justify-center gap-1 ${geometry.flipHorizontal ? activeButtonClass : ''}`}
        >
          <FlipHorizontal2 className="h-3 w-3" />
          <span>H</span>
        </button>
        <button
          type="button"
          data-testid="transform-flip-v"
          aria-pressed={geometry.flipVertical}
          onClick={handleFlipV}
          title="Flip Vertical"
          aria-label="Flip vertical"
          className={`${buttonClass} flex items-center justify-center gap-1 ${geometry.flipVertical ? activeButtonClass : ''}`}
        >
          <FlipVertical2 className="h-3 w-3" />
          <span>V</span>
        </button>
      </div>

      {/* Straighten slider */}
      <div className="space-y-1">
        <div className="flex items-center justify-between text-xs">
          <span className="font-medium text-[color:var(--ui-text-slate300)]">Straighten</span>
          <ResetValueButton
            onClick={() => setGeometry({ ...geometry, straighten: 0 }, true)}
            aria-label="Reset Straighten to default"
            className="p-0 rounded-sm font-mono text-[11px] text-[color:var(--ui-text-slate400)] hover:bg-amber-500/10 hover:text-[color:var(--ui-text-amber-300)] focus-visible:outline-2 focus-visible:outline-amber-400 cursor-pointer touch-manipulation transition-colors"
          >
            {formattedStraighten}
          </ResetValueButton>
        </div>
        <input
          type="range"
          data-testid="transform-straighten"
          aria-label="Straighten"
          min={-MAX_STRAIGHTEN_DEGREES}
          max={MAX_STRAIGHTEN_DEGREES}
          step={0.1}
          value={geometry.straighten}
          onChange={(e) =>
            setGeometry({ ...geometry, straighten: Number(e.target.value) }, false)
          }
          onPointerUp={commitGeometry}
          onPointerCancel={commitGeometry}
          onKeyUp={commitGeometry}
          onBlur={commitGeometry}
          className="w-full accent-amber-500 touch-pan-x"
        />
      </div>
    </div>
  );
}
