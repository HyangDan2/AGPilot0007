/**
 * HF-06.1 root-cause isolation ladder — one real UAT crop, every suspected
 * stage toggled, measured against the dense aperture reference.
 *
 * The 128-tap experiment the WO allows cannot run through the product path: the
 * PSF texture is 64x1 texels, so `tapCount` and the packed PSF both cap at 64.
 * Raising the budget therefore needs a texture change, not just a number — which
 * is part of why the fix is a prefilter rather than "more taps".
 *
 *   node_modules/.bin/vite-node tools/hf061/isolation.ts
 */
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { apertureTapWeights, blurRgbaReference, planPrefilterLevel, psfCellPx, type PsfTap } from '../../src/engine/optical/lensBlur';
import type { LensBlurPlan } from '../../src/engine/contracts/lensBlur';
import { decodePng, imageToFloat, crop } from './png';
import { referenceBlur } from './reference';
import { rmse, dcGain, bokehDiameter, bokehEdgeWidth, periodicResidual, diffImage } from './metrics';

const OUT = '/workspace/downloads/agpilot0007_hf061';
mkdirSync(OUT, { recursive: true });

const GOLDEN = Math.PI * (3 - Math.sqrt(5));
/** Lab-only tap generator: the product caps at 64, the WO allows 128 to test. */
function tapsAt(aperture: { blades: number; rotation: number }, count: number): PsfTap[] {
  if (count <= 64) return apertureTapWeights({ ...aperture, roundness: 0 }, count);
  const taps: PsfTap[] = [];
  for (let index = 0; index < count; index++) {
    const radius = Math.sqrt((index + 0.5) / count);
    const theta = index * GOLDEN;
    const sector = (2 * Math.PI) / aperture.blades;
    let local = (theta - aperture.rotation) % sector;
    if (local < 0) local += sector;
    const limit = Math.cos(Math.PI / aperture.blades) / Math.cos(local - Math.PI / aperture.blades);
    if (radius > limit) continue;
    taps.push({ offset: { x: radius * Math.cos(theta), y: radius * Math.sin(theta) }, weight: 1 });
  }
  const norm = 1 / taps.length;
  for (const tap of taps) tap.weight = norm;
  return taps;
}

function buildPlan(
  width: number,
  height: number,
  cocShortSide: number,
  taps: readonly PsfTap[],
  options: { halfRes?: boolean; guard?: number; boost?: number } = {},
): LensBlurPlan {
  const psf = new Float32Array(64 * 4);
  taps.slice(0, 64).forEach((tap, index) => {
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
    taps: taps.length,
    tapCount: Math.min(taps.length, 64),
    psf,
    depth: new Float32Array(gatherW * gatherH).fill(1),
    guardBand: 0.08,
    guardStrength: options.guard ?? 0,
    highlightBoost: options.boost ?? 0,
    alpha: null,
    alphaMode: false,
    alphaRect: [0, 0, 1, 1],
  };
}

function boxDown(src: Float32Array, width: number, height: number): Float32Array {
  const w = Math.round(width / 2);
  const h = Math.round(height / 2);
  const out = new Float32Array(w * h * 4);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) for (let c = 0; c < 4; c++) {
    const x0 = Math.min(width - 1, x * 2);
    const x1 = Math.min(width - 1, x * 2 + 1);
    const y0 = Math.min(height - 1, y * 2);
    const y1 = Math.min(height - 1, y * 2 + 1);
    out[(y * w + x) * 4 + c] =
      (src[(y0 * width + x0) * 4 + c] + src[(y0 * width + x1) * 4 + c] + src[(y1 * width + x0) * 4 + c] + src[(y1 * width + x1) * 4 + c]) * 0.25;
  }
  return out;
}

function bilinearUp(src: Float32Array, width: number, height: number): Float32Array {
  const w = width * 2;
  const h = height * 2;
  const out = new Float32Array(w * h * 4);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) for (let c = 0; c < 4; c++) {
    const sx = Math.max(0, Math.min(width - 1, (x + 0.5) / 2 - 0.5));
    const sy = Math.max(0, Math.min(height - 1, (y + 0.5) / 2 - 0.5));
    const x0 = Math.floor(sx); const x1 = Math.min(width - 1, x0 + 1); const fx = sx - x0;
    const y0 = Math.floor(sy); const y1 = Math.min(height - 1, y0 + 1); const fy = sy - y0;
    const top = src[(y0 * width + x0) * 4 + c] * (1 - fx) + src[(y0 * width + x1) * 4 + c] * fx;
    const bottom = src[(y1 * width + x0) * 4 + c] * (1 - fx) + src[(y1 * width + x1) * 4 + c] * fx;
    out[(y * w + x) * 4 + c] = top * (1 - fy) + bottom * fy;
  }
  return out;
}

const SIZE = 256;
const COC = 0.08; // f/1.4 ceiling at this crop
const radius = COC * SIZE;

const caseB = decodePng(readFileSync('docs/uat/hf-04/assets/case-b-01-original.png'));
const region = crop(caseB, 40, 290, SIZE, SIZE);
const float = imageToFloat(region);
const reference = referenceBlur(float, SIZE, SIZE, radius, 6, 0, 18);
const referenceBokeh = referenceBlur(impulse(SIZE), SIZE, SIZE, radius, 6, 0, 18);

function impulse(size: number): Float32Array {
  const rgba = new Float32Array(size * size * 4);
  const c = size / 2;
  for (let y = -3; y <= 3; y++) for (let x = -3; x <= 3; x++) {
    if (Math.hypot(x, y) > 3.5) continue;
    const i = ((c + y) * size + c + x) * 4;
    rgba[i] = 1; rgba[i + 1] = 1; rgba[i + 2] = 1; rgba[i + 3] = 1;
  }
  return rgba;
}

const rows: Record<string, unknown>[] = [];
const lines: string[] = ['| Condition | Taps (effective) | Cell px | Prefilter L | RMSE vs dense ref | Δ vs baseline | DC gain | Bokeh Ø (ref %) | Edge (ref %) |',
  '|---|---|---|---|---|---|---|---|---|'];

function measure(label: string, taps: readonly PsfTap[], improved: boolean, extra: { guard?: number; boost?: number; halfRes?: boolean } = {}) {
  const plan = buildPlan(SIZE, SIZE, COC, taps, extra);
  const gatherSource = extra.halfRes ? boxDown(float, SIZE, SIZE) : float;
  const gatherImpulse = extra.halfRes ? boxDown(impulse(SIZE), SIZE, SIZE) : impulse(SIZE);
  const rawOut = blurRgbaReference(gatherSource, plan.width, plan.height, plan, { guard: extra.guard !== 0, prefilter: improved });
  const rawBokeh = blurRgbaReference(gatherImpulse, plan.width, plan.height, plan, { guard: false, prefilter: improved });
  const out = extra.halfRes ? bilinearUp(rawOut, plan.width, plan.height) : rawOut;
  const bokeh = extra.halfRes ? bilinearUp(rawBokeh, plan.width, plan.height) : rawBokeh;
  const m = rmse(out, reference, SIZE, SIZE).rmse;
  const gain = dcGain(out, reference, SIZE, 32, 32, 192, 192);
  const refD = bokehDiameter(referenceBokeh, SIZE, SIZE, 128, 128, 0.5, 130);
  const d = bokehDiameter(bokeh, SIZE, SIZE, 128, 128, 0.5, 130);
  const refE = bokehEdgeWidth(referenceBokeh, SIZE, SIZE, 128, 128, 110);
  const e = bokehEdgeWidth(bokeh, SIZE, SIZE, 128, 128, 110);
  const level = planPrefilterLevel(plan, COC, taps.length);
  const record = {
    label,
    taps: taps.length,
    cellPx: psfCellPx(radius, taps.length),
    prefilterLevel: level,
    rmse: m,
    dcGain: gain,
    diameter: d,
    diameterError: (d - refD) / refD,
    edge: e,
    edgeError: refE > 0 ? (e - refE) / refE : null,
  };
  rows.push(record);
  return record;
}

const baseline64 = measure('baseline · 54 taps', tapsAt({ blades: 6, rotation: 0 }, 64), false);
measure('baseline · 26 taps', tapsAt({ blades: 6, rotation: 0 }, 32), false);
measure('baseline · 13 taps', tapsAt({ blades: 6, rotation: 0 }, 16), false);
measure('baseline · 54 taps + depth guard', tapsAt({ blades: 6, rotation: 0 }, 64), false, { guard: 1 });
measure('baseline · 54 taps + highlight boost', tapsAt({ blades: 6, rotation: 0 }, 64), false, { boost: 1 });
const improved54 = measure('HF-06.1 prefilter · 54 taps', tapsAt({ blades: 6, rotation: 0 }, 64), true);
measure('HF-06.1 prefilter · 54 taps half-res preview', tapsAt({ blades: 6, rotation: 0 }, 64), true, { halfRes: true });

for (const row of rows) {
  lines.push(
    `| ${row.label} | ${row.taps} | ${Number(row.cellPx).toFixed(1)} | ${Number(row.prefilterLevel).toFixed(2)} | ${Number(row.rmse).toFixed(4)} | ` +
    `${(((Number(row.rmse) - baseline64.rmse) / baseline64.rmse) * 100).toFixed(0)}% | ${((Number(row.dcGain) - 1) * 100).toFixed(2)}% | ` +
    `${(Number(row.diameterError) * 100).toFixed(0)}% | ${row.edgeError === null ? '-' : `${(Number(row.edgeError) * 100).toFixed(0)}%`} |`,
  );
}

// Lens Blur OFF: the graded frame itself is the output, so there is no lens error.
lines.push(`| Lens Blur OFF | - | - | - | 0.0000 | -100% | 0.00% | (source) | (source) |`);

// Periodic residual at the tap cell for the lattice question.
const baseError = diffImage(
  blurRgbaReference(float, SIZE, SIZE, buildPlan(SIZE, SIZE, COC, tapsAt({ blades: 6, rotation: 0 }, 64)), { guard: false, prefilter: false }),
  reference,
  SIZE,
  SIZE,
  1,
);
const impError = diffImage(
  blurRgbaReference(float, SIZE, SIZE, buildPlan(SIZE, SIZE, COC, tapsAt({ blades: 6, rotation: 0 }, 64)), { guard: false }),
  reference,
  SIZE,
  SIZE,
  1,
);
const cell = psfCellPx(radius, 64);
rows.push({
  label: 'periodic residual at the tap cell',
  baseline: periodicResidual(baseError, SIZE, SIZE, cell),
  improved: periodicResidual(impError, SIZE, SIZE, cell),
});

writeFileSync(join(OUT, 'isolation_ladder.json'), JSON.stringify({ rows, cell }, null, 1));
writeFileSync(join(OUT, 'isolation_ladder.md'), lines.join('\n'));
console.log(lines.join('\n'));
console.log('cell', cell.toFixed(2), 'periodic residual baseline/improved', JSON.stringify(rows[rows.length - 1]));
