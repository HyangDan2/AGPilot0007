export interface HistogramData {
  bins: number;
  r: Uint32Array;
  g: Uint32Array;
  b: Uint32Array;
  luma: Uint32Array;
  maxCount: number;
  pixelCount: number;
  shadowClippedCount: number;
  highlightClippedCount: number;
  shadowClippedPct: number;
  highlightClippedPct: number;
}

function clamp(value: number, min: number, max: number): number {
  return value < min ? min : value > max ? max : value;
}

function normalizeZero(value: number): number {
  return value === 0 ? 0 : value;
}

function srgbToLinear(c: number): number {
  return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}

/**
 * Computes R, G, B, and Rec.709 Luma histograms from an RGBA pixel buffer.
 * Transparent pixels (alpha === 0) are ignored.
 * Shadow clipping counts opaque/semi-opaque pixels where any RGB channel <= 1.
 * Highlight clipping counts opaque/semi-opaque pixels where any RGB channel >= 254.
 */
export function computeHistogramFromRgba(
  rgba: Uint8ClampedArray | Uint8Array,
  width: number,
  height: number,
  bins = 64,
): HistogramData {
  const binCount = clamp(Math.floor(bins), 1, 256);
  const r = new Uint32Array(binCount);
  const g = new Uint32Array(binCount);
  const b = new Uint32Array(binCount);
  const luma = new Uint32Array(binCount);

  const safeWidth = Math.max(0, Math.floor(width));
  const safeHeight = Math.max(0, Math.floor(height));
  const totalPixels = Math.min(safeWidth * safeHeight, Math.floor(rgba.length / 4));

  let pixelCount = 0;
  let shadowClippedCount = 0;
  let highlightClippedCount = 0;

  const scale = binCount / 256;

  for (let i = 0; i < totalPixels; i++) {
    const offset = i * 4;
    const alpha = rgba[offset + 3];
    if (alpha === 0) continue;

    const rv = rgba[offset];
    const gv = rgba[offset + 1];
    const bv = rgba[offset + 2];
    const lv = clamp(Math.round(0.2126 * rv + 0.7152 * gv + 0.0722 * bv), 0, 255);

    const rBin = Math.min(binCount - 1, Math.floor(rv * scale));
    const gBin = Math.min(binCount - 1, Math.floor(gv * scale));
    const bBin = Math.min(binCount - 1, Math.floor(bv * scale));
    const lBin = Math.min(binCount - 1, Math.floor(lv * scale));

    r[rBin]++;
    g[gBin]++;
    b[bBin]++;
    luma[lBin]++;
    pixelCount++;

    if (rv <= 1 || gv <= 1 || bv <= 1) {
      shadowClippedCount++;
    }
    if (rv >= 254 || gv >= 254 || bv >= 254) {
      highlightClippedCount++;
    }
  }

  let maxCount = 0;
  for (let i = 0; i < binCount; i++) {
    if (r[i] > maxCount) maxCount = r[i];
    if (g[i] > maxCount) maxCount = g[i];
    if (b[i] > maxCount) maxCount = b[i];
    if (luma[i] > maxCount) maxCount = luma[i];
  }

  const shadowClippedPct = pixelCount > 0 ? (shadowClippedCount / pixelCount) * 100 : 0;
  const highlightClippedPct = pixelCount > 0 ? (highlightClippedCount / pixelCount) * 100 : 0;

  return {
    bins: binCount,
    r,
    g,
    b,
    luma,
    maxCount,
    pixelCount,
    shadowClippedCount,
    highlightClippedCount,
    shadowClippedPct,
    highlightClippedPct,
  };
}

/**
 * Solves target white balance (temperature, tint in [-100, 100]) to neutralize
 * a sampled sRGB (0..255) target pixel from the current preview.
 *
 * Matches the linear-space WB transform in `shaderManager.ts`:
 *   wb.r = 1.0 + t * 0.25 + m * 0.12
 *   wb.g = 1.0 - m * 0.20
 *   wb.b = 1.0 - t * 0.25 + m * 0.12
 * where t = temperature / 100 and m = tint / 100.
 */
export function solveWhiteBalanceFromRgb(
  r: number,
  g: number,
  b: number,
  currentTemperature: number,
  currentTint: number,
): { temperature: number; tint: number } {
  const safeCurrentTemp = Number.isFinite(currentTemperature)
    ? normalizeZero(clamp(Math.round(currentTemperature), -100, 100))
    : 0;
  const safeCurrentTint = Number.isFinite(currentTint)
    ? normalizeZero(clamp(Math.round(currentTint), -100, 100))
    : 0;

  if (!Number.isFinite(r) || !Number.isFinite(g) || !Number.isFinite(b)) {
    return { temperature: safeCurrentTemp, tint: safeCurrentTint };
  }

  const lr = srgbToLinear(clamp(r, 0, 255) / 255);
  const lg = srgbToLinear(clamp(g, 0, 255) / 255);
  const lb = srgbToLinear(clamp(b, 0, 255) / 255);

  const luma = 0.2126 * lr + 0.7152 * lg + 0.0722 * lb;
  if (luma < 1e-4) {
    return { temperature: safeCurrentTemp, tint: safeCurrentTint };
  }

  // Undo the currently applied WB gains to recover the pre-WB linear sample.
  const t0 = clamp(Number.isFinite(currentTemperature) ? currentTemperature : 0, -100, 100) / 100;
  const m0 = clamp(Number.isFinite(currentTint) ? currentTint : 0, -100, 100) / 100;
  const wb0r = Math.max(0.05, 1.0 + t0 * 0.25 + m0 * 0.12);
  const wb0g = Math.max(0.05, 1.0 - m0 * 0.20);
  const wb0b = Math.max(0.05, 1.0 - t0 * 0.25 + m0 * 0.12);

  const ur = Math.max(1e-5, lr / wb0r);
  const ug = Math.max(1e-5, lg / wb0g);
  const ub = Math.max(1e-5, lb / wb0b);

  // Solve for (t, m) such that wb(t, m) * (ur, ug, ub) is neutral gray:
  //   (1 + 0.25 t + 0.12 m) * ur = (1 - 0.20 m) * ug = (1 - 0.25 t + 0.12 m) * ub = K
  const invAvgRB = 0.5 * (1 / ur + 1 / ub);
  const invG = 1 / ug;
  const denom = 0.12 * invG + 0.20 * invAvgRB;

  if (!Number.isFinite(denom) || Math.abs(denom) < 1e-9) {
    return { temperature: safeCurrentTemp, tint: safeCurrentTint };
  }

  const m = (invAvgRB - invG) / denom;
  const t = 4.0 * (1.0 + 0.12 * m) * ((ub - ur) / (ub + ur));

  if (!Number.isFinite(t) || !Number.isFinite(m)) {
    return { temperature: safeCurrentTemp, tint: safeCurrentTint };
  }

  return {
    temperature: normalizeZero(clamp(Math.round(t * 100), -100, 100)),
    tint: normalizeZero(clamp(Math.round(m * 100), -100, 100)),
  };
}
