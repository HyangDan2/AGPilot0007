import { beforeEach, describe, expect, it } from 'vitest';
import {
  DESKTOP_PREVIEW_MAX_EDGE,
  MOBILE_PREVIEW_MAX_EDGE,
  clampPreviewSize,
  deviceProfile,
  isMobileDevice,
  previewMaxEdge,
  resetDeviceProfileCache,
  resolveDeviceProfile,
  shouldPrewarmMatte,
} from '../src/engine/platform/deviceProfile';

const IPHONE_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/131.0.6778.73 Mobile/15E148 Safari/604.1';
const ANDROID_UA =
  'Mozilla/5.0 (Linux; Android 14; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36';
const DESKTOP_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const IPAD_UA =
  'Mozilla/5.0 (iPad; CPU OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1';

describe('device profile (P0 iOS crash hotfix)', () => {
  beforeEach(() => resetDeviceProfileCache());

  it('classifies phone-class user agents as mobile', () => {
    for (const ua of [IPHONE_UA, ANDROID_UA, IPAD_UA]) {
      expect(resolveDeviceProfile({ userAgent: ua }).mobile).toBe(true);
    }
  });

  it('keeps a desktop browser on the desktop profile', () => {
    const profile = resolveDeviceProfile({ userAgent: DESKTOP_UA, maxTouchPoints: 0, coarsePointer: false });
    expect(profile.mobile).toBe(false);
    expect(profile.previewMaxEdge).toBe(DESKTOP_PREVIEW_MAX_EDGE);
    expect(profile.prewarmMatte).toBe(true);
  });

  it('treats a touch-first pointer as mobile even with an unknown UA', () => {
    expect(resolveDeviceProfile({ userAgent: 'Custom/1.0', maxTouchPoints: 5, coarsePointer: true }).mobile).toBe(true);
    // A touchscreen laptop with a fine pointer is not a phone.
    expect(resolveDeviceProfile({ userAgent: DESKTOP_UA, maxTouchPoints: 10, coarsePointer: false }).mobile).toBe(false);
  });

  it('caps the mobile preview at 1024 px and never warms the model there', () => {
    const mobile = resolveDeviceProfile({ userAgent: IPHONE_UA });
    expect(mobile.previewMaxEdge).toBe(MOBILE_PREVIEW_MAX_EDGE);
    expect(mobile.previewMaxEdge).toBe(1024);
    expect(mobile.prewarmMatte).toBe(false);
  });

  it('honours an explicit override over the user agent', () => {
    expect(deviceProfile({ mobile: true }).previewMaxEdge).toBe(1024);
    expect(deviceProfile({ mobile: false }).previewMaxEdge).toBe(DESKTOP_PREVIEW_MAX_EDGE);
    expect(isMobileDevice({ mobile: false })).toBe(false);
    expect(previewMaxEdge({ mobile: true })).toBe(1024);
    expect(shouldPrewarmMatte({ mobile: true })).toBe(false);
    expect(shouldPrewarmMatte({ mobile: false })).toBe(true);
  });

  it('clamps the long edge without upscaling and keeps the aspect ratio', () => {
    expect(clampPreviewSize(4032, 3024, 1024)).toEqual({ width: 1024, height: 768 });
    expect(clampPreviewSize(3024, 4032, 1024)).toEqual({ width: 768, height: 1024 });
    expect(clampPreviewSize(800, 600, 1024)).toEqual({ width: 800, height: 600 });
    expect(clampPreviewSize(4032, 3024, 2048)).toEqual({ width: 2048, height: 1536 });
    // Degenerate input still produces a drawable size.
    expect(clampPreviewSize(0, 0, 1024)).toEqual({ width: 1, height: 1 });
  });
});
