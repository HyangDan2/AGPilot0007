/**
 * WO-HF-02 · WO-05 — one entry point for the lens stage.
 *
 * The editor and the exporter both need the same answer to "which lens plan
 * applies to this frame?", and WO-04 requires a safe fallback when the depth map
 * is missing or the hybrid stage has nothing to say:
 *
 *   blurMode 'subject' → shipped matte plan (unchanged output)
 *   blurMode 'depth'   → hybrid optical plan; if it cannot run, the matte plan
 *                        is used and the reason is reported
 *
 * Keeping the dispatch in one place is also what stops the tiled export path
 * from silently exporting a subject blur while the preview shows a depth blur.
 */
import type { LensBlurCapability, LensBlurPlan, LensBlurState } from '../contracts/lensBlur';
import { normalizeLensBlur } from '../contracts/lensBlur';
import type { AlphaMatte } from './alphaMatte';
import type { DepthField } from './depthInference';
import type { HybridBlurResult } from './hybridOptics';
import { planHybridLensBlur } from './hybridOptics';
import { planLensBlur } from './lensBlur';

export type LensPlanFallback = 'none' | 'no-depth' | 'no-defocus';

export interface LensStagePlan {
  plan: LensBlurPlan | null;
  /** Hybrid result (focus selection, CoC map) when the depth path ran. */
  hybrid: HybridBlurResult | null;
  fallback: LensPlanFallback;
  /** True when the state asked for depth mode (for panel diagnostics). */
  depthRequested: boolean;
}

export interface PlanLensStageOptions {
  depthBuffer?: Float32Array;
  alphaBuffer?: Float32Array;
  /** Depth map for this photo; null/undefined when it has not been computed. */
  depth?: DepthField | null;
}

export function planLensStage(
  state: LensBlurState,
  outputSize: { width: number; height: number },
  capability: LensBlurCapability,
  alpha?: AlphaMatte | null,
  options: PlanLensStageOptions = {},
): LensStagePlan {
  const normalized = normalizeLensBlur(state);
  const depthRequested = normalized.blurMode === 'depth';
  if (depthRequested) {
    if (options.depth) {
      const hybrid = planHybridLensBlur(normalized, outputSize, capability, options.depth, alpha, {
        depthBuffer: options.depthBuffer,
        alphaBuffer: options.alphaBuffer,
        focus: { manualDepth: normalized.depthFocus, manualRange: normalized.depthFocusRange },
      });
      if (hybrid) return { plan: hybrid.plan, hybrid, fallback: 'none', depthRequested };
      // A depth field with no defocus anywhere (everything in the focus band)
      // is a valid answer: the frame stays sharp, it must not fall back to a
      // subject-shaped blur the user did not ask for.
      return { plan: null, hybrid: null, fallback: 'no-defocus', depthRequested };
    }
    return {
      plan: planLensBlur(normalized, outputSize, capability, alpha),
      hybrid: null,
      fallback: 'no-depth',
      depthRequested,
    };
  }
  return {
    plan: planLensBlur(normalized, outputSize, capability, alpha),
    hybrid: null,
    fallback: 'none',
    depthRequested,
  };
}
