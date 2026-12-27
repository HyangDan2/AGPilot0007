/**
 * WO-HF-04 · WO-03 — the photo pixels a mask generator reads.
 *
 * Color Range and Luminance Range are evaluated against the **original** photo
 * (sRGB, before the film LUT and every adjustment), so a later exposure or
 * saturation change can never cascade into the selection and an eyedropper
 * sample means the same thing on every frame. The original is drawn once into a
 * capped working canvas per photo and reused for every mask edit.
 */
import type { DecodedImage } from './decoder';

/** Long edge of the working copy the mask generators sample. */
export const MASK_SOURCE_MAX_EDGE = 1024;

export interface PhotoPixels {
  key: string;
  width: number;
  height: number;
  data: Uint8ClampedArray;
}

interface CacheEntry {
  source: CanvasImageSource;
  pixels: PhotoPixels;
}

let cache: CacheEntry | null = null;

export function photoKeyOf(image: Pick<DecodedImage, 'workspaceKey' | 'sourceUrl' | 'name'> | null): string | null {
  if (!image) return null;
  return image.workspaceKey ?? image.sourceUrl ?? image.name ?? null;
}

function workingSource(image: DecodedImage): CanvasImageSource | null {
  const original = image.originalElement as unknown as CanvasImageSource | undefined;
  if (original) return original;
  return image.previewCanvas as unknown as CanvasImageSource;
}

/**
 * Original pixels at ≤1024 px on the long edge. Returns null when the photo
 * cannot be read (no DOM canvas, a decode that has not finished) — callers then
 * keep the mask inert instead of inventing coverage.
 */
export function getMaskSourcePixels(image: DecodedImage | null | undefined): PhotoPixels | null {
  if (!image) return null;
  const source = workingSource(image);
  if (!source) return null;
  const key = photoKeyOf(image);
  if (!key) return null;
  if (cache && cache.source === source && cache.pixels.key === key) return cache.pixels;

  const naturalWidth = image.originalWidth || image.previewWidth || 0;
  const naturalHeight = image.originalHeight || image.previewHeight || 0;
  if (naturalWidth <= 0 || naturalHeight <= 0) return null;
  const scale = Math.min(1, MASK_SOURCE_MAX_EDGE / Math.max(naturalWidth, naturalHeight));
  const width = Math.max(1, Math.round(naturalWidth * scale));
  const height = Math.max(1, Math.round(naturalHeight * scale));

  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext('2d', { willReadFrequently: true });
  if (!context) return null;
  context.drawImage(source, 0, 0, width, height);
  let data: Uint8ClampedArray;
  try {
    data = context.getImageData(0, 0, width, height).data;
  } catch {
    // Tainted or zero-sized source: no mask generation on this frame.
    return null;
  }
  const pixels: PhotoPixels = { key, width, height, data };
  cache = { source, pixels };
  return pixels;
}

/** Eyedropper: one original pixel in normalized image coordinates. */
export function sampleOriginalColor(
  pixels: PhotoPixels | null,
  x: number,
  y: number,
): { r: number; g: number; b: number } | null {
  if (!pixels) return null;
  const px = Math.min(pixels.width - 1, Math.max(0, Math.floor(x * pixels.width)));
  const py = Math.min(pixels.height - 1, Math.max(0, Math.floor(y * pixels.height)));
  const offset = (py * pixels.width + px) * 4;
  return {
    r: pixels.data[offset] / 255,
    g: pixels.data[offset + 1] / 255,
    b: pixels.data[offset + 2] / 255,
  };
}

/** Luminance at a normalized point, for the Luminance Range eyedropper hint. */
export function sampleOriginalLuminance(pixels: PhotoPixels | null, x: number, y: number): number | null {
  const color = sampleOriginalColor(pixels, x, y);
  return color ? 0.2126 * color.r + 0.7152 * color.g + 0.0722 * color.b : null;
}

export function clearMaskSourcePixelCache(): void {
  cache = null;
}
