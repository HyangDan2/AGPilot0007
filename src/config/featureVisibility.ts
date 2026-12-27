/**
 * Single Feature Visibility policy (WO-HF-01.3 + HOTFIX Mobile Legacy UI Removal).
 *
 * One table decides what the product exposes, and both layouts read it:
 *  - PC / tablet: AdjustmentPanel → PhaseTools, plus Viewport
 *  - Mobile: MobileControls tools sheet → PhaseTools, plus Viewport
 *
 * A `false` entry has no renderer and no entry point at all — not a CSS-hidden
 * panel and not a menu item that opens nothing. The Geometry engine, the local
 * adjustment engine, their contracts and recipe fields stay in the code base so
 * saved recipes still load and render; only the user-facing entry is gone.
 */
export const FEATURE_VISIBILITY = Object.freeze({
  /**
   * Geometry panel: crop / rotate / straighten / perspective. Engine kept.
   * Stays false — the legacy controls are gone for good; WO-HF-03 exposes its
   * Guided Upright tool under its own key instead.
   */
  geometry: false,
  /** WO-HF-03 Guided Upright: the Geometry entry point with nothing else in it. */
  guidedUpright: true,
  /** Legacy local masks (brush / linear / radial / luminance / colour) — engine kept, UI gone. */
  localMasks: false,
  /**
   * WO-HF-04 local mask layers: subject / background / colour range /
   * luminance range / brush, with a layer manager. This is the product entry
   * point; the legacy `localMasks` row stays false.
   */
  localMasksV2: true,
  /** Legacy lens blur controls: paint subject, radial depth, focus plane/range, blades. */
  legacyLensBlurControls: false,
  /** Subject matte × PSF lens blur (Auto subject + matte correction brush). */
  subjectMatteLensBlur: true,
  /** RAW develop panel, shown only when the photo is RAW. */
  rawDevelop: true,
} as const);

export type FeatureKey = keyof typeof FEATURE_VISIBILITY;

export function isFeatureVisible(feature: FeatureKey): boolean {
  return FEATURE_VISIBILITY[feature];
}
