/**
 * WO-HF-03 — one entry point for "solve the guides and put the result in the store".
 *
 * The panel (metrics) and the overlay (auto-correct on the second line, re-solve
 * on a handle release) must not each build the plan, or the numbers in the panel
 * would describe a transform the photo does not have.
 */
import { useEditorStore } from '../../stores/editorStore';
import {
  planGuidedUpright,
  type GuidedUprightPlan,
  type GuidedUprightPlanResult,
} from '../../engine/geometry/guidedUprightPlan';
import type { GuidedUprightState } from '../../engine/contracts/guidedUpright';

export function imageAspect(
  image: { originalWidth: number; originalHeight: number },
): number {
  return image.originalHeight > 0 ? image.originalWidth / image.originalHeight : 1;
}

/** Solves the current guides against the current photo without touching the store. */
export function previewGuidedUprightPlan(
  override?: GuidedUprightState,
): GuidedUprightPlanResult {
  const state = useEditorStore.getState();
  const image = state.image;
  const guided = override ?? state.guidedUpright;
  if (!image) return { ok: false, reason: 'no-guides' };
  return planGuidedUpright({
    state: guided,
    sourceAspect: imageAspect(image),
    rotation: state.geometry.rotation,
  });
}

export interface GuidedUprightApplyOptions {
  /** False keeps the change out of the undo stack (live preview only). */
  commit?: boolean;
  state?: GuidedUprightState;
}

/**
 * Solves and applies. The guides, the matrix and the crop land in one history
 * step, so a single Undo takes the photo back to before the correction.
 */
export function applyGuidedUprightFromGuides(
  options: GuidedUprightApplyOptions = {},
): GuidedUprightPlanResult {
  const state = useEditorStore.getState();
  const guided = options.state ?? state.guidedUpright;
  const solved = previewGuidedUprightPlan(guided);
  if (!solved.ok) return solved;
  const plan: GuidedUprightPlan = solved.plan;
  state.applyGuidedUpright({
    state: guided,
    optical: plan.optical,
    crop: plan.crop,
  });
  return solved;
}

/** Human text for a rejection, used by the panel and by the automated checks. */
export function guidedUprightFailureText(reason: string): string {
  switch (reason) {
    case 'no-guides':
      return 'Draw two guide lines along an edge that should be straight.';
    case 'guide-too-short':
      return 'That line is too short to define a direction. Draw it along a longer edge.';
    case 'guide-angle':
      return 'That line is too far from vertical/horizontal. Follow an edge of the subject.';
    case 'excessive-warp':
      return 'This correction would distort the photo too much. Pick edges closer to straight.';
    case 'crop-unavailable':
      return 'The correction leaves no usable crop. Turn Constrain crop off or redraw the lines.';
    case 'degenerate':
      return 'These lines do not define a perspective. Redraw them along two different edges.';
    default:
      return 'Could not correct this photo from those lines.';
  }
}
