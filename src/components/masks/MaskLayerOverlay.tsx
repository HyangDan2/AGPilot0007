/**
 * WO-HF-04 · WO-05 — the mask preview and the brush/eyedropper on the photo.
 * WO-HF-04.2 — the Object Selection tools: box drag, corner handles, ± hints.
 *
 * The overlay sits exactly on the photo, so a pointer position is the output NIS
 * the renderer uses. Brush strokes and colour samples are pushed through the
 * same output→source projection the pixel pipeline samples with, which is why a
 * mask painted before a Guided Upright correction still sits on the same content
 * afterwards.
 *
 * The object rectangle is the same story in the other direction: it is stored in
 * source NIS and drawn back through `invertProjection`, so the box stays on the
 * object after the frame is warped or cropped.
 *
 * Preview and correction are independent (WO-05): the overlay can show the
 * selection while the adjustments are active, off, or being compared with the
 * original.
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import type { PointerEvent as ReactPointerEvent } from 'react';
import { useEditorStore } from '../../stores/editorStore';
import { objectSourceOf, useMaskLayerUiStore } from '../../stores/maskLayerStore';
import { useMaskUiStore } from '../../stores/maskUiStore';
import { compileMaskLayersForPhoto } from '../../engine/local/maskLayerRuntime';
import { frameProjection } from '../../engine/geometry/frameProjection';
import { invertProjection } from '../../engine/geometry/projectionInverse';
import { getMaskSourcePixels, sampleOriginalColor } from '../../engine/image/maskSourcePixels';
import type { MaskBrushStroke, MaskPoint } from '../../engine/contracts/maskLayers';
import type { CompiledMaskLayer } from '../../engine/local/maskLayerRaster';
import {
  isObjectRectUsable,
  objectRectCorners,
  objectRectFromPoints,
  resizeObjectRect,
  type ObjectRectCorner,
} from '../../engine/local/objectSelection';

const clamp01 = (value: number): number => Math.min(1, Math.max(0, value));

/** Handle hit radius, in CSS pixels (a finger needs the room). */
const HANDLE_POINTER_RADIUS = 24;
/** Flush interval for the live brush stroke. */
const STROKE_FLUSH_MS = 40;

function drawPreview(
  canvas: HTMLCanvasElement | null,
  layer: CompiledMaskLayer | null,
  mode: 'overlay' | 'alpha',
): void {
  if (!canvas || !layer) return;
  const { width, height, data } = layer.alpha;
  if (canvas.width !== width) canvas.width = width;
  if (canvas.height !== height) canvas.height = height;
  const context = canvas.getContext('2d');
  if (!context) return;
  const image = context.createImageData(width, height);
  for (let index = 0; index < data.length; index++) {
    const value = data[index];
    const offset = index * 4;
    if (mode === 'alpha') {
      const gray = Math.round(value * 255);
      image.data[offset] = gray;
      image.data[offset + 1] = gray;
      image.data[offset + 2] = gray;
      image.data[offset + 3] = 255;
    } else {
      image.data[offset] = 250;
      image.data[offset + 1] = 204;
      image.data[offset + 2] = 21;
      image.data[offset + 3] = Math.round(value * 150);
    }
  }
  context.putImageData(image, 0, 0);
}

type Drag =
  | { kind: 'none' }
  | { kind: 'rect-new'; anchor: MaskPoint; current: MaskPoint }
  | { kind: 'rect-resize'; corner: ObjectRectCorner; current: MaskPoint }
  | { kind: 'hint'; which: 'foreground' | 'background'; points: MaskPoint[] };

export function MaskLayerOverlay({ className = '' }: { className?: string }) {
  const ui = useMaskLayerUiStore();
  const image = useEditorStore((s) => s.image);
  const geometry = useEditorStore((s) => s.geometry);
  const optical = useEditorStore((s) => s.optical);
  const layersState = useEditorStore((s) => s.maskLayers);
  const compareMode = useEditorStore((s) => s.compareMode);
  const matteAlpha = useMaskUiStore((s) => s.matteAlpha);
  const matteWidth = useMaskUiStore((s) => s.matteWidth);
  const matteHeight = useMaskUiStore((s) => s.matteHeight);
  const matteVersion = useMaskUiStore((s) => s.matteVersion);
  const mattePhotoKey = useMaskUiStore((s) => s.mattePhotoKey);
  const frameRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const paintingRef = useRef(false);
  const pendingRef = useRef<MaskPoint[]>([]);
  const flushRef = useRef<number | null>(null);
  const [cursor, setCursor] = useState<{ x: number; y: number } | null>(null);
  const [drag, setDrag] = useState<Drag>({ kind: 'none' });
  const dragRef = useRef<Drag>({ kind: 'none' });

  const aspect = image && image.originalHeight > 0 ? image.originalWidth / image.originalHeight : 1;
  const projection = useMemo(
    () => frameProjection(geometry, optical, aspect),
    [geometry, optical, aspect],
  );
  const toSource = (point: MaskPoint): MaskPoint => (projection ? projection.map(point) : point);
  const toOutput = useMemo(() => {
    if (!projection) return (point: MaskPoint): MaskPoint => point;
    return invertProjection(projection.map) ?? ((point: MaskPoint) => point);
  }, [projection]);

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
    // FIX-04 — a worker answer changes no layer revision, so the solved cut only
    // reaches this canvas when the solve version is part of the identity.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [layersState, image, geometry, optical, matteAlpha, matteWidth, matteHeight, matteVersion, mattePhotoKey, ui.objectSolveVersion]);

  const selected =
    layersState.layers.find((layer) => layer.id === ui.selectedLayerId) ?? layersState.layers[0] ?? null;
  const selectedCompiled = selected
    ? compiled?.layers.find((layer) => layer.id === selected.id) ?? null
    : null;
  const objectSource = objectSourceOf(selected);
  const objectTool = objectSource && ui.photoTool.startsWith('object') ? ui.photoTool : null;
  // HF-04.3 — the scene categories are buttons, not a brush: a drag over the
  // photo while a Semantic source is active must not paint an accidental stroke
  // into the layer. Add a Brush source from Advanced when a fix-up is needed.
  const activeSource = selected
    ? selected.sources[Math.min(Math.max(0, ui.sourceIndex), selected.sources.length - 1)] ?? null
    : null;
  const semanticActive = activeSource?.type === 'semantic';

  useEffect(() => {
    drawPreview(canvasRef.current, selectedCompiled, ui.previewMode === 'alpha' ? 'alpha' : 'overlay');
  }, [selectedCompiled, ui.previewMode]);

  useEffect(() => () => {
    if (flushRef.current !== null) window.clearTimeout(flushRef.current);
  }, []);

  if (!image || !ui.editing) return null;
  const hidden = compareMode === 'original';
  // FIX-03 — the overlay is a refinement surface. In the manager and the
  // adjustment state it still draws the preview, but it must not swallow a drag
  // or paint a stroke the user did not ask for.
  const interactive = ui.stage === 'refine';

  const readOutput = (event: { clientX: number; clientY: number }): MaskPoint | null => {
    const rect = frameRef.current?.getBoundingClientRect();
    if (!rect || rect.width <= 0 || rect.height <= 0) return null;
    return {
      x: clamp01((event.clientX - rect.left) / rect.width),
      y: clamp01((event.clientY - rect.top) / rect.height),
    };
  };

  const flush = () => {
    flushRef.current = null;
    if (pendingRef.current.length === 0) return;
    const points = pendingRef.current;
    pendingRef.current = [];
    ui.extendBrushStroke(points);
  };

  const setDragState = (next: Drag) => {
    dragRef.current = next;
    setDrag(next);
  };

  /** Which corner handle (if any) is under this output point. */
  const cornerAt = (output: MaskPoint): ObjectRectCorner | null => {
    if (!objectSource || !isObjectRectUsable(objectSource.rect)) return null;
    const rect = frameRef.current?.getBoundingClientRect();
    if (!rect) return null;
    const tolerance = HANDLE_POINTER_RADIUS / Math.max(1, Math.min(rect.width, rect.height));
    const corners = objectRectCorners(objectSource.rect).map(toOutput);
    for (let index = 0; index < corners.length; index++) {
      if (
        Math.abs(corners[index].x - output.x) <= tolerance &&
        Math.abs(corners[index].y - output.y) <= tolerance
      ) {
        return index as ObjectRectCorner;
      }
    }
    return null;
  };

  const begin = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!interactive) return;
    if (event.button !== 0 && event.pointerType === 'mouse') return;
    const output = readOutput(event);
    if (!output) return;
    event.preventDefault();
    event.stopPropagation();
    frameRef.current?.setPointerCapture(event.pointerId);
    // The photo owns the screen while it is being touched (WO-05 mobile rule):
    // the details sheet folds instead of covering the frame.
    if (ui.detailsOpen) ui.setDetailsOpen(false);

    if (ui.eyedropper) {
      const source = toSource(output);
      const color = sampleOriginalColor(getMaskSourcePixels(image), source.x, source.y);
      if (!color) {
        ui.setNotice('This photo cannot be sampled on this device.');
        return;
      }
      const hasColorSource = selected?.sources.some((entry) => entry.type === 'color') ?? false;
      if (!hasColorSource) {
        const photoKey = image.workspaceKey ?? image.sourceUrl ?? null;
        ui.createLayer('color', photoKey);
      }
      ui.addColorSample(color);
      // Stays armed: the contract allows multiple samples per selection.
      return;
    }

    if (objectTool === 'object-rect') {
      const corner = cornerAt(output);
      if (corner !== null) {
        setDragState({ kind: 'rect-resize', corner, current: output });
        return;
      }
      setDragState({ kind: 'rect-new', anchor: output, current: output });
      return;
    }

    if (objectTool === 'object-foreground' || objectTool === 'object-background') {
      const which = objectTool === 'object-foreground' ? 'foreground' : 'background';
      setDragState({ kind: 'hint', which, points: [toSource(output)] });
      return;
    }

    if (semanticActive) return;
    paintingRef.current = true;
    ui.beginBrushStroke(toSource(output));
  };

  const move = (event: ReactPointerEvent<HTMLDivElement>) => {
    const rect = frameRef.current?.getBoundingClientRect();
    if (rect) setCursor({ x: event.clientX - rect.left, y: event.clientY - rect.top });
    const current = dragRef.current;
    if (current.kind !== 'none') {
      const output = readOutput(event);
      if (!output) return;
      event.preventDefault();
      event.stopPropagation();
      if (current.kind === 'hint') {
        const source = toSource(output);
        const points = [...current.points, source].slice(-512);
        setDragState({ ...current, points });
        return;
      }
      setDragState({ ...current, current: output });
      return;
    }
    if (!paintingRef.current) return;
    const output = readOutput(event);
    if (!output) return;
    event.preventDefault();
    event.stopPropagation();
    pendingRef.current.push(toSource(output));
    if (flushRef.current === null) {
      flushRef.current = window.setTimeout(flush, STROKE_FLUSH_MS);
    }
  };

  const end = (event: ReactPointerEvent<HTMLDivElement>) => {
    const current = dragRef.current;
    if (current.kind === 'rect-new') {
      const sourceA = toSource(current.anchor);
      const sourceB = toSource(current.current);
      const rect = objectRectFromPoints(sourceA, sourceB);
      if (rect.width > 0 && rect.height > 0) ui.setObjectRect(rect);
      setDragState({ kind: 'none' });
      event.stopPropagation();
      return;
    }
    if (current.kind === 'rect-resize') {
      const point = toSource(current.current);
      if (objectSource) ui.setObjectRect(resizeObjectRect(objectSource.rect, current.corner, point));
      setDragState({ kind: 'none' });
      event.stopPropagation();
      return;
    }
    if (current.kind === 'hint') {
      if (current.points.length > 0 && objectSource) {
        const stroke: MaskBrushStroke = {
          points: current.points.length === 1 ? [current.points[0], current.points[0]] : current.points,
          size: ui.brushSize,
          feather: ui.brushFeather,
          flow: 1,
        };
        ui.addObjectHintStroke(current.which, stroke);
      }
      setDragState({ kind: 'none' });
      event.stopPropagation();
      return;
    }
    if (paintingRef.current) {
      flush();
      paintingRef.current = false;
      ui.endBrushStroke();
      event.stopPropagation();
    }
  };

  const brushDiameter =
    ui.brushSize * Math.min(frameRef.current?.getBoundingClientRect().width ?? 1, frameRef.current?.getBoundingClientRect().height ?? 1);

  const objectRectOutline = objectSource
    ? objectRectCorners(objectSource.rect).map(toOutput)
    : null;
  const liveRect =
    drag.kind === 'rect-new'
      ? objectRectFromPoints(drag.anchor, drag.current)
      : drag.kind === 'rect-resize' && objectSource
        ? resizeObjectRect(objectSource.rect, drag.corner, toSource(drag.current))
        : null;
  const liveOutline = liveRect ? objectRectCorners(liveRect).map(toOutput) : null;
  const showHandles =
    objectTool === 'object-rect' && !!objectSource && isObjectRectUsable(objectSource.rect);

  const hintStrokes = objectSource
    ? [
        ...objectSource.foregroundStrokes.map((stroke) => ({ stroke, tone: 'plus' as const })),
        ...objectSource.backgroundStrokes.map((stroke) => ({ stroke, tone: 'minus' as const })),
      ]
    : [];

  const hintCursor = objectTool === 'object-foreground' || objectTool === 'object-background';

  return (
    <div
      ref={frameRef}
      data-testid="mask-layer-overlay"
      data-preview={ui.previewMode}
      data-stage={ui.stage}
      data-tool={ui.eyedropper ? 'eyedropper' : objectTool ?? 'brush'}
      role="application"
      aria-label={
        ui.eyedropper
          ? 'Tap the photo to sample a colour'
          : objectTool === 'object-rect'
            ? 'Drag a rectangle around the object'
            : hintCursor
              ? 'Paint a foreground or background hint'
              : 'Paint on the photo to edit the mask'
      }
      className={`absolute inset-0 z-10 touch-none select-none ${
        !interactive
          ? 'pointer-events-none'
          : ui.eyedropper || objectTool === 'object-rect'
            ? 'cursor-crosshair'
            : hintCursor
              ? 'cursor-copy'
              : 'cursor-none'
      } ${className}`}
      onPointerDown={begin}
      onPointerMove={move}
      onPointerUp={end}
      onPointerCancel={end}
      onPointerLeave={() => setCursor(null)}
      onWheel={(event) => event.stopPropagation()}
    >
      <canvas
        ref={canvasRef}
        aria-hidden="true"
        data-testid="mask-layer-preview"
        className={`pointer-events-none absolute inset-0 h-full w-full ${hidden || ui.previewMode === 'off' ? 'opacity-0' : ''} ${
          ui.previewMode === 'alpha' ? 'opacity-85' : ''
        }`}
      />
      <svg
        aria-hidden="true"
        data-testid="mask-object-overlay"
        className={`pointer-events-none absolute inset-0 h-full w-full ${hidden ? 'opacity-0' : ''}`}
        viewBox="0 0 1 1"
        preserveAspectRatio="none"
      >
        {objectRectOutline && (
          <polygon
            data-testid="mask-object-rect"
            points={polygonPoints(objectRectOutline)}
            fill="none"
            stroke="#fbbf24"
            strokeWidth={1.5}
            strokeDasharray="6 4"
            vectorEffect="non-scaling-stroke"
          />
        )}
        {liveOutline && (
          <polygon
            points={polygonPoints(liveOutline)}
            fill="rgba(251,191,36,0.12)"
            stroke="#fde68a"
            strokeWidth={2}
            strokeDasharray="6 4"
            vectorEffect="non-scaling-stroke"
          />
        )}
        {hintStrokes.map(({ stroke, tone }, strokeIndex) =>
          stroke.points.length > 1 ? (
            <polyline
              key={`${tone}-${strokeIndex}`}
              data-testid={`mask-object-hint-${tone}`}
              points={stroke.points
                .map((point) => {
                  const output = toOutput(point);
                  return `${output.x},${output.y}`;
                })
                .join(' ')}
              fill="none"
              stroke={tone === 'plus' ? '#34d399' : '#f87171'}
              strokeWidth={Math.max(4, stroke.size * 260)}
              strokeLinecap="round"
              vectorEffect="non-scaling-stroke"
              opacity={0.85}
            />
          ) : null,
        )}
        {drag.kind === 'hint' && drag.points.length > 1 && (
          <polyline
            data-testid="mask-object-hint-live"
            points={drag.points
              .map((point) => {
                const output = toOutput(point);
                return `${output.x},${output.y}`;
              })
              .join(' ')}
            fill="none"
            stroke={drag.which === 'foreground' ? '#6ee7b7' : '#fca5a5'}
            strokeWidth={Math.max(4, ui.brushSize * 260)}
            strokeLinecap="round"
            vectorEffect="non-scaling-stroke"
          />
        )}
      </svg>
      {showHandles &&
        objectRectCorners(objectSource!.rect)
          .map(toOutput)
          .map((corner, index) => (
            <span
              key={index}
              aria-hidden="true"
              data-testid={`mask-object-handle-${index}`}
              className="pointer-events-none absolute rounded-sm border border-amber-200 bg-amber-400/80"
              style={{
                left: `${corner.x * 100}%`,
                top: `${corner.y * 100}%`,
                width: 12,
                height: 12,
                marginLeft: -6,
                marginTop: -6,
              }}
            />
          ))}
      {!ui.eyedropper && !objectTool && cursor && (
        <span
          aria-hidden="true"
          className="pointer-events-none absolute rounded-full border border-amber-300/90 shadow-[0_0_0_1px_rgba(0,0,0,0.6)]"
          style={{
            left: cursor.x - brushDiameter / 2,
            top: cursor.y - brushDiameter / 2,
            width: brushDiameter,
            height: brushDiameter,
          }}
        />
      )}
    </div>
  );
}

function polygonPoints(points: MaskPoint[]): string {
  return points.map((point) => `${point.x},${point.y}`).join(' ');
}
