/**
 * HF-06.1 acceptance metrics: the numbers the WO asks for (RMSE, DC gain,
 * bokeh diameter, edge width, lattice/FFT structure, preview↔export diff).
 */
import { fft1d, nextPow2 } from './reference';

export interface RmseResult {
  rmse: number;
  rmseLuma: number;
  maxAbs: number;
}

export function rmse(a: Float32Array, b: Float32Array, width: number, height: number, stride = 4): RmseResult {
  let sum = 0;
  let sumLuma = 0;
  let maxAbs = 0;
  const pixels = width * height;
  for (let i = 0; i < pixels; i++) {
    let lumaA = 0;
    let lumaB = 0;
    for (let c = 0; c < 3; c++) {
      const d = a[i * stride + c] - b[i * stride + c];
      sum += d * d;
      const wa = c === 0 ? 0.2126 : c === 1 ? 0.7152 : 0.0722;
      lumaA += wa * a[i * stride + c];
      lumaB += wa * b[i * stride + c];
      maxAbs = Math.max(maxAbs, Math.abs(d));
    }
    sumLuma += (lumaA - lumaB) * (lumaA - lumaB);
  }
  return {
    rmse: Math.sqrt(sum / (pixels * 3)),
    rmseLuma: Math.sqrt(sumLuma / pixels),
    maxAbs,
  };
}

/** Mean ratio of rendered to reference luminance over a uniform patch. */
export function dcGain(
  rendered: Float32Array,
  reference: Float32Array,
  width: number,
  x: number,
  y: number,
  w: number,
  h: number,
): number {
  let sumR = 0;
  let sumRef = 0;
  for (let row = y; row < y + h; row++) {
    for (let col = x; col < x + w; col++) {
      const i = (row * width + col) * 4;
      sumR += 0.2126 * rendered[i] + 0.7152 * rendered[i + 1] + 0.0722 * rendered[i + 2];
      sumRef += 0.2126 * reference[i] + 0.7152 * reference[i + 1] + 0.0722 * reference[i + 2];
    }
  }
  return sumRef === 0 ? 0 : sumR / sumRef;
}

/**
 * Equivalent diameter of an isolated point-light bokeh: area of the 50% pixels
 * turned into a circle. Discrete tap lattices have ragged outlines, so area is
 * far more stable than a single-row crossing.
 */
export function bokehDiameter(
  image: Float32Array,
  width: number,
  height: number,
  cx: number,
  cy: number,
  threshold = 0.5,
  window = 90,
): number {
  const luma = new Float32Array(window * 2 * window * 2);
  let peak = 0;
  const x0 = Math.max(0, cx - window);
  const y0 = Math.max(0, cy - window);
  const w = Math.min(width, cx + window) - x0;
  const h = Math.min(height, cy + window) - y0;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = ((y0 + y) * width + x0 + x) * 4;
      const value = 0.2126 * image[i] + 0.7152 * image[i + 1] + 0.0722 * image[i + 2];
      luma[y * w + x] = value;
      if (value > peak) peak = value;
    }
  }
  const cut = peak * threshold;
  let area = 0;
  for (let i = 0; i < w * h; i++) if (luma[i] >= cut) area++;
  return 2 * Math.sqrt(area / Math.PI);
}

/** Azimuthally averaged radial profile of an isolated bokeh. */
export function radialProfile(
  image: Float32Array,
  width: number,
  height: number,
  cx: number,
  cy: number,
  rMax: number,
): Float32Array {
  const bins = new Float32Array(rMax + 1);
  const counts = new Float32Array(rMax + 1);
  for (let y = Math.max(0, cy - rMax); y < Math.min(height, cy + rMax); y++) {
    for (let x = Math.max(0, cx - rMax); x < Math.min(width, cx + rMax); x++) {
      const r = Math.round(Math.hypot(x - cx, y - cy));
      if (r > rMax) continue;
      const i = (y * width + x) * 4;
      bins[r] += 0.2126 * image[i] + 0.7152 * image[i + 1] + 0.0722 * image[i + 2];
      counts[r]++;
    }
  }
  for (let r = 0; r <= rMax; r++) bins[r] = counts[r] > 0 ? bins[r] / counts[r] : 0;
  return bins;
}

/**
 * 10%→90% width of the bokeh outline, read off the azimuthal radial profile so a
 * ragged lattice outline does not dominate the number.
 */
export function bokehEdgeWidth(
  image: Float32Array,
  width: number,
  height: number,
  cx: number,
  cy: number,
  rMax = 80,
): number {
  const profile = radialProfile(image, width, height, cx, cy, rMax);
  const peak = profile[0];
  if (peak <= 0) return 0;
  const hi = peak * 0.9;
  const lo = peak * 0.1;
  let r90 = 0;
  for (let r = 0; r <= rMax; r++) if (profile[r] <= hi) { r90 = r; break; }
  let r10 = rMax;
  for (let r = r90; r <= rMax; r++) if (profile[r] <= lo) { r10 = r; break; }
  return Math.max(0, r10 - r90);
}

/**
 * Structured (lattice) energy: 2-D FFT of a mean-removed map, then the energy
 * outside a radius-`lowCut` disc of the DC term, relative to the total. A
 * continuous aperture leaves this near zero; a discrete tap lattice leaves
 * sharp peaks, so the number grows with tap structure.
 */
export function latticeEnergy(
  map: Float32Array,
  width: number,
  height: number,
  lowCut = 6,
  channelStride = 4,
): { structured: number; peakToMean: number; total: number } {
  const w = nextPow2(width);
  const h = nextPow2(height);
  const re = new Float64Array(w * h);
  const im = new Float64Array(w * h);
  let mean = 0;
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) mean += map[(y * width + x) * channelStride];
  mean /= width * height;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const window = 0.5 - 0.5 * Math.cos((2 * Math.PI * x) / (width - 1));
      const windowY = 0.5 - 0.5 * Math.cos((2 * Math.PI * y) / (height - 1));
      re[y * w + x] = (map[(y * width + x) * channelStride] - mean) * window * windowY;
    }
  }
  const rowRe = new Float64Array(w);
  const rowIm = new Float64Array(w);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) { rowRe[x] = re[y * w + x]; rowIm[x] = im[y * w + x]; }
    fft1d(rowRe, rowIm);
    for (let x = 0; x < w; x++) { re[y * w + x] = rowRe[x]; im[y * w + x] = rowIm[x]; }
  }
  const colRe = new Float64Array(h);
  const colIm = new Float64Array(h);
  for (let x = 0; x < w; x++) {
    for (let y = 0; y < h; y++) { colRe[y] = re[y * w + x]; colIm[y] = im[y * w + x]; }
    fft1d(colRe, colIm);
    for (let y = 0; y < h; y++) { re[y * w + x] = colRe[y]; im[y * w + x] = colIm[y]; }
  }
  let total = 0;
  let structured = 0;
  let peak = 0;
  let count = 0;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const fx = x < w / 2 ? x : x - w;
      const fy = y < h / 2 ? y : y - h;
      const energy = re[y * w + x] ** 2 + im[y * w + x] ** 2;
      total += energy;
      if (Math.hypot(fx, fy) > lowCut) {
        structured += energy;
        peak = Math.max(peak, energy);
        count++;
      }
    }
  }
  return { structured: total > 0 ? structured / total : 0, peakToMean: count > 0 && structured > 0 ? peak / (structured / count) : 0, total };
}

/** Absolute per-pixel difference image (amplified for the gallery). */
export function diffImage(a: Float32Array, b: Float32Array, width: number, height: number, gain = 4): Float32Array {
  const out = new Float32Array(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    const dr = Math.abs(a[i * 4] - b[i * 4]);
    const dg = Math.abs(a[i * 4 + 1] - b[i * 4 + 1]);
    const db = Math.abs(a[i * 4 + 2] - b[i * 4 + 2]);
    out[i * 4] = Math.min(1, dr * gain);
    out[i * 4 + 1] = Math.min(1, dg * gain);
    out[i * 4 + 2] = Math.min(1, db * gain);
    out[i * 4 + 3] = 1;
  }
  return out;
}

/**
 * Sharpness of the error spectrum: max bin energy (outside a low-frequency
 * disc) divided by the median. A periodic quadrature lattice leaves a few
 * dominating peaks (high ratio); broadband noise stays near the median.
 */
export function spectralPeakRatio(
  map: Float32Array,
  width: number,
  height: number,
  lowCut = 6,
  channelStride = 4,
): number {
  const w = nextPow2(width);
  const h = nextPow2(height);
  const re = new Float64Array(w * h);
  const im = new Float64Array(w * h);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const window = 0.5 - 0.5 * Math.cos((2 * Math.PI * x) / (width - 1));
      const windowY = 0.5 - 0.5 * Math.cos((2 * Math.PI * y) / (height - 1));
      re[y * w + x] = map[(y * width + x) * channelStride] * window * windowY;
    }
  }
  const rowRe = new Float64Array(w);
  const rowIm = new Float64Array(w);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) { rowRe[x] = re[y * w + x]; rowIm[x] = im[y * w + x]; }
    fft1d(rowRe, rowIm);
    for (let x = 0; x < w; x++) { re[y * w + x] = rowRe[x]; im[y * w + x] = rowIm[x]; }
  }
  const colRe = new Float64Array(h);
  const colIm = new Float64Array(h);
  for (let x = 0; x < w; x++) {
    for (let y = 0; y < h; y++) { colRe[y] = re[y * w + x]; colIm[y] = im[y * w + x]; }
    fft1d(colRe, colIm);
    for (let y = 0; y < h; y++) { re[y * w + x] = colRe[y]; im[y * w + x] = colIm[y]; }
  }
  const energies: number[] = [];
  let peak = 0;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const fx = x < w / 2 ? x : x - w;
      const fy = y < h / 2 ? y : y - h;
      if (Math.hypot(fx, fy) <= lowCut) continue;
      const energy = re[y * w + x] ** 2 + im[y * w + x] ** 2;
      energies.push(energy);
      if (energy > peak) peak = energy;
    }
  }
  energies.sort((a, b) => a - b);
  const median = energies[Math.floor(energies.length / 2)] || 1e-30;
  return peak / median;
}

/**
 * Periodic residual: normalized autocorrelation of a mean-removed error map at
 * the horizontal/vertical lag of the tap cell. A quadrature lattice repeats its
 * error at the sample spacing (high value); a properly prefiltered gather leaves
 * broadband residual (near zero).
 */
export function periodicResidual(
  map: Float32Array,
  width: number,
  height: number,
  periodPx: number,
  channelStride = 4,
): number {
  const lag = Math.max(1, Math.round(periodPx));
  if (lag >= width || lag >= height) return 0;
  let mean = 0;
  let count = 0;
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) { mean += map[(y * width + x) * channelStride]; count++; }
  mean /= Math.max(1, count);
  let variance = 0;
  let horizontal = 0;
  let vertical = 0;
  let pairs = 0;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const a = map[(y * width + x) * channelStride] - mean;
      variance += a * a;
      if (x + lag < width) { horizontal += a * (map[(y * width + x + lag) * channelStride] - mean); pairs++; }
      if (y + lag < height) { vertical += a * (map[((y + lag) * width + x) * channelStride] - mean); }
    }
  }
  if (variance <= 1e-12) return 0;
  return Math.max(Math.abs(horizontal), Math.abs(vertical)) / (variance / Math.max(1, pairs) * pairs);
}
