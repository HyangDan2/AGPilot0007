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
  /** Geometry panel: crop / rotate / straighten / perspective. Engine kept. */
  geometry: false,
  /** Local masks: brush / linear / radial / luminance / colour range. Engine kept. */
  localMasks: false,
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
