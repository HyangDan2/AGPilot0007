/**
 * WO-HF-03 — Guided Upright / Perspective Straightening state contract.
 *
 * The user draws up to two straight guide lines on the photo. A guide is stored
 * in *source* NIS — the decoded photo's own normalized coordinates, x to the
 * right and y down — so it describes the photo rather than the viewport: it
 * survives crop, rotation and every later geometry edit, and it stays valid
 * while the correction itself changes.
 *
 * The transform that the guides produce is not stored here: it is the ordinary
 * `OpticalTransform` (3x3 projective matrix) plus `GeometryTransform.crop`, so
 * preview, full-frame export and tiled export all read the same numbers through
 * the paths that already exist.
 */
import type { Point2 } from './optical';

export type GuidedUprightMode = 'vertical' | 'horizontal';

/** One guide line in source NIS. */
export interface GuideLine {
  a: Point2;
  b: Point2;
}

export interface GuidedUprightState {
  /** Editing armed: a drag on the photo draws or moves a guide. */
  active: boolean;
  mode: GuidedUprightMode;
  /** 0..2 guides, source NIS. The second guide completes the correction. */
  guides: readonly GuideLine[];
  /** Keep the largest upright crop inside the warped frame (on) or show the whole warp (off). */
  constrainCrop: boolean;
  /** Crop keeps the frame's own aspect through the correction instead of maximising area. */
  keepAspect: boolean;
}

/** Shorter guides cannot define a direction; measured in metric frame units. */
export const MIN_GUIDE_LENGTH = 0.04;
/** A transform smaller than this is not worth a resample; the frame is already upright. */
export const GUIDED_UPRIGHT_ALIGNED_DEGREES = 0.05;
export const MAX_GUIDED_UPRIGHT_DEGREES = 30;

export const EMPTY_GUIDED_UPRIGHT: GuidedUprightState = Object.freeze({
  active: false,
  mode: 'vertical',
  guides: Object.freeze([]) as readonly GuideLine[],
  constrainCrop: true,
  keepAspect: true,
});

const isObject = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);

const finite = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) ? value : null;

function normalizePoint(value: unknown): Point2 | null {
  if (!isObject(value)) return null;
  const x = finite(value.x);
  const y = finite(value.y);
  if (x === null || y === null) return null;
  if (x < -0.25 || x > 1.25 || y < -0.25 || y > 1.25) return null;
  return { x: Math.min(1, Math.max(0, x)), y: Math.min(1, Math.max(0, y)) };
}

export function normalizeGuide(value: unknown): GuideLine | null {
  if (!isObject(value)) return null;
  const a = normalizePoint(value.a);
  const b = normalizePoint(value.b);
  if (!a || !b) return null;
  if (Math.abs(a.x - b.x) < 1e-6 && Math.abs(a.y - b.y) < 1e-6) return null;
  return { a, b };
}

export function normalizeGuidedUpright(value?: Partial<GuidedUprightState> | null): GuidedUprightState {
  if (!value || typeof value !== 'object') return { ...EMPTY_GUIDED_UPRIGHT, guides: [] };
  const guides: GuideLine[] = [];
  if (Array.isArray(value.guides)) {
    for (const guide of value.guides.slice(0, 2)) {
      const normalized = normalizeGuide(guide);
      if (normalized) guides.push(normalized);
    }
  }
  return {
    active: value.active === true,
    mode: value.mode === 'horizontal' ? 'horizontal' : 'vertical',
    guides,
    constrainCrop: value.constrainCrop !== false,
    keepAspect: value.keepAspect !== false,
  };
}

export function validateGuidedUpright(value: unknown): void {
  if (value === undefined || value === null) return;
  if (!isObject(value)) throw new Error('Invalid guided upright state');
  if (value.mode !== undefined && value.mode !== 'vertical' && value.mode !== 'horizontal') {
    throw new Error('Invalid guided upright mode');
  }
  for (const key of ['active', 'constrainCrop', 'keepAspect'] as const) {
    if (value[key] !== undefined && typeof value[key] !== 'boolean') {
      throw new Error('Invalid guided upright flag');
    }
  }
  if (value.guides !== undefined) {
    if (!Array.isArray(value.guides) || value.guides.length > 2) {
      throw new Error('Invalid guided upright guides');
    }
    for (const guide of value.guides) {
      if (!normalizeGuide(guide)) throw new Error('Invalid guided upright guide');
    }
  }
}

/** A photo with no guides carries no Guided Upright provenance. */
export function guidedUprightIsNeutral(value?: GuidedUprightState | null): boolean {
  return !value || value.guides.length === 0;
}

export function sameGuideLine(left: GuideLine, right: GuideLine): boolean {
  const near = (p: Point2, q: Point2) => Math.abs(p.x - q.x) < 1e-6 && Math.abs(p.y - q.y) < 1e-6;
  return (near(left.a, right.a) && near(left.b, right.b)) || (near(left.a, right.b) && near(left.b, right.a));
}

export function sameGuidedUpright(left: GuidedUprightState, right: GuidedUprightState): boolean {
  if (left.mode !== right.mode || left.guides.length !== right.guides.length) return false;
  for (let index = 0; index < left.guides.length; index++) {
    if (!sameGuideLine(left.guides[index], right.guides[index])) return false;
  }
  return true;
}
