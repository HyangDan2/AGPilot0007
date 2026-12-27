/**
 * WO-HF-02 · WO-02 — depth blur comparison gallery (design prototype only).
 *
 * Generates, for each of the four representative cases:
 *   original · subject matte · depth (Depth Anything V2 small) · depth (MiDaS v2.1 small)
 *   · CoC map · existing subject blur · prototype depth blur
 *
 * Everything visual is produced by the product's own CPU reference path —
 * `refineMatteAlpha`, `planLensBlur`, `buildBackgroundPlate`,
 * `blurRgbaReference`, `subjectBlurMapping`, `apertureTapWeights`,
 * `suggestTaps`, `focusFalloff` — so the gallery shows what the engine would do
 * rather than a look-alike mock-up. Nothing here is wired into the app.
 *
 * Inputs (produced by the tools, kept out of the repo because they are large):
 *   <HF02_DIR>/prepared/<case>.rgba + .json     — the source photo, 1280 long edge
 *   <HF02_DIR>/prepared/<case>.jpg              — same photo for the gallery
 *   <HF02_DIR>/matte/u2netp__<case>.alpha.raw   — 320x320 model alpha
 *   <HF02_DIR>/depth/<model>__<size>__<case>.depth.f32 — normalised depth (near = 1)
 *   <HF02_DIR>/depth/measure*.json              — timings/RSS per model
 *
 * Run:
 *   HF02_DIR=/path/to/work npx vitest run tools/qa/hf02-gallery.test.ts
 */
import { describe, expect, it } from 'vitest';
import { mkdir, readFile, writeFile, copyFile } from 'node:fs/promises';
import { join } from 'node:path';
import { encodePng, resizeGray } from './png.mjs';
import { normalizeLensBlur, type LensBlurState } from '../../src/engine/contracts/lensBlur';
import { buildBackgroundPlate, plateRadiusPx, type AlphaMatte } from '../../src/engine/optical/alphaMatte';
import {
  apertureFromState,
  apertureTapWeights,
  blurRgbaReference,
  focusFalloff,
  lensBlurMaxCoc,
  planLensBlur,
  psfTextureData,
  suggestTaps,
} from '../../src/engine/optical/lensBlur';
import { refineMatteAlpha } from '../../src/engine/optical/matteRefine';
import type { LensBlurPlan } from '../../src/engine/contracts/lensBlur';

const HF02_DIR = process.env.HF02_DIR;
const OUT_ROOT = process.env.HF02_OUT ?? 'docs/hf-02/assets';
const WORK_EDGE = Number(process.env.HF02_EDGE ?? 640);
const DEPTH_MAIN = process.env.HF02_DEPTH ?? 'dav2s_fp32__392';
const DEPTH_ALT = process.env.HF02_DEPTH_ALT ?? 'midas_small_256__256';
const MATTE_GRID = 320;

const CASES = [
  {
    id: 'case1-person-chair',
    title: 'Person + chair',
    korean: '인물 + 의자',
    note: 'The bench is at the same focal plane as the person and the matte does not include it.',
  },
  {
    id: 'case2-person-hand-object',
    title: 'Person + object in hand',
    korean: '인물 + 손에 든 사물',
    note: 'A glass held in front of the body, with a table and phone nearer to the camera.',
  },
  {
    id: 'case3-portrait-foreground',
    title: 'Portrait with foreground object',
    korean: '전경 사물이 있는 인물 사진',
    note: 'Leaves sit between the camera and the face — the case a matte-based blur cannot handle.',
  },
  {
    id: 'case4-multi-distance',
    title: 'General photo, several distances',
    korean: '여러 거리에 사물이 있는 일반 사진',
    note: 'Crowd in the foreground, a tram mid-frame, buildings far away; no single subject.',
  },
] as const;

const CAPABILITY = { maxTextureSize: 8192 };

function lensState(): LensBlurState {
  return normalizeLensBlur({
    enabled: true,
    aperture: 1.8,
    bladeCount: 7,
    rotationDeg: 0,
    focusPlane: 0.5,
    focusRange: 0.2,
    quality: 'export',
    highlightBoost: 0,
    edgeFeather: 0.45,
    haloSuppression: 1,
    blurAmount: 1,
  });
}

/** RGBA byte buffer -> float RGBA. */
function toFloat(rgba: Uint8Array | Uint8ClampedArray): Float32Array {
  const out = new Float32Array(rgba.length);
  for (let index = 0; index < rgba.length; index++) out[index] = rgba[index] / 255;
  return out;
}

/** Area-average resize of an RGBA byte buffer. */
function resizeRgba(source, sourceWidth, sourceHeight, width, height) {
  const out = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    const y0 = Math.floor((y * sourceHeight) / height);
    const y1 = Math.max(y0 + 1, Math.floor(((y + 1) * sourceHeight) / height));
    for (let x = 0; x < width; x++) {
      const x0 = Math.floor((x * sourceWidth) / width);
      const x1 = Math.max(x0 + 1, Math.floor(((x + 1) * sourceWidth) / width));
      const sums = [0, 0, 0, 0];
      let count = 0;
      for (let sy = y0; sy < y1; sy++) {
        for (let sx = x0; sx < x1; sx++) {
          const offset = (sy * sourceWidth + sx) * 4;
          sums[0] += source[offset];
          sums[1] += source[offset + 1];
          sums[2] += source[offset + 2];
          sums[3] += source[offset + 3];
          count += 1;
        }
      }
      const target = (y * width + x) * 4;
      for (let c = 0; c < 4; c++) out[target + c] = Math.round(sums[c] / Math.max(1, count));
    }
  }
  return out;
}

function toRgbBytes(floatRgba) {
  const out = new Uint8Array((floatRgba.length / 4) * 3);
  for (let index = 0, source = 0; source < floatRgba.length; index += 3, source += 4) {
    out[index] = Math.max(0, Math.min(255, Math.round(floatRgba[source] * 255)));
    out[index + 1] = Math.max(0, Math.min(255, Math.round(floatRgba[source + 1] * 255)));
    out[index + 2] = Math.max(0, Math.min(255, Math.round(floatRgba[source + 2] * 255)));
  }
  return out;
}

function grayFrom(values) {
  const out = new Uint8Array(values.length);
  for (let index = 0; index < values.length; index++) {
    out[index] = Math.max(0, Math.min(255, Math.round(values[index] * 255)));
  }
  return out;
}

/** Bilinear resample of a Float32 scalar field. */
function resizeFloat(source, sourceWidth, sourceHeight, width, height) {
  const out = new Float32Array(width * height);
  for (let y = 0; y < height; y++) {
    const sy = Math.max(0, Math.min(sourceHeight - 1, ((y + 0.5) * sourceHeight) / height - 0.5));
    const y0 = Math.floor(sy);
    const y1 = Math.min(sourceHeight - 1, y0 + 1);
    const fy = sy - y0;
    for (let x = 0; x < width; x++) {
      const sx = Math.max(0, Math.min(sourceWidth - 1, ((x + 0.5) * sourceWidth) / width - 0.5));
      const x0 = Math.floor(sx);
      const x1 = Math.min(sourceWidth - 1, x0 + 1);
      const fx = sx - x0;
      const top = source[y0 * sourceWidth + x0] * (1 - fx) + source[y0 * sourceWidth + x1] * fx;
      const bottom = source[y1 * sourceWidth + x0] * (1 - fx) + source[y1 * sourceWidth + x1] * fx;
      out[y * width + x] = top * (1 - fy) + bottom * fy;
    }
  }
  return out;
}

const smoothstep = (edge0, edge1, value) => {
  const t = Math.max(0, Math.min(1, (value - edge0) / (edge1 - edge0)));
  return t * t * (3 - 2 * t);
};

/** Fraction of weight inside the subject, as a coarse "did the matte work" score. */
function matteWeight(alpha) {
  let sum = 0;
  for (const value of alpha) sum += value / 255;
  return sum / alpha.length;
}

async function loadCase(entry) {
  const root = HF02_DIR;
  const meta = JSON.parse(await readFile(join(root, 'prepared', `${prefixOf(entry)}.json`), 'utf8'));
  const rgba = new Uint8Array(await readFile(join(root, 'prepared', `${prefixOf(entry)}.rgba`)));
  const scale = WORK_EDGE / Math.max(meta.width, meta.height);
  const width = Math.round(meta.width * scale);
  const height = Math.round(meta.height * scale);
  const scene = resizeRgba(rgba, meta.width, meta.height, width, height);
  return { width, height, scene, meta };
}

function prefixOf(entry) {
  return entry.source;
}

const CASE_SOURCES = {
  'case1-person-chair': 'case1_person_chair',
  'case2-person-hand-object': 'case2_person_hand_object',
  'case3-portrait-foreground': 'case3_portrait_foreground',
  'case4-multi-distance': 'case4_multi_distance',
};

async function loadDepth(root, stem, width, height) {
  const model = stem.split('__')[0];
  const record = JSON.parse(await readFile(join(root, 'depth', `measure__${model}.json`), 'utf8'));
  const entry = (record.cases ?? []).find((item) => item.depthRaw === `${stem}.depth.f32`);
  const bytes = await readFile(join(root, 'depth', `${stem}.depth.f32`));
  // `new Float32Array(Buffer)` would treat it as byte values; view the bytes instead.
  const floats = new Float32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 4);
  const edge = Math.round(Math.sqrt(floats.length));
  if (edge * edge !== floats.length) throw new Error(`depth buffer for ${stem} is not square`);
  const [sourceWidth, sourceHeight] = entry?.depthSize ?? [edge, edge];
  if (floats.length !== sourceWidth * sourceHeight) throw new Error(`depth size mismatch for ${stem}`);
  return { values: floats, width: sourceWidth, height: sourceHeight, resized: resizeFloat(floats, sourceWidth, sourceHeight, width, height) };
}

function matteFrom(alphaRaw, grid) {
  const alpha: AlphaMatte = { width: grid, height: grid, data: new Uint8Array(alphaRaw) };
  return alpha;
}

/** Depth-field CoC: focus on the subject plane, blur both near and far. */
function cocFieldFromDepth(depthField, focusPlane, focusRange, maxCocShortSide) {
  const falloff = focusFalloff(focusRange);
  const coc = new Float32Array(depthField.length);
  for (let index = 0; index < depthField.length; index++) {
    const delta = Math.abs(depthField[index] - focusPlane) - focusRange / 2;
    coc[index] = maxCocShortSide * smoothstep(0, 1, delta / falloff);
  }
  return coc;
}

function medianInMatte(depthField, alpha, threshold = 128) {
  const values = [];
  for (let index = 0; index < depthField.length; index += 3) {
    if (alpha.data[index] >= threshold) values.push(depthField[index]);
  }
  if (values.length === 0) return null;
  values.sort((a, b) => a - b);
  return values[Math.floor(values.length / 2)];
}

async function renderCase(entry) {
  const root = HF02_DIR;
  const source = CASE_SOURCES[entry.id];
  const { width, height, scene } = await loadCase({ ...entry, source });
  const sceneFloat = toFloat(scene);

  // 1) Subject matte: the app's mobile checkpoint (320 grid) refined by the real
  //    edge-aware upsampler at the gallery working size.
  const alphaRaw = new Uint8Array(await readFile(join(root, 'matte', `u2netp__${source}.alpha.raw`)));
  const alphaAtGrid = matteFrom(alphaRaw, MATTE_GRID);
  const lowGuide = new Uint8ClampedArray(resizeRgba(scene, width, height, MATTE_GRID, MATTE_GRID));
  const refined = refineMatteAlpha({
    guide: scene,
    width,
    height,
    lowGuide,
    lowAlpha: alphaAtGrid.data,
    lowSize: MATTE_GRID,
  });
  const alpha: AlphaMatte = { width, height, data: refined };
  const alphaField = new Float32Array(refined.length);
  for (let index = 0; index < refined.length; index++) alphaField[index] = refined[index] / 255;

  // 2) Depth from the two evaluated models (normalised, near = 1).
  const mainDepth = await loadDepth(root, `${DEPTH_MAIN}__${source}`, width, height);
  const altDepth = await loadDepth(root, `${DEPTH_ALT}__${source}`, width, height);
  const depthField = new Float32Array(width * height);
  for (let index = 0; index < depthField.length; index++) depthField[index] = 1 - mainDepth.resized[index];

  // 3) Focus on the subject: median depth inside the matte (falls back to the
  //    nearest pixels when the matte found nothing, e.g. the street scene).
  const focus = medianInMatte(depthField, alpha) ?? 0.05;
  const state = lensState();
  const maxCocShortSide = lensBlurMaxCoc(state.aperture);
  const focusRange = 0.3;
  const coc = cocFieldFromDepth(depthField, focus, focusRange, maxCocShortSide);
  let maxCoc = 0;
  for (const value of coc) if (value > maxCoc) maxCoc = value;

  // 4) Existing subject blur: product plan + background plate + gather + composite.
  const subjectPlan = planLensBlur(state, { width, height }, CAPABILITY, alpha);
  if (!subjectPlan) throw new Error(`no lens plan for ${entry.id}`);
  const plate = buildBackgroundPlate(sceneFloat, alpha, width, height, plateRadiusPx(subjectPlan.maxCocPx));
  const plateRgba = new Float32Array(width * height * 4);
  for (let index = 0; index < width * height; index++) {
    plateRgba[index * 4] = plate.rgb[index * 3];
    plateRgba[index * 4 + 1] = plate.rgb[index * 3 + 1];
    plateRgba[index * 4 + 2] = plate.rgb[index * 3 + 2];
    plateRgba[index * 4 + 3] = plate.weight[index];
  }
  const subjectBlurred = blurRgbaReference(plateRgba, width, height, subjectPlan);
  const subjectBlur = new Float32Array(sceneFloat.length);
  for (let index = 0; index < width * height; index++) {
    const a = alphaField[index];
    for (let c = 0; c < 3; c++) {
      const offset = index * 4 + c;
      subjectBlur[offset] = subjectBlurred[offset] * (1 - a) + sceneFloat[offset] * a;
    }
    subjectBlur[index * 4 + 3] = 1;
  }

  // 5) Prototype depth blur: the same thin-lens gather, driven by the depth map
  //    instead of the matte. Prototype only — not wired into the app.
  const mapping = {
    focusPlane: focus,
    focusRange,
    falloff: focusFalloff(focusRange),
    maxCocShortSide,
  };
  const aperture = apertureFromState(state);
  const shortSidePx = Math.min(width, height);
  const maxCocPx = maxCocShortSide * shortSidePx;
  const budget = suggestTaps(maxCocShortSide, shortSidePx, 'export');
  const taps = apertureTapWeights(aperture, budget);
  const depthPlan: LensBlurPlan = {
    quality: 'export',
    outputWidth: width,
    outputHeight: height,
    width,
    height,
    halfRes: false,
    aperture: state.aperture,
    focusPlane: mapping.focusPlane,
    focusRange: mapping.focusRange,
    falloff: mapping.falloff,
    maxCocShortSide,
    maxCocPx,
    taps: taps.length,
    tapCount: taps.length,
    psf: psfTextureData(taps),
    depth: depthField,
    guardBand: 0.08,
    guardStrength: 0,
    highlightBoost: 0,
    alpha: null,
    alphaMode: false,
    alphaRect: [0, 0, 1, 1],
  };
  const depthBlur = blurRgbaReference(sceneFloat, width, height, depthPlan, { guard: false });

  return {
    entry,
    width,
    height,
    scene,
    alpha,
    depthMain: mainDepth.resized,
    depthAlt: altDepth.resized,
    coc: coc.map((value) => (maxCoc > 0 ? value / maxCoc : 0)),
    subjectBlur,
    depthBlur,
    subjectPlan,
    focus,
    maxCocPx,
    matteWeight: matteWeight(refined),
  };
}

/** 4 x 2 contact sheet: one row of maps, one row of results. */
function contactSheet(rendered) {
  const tiles = [
    toRgbBytes(toFloat(rendered.scene)),
    grayFrom(rendered.alpha.data.map((value) => value / 255)),
    grayFrom(rendered.depthMain),
    grayFrom(rendered.coc),
    toRgbBytes(rendered.subjectBlur),
    toRgbBytes(rendered.depthBlur),
    grayFrom(rendered.depthAlt),
    null,
  ];
  const cell = 360;
  const cols = 4;
  const rows = 2;
  const gap = 8;
  const sheetWidth = cols * cell + (cols + 1) * gap;
  const sheetHeight = rows * cell + (rows + 1) * gap;
  const sheet = new Uint8Array(sheetWidth * sheetHeight * 3).fill(24);
  tiles.forEach((tile, index) => {
    const col = index % cols;
    const row = Math.floor(index / cols);
    const originX = gap + col * (cell + gap);
    const originY = gap + row * (cell + gap);
    if (!tile) return;
    const isGray = tile.length === rendered.width * rendered.height;
    const channels = isGray ? 1 : 3;
    const scale = Math.min(cell / rendered.width, cell / rendered.height);
    const tileWidth = Math.max(1, Math.round(rendered.width * scale));
    const tileHeight = Math.max(1, Math.round(rendered.height * scale));
    const offsetX = originX + Math.floor((cell - tileWidth) / 2);
    const offsetY = originY + Math.floor((cell - tileHeight) / 2);
    for (let y = 0; y < tileHeight; y++) {
      const sy = Math.min(rendered.height - 1, Math.floor((y * rendered.height) / tileHeight));
      for (let x = 0; x < tileWidth; x++) {
        const sx = Math.min(rendered.width - 1, Math.floor((x * rendered.width) / tileWidth));
        const sourceIndex = (sy * rendered.width + sx) * channels;
        const target = ((offsetY + y) * sheetWidth + offsetX + x) * 3;
        if (isGray) {
          sheet[target] = tile[sourceIndex];
          sheet[target + 1] = tile[sourceIndex];
          sheet[target + 2] = tile[sourceIndex];
        } else {
          sheet[target] = tile[sourceIndex];
          sheet[target + 1] = tile[sourceIndex + 1];
          sheet[target + 2] = tile[sourceIndex + 2];
        }
      }
    }
  });
  return encodePng(sheetWidth, sheetHeight, 3, sheet);
}

describe.skipIf(!HF02_DIR)('WO-02 depth blur gallery', () => {
  it('renders the four cases with the real engine path', async () => {
    await mkdir(join(OUT_ROOT, 'source'), { recursive: true });
    const summary = [];
    for (const entry of CASES) {
      const rendered = await renderCase(entry);
      const directory = join(OUT_ROOT, entry.id);
      await mkdir(directory, { recursive: true });
      const { width, height } = rendered;
      const write = async (name, channels, data) => {
        await writeFile(join(directory, `${name}.png`), encodePng(width, height, channels, data));
      };
      await write('01-original', 3, toRgbBytes(toFloat(rendered.scene)));
      await write('02-subject-matte', 1, grayFrom(Array.from(rendered.alpha.data, (value) => value / 255)));
      await write('03-depth-dav2s', 1, grayFrom(rendered.depthMain));
      await write('04-depth-midas', 1, grayFrom(rendered.depthAlt));
      await write('05-coc', 1, grayFrom(rendered.coc));
      await write('06-subject-blur', 3, toRgbBytes(rendered.subjectBlur));
      await write('07-depth-blur', 3, toRgbBytes(rendered.depthBlur));
      await writeFile(join(directory, 'sheet.png'), contactSheet(rendered));
      await copyFile(
        join(HF02_DIR, 'prepared', `${CASE_SOURCES[entry.id]}.jpg`),
        join(OUT_ROOT, 'source', `${entry.id}.jpg`),
      );
      summary.push({
        case: entry.id,
        korean: entry.korean,
        width,
        height,
        matteCoverage: Number(rendered.matteWeight.toFixed(4)),
        focusDepth: Number(rendered.focus.toFixed(3)),
        maxCocPx: Number(rendered.maxCocPx.toFixed(1)),
        taps: rendered.subjectPlan.taps,
      });
      console.log(`[gallery] ${entry.id} ${width}x${height} matte ${(rendered.matteWeight * 100).toFixed(1)}% focus ${rendered.focus.toFixed(2)}`);
    }
    await writeFile(join(OUT_ROOT, 'gallery-summary.json'), JSON.stringify(summary, null, 2));
    expect(summary).toHaveLength(CASES.length);
  }, 600_000);
});
