import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Pipette, Triangle } from 'lucide-react';
import { useEditorStore } from '../stores/editorStore';
import { useUIStore } from '../stores/uiStore';
import { computeHistogramFromRgba, type HistogramData } from '../engine/color/histogram';

const MAX_SAMPLE_EDGE = 192;
const THROTTLE_MS = 125;
const HISTOGRAM_BINS = 64;
const SVG_WIDTH = 256;
const SVG_HEIGHT = 64;
const SVG_PLOT_HEIGHT = 58;

function buildPolygonPoints(values: Uint32Array, maxCount: number): string {
  if (maxCount <= 0 || values.length === 0) return '';
  const denom = Math.max(1, values.length - 1);
  const parts: string[] = [`0,${SVG_HEIGHT}`];
  for (let i = 0; i < values.length; i++) {
    const x = ((i / denom) * SVG_WIDTH).toFixed(2);
    const y = (SVG_HEIGHT - Math.sqrt(values[i] / maxCount) * SVG_PLOT_HEIGHT).toFixed(2);
    parts.push(`${x},${y}`);
  }
  parts.push(`${SVG_WIDTH},${SVG_HEIGHT}`);
  return parts.join(' ');
}

function formatClipPct(pct: number): string {
  if (pct < 0.1) return '';
  return pct >= 10 ? `${Math.round(pct)}%` : `${pct.toFixed(1)}%`;
}

function channelToPercent(value: number): number {
  const clamped = Math.max(0, Math.min(255, value));
  return Math.round((clamped / 255) * 100);
}

export const HistogramPanel: React.FC = () => {
  const image = useEditorStore((s) => s.image);
  const adjustments = useEditorStore((s) => s.adjustments);
  const activeFilmId = useEditorStore((s) => s.activeFilmId);
  const activePresetId = useEditorStore((s) => s.activePresetId);

  const clippingShadows = useUIStore((s) => s.clippingShadows);
  const clippingHighlights = useUIStore((s) => s.clippingHighlights);
  const toggleClippingShadows = useUIStore((s) => s.toggleClippingShadows);
  const toggleClippingHighlights = useUIStore((s) => s.toggleClippingHighlights);
  const wbDropperActive = useUIStore((s) => s.wbDropperActive);
  const setWbDropperActive = useUIStore((s) => s.setWbDropperActive);
  const cursorRgb = useUIStore((s) => s.cursorRgb);

  const [histogram, setHistogram] = useState<HistogramData | null>(null);
  const offscreenCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const lastSampleTimeRef = useRef<number>(0);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const sampleCanvas = useCallback(() => {
    if (!image) {
      setHistogram(null);
      return;
    }

    const source =
      document.querySelector<HTMLCanvasElement>(
        '[data-testid="image-workspace"] canvas:not([data-detail-loupe])',
      ) || image.previewCanvas;

    if (!source || source.width <= 0 || source.height <= 0) {
      return;
    }

    try {
      let canvas = offscreenCanvasRef.current;
      if (!canvas) {
        canvas = document.createElement('canvas');
        offscreenCanvasRef.current = canvas;
      }

      const scale = Math.min(1, MAX_SAMPLE_EDGE / Math.max(source.width, source.height));
      const targetWidth = Math.max(1, Math.round(source.width * scale));
      const targetHeight = Math.max(1, Math.round(source.height * scale));

      if (canvas.width !== targetWidth) canvas.width = targetWidth;
      if (canvas.height !== targetHeight) canvas.height = targetHeight;

      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      if (!ctx) return;

      ctx.clearRect(0, 0, targetWidth, targetHeight);
      ctx.drawImage(source, 0, 0, targetWidth, targetHeight);
      const imageData = ctx.getImageData(0, 0, targetWidth, targetHeight);
      const data = computeHistogramFromRgba(
        imageData.data,
        targetWidth,
        targetHeight,
        HISTOGRAM_BINS,
      );
      setHistogram(data);
      lastSampleTimeRef.current = performance.now();
    } catch {
      // Ignore transient WebGL/canvas readback errors (e.g. context loss)
    }
  }, [image]);

  const scheduleSample = useCallback(() => {
    if (!image) {
      setHistogram(null);
      return;
    }
    const now = performance.now();
    const elapsed = now - lastSampleTimeRef.current;
    if (elapsed >= THROTTLE_MS) {
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
      sampleCanvas();
    } else if (timerRef.current === null) {
      timerRef.current = setTimeout(() => {
        timerRef.current = null;
        sampleCanvas();
      }, THROTTLE_MS - elapsed);
    }
  }, [image, sampleCanvas]);

  useEffect(() => {
    if (!image) {
      setHistogram(null);
      return;
    }
    scheduleSample();
  }, [image, adjustments, activeFilmId, activePresetId, scheduleSample]);

  useEffect(() => {
    if (!image) return;
    window.addEventListener('film-preview-rendered', scheduleSample);
    return () => {
      window.removeEventListener('film-preview-rendered', scheduleSample);
    };
  }, [image, scheduleSample]);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    };
  }, []);

  const polygons = useMemo(() => {
    if (!histogram || histogram.maxCount <= 0) return null;
    return {
      luma: buildPolygonPoints(histogram.luma, histogram.maxCount),
      r: buildPolygonPoints(histogram.r, histogram.maxCount),
      g: buildPolygonPoints(histogram.g, histogram.maxCount),
      b: buildPolygonPoints(histogram.b, histogram.maxCount),
    };
  }, [histogram]);

  const shadowPctLabel = histogram ? formatClipPct(histogram.shadowClippedPct) : '';
  const highlightPctLabel = histogram ? formatClipPct(histogram.highlightClippedPct) : '';
  const hasShadowClipping = (histogram?.shadowClippedPct ?? 0) >= 0.1;
  const hasHighlightClipping = (histogram?.highlightClippedPct ?? 0) >= 0.1;

  return (
    <section
      data-testid="docked-histogram"
      data-neutral-plot
      aria-label="Histogram"
      className="px-3 py-2.5 border-b border-[color:var(--ui-border-1c222c)] bg-[var(--ui-bg-0d0f14)] flex-shrink-0 select-none"
    >
      {/* Neutral dark plot box for high RGB contrast in both Light and Dark themes */}
      <div className="relative rounded-md border border-[color:var(--ui-border-1e232d)] bg-[#0b0f17] overflow-hidden">
        {/* Top-left Shadow Clipping toggle */}
        <button
          type="button"
          data-testid="histogram-shadow-clip"
          aria-pressed={clippingShadows}
          aria-label="Toggle Shadow Clipping"
          title={
            shadowPctLabel
              ? `Shadow Clipping (${shadowPctLabel})`
              : 'Toggle Shadow Clipping'
          }
          onClick={toggleClippingShadows}
          className={`absolute top-1 left-1 z-10 inline-flex items-center gap-0.5 rounded px-1 py-0.5 text-[9px] font-mono border transition-colors cursor-pointer ${
            clippingShadows
              ? 'border-blue-400 bg-blue-500/25 text-blue-200'
              : hasShadowClipping
                ? 'border-blue-500/50 bg-[#0b0f17]/80 text-blue-400 hover:border-blue-400'
                : 'border-slate-700/70 bg-[#0b0f17]/80 text-slate-400 hover:text-slate-200 hover:border-slate-500'
          }`}
        >
          <Triangle
            aria-hidden="true"
            className="w-2.5 h-2.5 fill-current"
          />
          {shadowPctLabel && <span>{shadowPctLabel}</span>}
        </button>

        {/* Top-right Highlight Clipping toggle */}
        <button
          type="button"
          data-testid="histogram-highlight-clip"
          aria-pressed={clippingHighlights}
          aria-label="Toggle Highlight Clipping"
          title={
            highlightPctLabel
              ? `Highlight Clipping (${highlightPctLabel})`
              : 'Toggle Highlight Clipping'
          }
          onClick={toggleClippingHighlights}
          className={`absolute top-1 right-1 z-10 inline-flex items-center gap-0.5 rounded px-1 py-0.5 text-[9px] font-mono border transition-colors cursor-pointer ${
            clippingHighlights
              ? 'border-red-400 bg-red-500/25 text-red-200'
              : hasHighlightClipping
                ? 'border-red-500/50 bg-[#0b0f17]/80 text-red-400 hover:border-red-400'
                : 'border-slate-700/70 bg-[#0b0f17]/80 text-slate-400 hover:text-slate-200 hover:border-slate-500'
          }`}
        >
          {highlightPctLabel && <span>{highlightPctLabel}</span>}
          <Triangle
            aria-hidden="true"
            className="w-2.5 h-2.5 fill-current"
          />
        </button>

        <svg
          viewBox={`0 0 ${SVG_WIDTH} ${SVG_HEIGHT}`}
          preserveAspectRatio="none"
          role="img"
          aria-label="RGB and luminance tonal histogram"
          className="block w-full h-[68px]"
        >
          {/* Subtle tonal zone dividers */}
          <g stroke="#334155" strokeOpacity="0.4" strokeWidth="0.75">
            <line x1="64" y1="0" x2="64" y2={SVG_HEIGHT} />
            <line x1="128" y1="0" x2="128" y2={SVG_HEIGHT} />
            <line x1="192" y1="0" x2="192" y2={SVG_HEIGHT} />
          </g>

          {polygons && (
            <>
              <polygon
                points={polygons.luma}
                fill="#e2e8f0"
                fillOpacity="0.14"
                stroke="#e2e8f0"
                strokeOpacity="0.55"
                strokeWidth="0.8"
              />
              <polygon
                points={polygons.r}
                fill="#f87171"
                fillOpacity="0.22"
                stroke="#f87171"
                strokeOpacity="0.85"
                strokeWidth="0.8"
              />
              <polygon
                points={polygons.g}
                fill="#4ade80"
                fillOpacity="0.22"
                stroke="#4ade80"
                strokeOpacity="0.85"
                strokeWidth="0.8"
              />
              <polygon
                points={polygons.b}
                fill="#60a5fa"
                fillOpacity="0.22"
                stroke="#60a5fa"
                strokeOpacity="0.85"
                strokeWidth="0.8"
              />
            </>
          )}
        </svg>
      </div>

      {/* Compact footer bar: WB Eyedropper + RGB % readout or dimensions */}
      <div className="mt-2 flex items-center justify-between gap-2 text-[10px] font-mono">
        <button
          type="button"
          data-testid="wb-eyedropper-toggle"
          aria-pressed={wbDropperActive}
          aria-label="White Balance Eyedropper (W)"
          title="White Balance Eyedropper (W)"
          onClick={() => setWbDropperActive(!wbDropperActive)}
          className={`inline-flex items-center gap-1 rounded px-1.5 py-0.5 border transition-colors cursor-pointer ${
            wbDropperActive
              ? 'border-amber-500 bg-amber-500/15 text-[color:var(--ui-text-amber-300)]'
              : 'border-[color:var(--ui-border-1e232d)] text-[color:var(--ui-text-slate400)] hover:bg-[var(--ui-bg-1a202b)] hover:text-[color:var(--ui-text-slate200)]'
          }`}
        >
          <Pipette aria-hidden="true" className="w-3 h-3" />
          <span>WB</span>
        </button>

        {cursorRgb ? (
          <div
            className="flex items-center gap-2 text-[color:var(--ui-text-slate300)] tabular-nums"
            aria-label="Cursor RGB percentage"
          >
            <span>
              <span className="text-red-400">R</span> {channelToPercent(cursorRgb.r)}%
            </span>
            <span>
              <span className="text-green-400">G</span> {channelToPercent(cursorRgb.g)}%
            </span>
            <span>
              <span className="text-blue-400">B</span> {channelToPercent(cursorRgb.b)}%
            </span>
          </div>
        ) : (
          <span className="text-[color:var(--ui-text-slate400)] truncate tabular-nums">
            {image ? `${image.originalWidth} × ${image.originalHeight}` : '—'}
          </span>
        )}
      </div>
    </section>
  );
};
