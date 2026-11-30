/**
 * P0 HOTFIX — iOS browser crash: one place that answers "is this a phone-class
 * device?" and "how big may a preview be?".
 *
 * The whole crash class came from three answers being given in three places
 * with different values:
 *
 *  - the decoder always built a 2048 px preview (and kept the full-resolution
 *    `<img>` decode alive next to it),
 *  - the lens-blur panel prewarmed a 94–183 MiB ONNX graph as soon as the panel
 *    scrolled into view, which on a phone happens while the adjustments sheet
 *    opens,
 *  - the renderer sized its render targets from whichever canvas it was handed.
 *
 * iOS WebKit (which is what Chrome on iOS runs on, and what an installed PWA
 * runs on) caps the whole tab well below the desktop budget, and the cap is
 * enforced by killing the page — there is no catchable exception. So the policy
 * is centralised here and every call site reads it:
 *
 *  - `isMobileDevice()`  → phone/tablet class (UA or coarse pointer + touch)
 *  - `previewMaxEdge()`  → 1024 px on mobile, 2048 px on desktop
 *  - `shouldPrewarmMatte()` → false on mobile: the segmentation weights must
 *    never load before the user presses "Auto subject".
 *
 * Export is deliberately not part of this file: `engine/export/imageExporter.ts`
 * keeps the original-resolution pipeline, so a 1024 px preview never becomes a
 * 1024 px export.
 */

/** Long-edge cap for every preview/working surface on a phone-class device. */
export const MOBILE_PREVIEW_MAX_EDGE = 1024;
/** Long-edge cap for preview/working surfaces on a desktop-class device. */
export const DESKTOP_PREVIEW_MAX_EDGE = 2048;

export interface DeviceSignals {
  userAgent?: string;
  /** `navigator.maxTouchPoints`; > 1 means a touch-first device. */
  maxTouchPoints?: number;
  /** `matchMedia('(pointer: coarse)')`; primary input is a finger. */
  coarsePointer?: boolean;
}

export interface DeviceProfile {
  mobile: boolean;
  /** Long edge a preview/working surface may use. */
  previewMaxEdge: number;
  /** Whether the subject-matte model may be warmed before an explicit click. */
  prewarmMatte: boolean;
}

const MOBILE_UA = /Android|iPhone|iPad|iPod|Windows Phone|IEMobile|Mobile Safari|Mobile\//i;

/**
 * Pure decision so the policy is unit-testable without a browser: an explicit
 * `mobile` override wins, then the user agent, then a touch-first pointer.
 */
export function resolveDeviceProfile(
  input: DeviceSignals & { mobile?: boolean } = {},
): DeviceProfile {
  const mobile =
    input.mobile ??
    (() => {
      const ua = input.userAgent ?? '';
      if (ua && MOBILE_UA.test(ua)) return true;
      const touch = input.maxTouchPoints ?? 0;
      return touch > 1 && input.coarsePointer === true;
    })();
  return {
    mobile,
    previewMaxEdge: mobile ? MOBILE_PREVIEW_MAX_EDGE : DESKTOP_PREVIEW_MAX_EDGE,
    prewarmMatte: !mobile,
  };
}

let cached: DeviceProfile | null = null;

function readSignals(): DeviceSignals {
  if (typeof navigator === 'undefined') return {};
  const coarse =
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia('(pointer: coarse)').matches
      : false;
  return {
    userAgent: navigator.userAgent,
    maxTouchPoints: navigator.maxTouchPoints,
    coarsePointer: coarse,
  };
}

/** Device profile for this page. Memoised; pass `{ mobile }` to override. */
export function deviceProfile(overrides: { mobile?: boolean } = {}): DeviceProfile {
  if (overrides.mobile !== undefined) return resolveDeviceProfile({ ...readSignals(), ...overrides });
  if (!cached) cached = resolveDeviceProfile(readSignals());
  return cached;
}

/** Test seam: forget the memoised profile. */
export function resetDeviceProfileCache(): void {
  cached = null;
}

export function isMobileDevice(overrides: { mobile?: boolean } = {}): boolean {
  return deviceProfile(overrides).mobile;
}

export function previewMaxEdge(overrides: { mobile?: boolean } = {}): number {
  return deviceProfile(overrides).previewMaxEdge;
}

/** The matte weights may only be warmed on a desktop-class device. */
export function shouldPrewarmMatte(overrides: { mobile?: boolean } = {}): boolean {
  return deviceProfile(overrides).prewarmMatte;
}

/** Fits `width`x`height` inside `maxEdge` on the long edge, never upscaling. */
export function clampPreviewSize(
  width: number,
  height: number,
  maxEdge: number = previewMaxEdge(),
): { width: number; height: number } {
  const w = Math.max(1, Math.round(width));
  const h = Math.max(1, Math.round(height));
  const longest = Math.max(w, h);
  if (!Number.isFinite(maxEdge) || maxEdge <= 0 || longest <= maxEdge) return { width: w, height: h };
  const scale = maxEdge / longest;
  return { width: Math.max(1, Math.round(w * scale)), height: Math.max(1, Math.round(h * scale)) };
}
