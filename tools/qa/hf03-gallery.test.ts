/**
 * WO-HF-02 · WO-03 — depth-aware blur comparison gallery (6 deliverables per case).
 *
 * For each of the four representative cases it writes:
 *   01 Original · 02 Subject matte · 03 Depth map · 04 CoC map ·
 *   05 Existing subject blur · 06 New depth blur
 * plus a 3×2 contact sheet so the six can be compared at a glance on GitHub.
 *
 * Everything is produced by the product's own code paths — `refineMatteAlpha`,
 * `planLensBlur` (subject mode), `planHybridLensBlur` (depth mode),
 * `buildBackgroundPlate`, `blurRgbaReference` and the same alpha composite the
 * WebGL shader performs — so the gallery shows what the engine does, not a
 * look-alike mock-up.
 *
 * Inputs (not in the repo; produced by tools/qa/hf02-matte.mjs and
 * tools/qa/hf02-depth-measure.mjs):
 *   <HF03_DIR>/prepared/<case>.rgba + .json
 *   <HF03_DIR>/matte/u2netp__<case>.alpha.raw        320×320 model alpha
 *   <HF03_DIR>/depth/dav2s_q4f16__392__<case>.depth.f32   normalised, near = 1
 *
 * Run:
 *   HF03_DIR=/path/to/work npx vitest run tools/qa/hf03-gallery.test.ts
 */
import { describe, expect, it } from 'vitest';
import { mkdir, readFile, writeFile, copyFile } from 'node:fs/promises';
import { join } from 'node:path';
import { encodePng } from './png.mjs';
import { normalizeLensBlur, type LensBlurPlan, type LensBlurState } from '../../src/engine/contracts/lensBlur';
import { buildBackgroundPlate, plateRadiusPx, type AlphaMatte } from '../../src/engine/optical/alphaMatte';
import { blurRgbaReference, planLensBlur } from '../../src/engine/optical/lensBlur';
import { planHybridLensBlur } from '../../src/engine/optical/hybridOptics';
import { refineMatteAlpha } from '../../src/engine/optical/matteRefine';

const HF03_DIR = process.env.HF03_DIR ?? process.env.HF02_DIR;
const OUT_ROOT = process.env.HF03_OUT ?? 'docs/hf-02/assets';
const WORK_EDGE = Number(process.env.HF03_EDGE ?? 640);
const DEPTH_STEM = process.env.HF03_DEPTH ?? 'dav2s_q4f16__392';
const MATTE_GRID = 320;

const CASES = [
  {
    id: 'case1-person-chair',
    title: 'Person + chair',
    korean: '인물 + 의자',
    source: 'case1_person_chair',
    note: 'The chair is at the person\'s focal plane and is not in the matte.',
  },
  {
    id: 'case2-person-hand-object',
    title: 'Person + object in hand',
    korean: '인물 + 손에 든 사물',
    source: 'case2_person_hand_object',
    note: 'A glass held in front of the body, with a table and phone nearer to the camera.',
  },
  {
    id: 'case3-portrait-foreground',
    title: 'Portrait with foreground object',
    korean: '전경 사물이 있는 인물 사진',
    source: 'case3_portrait_foreground',
    note: 'Leaves sit between the camera and the face — the case a matte-only blur cannot handle.',
  },
  {
    id: 'case4-multi-distance',
    title: 'General photo, several distances',
    korean: '여러 거리에 사물이 있는 일반 사진',
    source: 'case4_multi_distance',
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
    blurMode: 'depth',
  });
}

function toFloat(rgba: Uint8Array | Uint8ClampedArray): Float32Array {
  const out = new Float32Array(rgba.length);
  for (let index = 0; index < rgba.length; index++) out[index] = rgba[index] / 255;
  return out;
}

function resizeRgba(source: Uint8Array | Uint8ClampedArray, sourceWidth: number, sourceHeight: number, width: number, height: number) {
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

function resizeFloat(source: Float32Array, sourceWidth: number, sourceHeight: number, width: number, height: number) {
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

function toRgbBytes(floatRgba: Float32Array): Uint8Array {
  const out = new Uint8Array((floatRgba.length / 4) * 3);
  for (let index = 0, source = 0; source < floatRgba.length; index += 3, source += 4) {
    out[index] = Math.max(0, Math.min(255, Math.round(floatRgba[source] * 255)));
    out[index + 1] = Math.max(0, Math.min(255, Math.round(floatRgba[source + 1] * 255)));
    out[index + 2] = Math.max(0, Math.min(255, Math.round(floatRgba[source + 2] * 255)));
  }
  return out;
}

function grayFrom(values: ArrayLike<number>): Uint8Array {
  const out = new Uint8Array(values.length);
  for (let index = 0; index < values.length; index++) {
    out[index] = Math.max(0, Math.min(255, Math.round(values[index] * 255)));
  }
  return out;
}

function plateRgba(sceneFloat: Float32Array, alpha: AlphaMatte, width: number, height: number, radius: number): Float32Array {
  const plate = buildBackgroundPlate(sceneFloat, alpha, width, height, radius);
  const out = new Float32Array(width * height * 4);
  for (let index = 0; index < width * height; index++) {
    out[index * 4] = plate.rgb[index * 3];
    out[index * 4 + 1] = plate.rgb[index * 3 + 1];
    out[index * 4 + 2] = plate.rgb[index * 3 + 2];
    out[index * 4 + 3] = plate.weight[index];
  }
  return out;
}

/** Alpha composite exactly as the shader's `q02_lens_composite` does. */
function composite(
  blurred: Float32Array,
  sharp: Float32Array,
  alpha: AlphaMatte,
  width: number,
  height: number,
  enabled = true,
): Float32Array {
  if (!enabled) {
    const out = Float32Array.from(blurred);
    for (let index = 0; index < out.length; index += 4) out[index + 3] = 1;
    return out;
  }
  const out = new Float32Array(sharp.length);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const index = y * width + x;
      const ax = Math.min(width - 1, Math.max(0, x));
      const ay = Math.min(height - 1, Math.max(0, y));
      const alphaX = Math.min(alpha.width - 1, Math.floor(((ax + 0.5) / width) * alpha.width));
      const alphaY = Math.min(alpha.height - 1, Math.floor(((ay + 0.5) / height) * alpha.height));
      const a = alpha.data[alphaY * alpha.width + alphaX] / 255;
      for (let c = 0; c < 3; c++) {
        out[index * 4 + c] = blurred[index * 4 + c] * (1 - a) + sharp[index * 4 + c] * a;
      }
      out[index * 4 + 3] = 1;
    }
  }
  return out;
}

function blurWith(plan: LensBlurPlan, sceneFloat: Float32Array, alpha: AlphaMatte, width: number, height: number): Float32Array {
  // Subject mode gathers the background plate and re-composites the subject;
  // depth mode gathers the scene itself and lets the CoC curve decide sharpness.
  const gatherOnPlate = plan.plateMode !== false;
  const source = gatherOnPlate ? plateRgba(sceneFloat, alpha, width, height, plateRadiusPx(plan.maxCocPx)) : sceneFloat;
  const blurred = blurRgbaReference(source, width, height, plan);
  return composite(blurred, sceneFloat, alpha, width, height, plan.alphaComposite !== false);
}

async function loadDepth(stem: string, width: number, height: number) {
  const model = stem.split('__')[0];
  const record = JSON.parse(await readFile(join(HF03_DIR!, 'depth', `measure__${model}.json`), 'utf8'));
  const entry = (record.cases ?? []).find((item: { depthRaw?: string }) => item.depthRaw === `${stem}.depth.f32`);
  const bytes = await readFile(join(HF03_DIR!, 'depth', `${stem}.depth.f32`));
  const floats = new Float32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 4);
  const [sourceWidth, sourceHeight] = entry?.depthSize ?? [Math.round(Math.sqrt(floats.length)), Math.round(Math.sqrt(floats.length))];
  const resized = resizeFloat(floats, sourceWidth, sourceHeight, width, height);
  // The model exports inverse depth (near = 1); the engine's field is near = 0.
  const field = new Float32Array(resized.length);
  for (let index = 0; index < resized.length; index++) field[index] = 1 - resized[index];
  return { field, raw: resized, width: sourceWidth, height: sourceHeight };
}

async function renderCase(entry: (typeof CASES)[number]) {
  const root = HF03_DIR!;
  const meta = JSON.parse(await readFile(join(root, 'prepared', `${entry.source}.json`), 'utf8'));
  const rgba = new Uint8Array(await readFile(join(root, 'prepared', `${entry.source}.rgba`)));
  const scale = WORK_EDGE / Math.max(meta.width, meta.height);
  const width = Math.round(meta.width * scale);
  const height = Math.round(meta.height * scale);
  const scene = resizeRgba(rgba, meta.width, meta.height, width, height);
  const sceneFloat = toFloat(scene);

  const alphaRaw = new Uint8Array(await readFile(join(root, 'matte', `u2netp__${entry.source}.alpha.raw`)));
  const lowGuide = new Uint8ClampedArray(resizeRgba(scene, width, height, MATTE_GRID, MATTE_GRID));
  const refined = refineMatteAlpha({
    guide: scene,
    width,
    height,
    lowGuide,
    lowAlpha: alphaRaw,
    lowSize: MATTE_GRID,
  });
  const alpha: AlphaMatte = { width, height, data: refined };
  const alphaField = new Float32Array(refined.length);
  for (let index = 0; index < refined.length; index++) alphaField[index] = refined[index] / 255;

  const depth = await loadDepth(`${DEPTH_STEM}__${entry.source}`, width, height);
  const state = lensState();

  // Existing subject blur: the shipped matte plan, plate, gather, composite.
  const subjectPlan = planLensBlur(state, { width, height }, CAPABILITY, alpha);
  if (!subjectPlan) throw new Error(`no subject plan for ${entry.id}`);
  const subjectBlur = blurWith(subjectPlan, sceneFloat, alpha, width, height);

  // New depth blur: the hybrid optical engine, same gather and composite.
  const hybrid = planHybridLensBlur(state, { width, height }, CAPABILITY, { width, height, data: depth.field }, alpha);
  if (!hybrid) throw new Error(`no hybrid plan for ${entry.id}`);
  const depthBlur = blurWith(hybrid.plan, sceneFloat, alpha, width, height);

  // CoC map normalised to its own maximum so the sheet shows the field shape.
  let maxCoc = 0;
  for (const value of hybrid.coc) maxCoc = Math.max(maxCoc, value);
  const coc = new Float32Array(hybrid.coc.length);
  for (let index = 0; index < coc.length; index++) coc[index] = maxCoc > 0 ? hybrid.coc[index] / maxCoc : 0;

  // Depth display: near = bright, as every other depth product shows it.
  const depthDisplay = new Float32Array(depth.field.length);
  for (let index = 0; index < depthDisplay.length; index++) depthDisplay[index] = 1 - depth.field[index];

  let coverage = 0;
  for (const value of alphaField) coverage += value;

  return {
    entry,
    width,
    height,
    scene,
    alpha,
    depthDisplay,
    coc,
    subjectBlur,
    depthBlur,
    subjectPlan,
    hybrid,
    coverage: coverage / alphaField.length,
  };
}

function contactSheet(rendered: Awaited<ReturnType<typeof renderCase>>) {
  const tiles: (Uint8Array | null)[] = [
    toRgbBytes(toFloat(rendered.scene)),
    grayFrom(rendered.alpha.data.map((value) => value / 255)),
    grayFrom(rendered.depthDisplay),
    grayFrom(rendered.coc),
    toRgbBytes(rendered.subjectBlur),
    toRgbBytes(rendered.depthBlur),
  ];
  const cell = 360;
  const cols = 3;
  const rows = 2;
  const gap = 8;
  const sheetWidth = cols * cell + (cols + 1) * gap;
  const sheetHeight = rows * cell + (rows + 1) * gap;
  const sheet = new Uint8Array(sheetWidth * sheetHeight * 3).fill(24);
  tiles.forEach((tile, index) => {
    if (!tile) return;
    const col = index % cols;
    const row = Math.floor(index / cols);
    const originX = gap + col * (cell + gap);
    const originY = gap + row * (cell + gap);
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

describe.skipIf(!HF03_DIR)('WO-03 depth-aware blur gallery', () => {
  it('renders the four cases with the product engine', async () => {
    await mkdir(join(OUT_ROOT, 'source'), { recursive: true });
    const summary = [];
    for (const entry of CASES) {
      const rendered = await renderCase(entry);
      const directory = join(OUT_ROOT, entry.id);
      await mkdir(directory, { recursive: true });
      const { width, height } = rendered;
      const write = async (name: string, channels: number, data: Uint8Array) => {
        await writeFile(join(directory, `${name}.png`), encodePng(width, height, channels, data));
      };
      await write('01-original', 3, toRgbBytes(toFloat(rendered.scene)));
      await write('02-subject-matte', 1, grayFrom(Array.from(rendered.alpha.data, (value) => value / 255)));
      await write('03-depth-map', 1, grayFrom(rendered.depthDisplay));
      await write('04-coc', 1, grayFrom(rendered.coc));
      await write('05-subject-blur', 3, toRgbBytes(rendered.subjectBlur));
      await write('06-depth-blur', 3, toRgbBytes(rendered.depthBlur));
      await writeFile(join(directory, 'sheet.png'), contactSheet(rendered));
      await copyFile(
        join(HF03_DIR!, 'prepared', `${entry.source}.jpg`),
        join(OUT_ROOT, 'source', `${entry.id}.jpg`),
      );
      summary.push({
        case: entry.id,
        title: entry.title,
        korean: entry.korean,
        width,
        height,
        matteCoverage: Number(rendered.coverage.toFixed(4)),
        focusDepth: Number(rendered.hybrid.focus.depth.toFixed(3)),
        focusRange: Number(rendered.hybrid.focus.range.toFixed(3)),
        focusSource: rendered.hybrid.focus.source,
        subjectNear: Number(rendered.hybrid.focus.subjectNear.toFixed(3)),
        subjectFar: Number(rendered.hybrid.focus.subjectFar.toFixed(3)),
        sceneNear: Number(rendered.hybrid.focus.sceneNear.toFixed(3)),
        sceneFar: Number(rendered.hybrid.focus.sceneFar.toFixed(3)),
        nearFalloff: Number(rendered.hybrid.focus.nearFalloff.toFixed(3)),
        farFalloff: Number(rendered.hybrid.focus.farFalloff.toFixed(3)),
        maxCocPx: Number(rendered.hybrid.plan.maxCocPx.toFixed(1)),
        taps: rendered.hybrid.plan.tapCount,
        subjectTaps: rendered.subjectPlan.tapCount,
      });
      console.log(
        `[gallery] ${entry.id} ${width}x${height} matte ${(rendered.coverage * 100).toFixed(1)}% ` +
          `focus ${rendered.hybrid.focus.depth.toFixed(2)}±${rendered.hybrid.focus.range.toFixed(2)} ` +
          `${rendered.hybrid.focus.source}`,
      );
    }
    await writeFile(join(OUT_ROOT, 'gallery-summary.json'), JSON.stringify(summary, null, 2));
    expect(summary).toHaveLength(CASES.length);
  }, 900_000);
});
