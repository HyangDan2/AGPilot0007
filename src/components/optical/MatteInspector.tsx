import { useEffect, useMemo, useRef } from 'react';
import { MATTE_SIZE, matteEdgeStrength } from '../../engine/optical/subjectMatte';
import { DEFAULT_MATTE_GRID_SIZE } from '../../engine/optical/matteModels';
import type { MatteView } from '../../stores/maskUiStore';

export interface MatteInspectorProps {
  /** Edge-refined composed alpha at the editor working resolution. */
  alpha: Uint8Array;
  width?: number;
  height?: number;
  image: CanvasImageSource | null;
  view: MatteView;
  zoom: 100 | 400;
  strokes: number;
  onViewChange: (view: MatteView) => void;
  onZoomChange: (zoom: 100 | 400) => void;
  className?: string;
}

const VIEWS: { value: MatteView; label: string }[] = [
  { value: 'cutout', label: 'Cutout' },
  { value: 'alpha', label: 'Alpha' },
  { value: 'edges', label: 'Edges' },
];

const chip =
  'rounded border px-2 py-0.5 text-[11px] transition-colors disabled:opacity-40';
const checkerboard =
  'bg-[length:16px_16px] bg-[image:linear-gradient(45deg,#2a2f38_25%,transparent_25%,transparent_75%,#2a2f38_75%),linear-gradient(45deg,#2a2f38_25%,#11141a_25%,#11141a_75%,#2a2f38_75%)] bg-[position:0_0,8px_8px]';

function makeCanvas(width: number, height: number): { canvas: HTMLCanvasElement; ctx: CanvasRenderingContext2D } | null {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  return ctx ? { canvas, ctx } : null;
}

/**
 * Alpha inspection: cutout over a checkerboard, raw 8-bit alpha, and an edge
 * overlay that exposes soft hair/fur boundaries. 100% fits the panel, 400%
 * magnifies the working-resolution alpha to per-pixel level so matting quality
 * can be judged honestly.
 */
export function MatteInspector({
  alpha,
  width = MATTE_SIZE,
  height = MATTE_SIZE,
  image,
  view,
  zoom,
  strokes,
  onViewChange,
  onZoomChange,
  className = '',
}: MatteInspectorProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const edgeStrength = useMemo(
    () => (view === 'edges' ? matteEdgeStrength(alpha, width, height) : null),
    [alpha, view, width, height],
  );

  useEffect(() => {
    const target = canvasRef.current;
    if (!target) return;
    const mask = makeCanvas(width, height);
    if (!mask) return;
    target.width = width;
    target.height = height;
    const ctx = target.getContext('2d');
    if (!ctx) return;
    ctx.clearRect(0, 0, width, height);

    if (view === 'alpha') {
      const pixels = ctx.createImageData(width, height);
      for (let index = 0; index < alpha.length; index++) {
        const value = alpha[index];
        pixels.data[index * 4] = value;
        pixels.data[index * 4 + 1] = value;
        pixels.data[index * 4 + 2] = value;
        pixels.data[index * 4 + 3] = 255;
      }
      ctx.putImageData(pixels, 0, 0);
      return;
    }

    if (image) ctx.drawImage(image, 0, 0, width, height);
    const alphaPixels = mask.ctx.createImageData(width, height);
    for (let index = 0; index < alpha.length; index++) {
      alphaPixels.data[index * 4] = 255;
      alphaPixels.data[index * 4 + 1] = 255;
      alphaPixels.data[index * 4 + 2] = 255;
      alphaPixels.data[index * 4 + 3] = alpha[index];
    }
    mask.ctx.putImageData(alphaPixels, 0, 0);
    ctx.globalCompositeOperation = 'destination-in';
    ctx.drawImage(mask.canvas, 0, 0);
    ctx.globalCompositeOperation = 'source-over';

    if (view === 'edges' && edgeStrength) {
      const overlay = ctx.getImageData(0, 0, width, height);
      for (let index = 0; index < edgeStrength.length; index++) {
        const strength = edgeStrength[index];
        if (strength <= 0.02) continue;
        const offset = index * 4;
        const weight = Math.min(1, strength * 1.6);
        overlay.data[offset] = Math.round(overlay.data[offset] * (1 - weight) + 250 * weight);
        overlay.data[offset + 1] = Math.round(overlay.data[offset + 1] * (1 - weight) + 204 * weight);
        overlay.data[offset + 2] = Math.round(overlay.data[offset + 2] * (1 - weight) + 21 * weight);
      }
      ctx.putImageData(overlay, 0, 0);
    }
  }, [alpha, image, view, edgeStrength, width, height]);

  useEffect(() => {
    if (zoom !== 400) return;
    const target = canvasRef.current;
    const viewport = target?.closest('[data-testid="matte-inspector-viewport"]') as HTMLElement | null;
    if (!target || !viewport) return;
    let sumX = 0;
    let sumY = 0;
    let count = 0;
    let edgeX = 0;
    let edgeY = 0;
    let edgeCount = 0;
    for (let index = 0; index < alpha.length; index++) {
      const value = alpha[index];
      if (value < 32) continue;
      const x = index % width;
      const y = (index / width) | 0;
      sumX += x;
      sumY += y;
      count += 1;
      if (value >= 16 && value <= 239) {
        edgeX += x;
        edgeY += y;
        edgeCount += 1;
      }
    }
    // Land on the soft boundary so 400% shows edge quality, not interior fill.
    const cx = edgeCount > 0 ? edgeX / edgeCount : count > 0 ? sumX / count : width / 2;
    const cy = edgeCount > 0 ? edgeY / edgeCount : count > 0 ? sumY / count : height / 2;
    const ratio = target.clientWidth / width;
    viewport.scrollLeft = Math.max(0, Math.min(viewport.scrollWidth - viewport.clientWidth, cx * ratio - viewport.clientWidth / 2));
    viewport.scrollTop = Math.max(0, Math.min(viewport.scrollHeight - viewport.clientHeight, cy * ratio - viewport.clientHeight / 2));
  }, [alpha, zoom, width, height]);

  return (
    <div className={`flex flex-col gap-2 ${className}`} data-testid="matte-inspector">
      <div className="flex items-center gap-1">
        {VIEWS.map((candidate) => (
          <button
            key={candidate.value}
            type="button"
            data-testid={`matte-view-${candidate.value}`}
            aria-pressed={view === candidate.value}
            onClick={() => onViewChange(candidate.value)}
            className={`${chip} ${view === candidate.value ? 'border-[color:var(--ui-accent)] text-[color:var(--ui-accent)]' : 'border-[color:var(--ui-border-1e2430)] text-[color:var(--ui-text-c8cfda)] hover:border-[color:var(--ui-accent)]'}`}
          >
            {candidate.label}
          </button>
        ))}
        <span className="flex-1" />
        {[100, 400].map((level) => (
          <button
            key={level}
            type="button"
            data-testid={`matte-zoom-${level}`}
            aria-pressed={zoom === level}
            onClick={() => onZoomChange(level as 100 | 400)}
            className={`${chip} ${zoom === level ? 'border-[color:var(--ui-accent)] text-[color:var(--ui-accent)]' : 'border-[color:var(--ui-border-1e2430)] text-[color:var(--ui-text-c8cfda)] hover:border-[color:var(--ui-accent)]'}`}
          >
            {level}%
          </button>
        ))}
      </div>
      <div
        className={`max-h-72 overflow-auto rounded border border-[color:var(--ui-border-1e2430)] ${checkerboard}`}
        data-testid="matte-inspector-viewport"
      >
        <canvas
          ref={canvasRef}
          data-testid="matte-inspector-canvas"
          className="block"
          style={{ width: zoom === 400 ? '400%' : '100%', height: 'auto', imageRendering: zoom === 400 ? 'pixelated' : 'auto' }}
        />
      </div>
      <span className="text-[11px] text-[color:var(--ui-text-8a94a6)]" data-testid="matte-stroke-count">
        {strokes > 0
          ? `${strokes} refinement stroke${strokes === 1 ? '' : 's'}`
          : `${width}×${height} refined alpha · ${DEFAULT_MATTE_GRID_SIZE}² model matte`}
      </span>
    </div>
  );
}