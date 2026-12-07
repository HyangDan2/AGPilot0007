/**
 * HF-06.1 deliverable gallery — every comparison image the WO asks for, built
 * from the product's own gather (`blurRgbaReference`) plus the dense aperture
 * reference, so the numbers and the pictures come from the same code that ships.
 *
 *   node_modules/.bin/vite-node tools/hf061/gallery.ts
 */
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import {
  PSF_PREFILTER_FOOTPRINT,
  apertureTapWeights,
  blurRgbaReference,
  planPrefilterLevel,
  psfCellPx,
} from '../../src/engine/optical/lensBlur';
import type { LensBlurPlan } from '../../src/engine/contracts/lensBlur';
import { decodePng, encodePng, imageToFloat, floatToImage, crop, sheet, type RgbaImage } from './png';
import { denseApertureKernel, referenceBlur } from './reference';
import { rmse, bokehDiameter, bokehEdgeWidth, spectralPeakRatio, periodicResidual, diffImage, dcGain } from './metrics';

const OUT = '/workspace/downloads/agpilot0007_hf061';
mkdirSync(OUT, { recursive: true });

function plan(
  width: number,
  height: number,
  cocShortSide: number,
  taps: number,
  blades: number,
  options: { halfRes?: boolean; prefilter?: boolean } = {},
): LensBlurPlan {
  const weights = apertureTapWeights({ blades, rotation: 0, roundness: 0 }, taps);
  const psf = new Float32Array(64 * 4);
  weights.forEach((tap, index) => {
    psf[index * 4] = tap.offset.x;
    psf[index * 4 + 1] = tap.offset.y;
    psf[index * 4 + 2] = tap.weight;
  });
  const gatherW = options.halfRes ? Math.round(width / 2) : width;
  const gatherH = options.halfRes ? Math.round(height / 2) : height;
  return {
    quality: options.halfRes ? 'preview' : 'export',
    outputWidth: width,
    outputHeight: height,
    width: gatherW,
    height: gatherH,
    halfRes: !!options.halfRes,
    aperture: 1.4,
    focusPlane: 0,
    focusRange: 1,
    falloff: 0.05,
    maxCocShortSide: cocShortSide,
    maxCocPx: cocShortSide * height,
    taps: weights.length,
    tapCount: weights.length,
    psf,
    depth: new Float32Array(gatherW * gatherH).fill(1),
    guardBand: 0.08,
    guardStrength: 0,
    highlightBoost: 0,
    alpha: null,
    alphaMode: false,
    alphaRect: [0, 0, 1, 1],
  };
}

function gatherFor(
  src: Float32Array,
  width: number,
  height: number,
  cocShortSide: number,
  taps: number,
  blades: number,
  improved: boolean,
): Float32Array {
  const built = plan(width, height, cocShortSide, taps, blades);
  return blurRgbaReference(src, width, height, built, { guard: false, prefilter: improved });
}

function resize(image: RgbaImage, width: number, height: number): RgbaImage {
  const data = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    const sy = Math.min(image.height - 1, Math.floor((y * image.height) / height));
    for (let x = 0; x < width; x++) {
      const sx = Math.min(image.width - 1, Math.floor((x * image.width) / width));
      const src = (sy * image.width + sx) * 4;
      const dst = (y * width + x) * 4;
      data[dst] = image.data[src];
      data[dst + 1] = image.data[src + 1];
      data[dst + 2] = image.data[src + 2];
      data[dst + 3] = 255;
    }
  }
  return { width, height, data };
}

function nearestUpscale(image: RgbaImage, width: number, height: number): RgbaImage {
  return resize(image, width, height);
}

const tables: Record<string, unknown> = {};
const report: string[] = [];

// ---------------------------------------------------------------- 1. PSF maps
{
  const CELL = 128;
  const cells: (RgbaImage | null)[] = [];
  const labels: string[] = [];
  for (const taps of [8, 16, 32, 64]) {
    const weights = apertureTapWeights({ blades: 6, rotation: 0, roundness: 0 }, taps);
    const data = new Uint8Array(CELL * CELL * 4);
    for (let i = 0; i < CELL * CELL; i++) data[i * 4 + 3] = 255;
    for (const tap of weights) {
      const x = Math.round(CELL / 2 + tap.offset.x * CELL * 0.45);
      const y = Math.round(CELL / 2 + tap.offset.y * CELL * 0.45);
      const i = (y * CELL + x) * 4;
      data[i] = 255; data[i + 1] = 245; data[i + 2] = 220;
    }
    cells.push({ width: CELL, height: CELL, data });
    labels.push(`${weights.length} taps`);
  }
  const dense = denseApertureKernel(CELL * 0.35, 6, 0, 8);
  const data = new Uint8Array(CELL * CELL * 4);
  for (let y = 0; y < CELL; y++) {
    for (let x = 0; x < CELL; x++) {
      // Map the kernel image onto the cell proportionally so the aperture is
      // centred and never clipped by the cell border.
      const kx = Math.round(x - (CELL - dense.size) / 2);
      const ky = Math.round(y - (CELL - dense.size) / 2);
      const inside = kx >= 0 && ky >= 0 && kx < dense.size && ky < dense.size;
      const v = inside ? Math.min(1, dense.weights[ky * dense.size + kx] * dense.area * 1.6) : 0;
      const i = (y * CELL + x) * 4;
      data[i] = Math.round(v * 255);
      data[i + 1] = Math.round(v * 245);
      data[i + 2] = Math.round(v * 220);
      data[i + 3] = 255;
    }
  }
  cells.push({ width: CELL, height: CELL, data });
  labels.push('dense (area-integrated)');
  writeFileSync(join(OUT, '01_psf_distribution.png'), encodePng(sheet(cells, 5, 8)));
  report.push(`PSF distribution: ${labels.join(' / ')} (hexagonal aperture, f/1.4)`);
}

// ------------------------------------------------- 2. impulse response (bokeh)
{
  const size = 256;
  const makeImpulse = (radius: number) => {
    const rgba = new Float32Array(size * size * 4);
    const c = size / 2;
    for (let y = -radius; y <= radius; y++) for (let x = -radius; x <= radius; x++) {
      if (Math.hypot(x, y) > radius + 0.5) continue;
      const i = ((c + y) * size + c + x) * 4;
      rgba[i] = 1; rgba[i + 1] = 1; rgba[i + 2] = 1; rgba[i + 3] = 1;
    }
    return rgba;
  };
  const cells: (RgbaImage | null)[] = [];
  const rows: string[] = [];
  for (const coc of [0.02, 0.05, 0.08]) {
    const scene = makeImpulse(3);
    const radius = coc * size;
    const reference = referenceBlur(scene, size, size, radius, 6, 0, 18);
    const taps = 64;
    const baseline = gatherFor(scene, size, size, coc, taps, 6, false);
    const improved = gatherFor(scene, size, size, coc, taps, 6, true);
    const zoom = (image: Float32Array) =>
      nearestUpscale(crop(floatToImage(image, size, size, { gain: 2.4 }), 88, 88, 80, 80), 320, 320);
    cells.push(zoom(reference));
    cells.push(zoom(baseline));
    cells.push(zoom(improved));
    const refD = bokehDiameter(reference, size, size, 128, 128, 0.5, 120);
    const baseD = bokehDiameter(baseline, size, size, 128, 128, 0.5, 120);
    const impD = bokehDiameter(improved, size, size, 128, 128, 0.5, 120);
    const refE = bokehEdgeWidth(reference, size, size, 128, 128, 100);
    const baseE = bokehEdgeWidth(baseline, size, size, 128, 128, 100);
    const impE = bokehEdgeWidth(improved, size, size, 128, 128, 100);
    rows.push(
      `| ${(radius).toFixed(1)} px | ${taps} | ${psfCellPx(radius, taps).toFixed(1)} | ${planPrefilterLevel(plan(size, size, coc, taps, 6), coc, taps).toFixed(2)} | ` +
      `${refD.toFixed(1)} | ${baseD.toFixed(1)} (${(((baseD - refD) / refD) * 100).toFixed(0)}%) | ${impD.toFixed(1)} (${(((impD - refD) / refD) * 100).toFixed(0)}%) | ` +
      `${refE.toFixed(0)} | ${baseE.toFixed(0)} | ${impE.toFixed(0)} |`,
    );
  }
  writeFileSync(join(OUT, '02_impulse_response.png'), encodePng(sheet(cells, 3, 6)));
  tables.impulse = rows;
  report.push('Impulse response (reference / baseline / improved, rows: CoC 15/31/46 px)');
}

// ------------------------------------------------- 3. aperture species bokeh
{
  const size = 192;
  const scene = new Float32Array(size * size * 4);
  const c = size / 2;
  for (let y = -3; y <= 3; y++) for (let x = -3; x <= 3; x++) {
    if (Math.hypot(x, y) > 3.5) continue;
    const i = ((c + y) * size + c + x) * 4;
    scene[i] = 1; scene[i + 1] = 1; scene[i + 2] = 1; scene[i + 3] = 1;
  }
  const cells: (RgbaImage | null)[] = [];
  const rows: string[] = [];
  for (const blades of [5, 6, 8, 9]) {
    const radius = 0.12 * size;
    const reference = referenceBlur(scene, size, size, radius, blades, 0, 18);
    const baseline = gatherFor(scene, size, size, 0.12, 64, blades, false);
    const improved = gatherFor(scene, size, size, 0.12, 64, blades, true);
    const zoom = (image: Float32Array) =>
      nearestUpscale(crop(floatToImage(image, size, size, { gain: 2.4 }), 68, 68, 56, 56), 280, 280);
    cells.push(zoom(reference));
    cells.push(zoom(baseline));
    cells.push(zoom(improved));
    const refD = bokehDiameter(reference, size, size, 96, 96, 0.5, 100);
    const baseD = bokehDiameter(baseline, size, size, 96, 96, 0.5, 100);
    const impD = bokehDiameter(improved, size, size, 96, 96, 0.5, 100);
    rows.push(
      `| ${blades} blades | ${refD.toFixed(1)} | ${baseD.toFixed(1)} (${(((baseD - refD) / refD) * 100).toFixed(1)}%) | ${impD.toFixed(1)} (${(((impD - refD) / refD) * 100).toFixed(1)}%) |`,
    );
  }
  writeFileSync(join(OUT, '03_aperture_bokeh.png'), encodePng(sheet(cells, 3, 6)));
  tables.aperture = rows;
}

// ------------------------------------------------- 4. real background artifact
{
  const caseB = decodePng(readFileSync('docs/uat/hf-04/assets/case-b-01-original.png'));
  const caseA = decodePng(readFileSync('docs/uat/hf-04/assets/case-a-01-original.png'));
  const rows: string[] = [];
  const cells: (RgbaImage | null)[] = [];
  for (const [name, image, x, y] of [
    ['B forest', caseB, 40, 290],
    ['A foliage', caseA, 40, 40],
  ] as const) {
    const region = crop(image, x, y, 256, 256);
    const float = imageToFloat(region);
    const radius = 0.08 * 256;
    const reference = referenceBlur(float, 256, 256, radius, 6, 0, 18);
    const baseline = gatherFor(float, 256, 256, 0.08, 64, 6, false);
    const improved = gatherFor(float, 256, 256, 0.08, 64, 6, true);
    const baselineError = rmse(baseline, reference, 256, 256).rmse;
    const improvedError = rmse(improved, reference, 256, 256).rmse;
    const cell = psfCellPx(radius, 64);
    const basePeak = periodicResidual(diffImage(baseline, reference, 256, 256, 1), 256, 256, cell);
    const impPeak = periodicResidual(diffImage(improved, reference, 256, 256, 1), 256, 256, cell);
    const gainBase = dcGain(baseline, reference, 256, 32, 32, 192, 192);
    const gainImp = dcGain(improved, reference, 256, 32, 32, 192, 192);
    rows.push(
      `| ${name} | ${baselineError.toFixed(4)} | ${improvedError.toFixed(4)} | ${(((improvedError - baselineError) / baselineError) * 100).toFixed(0)}% | ` +
      `${((gainBase - 1) * 100).toFixed(2)}% / ${((gainImp - 1) * 100).toFixed(2)}% | ${basePeak.toFixed(2)} → ${impPeak.toFixed(2)} |`,
    );
    // 2× zoom of the 128 px centre so the lattice is legible on screen
    const zoom = (image2: Float32Array) => {
      const rendered = floatToImage(image2, 256, 256, { gain: 2.2 });
      return nearestUpscale(crop(rendered, 64, 64, 128, 128), 384, 384);
    };
    cells.push(nearestUpscale(crop(floatToImage(float, 256, 256), 64, 64, 128, 128), 384, 384));
    cells.push(zoom(reference));
    cells.push(zoom(baseline));
    cells.push(zoom(improved));
  }
  writeFileSync(join(OUT, '04_background_artifact_zoom.png'), encodePng(sheet(cells, 4, 8)));
  tables.background = rows;
}

// ------------------------------ 5. preview / export alignment + diff
{
  const caseE = decodePng(readFileSync('docs/uat/hf-04/assets/case-e-01-original.png'));
  const region = crop(caseE, 300, 330, 320, 320);
  const float = imageToFloat(region);
  const radiusShort = 0.07;
  const exported = gatherFor(float, 320, 320, radiusShort, 64, 6, true);
  const previewPlan = plan(320, 320, radiusShort, 32, 6, { halfRes: true });
  const previewSmall = blurRgbaReference(
    downsampleFloat(float, 320, 320, 2),
    160,
    160,
    previewPlan,
    { guard: false },
  );
  const preview = upsampleFloat(previewSmall, 160, 160, 320, 320);
  const diff = diffImage(preview, exported, 320, 320, 6);
  const alignedDiff = rmse(preview, exported, 320, 320).rmse;
  writeFileSync(
    join(OUT, '05_preview_export_diff.png'),
    encodePng(
      sheet(
        [
          floatToImage(exported, 320, 320),
          floatToImage(preview, 320, 320),
          floatToImage(diff, 320, 320),
        ],
        3,
        8,
      ),
    ),
  );
  tables.previewExport = { alignedRmse: alignedDiff, note: 'export 320² vs preview half-res gather upsampled to 320²' };
}

function downsampleFloat(src: Float32Array, w: number, h: number, factor: number): Float32Array {
  const outW = Math.round(w / factor);
  const outH = Math.round(h / factor);
  const out = new Float32Array(outW * outH * 4);
  for (let y = 0; y < outH; y++) {
    for (let x = 0; x < outW; x++) {
      for (let c = 0; c < 4; c++) {
        let sum = 0;
        for (let sy = 0; sy < factor; sy++) for (let sx = 0; sx < factor; sx++) {
          const px = Math.min(w - 1, x * factor + sx);
          const py = Math.min(h - 1, y * factor + sy);
          sum += src[(py * w + px) * 4 + c];
        }
        out[(y * outW + x) * 4 + c] = sum / (factor * factor);
      }
    }
  }
  return out;
}

function upsampleFloat(src: Float32Array, w: number, h: number, targetW: number, targetH: number): Float32Array {
  const out = new Float32Array(targetW * targetH * 4);
  for (let y = 0; y < targetH; y++) {
    const sy = Math.min(h - 1.001, (y + 0.5) * (h / targetH) - 0.5);
    const y0 = Math.max(0, Math.floor(sy));
    const y1 = Math.min(h - 1, y0 + 1);
    const fy = Math.max(0, sy - y0);
    for (let x = 0; x < targetW; x++) {
      const sx = Math.min(w - 1.001, (x + 0.5) * (w / targetW) - 0.5);
      const x0 = Math.max(0, Math.floor(sx));
      const x1 = Math.min(w - 1, x0 + 1);
      const fx = Math.max(0, sx - x0);
      for (let c = 0; c < 4; c++) {
        const top = src[(y0 * w + x0) * 4 + c] * (1 - fx) + src[(y0 * w + x1) * 4 + c] * fx;
        const bottom = src[(y1 * w + x0) * 4 + c] * (1 - fx) + src[(y1 * w + x1) * 4 + c] * fx;
        out[(y * targetW + x) * 4 + c] = top * (1 - fy) + bottom * fy;
      }
    }
  }
  return out;
}

// ---------------------------------------------------- 6. small-CoC neutrality
{
  const size = 192;
  const data = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    const v = (x * 37 + y * 11) % 255;
    const i = (y * size + x) * 4;
    data[i] = v; data[i + 1] = 255 - v; data[i + 2] = (v * 3) % 255; data[i + 3] = 255;
  }
  const float = imageToFloat({ width: size, height: size, data });
  const rows: string[] = [];
  for (const coc of [0.005, 0.02]) {
    const baseline = gatherFor(float, size, size, coc, 64, 6, false);
    const improved = gatherFor(float, size, size, coc, 64, 6, true);
    let maxDiff = 0;
    for (let i = 0; i < baseline.length; i++) maxDiff = Math.max(maxDiff, Math.abs(baseline[i] - improved[i]));
    rows.push(`| ${coc} (${(coc * size).toFixed(1)} px CoC) | ${planPrefilterLevel(plan(size, size, coc, 64, 6), coc, 64).toFixed(2)} | ${maxDiff.toExponential(2)} |`);
  }
  tables.neutrality = rows;
}

writeFileSync(join(OUT, 'gallery_tables.json'), JSON.stringify(tables, null, 1));
console.log(JSON.stringify(tables, null, 1));
console.log(report.join('\n'));
console.log('PSF_PREFILTER_FOOTPRINT', PSF_PREFILTER_FOOTPRINT);
