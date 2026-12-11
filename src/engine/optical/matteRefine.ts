/**
 * Edge-aware upsampling of the 512 auto matte to the editor working resolution.
 *
 * The model alpha is 512x512 while the editor preview is up to 2048 px on the
 * long edge; plain bilinear interpolation smears hair/fur boundaries over ~4
 * working pixels. Joint bilateral upsampling keeps the low-res alpha where the
 * guide agrees and sharpens across color boundaries: each output pixel is a
 * 3x3 weighted blend of the low-res alpha, with weights from the color
 * difference between the full-res pixel and the low-res tap plus a spatial
 * Gaussian. Pure integer reads and a fixed operation order make the result
 * deterministic for identical inputs.
 */

export interface MatteRefineInput {
  /** Full-resolution RGBA guide (the editor preview buffer). */
  guide: Uint8ClampedArray;
  width: number;
  height: number;
  /** Low-res RGBA guide produced with the model's squashed 512 mapping. */
  lowGuide: Uint8ClampedArray;
  /** Low-res 8-bit alpha from the segmentation model. */
  lowAlpha: Uint8Array;
  lowSize: number;
}

export interface MatteRefineOptions {
  /** Spatial sigma in low-res pixels. */
  spatialSigma?: number;
  /** Color sigma per channel, 8-bit units. */
  colorSigma?: number;
}

const TAPS = 3;
const COLOR_LUT_MAX = 3 * 255 * 255;

const spatialCache = new Map<number, Float32Array>();
const colorLutCache = new Map<number, Float32Array>();

function getSpatialKernel(spatialSigma: number): Float32Array {
  let kernel = spatialCache.get(spatialSigma);
  if (!kernel) {
    kernel = new Float32Array(TAPS * TAPS);
    const denom = 2 * spatialSigma * spatialSigma;
    for (let oy = 0; oy < TAPS; oy++) {
      for (let ox = 0; ox < TAPS; ox++) {
        const dx = ox - 1;
        const dy = oy - 1;
        kernel[oy * TAPS + ox] = Math.exp(-(dx * dx + dy * dy) / denom);
      }
    }
    spatialCache.set(spatialSigma, kernel);
  }
  return kernel;
}

function getColorLut(colorSigma: number): Float32Array {
  let lut = colorLutCache.get(colorSigma);
  if (!lut) {
    lut = new Float32Array(COLOR_LUT_MAX + 1);
    const colorDenom = 2 * colorSigma * colorSigma;
    for (let index = 0; index <= COLOR_LUT_MAX; index++) lut[index] = Math.exp(-index / colorDenom);
    colorLutCache.set(colorSigma, lut);
  }
  return lut;
}

export function refineMatteAlpha(input: MatteRefineInput, options: MatteRefineOptions = {}): Uint8Array {
  const { guide, width, height, lowGuide, lowAlpha, lowSize } = input;
  const spatialSigma = options.spatialSigma ?? 0.9;
  const colorSigma = options.colorSigma ?? 10;
  if (width <= 0 || height <= 0) throw new Error('Refinement requires a non-empty guide');
  if (lowAlpha.length !== lowSize * lowSize) throw new Error('Low-res alpha does not match lowSize');
  if (lowGuide.length !== lowSize * lowSize * 4) throw new Error('Low-res guide does not match lowSize');
  if (guide.length !== width * height * 4) throw new Error('Guide buffer does not match width x height');

  const spatial = getSpatialKernel(spatialSigma);
  const colorLut = getColorLut(colorSigma);

  const out = new Uint8Array(width * height);
  const scale = lowSize / width;

  for (let y = 0; y < height; y++) {
    const ly = ((y + 0.5) * lowSize) / height - 0.5;
    const cy = Math.round(ly);
    const row = y * width;
    for (let x = 0; x < width; x++) {
      const lx = ((x + 0.5) * lowSize) / width - 0.5;
      const cx = Math.round(lx);
      const guideOffset = (row + x) * 4;
      const r = guide[guideOffset];
      const g = guide[guideOffset + 1];
      const b = guide[guideOffset + 2];

      let min = 255;
      let max = 0;
      for (let oy = 0; oy < TAPS; oy++) {
        const ty = Math.min(lowSize - 1, Math.max(0, cy + oy - 1));
        for (let ox = 0; ox < TAPS; ox++) {
          const tx = Math.min(lowSize - 1, Math.max(0, cx + ox - 1));
          const value = lowAlpha[ty * lowSize + tx];
          if (value < min) min = value;
          if (value > max) max = value;
        }
      }

      // Flat interior/far background: every tap agrees, so the blend is exact.
      if (min === max) {
        out[row + x] = min;
        continue;
      }

      let total = 0;
      let weighted = 0;
      for (let oy = 0; oy < TAPS; oy++) {
        const ty = Math.min(lowSize - 1, Math.max(0, cy + oy - 1));
        for (let ox = 0; ox < TAPS; ox++) {
          const tx = Math.min(lowSize - 1, Math.max(0, cx + ox - 1));
          const source = (ty * lowSize + tx) * 4;
          const dr = r - lowGuide[source];
          const dg = g - lowGuide[source + 1];
          const db = b - lowGuide[source + 2];
          const distance = dr * dr + dg * dg + db * db;
          const colorWeight = colorLut[distance > COLOR_LUT_MAX ? COLOR_LUT_MAX : distance];
          const weight = spatial[oy * TAPS + ox] * colorWeight;
          total += weight;
          weighted += weight * lowAlpha[ty * lowSize + tx];
        }
      }

      if (total <= 1e-6) {
        // Degenerate weights (impossible with clamping, kept for safety): bilinear fallback.
        const bx = Math.min(lowSize - 1, Math.max(0, Math.round(scale * x)));
        const by = Math.min(lowSize - 1, Math.max(0, Math.round(scale * y)));
        out[row + x] = lowAlpha[by * lowSize + bx];
        continue;
      }
      const value = weighted / total;
      out[row + x] = value < 0 ? 0 : value > 255 ? 255 : Math.round(value);
    }
  }
  return out;
}

/** Plain bilinear sample of the low-res alpha, for tests and diagnostics. */
export function bilinearAlpha(lowAlpha: Uint8Array, lowSize: number, width: number, height: number): Uint8Array {
  const out = new Uint8Array(width * height);
  for (let y = 0; y < height; y++) {
    const sy = Math.min(lowSize - 1, Math.max(0, ((y + 0.5) * lowSize) / height - 0.5));
    const y0 = Math.floor(sy);
    const y1 = Math.min(lowSize - 1, y0 + 1);
    const fy = sy - y0;
    for (let x = 0; x < width; x++) {
      const sx = Math.min(lowSize - 1, Math.max(0, ((x + 0.5) * lowSize) / width - 0.5));
      const x0 = Math.floor(sx);
      const x1 = Math.min(lowSize - 1, x0 + 1);
      const fx = sx - x0;
      const top = lowAlpha[y0 * lowSize + x0] * (1 - fx) + lowAlpha[y0 * lowSize + x1] * fx;
      const bottom = lowAlpha[y1 * lowSize + x0] * (1 - fx) + lowAlpha[y1 * lowSize + x1] * fx;
      out[y * width + x] = Math.round(top * (1 - fy) + bottom * fy);
    }
  }
  return out;
}