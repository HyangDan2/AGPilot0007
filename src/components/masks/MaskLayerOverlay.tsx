/**
 * WO-HF-04 · WO-05 — the mask preview and the brush/eyedropper on the photo.
 *
 * The overlay sits exactly on the photo, so a pointer position is the output NIS
 * the renderer uses. Brush strokes and colour samples are pushed through the
 * same output→source projection the pixel pipeline samples with, which is why a
 * mask painted before a Guided Upright correction still sits on the same content
 * afterwards.
 *
 * Preview and correction are independent (WO-05): the overlay can show the
 * selection while the adjustments are active, off, or being compared with the
 * original.
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import type { PointerEvent as ReactPointerEvent } from 'react';
import { useEditorStore } from '../../stores/editorStore';
import { useMaskLayerUiStore } from '../../stores/maskLayerStore';
import { useMaskUiStore } from '../../stores/maskUiStore';
import { compileMaskLayersForPhoto } from '../../engine/local/maskLayerRuntime';
import { frameProjection } from '../../engine/geometry/frameProjection';
import { getMaskSourcePixels, sampleOriginalColor } from '../../engine/image/maskSourcePixels';
import type { MaskPoint } from '../../engine/contracts/maskLayers';
import type { CompiledMaskLayer } from '../../engine/local/maskLayerRaster';

const clamp01 = (value: number): number => Math.min(1, Math.max(0, value));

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

  const aspect = image && image.originalHeight > 0 ? image.originalWidth / image.originalHeight : 1;
  const projection = useMemo(
    () => frameProjection(geometry, optical, aspect),
    [geometry, optical, aspect],
  );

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

  const selected =
    layersState.layers.find((layer) => layer.id === ui.selectedLayerId) ?? layersState.layers[0] ?? null;
  const selectedCompiled = selected
    ? compiled?.layers.find((layer) => layer.id === selected.id) ?? null
    : null;

  useEffect(() => {
    drawPreview(canvasRef.current, selectedCompiled, ui.previewMode === 'alpha' ? 'alpha' : 'overlay');
  }, [selectedCompiled, ui.previewMode]);

  useEffect(() => () => {
    if (flushRef.current !== null) window.clearTimeout(flushRef.current);
  }, []);

  if (!image || !ui.editing) return null;
  const hidden = compareMode === 'original';

  const readOutput = (event: { clientX: number; clientY: number }): MaskPoint | null => {
    const rect = frameRef.current?.getBoundingClientRect();
    if (!rect || rect.width <= 0 || rect.height <= 0) return null;
    return {
      x: clamp01((event.clientX - rect.left) / rect.width),
      y: clamp01((event.clientY - rect.top) / rect.height),
    };
  };

  const toSource = (point: MaskPoint): MaskPoint => (projection ? projection.map(point) : point);

  const flush = () => {
    flushRef.current = null;
    if (pendingRef.current.length === 0) return;
    const points = pendingRef.current;
    pendingRef.current = [];
    ui.extendBrushStroke(points);
  };

  const begin = (event: ReactPointerEvent<HTMLDivElement>) => {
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

    paintingRef.current = true;
    ui.beginBrushStroke(toSource(output));
  };

  const move = (event: ReactPointerEvent<HTMLDivElement>) => {
    const rect = frameRef.current?.getBoundingClientRect();
    if (rect) setCursor({ x: event.clientX - rect.left, y: event.clientY - rect.top });
    if (!paintingRef.current) return;
    const output = readOutput(event);
    if (!output) return;
    event.preventDefault();
    event.stopPropagation();
    pendingRef.current.push(toSource(output));
    if (flushRef.current === null) {
      flushRef.current = window.setTimeout(flush, 40);
    }
  };

  const end = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (paintingRef.current) {
      flush();
      paintingRef.current = false;
      ui.endBrushStroke();
      event.stopPropagation();
    }
  };

  const brushDiameter =
    ui.brushSize * Math.min(frameRef.current?.getBoundingClientRect().width ?? 1, frameRef.current?.getBoundingClientRect().height ?? 1);

  return (
    <div
      ref={frameRef}
      data-testid="mask-layer-overlay"
      data-preview={ui.previewMode}
      data-tool={ui.eyedropper ? 'eyedropper' : 'brush'}
      role="application"
      aria-label={
        ui.eyedropper ? 'Tap the photo to sample a colour' : 'Paint on the photo to edit the mask'
      }
      className={`absolute inset-0 z-10 touch-none select-none ${ui.eyedropper ? 'cursor-crosshair' : 'cursor-none'} ${className}`}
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
      {!ui.eyedropper && cursor && (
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
