/**
 * HF-06.1 reference optics: a dense, area-integrated aperture PSF and an FFT
 * convolution that stands in for "the same lens with infinitely many taps".
 *
 * The product PSF (`apertureTapWeights`) is a finite set of point samples of the
 * aperture polygon; this reference integrates the polygon indicator over each
 * output pixel footprint, so it has no sampling lattice at all. That makes it
 * the ground truth for RMSE, DC gain, bokeh diameter and edge width.
 */

/** Aperture polygon radius at angle theta, identical to the product's formula. */
export function apertureLimit(theta: number, blades: number, rotation: number, roundness = 0): number {
  let limit = 1;
  if (blades >= 3) {
    const sector = (2 * Math.PI) / blades;
    let local = (theta - rotation) % sector;
    if (local < 0) local += sector;
    limit = Math.cos(Math.PI / blades) / Math.cos(local - Math.PI / blades);
  }
  return roundness + (1 - roundness) * limit;
}

export interface DenseKernel {
  radius: number;
  size: number;
  /** Normalized weights, sum = 1. */
  weights: Float32Array;
  /** Pre-normalization integral, i.e. the effective aperture area in px². */
  area: number;
}

/**
 * Rasterize the aperture at `radius` px with `sub` x `sub` samples per pixel.
 * For a polygon, `sub=16` is already a near-exact area integral (the only error
 * is the boundary staircase, ~1/sub of the perimeter).
 */
export function denseApertureKernel(
  radius: number,
  blades: number,
  rotation: number,
  sub = 16,
  roundness = 0,
): DenseKernel {
  const size = Math.max(3, Math.ceil(radius) * 2 + 1);
  const weights = new Float32Array(size * size);
  const center = (size - 1) / 2;
  const inv = 1 / (sub * sub);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let hits = 0;
      for (let sy = 0; sy < sub; sy++) {
        for (let sx = 0; sx < sub; sx++) {
          const px = x - center + (sx + 0.5) / sub;
          const py = y - center + (sy + 0.5) / sub;
          const r = Math.hypot(px, py) / radius;
          if (r > 1.0001) continue;
          const theta = Math.atan2(py, px);
          if (r <= apertureLimit(theta, blades, rotation, roundness) + 1e-6) hits++;
        }
      }
      weights[y * size + x] = hits * inv;
    }
  }
  let area = 0;
  for (let i = 0; i < weights.length; i++) area += weights[i];
  if (area > 0) for (let i = 0; i < weights.length; i++) weights[i] /= area;
  return { radius, size, weights, area };
}

/** In-place iterative radix-2 FFT (complex split into two real arrays). */
export function fft1d(re: Float64Array, im: Float64Array): void {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      [re[i], re[j]] = [re[j], re[i]];
      [im[i], im[j]] = [im[j], im[i]];
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const angle = (-2 * Math.PI) / len;
    const wRe = Math.cos(angle);
    const wIm = Math.sin(angle);
    for (let i = 0; i < n; i += len) {
      let curRe = 1;
      let curIm = 0;
      for (let k = 0; k < len / 2; k++) {
        const aRe = re[i + k];
        const aIm = im[i + k];
        const bRe = re[i + k + len / 2] * curRe - im[i + k + len / 2] * curIm;
        const bIm = re[i + k + len / 2] * curIm + im[i + k + len / 2] * curRe;
        re[i + k] = aRe + bRe;
        im[i + k] = aIm + bIm;
        re[i + k + len / 2] = aRe - bRe;
        im[i + k + len / 2] = aIm - bIm;
        const nextRe = curRe * wRe - curIm * wIm;
        curIm = curRe * wIm + curIm * wRe;
        curRe = nextRe;
      }
    }
  }
}

export function nextPow2(value: number): number {
  let n = 1;
  while (n < value) n <<= 1;
  return n;
}

export interface FftPlan {
  width: number;
  height: number;
}

export function fft2d(re: Float64Array, im: Float64Array, width: number, height: number): void {
  const rowRe = new Float64Array(width);
  const rowIm = new Float64Array(width);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      rowRe[x] = re[y * width + x];
      rowIm[x] = im[y * width + x];
    }
    fft1d(rowRe, rowIm);
    for (let x = 0; x < width; x++) {
      re[y * width + x] = rowRe[x];
      im[y * width + x] = rowIm[x];
    }
  }
  const colRe = new Float64Array(height);
  const colIm = new Float64Array(height);
  for (let x = 0; x < width; x++) {
    for (let y = 0; y < height; y++) {
      colRe[y] = re[y * width + x];
      colIm[y] = im[y * width + x];
    }
    fft1d(colRe, colIm);
    for (let y = 0; y < height; y++) {
      re[y * width + x] = colRe[y];
      im[y * width + x] = colIm[y];
    }
  }
}

/**
 * Circular convolution of a padded single-channel image with a square kernel,
 * computed in the frequency domain. Input is `width` x `height` already padded
 * to at least image + kernel size, so the wrap-around does not touch the kept
 * region.
 */
export function convolveFft(
  channel: Float64Array,
  width: number,
  height: number,
  kernel: Float32Array,
  kernelSize: number,
): Float64Array {
  const size = kernelSize;
  const fftW = nextPow2(width + size);
  const fftH = nextPow2(height + size);
  const aRe = new Float64Array(fftW * fftH);
  const aIm = new Float64Array(fftW * fftH);
  const bRe = new Float64Array(fftW * fftH);
  const bIm = new Float64Array(fftW * fftH);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) aRe[y * fftW + x] = channel[y * width + x];
  const center = (size - 1) / 2;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      // wrap the kernel centre to the origin for circular convolution
      const tx = (x - center + fftW) % fftW;
      const ty = (y - center + fftH) % fftH;
      bRe[ty * fftW + tx] = kernel[y * size + x];
    }
  }
  fft2d(aRe, aIm, fftW, fftH);
  fft2d(bRe, bIm, fftW, fftH);
  for (let i = 0; i < aRe.length; i++) {
    const re = aRe[i] * bRe[i] - aIm[i] * bIm[i];
    const im = aRe[i] * bIm[i] + aIm[i] * bRe[i];
    aRe[i] = re;
    aIm[i] = im;
  }
  // inverse via conjugate transform
  for (let i = 0; i < aIm.length; i++) aIm[i] = -aIm[i];
  fft2d(aRe, aIm, fftW, fftH);
  const out = new Float64Array(width * height);
  const norm = 1 / (fftW * fftH);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) out[y * width + x] = aRe[y * fftW + x] * norm;
  }
  return out;
}

/**
 * Reference render of a flat-CoC region: exact aperture convolution, no lattice.
 * Edges replicate the border, matching the product shader's clamped sampling, so
 * the comparison is not polluted by a dark frame.
 */
export function referenceBlur(
  rgba: Float32Array,
  width: number,
  height: number,
  radius: number,
  blades: number,
  rotation: number,
  sub = 16,
): Float32Array {
  const kernel = denseApertureKernel(radius, blades, rotation, sub);
  const pad = Math.ceil(kernel.size / 2);
  const padW = width + pad * 2;
  const padH = height + pad * 2;
  const out = new Float32Array(rgba.length);
  for (let c = 0; c < 3; c++) {
    const channel = new Float64Array(padW * padH);
    for (let y = 0; y < padH; y++) {
      const sy = Math.min(height - 1, Math.max(0, y - pad));
      for (let x = 0; x < padW; x++) {
        const sx = Math.min(width - 1, Math.max(0, x - pad));
        channel[y * padW + x] = rgba[(sy * width + sx) * 4 + c];
      }
    }
    const blurred = convolveFft(channel, padW, padH, kernel.weights, kernel.size);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) out[(y * width + x) * 4 + c] = blurred[(y + pad) * padW + (x + pad)];
    }
  }
  for (let i = 0; i < width * height; i++) out[i * 4 + 3] = rgba[i * 4 + 3];
  return out;
}
