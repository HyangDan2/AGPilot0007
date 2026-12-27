import { readCaptureDate } from './captureDate';
import { clampPreviewSize, isMobileDevice, previewMaxEdge } from '../platform/deviceProfile';

export interface DecodedImage {
  workspaceKey?: string;
  captureDate?: string;
  captureDateStatus?: 'available'|'missing'|'unreadable';
  sourceUrl: string;
  name: string;
  originalWidth: number;
  originalHeight: number;
  previewCanvas: HTMLCanvasElement;
  previewWidth: number;
  previewHeight: number;
  /**
   * Preview-sized stand-in for the original. On a phone-class device this is the
   * preview canvas (the full-resolution decode is released, see below); exporters
   * must go through `resolveDecodedImageOriginal`.
   */
  originalElement: HTMLImageElement;
  /**
   * Resolves the full-resolution original lazily. RAW sources develop it from
   * the file; on mobile even a JPEG re-decodes it here, because keeping the
   * full decode alive for the whole session is what pushed iOS WebKit over its
   * tab memory cap.
   */
  resolveOriginal?: () => Promise<HTMLImageElement>;
}

/** Exporters call this so the full-resolution original is touched only when rendered. */
export function resolveDecodedImageOriginal(image: DecodedImage): Promise<HTMLImageElement> {
  return image.resolveOriginal ? image.resolveOriginal() : Promise.resolve(image.originalElement);
}

/** Decodes a blob URL (or any URL) at full resolution; the caller owns the element. */
function decodeFullSize(url: string, signal?: AbortSignal): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    const abort = () => {
      img.onload = null;
      img.onerror = null;
      img.src = '';
      reject(new DOMException('Image loading cancelled', 'AbortError'));
    };
    signal?.addEventListener('abort', abort, { once: true });
    img.onload = () => {
      signal?.removeEventListener('abort', abort);
      resolve(img);
    };
    img.onerror = () => {
      signal?.removeEventListener('abort', abort);
      reject(new Error('Failed to decode image'));
    };
    if (signal?.aborted) {
      abort();
      return;
    }
    img.src = url;
  });
}

/**
 * Decodes a photo into the editor working image.
 *
 * P0 HOTFIX (iOS crash): the preview is capped at `previewMaxEdge()` — 1024 px on
 * a phone-class device instead of the previous unconditional 2048 px. On mobile
 * the full-resolution `<img>` decode is also released right after the preview is
 * drawn and `resolveOriginal` re-decodes it on demand (export, detail loupe), so
 * a 48 MP JPEG does not hold both a 130 MB decode and a 4 MB preview for the
 * whole session.
 */
export async function decodeImageFile(file: File | Blob, name = 'photo.jpg', signal?:AbortSignal): Promise<DecodedImage> {
  const metadata = await readCaptureDate(file);
  if(signal?.aborted)throw new DOMException('Image loading cancelled','AbortError');
  const objectUrl = URL.createObjectURL(file);

  return new Promise((resolve, reject) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    const abort=()=>{img.onload=null;img.onerror=null;img.src='';URL.revokeObjectURL(objectUrl);reject(new DOMException('Image loading cancelled','AbortError'));};
    signal?.addEventListener('abort',abort,{once:true});
    img.onload = () => {
      signal?.removeEventListener('abort',abort);
      const originalWidth = img.naturalWidth || img.width;
      const originalHeight = img.naturalHeight || img.height;

      // Preview dimensions: 1024 px on mobile, 2048 px on desktop (long edge).
      const { width: pWidth, height: pHeight } = clampPreviewSize(
        originalWidth,
        originalHeight,
        previewMaxEdge(),
      );

      // Draw onto offscreen preview canvas
      const canvas = document.createElement('canvas');
      canvas.width = pWidth;
      canvas.height = pHeight;
      const ctx = canvas.getContext('2d');
      if (!ctx) {
        URL.revokeObjectURL(objectUrl);
        reject(new Error('Failed to create 2D canvas context'));
        return;
      }
      ctx.drawImage(img, 0, 0, pWidth, pHeight);

      const mobile = isMobileDevice();
      if (mobile) {
        // Release the full-resolution decode now; only the preview and the
        // object URL (for an on-demand re-decode) stay alive.
        img.onload = null;
        img.onerror = null;
        img.src = '';
      }

      resolve({
        ...metadata,
        sourceUrl: objectUrl,
        name: (file as File).name || name,
        originalWidth,
        originalHeight,
        previewCanvas: canvas,
        previewWidth: pWidth,
        previewHeight: pHeight,
        // Mobile never holds the full decode: the preview canvas stands in, and
        // `resolveOriginal` re-decodes at export time (same contract as RAW).
        originalElement: (mobile ? canvas : img) as unknown as HTMLImageElement,
        ...(mobile
          ? { resolveOriginal: () => decodeFullSize(objectUrl, signal) }
          : {}),
      });
    };

    img.onerror = (err) => {
      signal?.removeEventListener('abort',abort);
      URL.revokeObjectURL(objectUrl);
      reject(new Error(`Failed to decode image: ${err}`));
    };

    if(signal?.aborted){abort();return;}
    img.src = objectUrl;
  });
}
