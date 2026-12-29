import { useEffect, useRef, useState } from 'react';
import type {
  KeyboardEvent as ReactKeyboardEvent,
  PointerEvent as ReactPointerEvent,
  MouseEvent as ReactMouseEvent,
} from 'react';
import { Check, RotateCcw, Trash2 } from 'lucide-react';
import { getMaskSourcePixels } from '../../engine/image/maskSourcePixels';
import { findAutoHealSource, type SpotHealPoint } from '../../engine/local/spotHeal';
import { useEditorStore } from '../../stores/editorStore';
import {
  SPOT_HEAL_MAX_BRUSH_RADIUS,
  SPOT_HEAL_MIN_BRUSH_RADIUS,
  useSpotHealStore,
} from '../../stores/spotHealStore';

export interface SpotHealOverlayProps {
  className?: string;
}

interface RingDragState {
  spotId: string;
  part: 'target' | 'source';
  pointerId: number;
  rect: DOMRect;
}

const clamp01 = (value: number): number =>
  Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 0.5;

function resolveAutoSource(
  target: SpotHealPoint,
  radius: number,
  siblingCanvas: HTMLCanvasElement | null,
): SpotHealPoint | undefined {
  try {
    const image = useEditorStore.getState().image;
    const pixels = getMaskSourcePixels(image);
    if (pixels && pixels.width > 1 && pixels.height > 1) {
      return findAutoHealSource(pixels.data, pixels.width, pixels.height, target, radius);
    }

    if (siblingCanvas && siblingCanvas.width > 1 && siblingCanvas.height > 1) {
      const maxEdge = 256;
      const scale = Math.min(1, maxEdge / Math.max(siblingCanvas.width, siblingCanvas.height));
      const width = Math.max(2, Math.round(siblingCanvas.width * scale));
      const height = Math.max(2, Math.round(siblingCanvas.height * scale));
      const scratch = document.createElement('canvas');
      scratch.width = width;
      scratch.height = height;
      const ctx = scratch.getContext('2d', { willReadFrequently: true });
      if (ctx) {
        ctx.drawImage(siblingCanvas, 0, 0, width, height);
        const imageData = ctx.getImageData(0, 0, width, height);
        return findAutoHealSource(imageData.data, width, height, target, radius);
      }
    }
  } catch {
    // Fall back to default offset when canvas pixels cannot be read.
  }
  return undefined;
}

export function SpotHealOverlay({ className = '' }: SpotHealOverlayProps) {
  const editing = useSpotHealStore((s) => s.editing);
  const state = useSpotHealStore((s) => s.state);
  const activeMode = useSpotHealStore((s) => s.activeMode);
  const brushRadius = useSpotHealStore((s) => s.brushRadius);
  const selectedSpotId = useSpotHealStore((s) => s.selectedSpotId);

  const setEditing = useSpotHealStore((s) => s.setEditing);
  const setActiveMode = useSpotHealStore((s) => s.setActiveMode);
  const setBrushRadius = useSpotHealStore((s) => s.setBrushRadius);
  const addSpot = useSpotHealStore((s) => s.addSpot);
  const moveSpotTarget = useSpotHealStore((s) => s.moveSpotTarget);
  const moveSpotSource = useSpotHealStore((s) => s.moveSpotSource);
  const deleteSpot = useSpotHealStore((s) => s.deleteSpot);
  const selectSpot = useSpotHealStore((s) => s.selectSpot);
  const resetAll = useSpotHealStore((s) => s.resetAll);

  const overlayRef = useRef<HTMLDivElement | null>(null);
  const dragRef = useRef<RingDragState | null>(null);
  const handledPointerDownRef = useRef(false);
  const [overlaySize, setOverlaySize] = useState<{ width: number; height: number }>({
    width: 400,
    height: 400,
  });

  useEffect(() => {
    if (!editing) {
      dragRef.current = null;
      handledPointerDownRef.current = false;
      return;
    }

    const el = overlayRef.current;
    if (!el) return;

    const updateSize = () => {
      const rect = el.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        setOverlaySize({ width: rect.width, height: rect.height });
      }
    };
    updateSize();

    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(updateSize);
    observer.observe(el);
    return () => observer.disconnect();
  }, [editing]);

  if (!editing) return null;

  const shortSide = Math.max(1, Math.min(overlaySize.width, overlaySize.height));

  const readNormalizedPoint = (
    clientX: number,
    clientY: number,
    fallbackRect?: DOMRect,
  ): SpotHealPoint | null => {
    const liveRect = overlayRef.current?.getBoundingClientRect();
    const rect = liveRect && liveRect.width > 0 && liveRect.height > 0 ? liveRect : fallbackRect;
    if (!rect || rect.width <= 0 || rect.height <= 0) return null;
    return {
      x: clamp01((clientX - rect.left) / rect.width),
      y: clamp01((clientY - rect.top) / rect.height),
    };
  };

  const placeSpotAtClient = (clientX: number, clientY: number) => {
    const target = readNormalizedPoint(clientX, clientY);
    if (!target) return;
    const siblingCanvas = overlayRef.current?.parentElement?.querySelector('canvas') ?? null;
    const source = resolveAutoSource(target, brushRadius, siblingCanvas);
    addSpot(target, source);
  };

  const handleSurfacePointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 && event.pointerType === 'mouse') return;
    event.preventDefault();
    event.stopPropagation();
    handledPointerDownRef.current = true;
    placeSpotAtClient(event.clientX, event.clientY);
  };

  const handleSurfaceClick = (event: ReactMouseEvent<HTMLDivElement>) => {
    event.stopPropagation();
    if (handledPointerDownRef.current) {
      handledPointerDownRef.current = false;
      return;
    }
    placeSpotAtClient(event.clientX, event.clientY);
  };

  const beginRingDrag = (
    spotId: string,
    part: 'target' | 'source',
    event: ReactPointerEvent<HTMLButtonElement>,
  ) => {
    if (event.button !== 0 && event.pointerType === 'mouse') return;
    event.preventDefault();
    event.stopPropagation();
    selectSpot(spotId);

    const rect = overlayRef.current?.getBoundingClientRect();
    if (!rect || rect.width <= 0 || rect.height <= 0) return;

    dragRef.current = {
      spotId,
      part,
      pointerId: event.pointerId,
      rect,
    };

    try {
      overlayRef.current?.setPointerCapture?.(event.pointerId);
    } catch {
      // Synthetic pointer events in tests may not register an active pointerId.
    }
  };

  const handleSurfacePointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag) return;
    event.preventDefault();
    event.stopPropagation();
    const point = readNormalizedPoint(event.clientX, event.clientY, drag.rect);
    if (!point) return;
    if (drag.part === 'target') {
      moveSpotTarget(drag.spotId, point);
    } else {
      moveSpotSource(drag.spotId, point);
    }
  };

  const finishRingDrag = (event: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag) return;
    event.stopPropagation();
    dragRef.current = null;
    try {
      if (overlayRef.current?.hasPointerCapture?.(drag.pointerId)) {
        overlayRef.current.releasePointerCapture(drag.pointerId);
      }
    } catch {
      // Ignore synthetic test events without capture.
    }
  };

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.target instanceof HTMLInputElement) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      setEditing(false);
    } else if ((event.key === 'Delete' || event.key === 'Backspace') && selectedSpotId) {
      event.preventDefault();
      event.stopPropagation();
      deleteSpot(selectedSpotId);
    }
  };

  return (
    <div
      ref={overlayRef}
      data-testid="spot-heal-overlay"
      role="region"
      aria-label="Spot heal and clone overlay"
      tabIndex={0}
      className={`absolute inset-0 z-20 cursor-crosshair touch-none select-none outline-none ${className}`}
      onPointerDown={handleSurfacePointerDown}
      onClick={handleSurfaceClick}
      onPointerMove={handleSurfacePointerMove}
      onPointerUp={finishRingDrag}
      onPointerCancel={finishRingDrag}
      onKeyDown={handleKeyDown}
      onWheel={(e) => e.stopPropagation()}
    >
      {/* Connecting lines between source and target */}
      <svg
        aria-hidden="true"
        className="pointer-events-none absolute inset-0 h-full w-full"
        viewBox="0 0 1 1"
        preserveAspectRatio="none"
      >
        {state.spots.map((spot) => {
          const isSelected = spot.id === selectedSpotId;
          return (
            <line
              key={`line-${spot.id}`}
              data-testid={`spot-heal-line-${spot.id}`}
              x1={spot.source.x}
              y1={spot.source.y}
              x2={spot.target.x}
              y2={spot.target.y}
              stroke={isSelected ? 'rgba(56, 189, 248, 0.9)' : 'rgba(56, 189, 248, 0.45)'}
              strokeWidth={isSelected ? 1.75 : 1.25}
              strokeDasharray="4 3"
              vectorEffect="non-scaling-stroke"
            />
          );
        })}
      </svg>

      {/* Source & target rings rendered in CSS pixels so circles remain circular across aspect ratios */}
      {state.spots.map((spot) => {
        const isSelected = spot.id === selectedSpotId;
        const diameterPx = Math.max(14, spot.radius * shortSide * 2);

        return (
          <div key={spot.id} className="contents">
            <button
              type="button"
              data-testid={`spot-heal-source-${spot.id}`}
              aria-label={`Spot ${spot.id} source`}
              onPointerDown={(e) => beginRingDrag(spot.id, 'source', e)}
              onClick={(e) => e.stopPropagation()}
              className={`absolute rounded-full border-2 border-dashed border-cyan-400 bg-cyan-400/10 touch-none cursor-grab active:cursor-grabbing transition-opacity focus:outline-none ${
                isSelected ? 'opacity-100 ring-2 ring-cyan-300/60' : 'opacity-65 hover:opacity-95'
              }`}
              style={{
                left: `${spot.source.x * 100}%`,
                top: `${spot.source.y * 100}%`,
                width: `${diameterPx}px`,
                height: `${diameterPx}px`,
                transform: 'translate(-50%, -50%)',
              }}
            />
            <button
              type="button"
              data-testid={`spot-heal-target-${spot.id}`}
              aria-label={`Spot ${spot.id} target`}
              aria-pressed={isSelected}
              onPointerDown={(e) => beginRingDrag(spot.id, 'target', e)}
              onClick={(e) => e.stopPropagation()}
              className={`absolute rounded-full border-2 border-amber-400 bg-amber-400/10 touch-none cursor-grab active:cursor-grabbing transition-opacity focus:outline-none ${
                isSelected ? 'opacity-100 ring-2 ring-amber-300/70' : 'opacity-80 hover:opacity-100'
              }`}
              style={{
                left: `${spot.target.x * 100}%`,
                top: `${spot.target.y * 100}%`,
                width: `${diameterPx}px`,
                height: `${diameterPx}px`,
                transform: 'translate(-50%, -50%)',
              }}
            />
          </div>
        );
      })}

      {/* Compact floating bottom pill bar */}
      <div
        data-testid="spot-heal-toolbar"
        onPointerDown={(e) => e.stopPropagation()}
        onClick={(e) => e.stopPropagation()}
        className="absolute bottom-3 left-1/2 z-30 -translate-x-1/2 flex w-max max-w-[calc(100%-1.5rem)] flex-wrap items-center justify-center gap-1.5 rounded-full border border-[color:var(--ui-border-2b3548)] bg-[var(--ui-bg-141822)]/95 px-3 py-1.5 text-[11px] shadow-xl backdrop-blur-md cursor-default"
      >
        <div className="flex items-center rounded-full border border-[color:var(--ui-border-2b3548)] p-0.5">
          <button
            type="button"
            data-testid="spot-heal-mode-heal"
            aria-pressed={activeMode === 'heal'}
            onClick={() => setActiveMode('heal')}
            className={`rounded-full px-2.5 py-0.5 text-[11px] font-medium transition-colors ${
              activeMode === 'heal'
                ? 'bg-amber-600 text-white font-semibold'
                : 'text-[color:var(--ui-text-slate300)] hover:text-[color:var(--ui-text-slate100)]'
            }`}
          >
            Heal
          </button>
          <button
            type="button"
            data-testid="spot-heal-mode-clone"
            aria-pressed={activeMode === 'clone'}
            onClick={() => setActiveMode('clone')}
            className={`rounded-full px-2.5 py-0.5 text-[11px] font-medium transition-colors ${
              activeMode === 'clone'
                ? 'bg-amber-600 text-white font-semibold'
                : 'text-[color:var(--ui-text-slate300)] hover:text-[color:var(--ui-text-slate100)]'
            }`}
          >
            Clone
          </button>
        </div>

        <label className="flex items-center gap-1.5 px-1 text-[10px] text-[color:var(--ui-text-slate300)]">
          <span>Size</span>
          <input
            type="range"
            data-testid="spot-heal-brush-size"
            aria-label="Brush size"
            min={SPOT_HEAL_MIN_BRUSH_RADIUS}
            max={SPOT_HEAL_MAX_BRUSH_RADIUS}
            step={0.005}
            value={brushRadius}
            onChange={(e) => setBrushRadius(Number(e.target.value))}
            className="w-20 accent-amber-500"
          />
        </label>

        <button
          type="button"
          data-testid="spot-heal-delete"
          disabled={!selectedSpotId}
          onClick={() => {
            if (selectedSpotId) deleteSpot(selectedSpotId);
          }}
          title="Delete selected spot"
          aria-label="Delete selected spot"
          className="flex items-center gap-1 rounded-full border border-[color:var(--ui-border-2b3548)] px-2.5 py-1 text-[11px] font-medium text-[color:var(--ui-text-slate200)] transition-colors hover:border-red-400/60 hover:text-red-300 disabled:cursor-not-allowed disabled:opacity-40"
        >
          <Trash2 className="h-3 w-3" />
          <span>Delete</span>
        </button>

        <button
          type="button"
          data-testid="spot-heal-reset"
          disabled={state.spots.length === 0}
          onClick={() => resetAll()}
          title="Reset all spots"
          aria-label="Reset all spots"
          className="flex items-center gap-1 rounded-full border border-[color:var(--ui-border-2b3548)] px-2.5 py-1 text-[11px] font-medium text-[color:var(--ui-text-slate200)] transition-colors hover:border-amber-400/60 disabled:cursor-not-allowed disabled:opacity-40"
        >
          <RotateCcw className="h-3 w-3" />
          <span>Reset</span>
        </button>

        <button
          type="button"
          data-testid="spot-heal-done"
          onClick={() => setEditing(false)}
          className="flex items-center gap-1 rounded-full bg-amber-600 px-3 py-1 text-[11px] font-semibold text-white transition-colors hover:bg-amber-500"
        >
          <Check className="h-3 w-3" />
          <span>Done</span>
        </button>
      </div>
    </div>
  );
}
