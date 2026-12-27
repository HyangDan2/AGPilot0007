/**
 * WO-HF-03 — guide-line overlay for Guided Upright.
 *
 * The overlay covers exactly the photo, so a pointer position is the output NIS
 * the renderer used. Guides are stored in source NIS: a pointer is pushed
 * through output → corrected → source (the same inverse chain the source stage
 * samples with) and a guide is drawn back through source → corrected → output.
 *
 * The correction is not re-solved while a guide is dragged; it is re-solved once
 * on release. That keeps the photo from chasing the pointer while the guide is
 * still moving, and it makes every gesture a single undo step.
 *
 * Touch: the overlay owns the gesture (`touch-action: none`, pointer capture,
 * propagation stopped), so drawing a guide never pans or zooms the photo
 * underneath — the conflict the work order calls out for mobile.
 */
import { useMemo, useRef, useState } from 'react';
import type { PointerEvent as ReactPointerEvent } from 'react';
import { useEditorStore } from '../../stores/editorStore';
import { applyOpticalHomography, type Point2, type OpticalTransform } from '../../engine/contracts/optical';
import { geometryToSource, sourceToGeometry } from '../../engine/contracts/geometryMappings';
import { invertMat3 } from '../../engine/geometry/guidedUpright';
import type { GuideLine } from '../../engine/contracts/guidedUpright';
import { imageAspect, applyGuidedUprightFromGuides } from './guidedUprightActions';

const HANDLE_RADIUS_PX = 22;
/** Fingers are wider than a mouse: the same drag gets a 44px+ target on touch. */
const TOUCH_HANDLE_RADIUS_PX = 30;
const LINE_HIT_PX = 18;
const TOUCH_LINE_HIT_PX = 24;
const MIN_LINE_PX = 12;

type DragTarget =
  | { kind: 'endpoint'; guide: number; end: 0 | 1 }
  | { kind: 'line'; guide: number }
  | { kind: 'new'; guide: number };

const clamp01 = (value: number): number => Math.min(1, Math.max(0, value));

export interface GuidedUprightOverlayProps {
  className?: string;
}

export function GuidedUprightOverlay({ className = '' }: GuidedUprightOverlayProps) {
  const image = useEditorStore((s) => s.image);
  const geometry = useEditorStore((s) => s.geometry);
  const optical = useEditorStore((s) => s.optical);
  const guided = useEditorStore((s) => s.guidedUpright);
  const frameRef = useRef<HTMLDivElement | null>(null);
  const dragRef = useRef<{ target: DragTarget; origin: GuideLine[]; start: Point2 } | null>(null);
  const [dragging, setDragging] = useState<DragTarget['kind'] | null>(null);
  const [coarsePointer] = useState(
    () => typeof window !== 'undefined' && !!window.matchMedia && window.matchMedia('(pointer: coarse)').matches,
  );
  const handleRadius = coarsePointer ? TOUCH_HANDLE_RADIUS_PX : HANDLE_RADIUS_PX;
  const lineHit = coarsePointer ? TOUCH_LINE_HIT_PX : LINE_HIT_PX;
  const handleSize = coarsePointer ? 30 : 18;

  const sourceAspect = image ? imageAspect(image) : 1;
  const inverseOptical = useMemo(() => {
    if (!optical) return null;
    return invertMat3(optical.homography);
  }, [optical]);

  const mapToSource = (output: Point2): Point2 => {
    const corrected = geometryToSource(output, geometry, sourceAspect);
    if (!optical) return corrected;
    return applyOpticalHomography(optical.homography, corrected);
  };

  const mapToOutput = (source: Point2): Point2 => {
    const corrected = inverseOptical ? applyOpticalHomography(inverseOptical, source) : source;
    return sourceToGeometry(corrected, geometry, sourceAspect);
  };

  const readOutputPoint = (event: { clientX: number; clientY: number }): Point2 | null => {
    const rect = frameRef.current?.getBoundingClientRect();
    if (!rect || rect.width <= 0 || rect.height <= 0) return null;
    return {
      x: clamp01((event.clientX - rect.left) / rect.width),
      y: clamp01((event.clientY - rect.top) / rect.height),
    };
  };

  const pixelsFor = (output: Point2): { x: number; y: number } => {
    const rect = frameRef.current?.getBoundingClientRect();
    return { x: output.x * (rect?.width ?? 1), y: output.y * (rect?.height ?? 1) };
  };

  const guides = guided.guides;
  const drawn = guides.map((guide) => ({
    a: mapToOutput(guide.a),
    b: mapToOutput(guide.b),
  }));

  const hitTest = (output: Point2): DragTarget | null => {
    const pointer = pixelsFor(output);
    for (let index = 0; index < drawn.length; index++) {
      for (const end of [0, 1] as const) {
        const point = pixelsFor(drawn[index][end === 0 ? 'a' : 'b']);
        if (Math.hypot(point.x - pointer.x, point.y - pointer.y) <= handleRadius) {
          return { kind: 'endpoint', guide: index, end };
        }
      }
    }
    for (let index = 0; index < drawn.length; index++) {
      const a = pixelsFor(drawn[index].a);
      const b = pixelsFor(drawn[index].b);
      const dx = b.x - a.x;
      const dy = b.y - a.y;
      const lengthSq = dx * dx + dy * dy;
      if (lengthSq < 1) continue;
      const t = Math.max(0, Math.min(1, ((pointer.x - a.x) * dx + (pointer.y - a.y) * dy) / lengthSq));
      const distance = Math.hypot(pointer.x - (a.x + dx * t), pointer.y - (a.y + dy * t));
      if (distance <= lineHit) return { kind: 'line', guide: index };
    }
    return null;
  };

  const begin = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!image || !guided.active) return;
    if (event.button !== 0 && event.pointerType === 'mouse') return;
    const output = readOutputPoint(event);
    if (!output) return;
    event.preventDefault();
    event.stopPropagation();
    frameRef.current?.setPointerCapture(event.pointerId);

    const hit = hitTest(output);
    const origin = guides.map((guide) => ({ a: { ...guide.a }, b: { ...guide.b } }));
    const start = mapToSource(output);

    if (hit) {
      dragRef.current = { target: hit, origin, start };
      setDragging(hit.kind);
      return;
    }
    if (guides.length >= 2) return;
    const index = guides.length;
    const next = [...origin, { a: { ...start }, b: { ...start } }];
    dragRef.current = { target: { kind: 'new', guide: index }, origin: next, start };
    setDragging('new');
    useEditorStore.getState().setGuidedUpright({ guides: next }, false);
  };

  const move = (event: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag) return;
    const output = readOutputPoint(event);
    if (!output) return;
    event.preventDefault();
    event.stopPropagation();
    const source = mapToSource(output);
    const { target, origin, start } = drag;
    let next: GuideLine[];
    if (target.kind === 'new') {
      next = origin.map((guide, index) =>
        index === target.guide ? { a: guide.a, b: source } : guide,
      );
    } else if (target.kind === 'endpoint') {
      next = origin.map((guide, index) =>
        index === target.guide
          ? { a: target.end === 0 ? source : guide.a, b: target.end === 1 ? source : guide.b }
          : guide,
      );
    } else {
      const delta = { x: source.x - start.x, y: source.y - start.y };
      next = origin.map((guide, index) =>
        index === target.guide
          ? {
              a: { x: clamp01(guide.a.x + delta.x), y: clamp01(guide.a.y + delta.y) },
              b: { x: clamp01(guide.b.x + delta.x), y: clamp01(guide.b.y + delta.y) },
            }
          : guide,
      );
    }
    useEditorStore.getState().setGuidedUpright({ guides: next }, false);
  };

  const end = (event: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    dragRef.current = null;
    setDragging(null);
    if (!drag) return;
    event.stopPropagation();
    const rect = frameRef.current?.getBoundingClientRect();
    const state = useEditorStore.getState();
    // A tap that never became a line is not a guide.
    const guidesNow = state.guidedUpright.guides.filter((guide) => {
      const a = mapToOutput(guide.a);
      const b = mapToOutput(guide.b);
      const pixels = Math.hypot((a.x - b.x) * (rect?.width ?? 1), (a.y - b.y) * (rect?.height ?? 1));
      return pixels >= MIN_LINE_PX;
    });
    state.setGuidedUpright({ guides: guidesNow }, false);
    if (guidesNow.length === 2) applyGuidedUprightFromGuides({ state: { ...state.guidedUpright, guides: guidesNow } });
  };

  if (!image || !guided.active) return null;

  return (
    <div
      ref={frameRef}
      data-testid="guided-upright-overlay"
      data-mode={guided.mode}
      data-guides={guides.length}
      aria-label={
        guides.length === 0
          ? 'Draw the first guide line'
          : guides.length === 1
            ? 'Draw the second guide line'
            : 'Adjust the guide lines'
      }
      role="application"
      className={`absolute inset-0 z-10 touch-none select-none ${dragging ? 'cursor-crosshair' : 'cursor-crosshair'} ${className}`}
      onPointerDown={begin}
      onPointerMove={move}
      onPointerUp={end}
      onPointerCancel={end}
      onWheel={(event) => event.stopPropagation()}
    >
      <svg
        className="pointer-events-none absolute inset-0 h-full w-full"
        viewBox="0 0 1 1"
        preserveAspectRatio="none"
        aria-hidden="true"
      >
        {drawn.map((guide, index) => (
          <g key={`guide-${index}`}>
            <line
              data-testid={`guided-upright-line-${index}`}
              x1={guide.a.x}
              y1={guide.a.y}
              x2={guide.b.x}
              y2={guide.b.y}
              stroke="rgba(250, 204, 21, 0.95)"
              strokeWidth={2}
              strokeDasharray={index === 0 ? undefined : '6 4'}
              vectorEffect="non-scaling-stroke"
            />
            {([guide.a, guide.b] as Point2[]).map((point, endIndex) => (
              <text
                key={`endpoint-label-${endIndex}`}
                x={point.x}
                y={point.y}
                aria-hidden="true"
                fill="transparent"
                fontSize={0.001}
              >
                {endIndex + 1}
              </text>
            ))}
            <text
              x={(guide.a.x + guide.b.x) / 2}
              y={(guide.a.y + guide.b.y) / 2}
              dx={0.012}
              dy={-0.012}
              fill="rgba(250, 204, 21, 1)"
              fontSize={0.028}
              // The viewBox is one unit wide: a stroke width in user units would be
              // multiplied by the frame size, so the halo is 0.002 (about a pixel).
              style={{ paintOrder: 'stroke', stroke: 'rgba(0,0,0,0.6)', strokeWidth: 0.002 }}
            >
              {index + 1}
            </text>
          </g>
        ))}
      </svg>
      {/* Endpoint handles are drawn in pixel space, not in the 1-unit viewBox:
          a circle in user units would stretch with the photo's aspect, and on a
          phone the handle has to stay a finger-sized target whatever the frame. */}
      {drawn.map((guide, index) =>
        ([
          ['a', guide.a],
          ['b', guide.b],
        ] as const).map(([end, point], endIndex) => (
          <span
            key={`handle-${index}-${end}`}
            data-testid={`guided-upright-handle-${index}-${endIndex}`}
            data-touch-target-px={handleRadius * 2}
            aria-hidden="true"
            className="pointer-events-none absolute rounded-full border-2 border-amber-300 bg-[rgba(17,20,26,0.9)] shadow"
            style={{
              left: `${point.x * 100}%`,
              top: `${point.y * 100}%`,
              width: `${handleSize}px`,
              height: `${handleSize}px`,
              marginLeft: `${-handleSize / 2}px`,
              marginTop: `${-handleSize / 2}px`,
            }}
          />
        )),
      )}
    </div>
  );
}

/** Exported for tests: the mapping the overlay uses, without a DOM. */
export function guideOutputPoint(
  source: Point2,
  geometry: { rotation: 0 | 90 | 180 | 270; straighten: number; flipHorizontal: boolean; flipVertical: boolean; crop: { x: number; y: number; width: number; height: number } | null },
  optical: OpticalTransform | null,
  sourceAspect: number,
): Point2 {
  const inverse = optical ? invertMat3(optical.homography) : null;
  const corrected = inverse ? applyOpticalHomography(inverse, source) : source;
  return sourceToGeometry(corrected, geometry, sourceAspect);
}
