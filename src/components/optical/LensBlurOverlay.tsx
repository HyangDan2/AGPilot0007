import { useRef, useState } from 'react';
import type { PointerEvent as ReactPointerEvent } from 'react';
import type { BrushMask, MaskData } from '../../engine/contracts/masks';

export type LensPaintMode = 'subject' | 'defocus' | 'erase';

export interface LensBlurOverlayProps {
  /** Legacy depth brush target (pre-corrective depth model). */
  depthMask?: MaskData[] | null;
  onDepthMaskChange?: (next: MaskData[] | null) => void;
  /** Subject-focus target; when a change handler is given it wins over depthMask. */
  subjectMask?: MaskData[] | null;
  onSubjectMaskChange?: (next: MaskData[] | null) => void;
  /**
   * Matte refinement (WO-HF-01): with an auto matte present, Focus strokes go
   * to `matteAdd` and Defocus/Eraser strokes to `matteErase` instead of the
   * subject guide. The stacks ride in the lens blur contract; the composer
   * (`composeMatteAlpha` + `strokeCoverage`) feeds inspector/preview only.
   */
  matteAdd?: MaskData[] | null;
  matteErase?: MaskData[] | null;
  onMatteAddChange?: (next: MaskData[] | null) => void;
  onMatteEraseChange?: (next: MaskData[] | null) => void;
  matteActive?: boolean;
  mode?: LensPaintMode;
  hidden?: boolean;
  className?: string;
  /** Short-side brush radius (same units as mask strokes). */
  brushRadius?: number;
  brushFlow?: number;
  onDragStart?: () => void;
  onDragEnd?: () => void;
}

const DEPTH_MASK_ID = 'lens-depth-brush';
const SUBJECT_MASK_ID = 'lens-subject-brush';
const CUT_MASK_ID = 'lens-cut-brush';
const MATTE_ADD_MASK_ID = 'lens-matte-add';
const MATTE_ERASE_MASK_ID = 'lens-matte-erase';
const MIN_POINT_DISTANCE = 0.004;

const clamp01 = (value: number): number => Math.min(1, Math.max(0, value));

function brushIn(stack: MaskData[] | null, id: string, name: string, blend: BrushMask['blend']): BrushMask {
  const existing = stack?.find(
    (mask): mask is BrushMask => mask.kind === 'brush' && mask.id === id,
  );
  if (existing) return existing;
  return {
    id,
    name,
    enabled: true,
    blend,
    opacity: 1,
    inverted: false,
    kind: 'brush',
    strokes: [],
  };
}

function withBrush(stack: MaskData[] | null, brush: BrushMask): MaskData[] {
  if (!stack || stack.length === 0) return [brush];
  const index = stack.findIndex((mask) => mask.id === brush.id);
  if (index < 0) return [...stack, brush];
  return stack.map((mask, maskIndex) => (maskIndex === index ? brush : mask));
}

interface StrokeTarget {
  maskId: string;
  stroke: number;
}

/**
 * Paints the focus guide over the image. Subject mode marks what stays sharp
 * (add strokes), defocus marks background to blur and the eraser removes
 * subject paint (both subtract strokes). Coordinates and stroke fields match
 * the shared mask schema, so rasterization is normalized-resolution
 * independent. Every press starts a new stroke, which is one history entry
 * once the host commits at pointer-up.
 */
export function LensBlurOverlay({
  depthMask,
  onDepthMaskChange,
  subjectMask,
  onSubjectMaskChange,
  matteAdd,
  matteErase,
  onMatteAddChange,
  onMatteEraseChange,
  matteActive = false,
  mode = 'subject',
  hidden = false,
  className = '',
  brushRadius = 0.12,
  brushFlow = 0.8,
  onDragStart,
  onDragEnd,
}: LensBlurOverlayProps) {
  const frameRef = useRef<HTMLDivElement | null>(null);
  const paintingRef = useRef(false);
  const strokeRef = useRef<StrokeTarget | null>(null);
  const [painting, setPainting] = useState(false);

  if (hidden) return null;

  const matteTarget =
    matteActive && typeof onMatteAddChange === 'function' && typeof onMatteEraseChange === 'function';
  const subjectTarget = !matteTarget && typeof onSubjectMaskChange === 'function';

  const active = (() => {
    if (matteTarget) {
      if (mode === 'subject') {
        return {
          stack: matteAdd ?? null,
          commit: onMatteAddChange!,
          mask: brushIn(matteAdd ?? null, MATTE_ADD_MASK_ID, 'Matte add', 'add'),
          hardness: 0.6,
          flow: brushFlow,
          cut: false,
        };
      }
      return {
        stack: matteErase ?? null,
        commit: onMatteEraseChange!,
        mask: brushIn(matteErase ?? null, MATTE_ERASE_MASK_ID, 'Matte erase', 'add'),
        hardness: mode === 'erase' ? 0.95 : 0.5,
        flow: mode === 'erase' ? 1 : Math.min(brushFlow, 0.6),
        cut: true,
      };
    }
    if (!subjectTarget) {
      const stack = depthMask ?? null;
      return {
        stack,
        commit: onDepthMaskChange ?? (() => undefined),
        mask: brushIn(stack, DEPTH_MASK_ID, 'Depth brush', 'add'),
        hardness: 0.6,
        flow: brushFlow,
        cut: false,
      };
    }
    const stack = subjectMask ?? null;
    if (mode === 'subject') {
      return {
        stack,
        commit: onSubjectMaskChange!,
        mask: brushIn(stack, SUBJECT_MASK_ID, 'Subject brush', 'add'),
        hardness: 0.6,
        flow: brushFlow,
        cut: false,
      };
    }
    return {
      stack,
      commit: onSubjectMaskChange!,
      mask: brushIn(stack, CUT_MASK_ID, 'Background cut', 'subtract'),
      hardness: mode === 'erase' ? 0.95 : 0.5,
      flow: mode === 'erase' ? 1 : Math.min(brushFlow, 0.6),
      cut: true,
    };
  })();

  const stack = active.stack;
  const commitStack = active.commit;

  const readPoint = (event: { clientX: number; clientY: number }) => {
    const rect = frameRef.current?.getBoundingClientRect();
    if (!rect || rect.width <= 0 || rect.height <= 0) return null;
    return {
      x: clamp01((event.clientX - rect.left) / rect.width),
      y: clamp01((event.clientY - rect.top) / rect.height),
    };
  };

  const beginStroke = (event: ReactPointerEvent) => {
    if (event.button !== 0) return;
    const point = readPoint(event);
    if (!point) return;
    event.preventDefault();
    frameRef.current?.setPointerCapture(event.pointerId);
    const strokes = [
      ...active.mask.strokes,
      { points: [point], radius: brushRadius, hardness: active.hardness, flow: active.flow },
    ];
    const nextBrush: BrushMask = { ...active.mask, strokes };
    commitStack(withBrush(stack, nextBrush));
    strokeRef.current = { maskId: nextBrush.id, stroke: strokes.length - 1 };
    paintingRef.current = true;
    setPainting(true);
    onDragStart?.();
  };

  const extendStroke = (event: ReactPointerEvent) => {
    const target = strokeRef.current;
    if (!paintingRef.current || !target) return;
    const point = readPoint(event);
    if (!point) return;
    const mask = stack?.find((candidate): candidate is BrushMask => candidate.kind === 'brush' && candidate.id === target.maskId);
    if (!mask) return;
    const stroke = mask.strokes[target.stroke];
    if (!stroke) return;
    const last = stroke.points[stroke.points.length - 1];
    if (last && Math.hypot(point.x - last.x, point.y - last.y) < MIN_POINT_DISTANCE) return;
    const strokes = mask.strokes.map((candidate, index) =>
      index === target.stroke ? { ...candidate, points: [...candidate.points, point] } : candidate,
    );
    commitStack(withBrush(stack, { ...mask, strokes }));
  };

  const endStroke = () => {
    if (!paintingRef.current) return;
    paintingRef.current = false;
    strokeRef.current = null;
    setPainting(false);
    onDragEnd?.();
  };

  const strokeLayers = (stack ?? [])
    .filter((mask): mask is BrushMask => mask.kind === 'brush' && mask.enabled)
    .map((mask) => ({
      id: mask.id,
      cut: matteTarget ? active.cut : mask.blend === 'subtract',
      strokes: mask.strokes,
    }));
  const strokeCount = strokeLayers.reduce((count, layer) => count + layer.strokes.length, 0);

  const hint = matteTarget
    ? mode === 'subject'
      ? 'Matte · paint to add to the auto subject'
      : 'Matte · paint to erase from the auto subject'
    : subjectTarget
      ? mode === 'subject'
        ? 'Subject · paint what stays sharp'
        : mode === 'defocus'
          ? 'Defocus · paint background to blur'
          : 'Eraser · remove subject paint'
      : strokeCount === 0
        ? 'Paint depth: near (dark) → far (light)'
        : `Depth mask · ${strokeCount} stroke${strokeCount === 1 ? '' : 's'}`;

  const capsules = (cut: boolean) =>
    strokeLayers
      .filter((layer) => layer.cut === cut)
      .flatMap((layer) => layer.strokes);

  return (
    <div
      ref={frameRef}
      data-testid="lens-blur-overlay"
      className={`absolute inset-0 touch-none select-none ${painting ? 'cursor-crosshair' : ''} ${className}`}
      onPointerDown={beginStroke}
      onPointerMove={extendStroke}
      onPointerUp={endStroke}
      onPointerCancel={endStroke}
    >
      <svg className="pointer-events-none absolute inset-0 h-full w-full" viewBox="0 0 1 1" preserveAspectRatio="none">
        <defs>
          <mask id="lens-blur-keep-fill" maskUnits="userSpaceOnUse" x="0" y="0" width="1" height="1">
            <rect x="0" y="0" width="1" height="1" fill="black" />
            {capsules(false).map((stroke, index) => (
              <polyline
                key={`keep-${index}`}
                points={stroke.points.map((point) => `${point.x},${point.y}`).join(' ')}
                fill="none"
                stroke="white"
                strokeWidth={stroke.radius * 2}
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            ))}
          </mask>
          <mask id="lens-blur-cut-fill" maskUnits="userSpaceOnUse" x="0" y="0" width="1" height="1">
            <rect x="0" y="0" width="1" height="1" fill="black" />
            {capsules(true).map((stroke, index) => (
              <polyline
                key={`cut-${index}`}
                points={stroke.points.map((point) => `${point.x},${point.y}`).join(' ')}
                fill="none"
                stroke="white"
                strokeWidth={stroke.radius * 2}
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            ))}
          </mask>
        </defs>
        {/* Union tint: overlapping strokes read as one region instead of stacked discs. */}
        <rect x="0" y="0" width="1" height="1" fill="rgba(250,204,21,0.16)" mask="url(#lens-blur-keep-fill)" />
        <rect x="0" y="0" width="1" height="1" fill="rgba(244,114,182,0.18)" mask="url(#lens-blur-cut-fill)" />
        {strokeLayers.map((layer) =>
          layer.strokes.map((stroke, index) => {
            const points = stroke.points.map((point) => `${point.x},${point.y}`).join(' ');
            const color = (matteTarget || subjectTarget) && layer.cut ? 'rgba(244,114,182,0.85)' : 'rgba(250,204,21,0.85)';
            return (
              <polyline
                key={`${layer.id}-${index}`}
                data-testid="lens-blur-stroke"
                points={points}
                fill="none"
                stroke={color}
                strokeWidth={0.0035}
                strokeLinecap="round"
                strokeLinejoin="round"
                strokeDasharray={layer.cut ? '0.018 0.012' : undefined}
              />
            );
          }),
        )}
      </svg>
      <div className="pointer-events-none absolute left-2 top-2 rounded bg-black/55 px-2 py-1 text-[11px] text-amber-200">
        {hint}
      </div>
    </div>
  );
}