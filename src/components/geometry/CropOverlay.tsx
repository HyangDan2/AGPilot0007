import { useEffect, useRef, useState } from 'react';
import type { KeyboardEvent as ReactKeyboardEvent, PointerEvent as ReactPointerEvent } from 'react';
import { Check, RotateCcw } from 'lucide-react';
import type { CropRect } from '../../engine/contracts/geometry';
import { useEditorStore } from '../../stores/editorStore';
import {
  CROP_HANDLES,
  fullFrameCrop,
  isFullFrameCrop,
  nudgeCrop,
  resizeCrop,
  type CropHandle,
  type CropResizeHandle,
} from './cropGeometry';

export interface CropOverlayProps {
  active: boolean;
  onDone?: () => void;
}

interface DragState {
  handle: CropHandle;
  pointerId: number;
  startX: number;
  startY: number;
  startCrop: CropRect;
  rect: DOMRect;
}

const HANDLE_CURSORS: Record<CropResizeHandle, string> = {
  nw: 'cursor-nwse-resize',
  ne: 'cursor-nesw-resize',
  sw: 'cursor-nesw-resize',
  se: 'cursor-nwse-resize',
  n: 'cursor-ns-resize',
  s: 'cursor-ns-resize',
  e: 'cursor-ew-resize',
  w: 'cursor-ew-resize',
};

const HANDLE_LABELS: Record<CropResizeHandle, string> = {
  nw: 'Top left crop handle',
  n: 'Top edge crop handle',
  ne: 'Top right crop handle',
  e: 'Right edge crop handle',
  se: 'Bottom right crop handle',
  s: 'Bottom edge crop handle',
  sw: 'Bottom left crop handle',
  w: 'Left edge crop handle',
};

function handlePosition(crop: CropRect, handle: CropResizeHandle): { x: number; y: number } {
  const cx = crop.x + crop.width / 2;
  const cy = crop.y + crop.height / 2;
  const right = crop.x + crop.width;
  const bottom = crop.y + crop.height;
  switch (handle) {
    case 'nw':
      return { x: crop.x, y: crop.y };
    case 'n':
      return { x: cx, y: crop.y };
    case 'ne':
      return { x: right, y: crop.y };
    case 'e':
      return { x: right, y: cy };
    case 'se':
      return { x: right, y: bottom };
    case 's':
      return { x: cx, y: bottom };
    case 'sw':
      return { x: crop.x, y: bottom };
    case 'w':
      return { x: crop.x, y: cy };
  }
}

export function CropOverlay({ active, onDone }: CropOverlayProps) {
  const geometry = useEditorStore((s) => s.geometry);
  const setGeometry = useEditorStore((s) => s.setGeometry);

  const overlayRef = useRef<HTMLDivElement | null>(null);
  const dragRef = useRef<DragState | null>(null);
  const draftCropRef = useRef<CropRect | null>(null);
  const [draftCrop, setDraftCrop] = useState<CropRect | null>(null);
  const [activeHandle, setActiveHandle] = useState<CropHandle | null>(null);

  useEffect(() => {
    if (!active) {
      dragRef.current = null;
      draftCropRef.current = null;
      setDraftCrop(null);
      setActiveHandle(null);
    }
  }, [active]);

  if (!active) return null;

  const crop: CropRect = draftCrop ?? geometry.crop ?? fullFrameCrop();

  const commitCrop = (nextCrop: CropRect) => {
    const normalized = isFullFrameCrop(nextCrop) ? null : nextCrop;
    setGeometry({ ...geometry, crop: normalized }, true);
  };

  const beginDrag = (handle: CropHandle, event: ReactPointerEvent<HTMLElement>) => {
    if (event.button !== 0 && event.pointerType === 'mouse') return;
    const rect = overlayRef.current?.getBoundingClientRect();
    if (!rect || rect.width <= 0 || rect.height <= 0) return;

    event.preventDefault();
    event.stopPropagation();

    const startCrop = draftCropRef.current ?? geometry.crop ?? fullFrameCrop();
    dragRef.current = {
      handle,
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      startCrop,
      rect,
    };
    draftCropRef.current = startCrop;
    setDraftCrop(startCrop);
    setActiveHandle(handle);

    try {
      overlayRef.current?.setPointerCapture?.(event.pointerId);
    } catch {
      // Synthetic pointer events in tests may not register an active pointerId.
    }
  };

  const handlePointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag) return;
    event.preventDefault();
    event.stopPropagation();

    const liveRect = overlayRef.current?.getBoundingClientRect();
    const rect = liveRect && liveRect.width > 0 && liveRect.height > 0 ? liveRect : drag.rect;
    const deltaX = (event.clientX - drag.startX) / rect.width;
    const deltaY = (event.clientY - drag.startY) / rect.height;
    const next = resizeCrop(drag.startCrop, drag.handle, deltaX, deltaY);

    draftCropRef.current = next;
    setDraftCrop(next);
  };

  const finishDrag = (commit: boolean, event: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag) return;
    event.stopPropagation();

    const finalCrop = draftCropRef.current ?? drag.startCrop;
    dragRef.current = null;
    draftCropRef.current = null;
    setDraftCrop(null);
    setActiveHandle(null);

    try {
      if (overlayRef.current?.hasPointerCapture?.(drag.pointerId)) {
        overlayRef.current.releasePointerCapture(drag.pointerId);
      }
    } catch {
      // Ignore synthetic test events without capture.
    }

    if (commit) {
      commitCrop(finalCrop);
    }
  };

  const handleKeyDown = (handle: CropHandle, event: ReactKeyboardEvent<HTMLElement>) => {
    if (event.key === 'Enter' || event.key === 'Escape') {
      if (onDone) {
        event.preventDefault();
        event.stopPropagation();
        onDone();
      }
      return;
    }

    const nudged = nudgeCrop(crop, handle, event.key, event.shiftKey);
    if (!nudged) return;
    event.preventDefault();
    event.stopPropagation();
    commitCrop(nudged);
  };

  const x1 = crop.x;
  const y1 = crop.y;
  const x2 = crop.x + crop.width;
  const y2 = crop.y + crop.height;
  const thirdX1 = x1 + crop.width / 3;
  const thirdX2 = x1 + (crop.width * 2) / 3;
  const thirdY1 = y1 + crop.height / 3;
  const thirdY2 = y1 + (crop.height * 2) / 3;

  const scrimPath = `M0,0 H1 V1 H0 Z M${x1},${y1} H${x2} V${y2} H${x1} Z`;

  return (
    <div
      ref={overlayRef}
      data-testid="crop-overlay"
      role="region"
      aria-label="Crop overlay"
      className="absolute inset-0 z-20 touch-none select-none overflow-visible"
      onPointerMove={handlePointerMove}
      onPointerUp={(e) => finishDrag(true, e)}
      onPointerCancel={(e) => finishDrag(false, e)}
      onWheel={(e) => e.stopPropagation()}
    >
      {/* Darkened outer scrim + 3x3 Rule-of-Thirds grid */}
      <svg
        aria-hidden="true"
        className="pointer-events-none absolute inset-0 h-full w-full overflow-visible"
        viewBox="0 0 1 1"
        preserveAspectRatio="none"
      >
        <path
          data-testid="crop-scrim"
          d={scrimPath}
          fill="rgba(0, 0, 0, 0.55)"
          fillRule="evenodd"
        />

        {/* 3x3 Rule of Thirds lines */}
        <line
          data-testid="crop-grid-v1"
          x1={thirdX1}
          y1={y1}
          x2={thirdX1}
          y2={y2}
          stroke="rgba(255, 255, 255, 0.55)"
          strokeWidth={1}
          vectorEffect="non-scaling-stroke"
        />
        <line
          data-testid="crop-grid-v2"
          x1={thirdX2}
          y1={y1}
          x2={thirdX2}
          y2={y2}
          stroke="rgba(255, 255, 255, 0.55)"
          strokeWidth={1}
          vectorEffect="non-scaling-stroke"
        />
        <line
          data-testid="crop-grid-h1"
          x1={x1}
          y1={thirdY1}
          x2={x2}
          y2={thirdY1}
          stroke="rgba(255, 255, 255, 0.55)"
          strokeWidth={1}
          vectorEffect="non-scaling-stroke"
        />
        <line
          data-testid="crop-grid-h2"
          x1={x1}
          y1={thirdY2}
          x2={x2}
          y2={thirdY2}
          stroke="rgba(255, 255, 255, 0.55)"
          strokeWidth={1}
          vectorEffect="non-scaling-stroke"
        />

        {/* Crop frame border */}
        <rect
          data-testid="crop-frame"
          x={x1}
          y={y1}
          width={crop.width}
          height={crop.height}
          fill="none"
          stroke="rgba(255, 255, 255, 0.95)"
          strokeWidth={1.5}
          vectorEffect="non-scaling-stroke"
        />
      </svg>

      {/* Center drag-to-move hit region */}
      <div
        data-testid="crop-move-area"
        role="button"
        tabIndex={0}
        aria-label="Move crop frame"
        onPointerDown={(e) => beginDrag('move', e)}
        onKeyDown={(e) => handleKeyDown('move', e)}
        className={`absolute touch-none ${activeHandle === 'move' ? 'cursor-grabbing' : 'cursor-move'}`}
        style={{
          left: `${x1 * 100}%`,
          top: `${y1 * 100}%`,
          width: `${crop.width * 100}%`,
          height: `${crop.height * 100}%`,
        }}
      />

      {/* 4 corner handles + 4 edge handles */}
      {CROP_HANDLES.map((handle) => {
        const pos = handlePosition(crop, handle);
        const isCorner = handle.length === 2;
        const isHorizontalEdge = handle === 'n' || handle === 's';
        const isSelected = activeHandle === handle;

        return (
          <button
            key={handle}
            type="button"
            data-testid={`crop-handle-${handle}`}
            aria-label={HANDLE_LABELS[handle]}
            onPointerDown={(e) => beginDrag(handle, e)}
            onKeyDown={(e) => handleKeyDown(handle, e)}
            className={`absolute z-10 flex items-center justify-center touch-none focus:outline-none focus-visible:ring-2 focus-visible:ring-amber-400 ${HANDLE_CURSORS[handle]}`}
            style={{
              left: `${pos.x * 100}%`,
              top: `${pos.y * 100}%`,
              width: '24px',
              height: '24px',
              transform: 'translate(-50%, -50%)',
            }}
          >
            {isCorner ? (
              <span
                aria-hidden="true"
                className={`block h-3 w-3 rounded-[2px] border-2 border-white shadow-[0_0_4px_rgba(0,0,0,0.75)] transition-colors ${
                  isSelected ? 'bg-amber-400' : 'bg-amber-400/90'
                }`}
              />
            ) : (
              <span
                aria-hidden="true"
                className={`block rounded-full shadow-[0_0_4px_rgba(0,0,0,0.75)] transition-colors ${
                  isHorizontalEdge ? 'h-1.5 w-4' : 'h-4 w-1.5'
                } ${isSelected ? 'bg-amber-400' : 'bg-white'}`}
              />
            )}
          </button>
        );
      })}

      {/* Optional compact floating action bar when onDone callback is provided */}
      {onDone && (
        <div
          data-testid="crop-overlay-bar"
          onPointerDown={(e) => e.stopPropagation()}
          onClick={(e) => e.stopPropagation()}
          className="absolute bottom-3 left-1/2 z-30 -translate-x-1/2 flex items-center gap-1.5 rounded-full border border-[color:var(--ui-border-2b3548)] bg-[var(--ui-bg-141822)]/95 px-2.5 py-1.5 text-[11px] shadow-xl backdrop-blur-md"
        >
          <button
            type="button"
            data-testid="crop-overlay-reset"
            disabled={geometry.crop === null}
            onClick={() => setGeometry({ ...geometry, crop: null }, true)}
            className="flex items-center gap-1 rounded-full border border-[color:var(--ui-border-2b3548)] px-2.5 py-1 text-[11px] font-medium text-[color:var(--ui-text-slate200)] transition-colors hover:border-amber-400/60 disabled:opacity-40"
          >
            <RotateCcw className="h-3 w-3" />
            Reset
          </button>
          <button
            type="button"
            data-testid="crop-overlay-done"
            onClick={onDone}
            className="flex items-center gap-1 rounded-full bg-amber-600 px-3 py-1 text-[11px] font-semibold text-white transition-colors hover:bg-amber-500"
          >
            <Check className="h-3 w-3" />
            Done
          </button>
        </div>
      )}
    </div>
  );
}
