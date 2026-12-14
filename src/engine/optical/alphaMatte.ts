/**
 * WO-HF-01.3 — Alpha matte × PSF integration seam.
 *
 * The subject matte (auto segmentation + manual brush refinement) is the depth
 * source for lens blur: alpha 1 = subject (sharp), alpha 0 = background
 * (blurred). The PSF gather never runs on the raw frame — it runs on a
 * *background plate* built by normalized convolution over the pixels the matte
 * calls background. Foreground colours are therefore not part of the blurred
 * signal, so the composite cannot pull subject colour into the bokeh (no halo,
 * ghosting or colour fringing at the boundary), and semi-transparent hair keeps
 * its own alpha instead of being replaced with a cut-out.
 *
 * Pipeline (mirrored by the GPU passes in `renderer/webglRenderer.ts`):
 *
 *   Original → Subject segmentation → Alpha refinement → FG/BG separation
 *   (background plate) → Background PSF blur → Alpha composite → Final
 *
 * This module is the CPU reference of that pipeline: unit tests and QA tools
 * use it, and the shipped preview/export path runs the same maths in WebGL
 * (`LENS_BLUR_FRAGMENT` in `lensBlur.ts`).
 */

export interface AlphaMatte {
  width: number;
  height: number;
  /** 8-bit coverage, row-major, 0 = background, 255 = subject. */
  data: Uint8Array;
}

/** Sampling pattern shared by the GPU plate pass and this reference. */
export const PLATE_TAPS = 16;
/** Refine passes after the seed pass; each widens the propagation step. */
export const PLATE_REFINE_PASSES = 3;
/** Plate radius in full-resolution pixels for a given CoC radius. */
export function plateRadiusPx(maxCocPx: number): number {
  return Math.min(256, Math.max(6, Math.round(maxCocPx * 1.5)));
}

/**
 * Coverage below which a sample counts as background evidence. Boundary pixels
 * mix subject and background colour, so they must not vote (that is exactly the
 * colour that would bleed into the bokeh).
 */
export const BACKGROUND_CUTOFF = 0.25;

const EPSILON = 1e-6;
const GOLDEN_ANGLE = Math.PI * (3 - Math.sqrt(5));

const clamp = (value: number, min: number, max: number): number => Math.min(max, Math.max(min, value));

/** Null for malformed mattes so callers fall back to the legacy depth model. */
export function normalizeAlphaMatte(value: AlphaMatte | null | undefined): AlphaMatte | null {
  if (!value) return null;
  const { width, height, data } = value;
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) return null;
  if (!data || data.length !== width * height) return null;
  return { width, height, data };
}

/** Bilinear alpha in normalized coordinates, clamped to the edge texel. */
export function sampleAlpha(alpha: AlphaMatte, u: number, v: number): number {
  const x = clamp(u * alpha.width - 0.5, 0, alpha.width - 1);
  const y = clamp(v * alpha.height - 0.5, 0, alpha.height - 1);
  const x0 = Math.floor(x);
  const y0 = Math.floor(y);
  const x1 = Math.min(alpha.width - 1, x0 + 1);
  const y1 = Math.min(alpha.height - 1, y0 + 1);
  const fx = x - x0;
  const fy = y - y0;
  const top = alpha.data[y0 * alpha.width + x0] * (1 - fx) + alpha.data[y0 * alpha.width + x1] * fx;
  const bottom = alpha.data[y1 * alpha.width + x0] * (1 - fx) + alpha.data[y1 * alpha.width + x1] * fx;
  return (top * (1 - fy) + bottom * fy) / 255;
}

/** Area-average resample of the matte to a working grid, 0..1 coverage. */
export function resampleAlpha(
  alpha: AlphaMatte,
  width: number,
  height: number,
  out?: Float32Array,
  region?: { x: number; y: number; frameWidth: number; frameHeight: number },
): Float32Array {
  const count = width * height;
  const result = out && out.length === count ? out : new Float32Array(count);
  const scaleX = alpha.width / (region?.frameWidth ?? width);
  const scaleY = alpha.height / (region?.frameHeight ?? height);
  const originX = region?.x ?? 0;
  const originY = region?.y ?? 0;
  for (let y = 0; y < height; y++) {
    const y0 = Math.min(alpha.height - 1, Math.floor((y + originY) * scaleY));
    const y1 = Math.max(y0 + 1, Math.min(alpha.height, Math.floor((y + originY + 1) * scaleY)));
    for (let x = 0; x < width; x++) {
      const x0 = Math.min(alpha.width - 1, Math.floor((x + originX) * scaleX));
      const x1 = Math.max(x0 + 1, Math.min(alpha.width, Math.floor((x + originX + 1) * scaleX)));
      let sum = 0;
      let total = 0;
      for (let sy = y0; sy < y1; sy++) {
        for (let sx = x0; sx < x1; sx++) {
          sum += alpha.data[sy * alpha.width + sx];
          total += 1;
        }
      }
      result[y * width + x] = total > 0 ? sum / total / 255 : alpha.data[y0 * alpha.width + x0] / 255;
    }
  }
  return result;
}

/**
 * Depth field for the frozen thin-lens gather: subject 0 (in focus),
 * background 1. Coverage is inverted exactly, so a semi-transparent hair edge
 * yields a proportional CoC instead of a hard cut.
 */
export function alphaDepthField(
  alpha: AlphaMatte,
  width: number,
  height: number,
  out?: Float32Array,
  region?: Parameters<typeof resampleAlpha>[4],
): Float32Array {
  const coverage = resampleAlpha(alpha, width, height, out, region);
  for (let index = 0; index < coverage.length; index++) coverage[index] = 1 - coverage[index];
  return coverage;
}

export interface BackgroundPlate {
  width: number;
  height: number;
  /** RGB plate, row-major, 3 floats per pixel. */
  rgb: Float32Array;
  /** Background evidence per pixel, 0..1; 0 = no background nearby. */
  weight: Float32Array;
}

function buildPlate(
  sceneChannel: (x: number, y: number, channel: number) => number,
  alpha: AlphaMatte,
  width: number,
  height: number,
  radiusPx: number,
  refinePasses: number,
): BackgroundPlate {
  const radius = Math.max(1, radiusPx);
  const count = width * height;
  let rgb = new Float32Array(count * 3);
  let weight = new Float32Array(count);

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const index = y * width + x;
      const u = (x + 0.5) / width;
      const v = (y + 0.5) / height;
      const du = radius / width;
      const dv = radius / height;
      let r = 0;
      let g = 0;
      let b = 0;
      let total = 0;
      for (let tap = 0; tap < PLATE_TAPS; tap++) {
        const tapRadius = Math.sqrt((tap + 0.5) / PLATE_TAPS);
        const theta = tap * GOLDEN_ANGLE;
        const su = clamp(u + Math.cos(theta) * tapRadius * du, 0, 1);
        const sv = clamp(v + Math.sin(theta) * tapRadius * dv, 0, 1);
        // Boundary pixels are a foreground/background blend, so only clearly
        // background samples may vote; the refine passes fill the rest inwards.
        const background = clamp((BACKGROUND_CUTOFF - sampleAlpha(alpha, su, sv)) / BACKGROUND_CUTOFF, 0, 1);
        if (background <= 0.004) continue;
        const sx = clamp(su * width - 0.5, 0, width - 1);
        const sy = clamp(sv * height - 0.5, 0, height - 1) | 0;
        const px = sx | 0;
        r += sceneChannel(px, sy, 0) * background;
        g += sceneChannel(px, sy, 1) * background;
        b += sceneChannel(px, sy, 2) * background;
        total += background;
      }
      if (total <= EPSILON) continue;
      rgb[index * 3] = r / total;
      rgb[index * 3 + 1] = g / total;
      rgb[index * 3 + 2] = b / total;
      weight[index] = clamp(total / PLATE_TAPS, 0, 1);
    }
  }

  for (let pass = 0; pass < refinePasses; pass++) {
    const nextRgb = new Float32Array(count * 3);
    const nextWeight = new Float32Array(count);
    const step = radius * (pass + 1);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const index = y * width + x;
        if (weight[index] > 0) {
          nextRgb[index * 3] = rgb[index * 3];
          nextRgb[index * 3 + 1] = rgb[index * 3 + 1];
          nextRgb[index * 3 + 2] = rgb[index * 3 + 2];
          nextWeight[index] = weight[index];
          continue;
        }
        let r = 0;
        let g = 0;
        let b = 0;
        let total = 0;
        for (let tap = 0; tap < 8; tap++) {
          const theta = (tap / 8) * Math.PI * 2;
          const sx = Math.round(x + Math.cos(theta) * step);
          const sy = Math.round(y + Math.sin(theta) * step);
          if (sx < 0 || sy < 0 || sx >= width || sy >= height) continue;
          const neighbour = sy * width + sx;
          const w = weight[neighbour];
          if (w <= 0) continue;
          r += rgb[neighbour * 3] * w;
          g += rgb[neighbour * 3 + 1] * w;
          b += rgb[neighbour * 3 + 2] * w;
          total += w;
        }
        if (total <= EPSILON) continue;
        nextRgb[index * 3] = r / total;
        nextRgb[index * 3 + 1] = g / total;
        nextRgb[index * 3 + 2] = b / total;
        nextWeight[index] = (total / 8) * 0.5;
      }
    }
    rgb = nextRgb;
    weight = nextWeight;
  }

  return { width, height, rgb, weight };
}

/** Foreground/background separation of an RGBA buffer (row-major, top-down). */
export function buildBackgroundPlate(
  rgba: Float32Array,
  alpha: AlphaMatte,
  width: number,
  height: number,
  radiusPx: number,
  refinePasses: number = PLATE_REFINE_PASSES,
): BackgroundPlate {
  if (rgba.length !== width * height * 4) throw new Error('Background plate: RGBA buffer size mismatch');
  return buildPlate(
    (x, y, channel) => rgba[(y * width + x) * 4 + channel],
    alpha,
    width,
    height,
    radiusPx,
    refinePasses,
  );
}
