/**
 * WO-HF-03 — turns a Guided Upright state into the edits the renderer consumes.
 *
 * The panel and the store never build a homography themselves: this is the one
 * place where guides become an `OpticalTransform` (the warp) and a
 * `GeometryTransform.crop` (the valid-region crop), so the numbers the preview
 * shows and the numbers the exporter writes cannot drift apart.
 */
import { normalizeGuidedUpright, type GuidedUprightState } from '../contracts/guidedUpright';
import type { CropRect, GeometryTransform, RotationQuarter } from '../contracts/geometry';
import { normalizeOpticalTransform } from '../optical/transform';
import {
  validateOpticalTransform,
  type OpticalTransform,
  type PerspectiveQuad,
  type Point2,
} from '../contracts/optical';
import {
  clipPolygonToBox,
  largestInscribedRect,
  quadArea,
  solveGuidedUpright,
  sourceToCorrected,
  type GuidedUprightFailure,
  type GuidedUprightSolution,
} from './guidedUpright';

export type GuidedUprightPlanFailure = GuidedUprightFailure | 'crop-unavailable';

export interface GuidedUprightPlan {
  /** Null when the frame is already upright (nothing to warp). */
  optical: OpticalTransform | null;
  /** Valid-region crop, null when Constrain Crop is off or the frame is upright. */
  crop: CropRect | null;
  solution: GuidedUprightSolution;
  /** Share of the corrected frame the crop keeps (1 when uncropped). */
  coverage: number;
  /** Share of the corrected frame still covered by the photo after the warp. */
  validCoverage: number;
}

export type GuidedUprightPlanResult =
  | { ok: true; plan: GuidedUprightPlan }
  | { ok: false; reason: GuidedUprightPlanFailure };

export interface GuidedUprightPlanInput {
  state: GuidedUprightState;
  /** Source width / height of the photo being edited. */
  sourceAspect: number;
  rotation?: RotationQuarter;
}

/** Perspective provenance for the optical contract; dropped when it would not validate. */
function perspectiveProvenance(quad: readonly Point2[]): PerspectiveQuad | null {
  const candidate = [quad[0], quad[1], quad[2], quad[3]] as PerspectiveQuad;
  try {
    validateOpticalTransform({ version: 1, homography: [1, 0, 0, 0, 1, 0, 0, 0, 1], perspective: candidate });
    return candidate;
  } catch {
    return null;
  }
}

export function planGuidedUpright(input: GuidedUprightPlanInput): GuidedUprightPlanResult {
  const state = normalizeGuidedUpright(input.state);
  const rotation = input.rotation ?? 0;
  const solved = solveGuidedUpright({
    guides: state.guides,
    mode: state.mode,
    sourceAspect: input.sourceAspect,
    rotation,
  });
  if (!solved.ok) return { ok: false, reason: solved.reason };
  const solution = solved.solution;

  if (solution.skipped) {
    return {
      ok: true,
      plan: { optical: null, crop: null, solution, coverage: 1, validCoverage: 1 },
    };
  }

  const perspective = perspectiveProvenance(solution.validQuad);
  const optical = normalizeOpticalTransform({
    version: 1,
    homography: [...solution.homography],
    ...(perspective ? { perspective } : {}),
  });

  // The valid region lives in the frame the optical matrix samples; the crop is
  // measured in the corrected frame the user sees (framing applied, then the
  // frame box), so it can never select empty pixels.
  const correctedQuad = solution.validQuad.map((point) =>
    sourceToCorrected(point, input.sourceAspect, rotation),
  );
  const clipped = clipPolygonToBox(correctedQuad);
  const validCoverage = clipped.length >= 3 ? quadArea(clipped) : 0;

  let crop: CropRect | null = null;
  let coverage = 1;
  if (state.constrainCrop) {
    const inscribed = clipped.length >= 3
      ? largestInscribedRect(clipped, { keepAspect: state.keepAspect })
      : null;
    if (!inscribed) return { ok: false, reason: 'crop-unavailable' };
    crop = {
      x: inscribed.rect.x,
      y: inscribed.rect.y,
      width: inscribed.rect.width,
      height: inscribed.rect.height,
    };
    coverage = inscribed.coverage;
  }

  return { ok: true, plan: { optical, crop, solution, coverage, validCoverage } };
}

/** Geometry patch that carries the plan's crop without touching the rest of the framing. */
export function geometryWithCrop(geometry: GeometryTransform, crop: CropRect | null): GeometryTransform {
  return {
    rotation: geometry.rotation,
    straighten: geometry.straighten,
    flipHorizontal: geometry.flipHorizontal,
    flipVertical: geometry.flipVertical,
    crop,
  };
}
