/**
 * WO-HF-03 — Guided Upright UAT gallery.
 *
 * Generates the four work-order cases from synthetic scenes whose ground truth is
 * known exactly (the facade's own verticals, the horizon line), runs them through
 * the product's own solver and CPU mirror of the source stage, and writes:
 *
 *   01-original.png        what the photo looks like (guides drawn underneath)
 *   02-guides.png          the guide-selection screen (lines + crop + frame)
 *   03-corrected.png       constrained-crop result
 *   04-crop-off.png        the same correction with Constrain crop off
 *   05-preview-vs-export.png  preview-size and export-size renders, plus a diff
 *
 * Numbers (residual angle after correction measured against the ground truth, not
 * against the solver's own solve, crop coverage, vanishing point) go to
 * `summary.json` next to the images.
 *
 * Run:
 *   HF03_OUT=docs/uat/hf-03/assets npx vitest run tools/qa/hf03-upright-gallery.test.ts
 */
import { describe, expect, it } from 'vitest';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { encodePng } from './png.mjs';
import {
  homographyFromFourPoints,
  invertMat3,
  largestInscribedRect,
  clipPolygonToBox,
  solveGuidedUpright,
  toMetric,
  angleFromAxis,
  guideToCorrected,
} from '../../src/engine/geometry/guidedUpright';
import { planGuidedUpright } from '../../src/engine/geometry/guidedUprightPlan';
import { frameProjection, projectAlphaToFrame } from '../../src/engine/geometry/frameProjection';
import { applyOpticalHomography, type Mat3, type Point2 } from '../../src/engine/contracts/optical';
import { normalizeOpticalTransform } from '../../src/engine/optical/transform';
import { geometryOutputSize, geometryOutputToSource } from '../../src/engine/optical/geometry';
import { geometryToSource, sourceToGeometry } from '../../src/engine/contracts/geometryMappings';
import { IDENTITY_GEOMETRY } from '../../src/engine/contracts/geometry';
import { warpRgbaReference } from '../../src/engine/optical/sourceStage';
import { normalizeGuidedUpright, type GuideLine } from '../../src/engine/contracts/guidedUpright';

const OUT_ROOT = process.env.HF03_OUT ?? 'docs/uat/hf-03/assets';
const PREVIEW_EDGE = Number(process.env.HF03_PREVIEW_EDGE ?? 960);
const EXPORT_SCALE = Number(process.env.HF03_EXPORT_SCALE ?? 2);

interface Rgba {
  width: number;
  height: number;
  data: Uint8ClampedArray;
}

function blank(width: number, height: number, rgb: [number, number, number]): Rgba {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let index = 0; index < width * height; index++) {
    data[index * 4] = rgb[0];
    data[index * 4 + 1] = rgb[1];
    data[index * 4 + 2] = rgb[2];
    data[index * 4 + 3] = 255;
  }
  return { width, height, data };
}

function paintRgba(target: Rgba, x: number, y: number, rgb: number[]): void {
  if (x < 0 || y < 0 || x >= target.width || y >= target.height) return;
  const offset = (y * target.width + x) * 4;
  target.data[offset] = rgb[0];
  target.data[offset + 1] = rgb[1];
  target.data[offset + 2] = rgb[2];
  target.data[offset + 3] = 255;
}

/** Facade plane NIS → photo NIS for the keystone scene. */
function facadeHomography(keystone: number): Mat3 {
  const quad: Point2[] = [
    { x: keystone, y: 0.02 },
    { x: 1 - keystone, y: 0.02 },
    { x: 1, y: 1.0 },
    { x: 0, y: 1.0 },
  ];
  return homographyFromFourPoints(
    [
      { x: 0, y: 0 },
      { x: 1, y: 0 },
      { x: 1, y: 1 },
      { x: 0, y: 1 },
    ],
    quad,
  )!;
}

/**
 * A brick facade shot from below: the facade plane is sampled through a keystone
 * homography, so the building's own verticals converge towards the top.
 */
function facadeScene(width: number, height: number, keystone: number): { image: Rgba; facade: Mat3 } {
  const facade = facadeHomography(keystone);
  const inverse = invertMat3(facade)!;
  const image = blank(width, height, [18, 24, 36]);
  const aspect = width / height;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const u = (x + 0.5) / width;
      const v = (y + 0.5) / height;
      const plane = applyOpticalHomography(inverse, { x: u, y: v });
      if (plane.x < 0 || plane.x > 1 || plane.y < 0 || plane.y > 1) {
        // Sky above the roof.
        const sky = 60 + 90 * (1 - v);
        paintRgba(image, x, y, [sky * 0.6, sky * 0.75, sky]);
        continue;
      }
      const rows = 12;
      const columns = 8;
      const row = Math.floor(plane.y * rows);
      const column = Math.floor(plane.x * columns);
      const brick = (column + (row % 2)) % 2 === 0;
      const mortar = plane.x * columns % 1 < 0.06 || plane.y * rows % 1 < 0.08;
      const shade = brick ? [186, 148, 118] : [150, 116, 92];
      if (mortar) {
        paintRgba(image, x, y, [208, 204, 196]);
        continue;
      }
      // Facade lighting: brighter near the top, a window band in the middle row.
      const windowBand = row === 5 || row === 6;
      if (windowBand) {
        const window = plane.x * 16 % 1 > 0.22 && plane.x * 16 % 1 < 0.78 && plane.y * rows % 1 > 0.25 && plane.y * rows % 1 < 0.8;
        if (window) {
          paintRgba(image, x, y, [42, 56, 78]);
          continue;
        }
      }
      const light = 0.75 + 0.35 * (1 - plane.y);
      paintRgba(image, x, y, shade.map((channel) => Math.min(255, channel * light)));
      void aspect;
    }
  }
  return { image, facade };
}

/** Sea horizon tilted by `degrees` across a 16:9 frame. */
function horizonScene(width: number, height: number, degrees: number): { image: Rgba; horizon: GuideLine } {
  const image = blank(width, height, [30, 40, 60]);
  const radians = (degrees * Math.PI) / 180;
  const cos = Math.cos(radians);
  const sin = Math.sin(radians);
  const aspect = width / height;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const nx = ((x + 0.5) / width - 0.5) * aspect;
      const ny = (y + 0.5) / height - 0.5;
      const rotatedY = sin * nx + cos * ny;
      if (rotatedY < 0) {
        const t = Math.min(1, -rotatedY * 2.2);
        paintRgba(image, x, y, [250 - 60 * t, 210 - 50 * t, 170 + 60 * t]);
      } else {
        const depth = Math.min(1, rotatedY * 2.4);
        const wave = Math.sin(rotatedY * 140 + nx * 3) * 6;
        paintRgba(image, x, y, [26 + 30 * depth + wave, 64 + 40 * depth + wave, 96 + 30 * depth]);
      }
    }
  }
  // Ground truth: the horizon line in source NIS, endpoints at x = 0.1 and 0.9.
  const toSource = (planeX: number) => {
    const px = (planeX - 0.5) * aspect;
    // Inverse of the rotation above, at rotatedY = 0.
    const nx = (px * cos) / (cos * cos + sin * sin);
    const ny = (-px * sin) / (cos * cos + sin * sin);
    return { x: nx / aspect + 0.5, y: ny + 0.5 };
  };
  return { image, horizon: { a: toSource(0.08), b: toSource(0.92) } };
}

/** Portrait with a subject silhouette; the matte is what the model would return. */
function portraitScene(width: number, height: number, keystone: number): {
  image: Rgba;
  matte: { width: number; height: number; data: Uint8Array };
  facade: Mat3;
} {
  const { image, facade } = facadeScene(width, height, keystone);
  const subject = { x: 0.5, y: 0.58, rx: 0.13, ry: 0.26 };
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const u = (x + 0.5) / width;
      const v = (y + 0.5) / height;
      const body = ((u - subject.x) / subject.rx) ** 2 + ((v - subject.y) / subject.ry) ** 2;
      const head = ((u - subject.x) / 0.065) ** 2 + ((v - 0.3) / 0.08) ** 2;
      if (body < 0.72 || head < 1) {
        // Saturated blue so the subject edge is unmistakable against the warm facade.
        const shade = body < 0.35 ? [30, 56, 158] : [40, 78, 205];
        paintRgba(image, x, y, shade);
      }
    }
  }
  const grid = 320;
  const data = new Uint8Array(grid * grid);
  for (let y = 0; y < grid; y++) {
    for (let x = 0; x < grid; x++) {
      const u = (x + 0.5) / grid;
      const v = (y + 0.5) / grid;
      const body = ((u - subject.x) / subject.rx) ** 2 + ((v - subject.y) / subject.ry) ** 2;
      const head = ((u - subject.x) / 0.065) ** 2 + ((v - 0.3) / 0.08) ** 2;
      data[y * grid + x] = body < 0.72 || head < 1 ? 255 : 0;
    }
  }
  return { image, matte: { width: grid, height: grid, data }, facade };
}

/** Guides along two facade verticals, in source NIS (ground truth). */
function facadeGuides(facade: Mat3): GuideLine[] {
  const map = (planeX: number, planeY: number) => applyOpticalHomography(facade, { x: planeX, y: planeY });
  // On the mortar joints (8 columns → 0.25 and 0.75 are joints), like a real edit.
  return [
    { a: map(0.25, 0.06), b: map(0.25, 0.94) },
    { a: map(0.75, 0.06), b: map(0.75, 0.94) },
  ];
}

const SOURCE_RGB: [number, number, number] = [12, 14, 18];

function toRgbOnBackground(image: Rgba): Uint8Array {
  const out = new Uint8Array(image.width * image.height * 3);
  for (let index = 0; index < image.width * image.height; index++) {
    const alpha = image.data[index * 4 + 3] / 255;
    for (let channel = 0; channel < 3; channel++) {
      const value = image.data[index * 4 + channel] * alpha + SOURCE_RGB[channel] * (1 - alpha);
      out[index * 3 + channel] = Math.max(0, Math.min(255, Math.round(value)));
    }
  }
  return out;
}

function drawLine(image: Rgba, a: Point2, b: Point2, color: number[], thickness = 2): void {
  const steps = Math.ceil(Math.hypot((b.x - a.x) * image.width, (b.y - a.y) * image.height));
  for (let step = 0; step <= steps; step++) {
    const t = step / Math.max(1, steps);
    const x = Math.round((a.x + (b.x - a.x) * t) * image.width);
    const y = Math.round((a.y + (b.y - a.y) * t) * image.height);
    for (let dy = -thickness; dy <= thickness; dy++) {
      for (let dx = -thickness; dx <= thickness; dx++) {
        if (dx * dx + dy * dy > thickness * thickness) continue;
        paintRgba(image, x + dx, y + dy, color);
      }
    }
  }
}

function drawRect(image: Rgba, rect: { x: number; y: number; width: number; height: number }, color: number[]): void {
  const corners: Point2[] = [
    { x: rect.x, y: rect.y },
    { x: rect.x + rect.width, y: rect.y },
    { x: rect.x + rect.width, y: rect.y + rect.height },
    { x: rect.x, y: rect.y + rect.height },
  ];
  for (let index = 0; index < 4; index++) {
    drawLine(image, corners[index], corners[(index + 1) % 4], color, 1);
  }
}

function drawPolygon(image: Rgba, points: Point2[], color: number[]): void {
  for (let index = 0; index < points.length; index++) {
    drawLine(image, points[index], points[(index + 1) % points.length], color, 1);
  }
}

function resizeRgbaNearest(source: Rgba, width: number, height: number): Rgba {
  const out = blank(width, height, SOURCE_RGB);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const sx = Math.min(source.width - 1, Math.floor(((x + 0.5) / width) * source.width));
      const sy = Math.min(source.height - 1, Math.floor(((y + 0.5) / height) * source.height));
      const from = (sy * source.width + sx) * 4;
      const to = (y * width + x) * 4;
      for (let channel = 0; channel < 4; channel++) out.data[to + channel] = source.data[from + channel];
    }
  }
  return out;
}

function sideBySide(images: Rgba[], gap = 8): Rgba {
  const height = Math.max(...images.map((image) => image.height));
  const width = images.reduce((sum, image) => sum + image.width, 0) + gap * (images.length - 1);
  const out = blank(width, height, [8, 9, 12]);
  let offset = 0;
  for (const image of images) {
    for (let y = 0; y < image.height; y++) {
      for (let x = 0; x < image.width; x++) {
        const from = (y * image.width + x) * 4;
        const to = (y * width + x + offset) * 4;
        for (let channel = 0; channel < 4; channel++) out.data[to + channel] = image.data[from + channel];
      }
    }
    offset += image.width + gap;
  }
  return out;
}

function difference(left: Rgba, right: Rgba): { image: Rgba; meanAbs: number; maxAbs: number } {
  const width = Math.min(left.width, right.width);
  const height = Math.min(left.height, right.height);
  const out = blank(width, height, [0, 0, 0]);
  let sum = 0;
  let max = 0;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const a = (y * left.width + x) * 4;
      const b = (y * right.width + x) * 4;
      const o = (y * width + x) * 4;
      for (let channel = 0; channel < 3; channel++) {
        const delta = Math.abs(left.data[a + channel] - right.data[b + channel]);
        sum += delta;
        max = Math.max(max, delta);
        out.data[o + channel] = Math.min(255, delta * 4);
      }
    }
  }
  return { image: out, meanAbs: sum / (width * height * 3), maxAbs: max };
}

/** Output NIS → source NIS, the same chain the shader/source stage applies. */
function sampleMap(geometry: typeof IDENTITY_GEOMETRY, optical: ReturnType<typeof normalizeOpticalTransform> | null, sourceAspect: number) {
  return (point: Point2) => {
    const corrected = geometryToSource(point, geometry, sourceAspect);
    if (!optical) return corrected;
    const h = optical.homography;
    const w = h[6] * corrected.x + h[7] * corrected.y + h[8];
    return {
      x: (h[0] * corrected.x + h[1] * corrected.y + h[2]) / w,
      y: (h[3] * corrected.x + h[4] * corrected.y + h[5]) / w,
    };
  };
}

function warp(
  image: Rgba,
  output: { width: number; height: number },
  optical: ReturnType<typeof normalizeOpticalTransform> | null,
  framing: typeof IDENTITY_GEOMETRY = IDENTITY_GEOMETRY,
): Rgba {
  const aspect = image.width / image.height;
  const data = warpRgbaReference(
    { width: image.width, height: image.height, data: image.data },
    output,
    sampleMap(framing, optical, aspect),
  );
  return { width: output.width, height: output.height, data };
}

/** Angle each guide still deviates from its axis after the correction, measured on the ground-truth line. */
function measuredResidual(guides: GuideLine[], optical: ReturnType<typeof normalizeOpticalTransform>, aspect: number) {
  return guides.map((guide) => {
    const [a, b] = guideToCorrected(guide, { sourceAspect: aspect, rotation: 0, optical });
    const ma = toMetric(a, aspect);
    const mb = toMetric(b, aspect);
    return Math.abs(angleFromAxis({ x: mb.x - ma.x, y: mb.y - ma.y }, 'vertical'));
  });
}

async function writePng(path: string, image: Rgba): Promise<void> {
  await writeFile(path, encodePng(image.width, image.height, 3, toRgbOnBackground(image)));
}

interface CaseReport {
  id: string;
  title: string;
  /** Guides in source NIS, so the UI capture can draw the same lines. */
  guides: GuideLine[];
  previewSize: { width: number; height: number };
  mode: 'vertical' | 'horizontal';
  deviationDeg: [number, number];
  residualDeg: [number, number];
  parallelismDeg: number;
  cropCoverage: number;
  validCoverage: number;
  cropOnPixels: string;
  skipped: boolean;
  vanishingPoint: Point2 | null;
  notes: string;
}

describe('WO-HF-03 guided upright gallery', () => {
  it('renders the four work-order cases and records the numbers', async () => {
    const root = OUT_ROOT;
    await mkdir(root, { recursive: true });
    const reports: CaseReport[] = [];

    const cases = [
      { id: 'case-a-keystone-vertical', title: 'Case A — building verticals (keystone)', mode: 'vertical' as const },
      { id: 'case-c-already-upright', title: 'Case C — already upright facade', mode: 'vertical' as const },
    ];

    for (const definition of cases) {
      const keystone = definition.id.startsWith('case-a') ? 0.16 : 0;
      const width = PREVIEW_EDGE;
      const height = Math.round(PREVIEW_EDGE * 0.66);
      const { image, facade } = facadeScene(width, height, keystone);
      const guides = facadeGuides(facade);
      const aspect = width / height;
      const state = normalizeGuidedUpright({ mode: definition.mode, guides });
      const solved = solveGuidedUpright({ guides, mode: definition.mode, sourceAspect: aspect });
      if (!solved.ok) throw new Error(solved.reason);
      const planned = planGuidedUpright({ state, sourceAspect: aspect });
      if (!planned.ok) throw new Error(planned.reason);
      const optical = planned.plan.optical ? normalizeOpticalTransform(planned.plan.optical) : null;
      const geometry = { ...IDENTITY_GEOMETRY, crop: planned.plan.crop };
      const cropOn = geometryOutputSize(geometry, width, height);
      const cropOff = geometryOutputSize({ ...IDENTITY_GEOMETRY }, width, height);
      const correctedCrop = optical ? warp(image, cropOn, optical, geometry) : image;
      const correctedFull = optical ? warp(image, cropOff, optical) : image;

      // Export-size render (2x) for the preview/export comparison.
      const exportSize = { width: width * EXPORT_SCALE, height: height * EXPORT_SCALE };
      const image2x = resizeRgbaNearest(image, exportSize.width, exportSize.height);
      const exportOn = geometryOutputSize(geometry, exportSize.width, exportSize.height);
      const exported = optical ? warp(image2x, exportOn, optical, geometry) : image2x;
      const exportedDown = resizeRgbaNearest(exported, cropOn.width, cropOn.height);
      const previewExport = difference(correctedCrop, exportedDown);

      const withGuides = { ...image };
      withGuides.data = new Uint8ClampedArray(image.data);
      guides.forEach((guide, index) => {
        drawLine(withGuides, guide.a, guide.b, index === 0 ? [250, 204, 21] : [56, 189, 248], 1);
      });
      drawPolygon(withGuides, solved.solution.validQuad.map((point) => sourceToGeometry(point, IDENTITY_GEOMETRY, aspect)), [148, 163, 184]);

      // The crop rectangle lives in the uncropped corrected frame, so it is drawn
      // there — on the same frame where Constrain crop off shows the empty area.
      const cropFrame = { ...correctedFull };
      cropFrame.data = new Uint8ClampedArray(correctedFull.data);
      if (planned.plan.crop) drawRect(cropFrame, planned.plan.crop, [34, 197, 94]);

      const dir = join(root, definition.id);
      await mkdir(dir, { recursive: true });
      await writePng(join(dir, '01-original.png'), image);
      await writePng(join(dir, '02-guides.png'), withGuides);
      await writePng(join(dir, '03-corrected.png'), correctedCrop);
      await writePng(join(dir, '04-crop-rect-and-empty-area.png'), cropFrame);
      await writePng(join(dir, '05-crop-off.png'), correctedFull);
      await writePng(join(dir, '06-preview-vs-export.png'), sideBySide([correctedCrop, exportedDown, previewExport.image]));

      const residual = optical ? measuredResidual(guides, optical, aspect) : [0, 0];
      reports.push({
        id: definition.id,
        title: definition.title,
        guides: guides.map((guide) => ({ a: { ...guide.a }, b: { ...guide.b } })),
        previewSize: { width, height },
        mode: definition.mode,
        deviationDeg: [solved.solution.deviationDeg[0], solved.solution.deviationDeg[1]],
        residualDeg: [residual[0], residual[1]],
        parallelismDeg: solved.solution.parallelismDeg,
        cropCoverage: planned.plan.coverage,
        validCoverage: planned.plan.validCoverage,
        cropOnPixels: `${cropOn.width}×${cropOn.height}`,
        skipped: solved.solution.skipped,
        vanishingPoint: solved.solution.vanishingPoint,
        notes:
          definition.id.startsWith('case-c')
            ? 'Already upright: no transform, no resample (skipped).'
            : 'Keystone corrected; the facade verticals are the ground truth the residual is measured on.',
      });
      expect(previewExport.meanAbs).toBeLessThan(6);
    }

    // Case B — tilted horizon, horizontal mode.
    {
      const width = PREVIEW_EDGE;
      const height = Math.round(PREVIEW_EDGE * 0.5625);
      const { image, horizon } = horizonScene(width, height, 4);
      const aspect = width / height;
      const second: GuideLine = {
        a: { x: horizon.a.x, y: horizon.a.y + 0.32 },
        b: { x: horizon.b.x, y: horizon.b.y + 0.32 },
      };
      const guides = [horizon, second];
      const state = normalizeGuidedUpright({ mode: 'horizontal', guides });
      const solved = solveGuidedUpright({ guides, mode: 'horizontal', sourceAspect: aspect });
      if (!solved.ok) throw new Error(solved.reason);
      const planned = planGuidedUpright({ state, sourceAspect: aspect });
      if (!planned.ok) throw new Error(planned.reason);
      const optical = planned.plan.optical ? normalizeOpticalTransform(planned.plan.optical) : null;
      const geometry = { ...IDENTITY_GEOMETRY, crop: planned.plan.crop };
      const cropOn = geometryOutputSize(geometry, width, height);
      const corrected = optical ? warp(image, cropOn, optical, geometry) : image;

      const withGuides = { ...image, data: new Uint8ClampedArray(image.data) };
      drawLine(withGuides, guides[0].a, guides[0].b, [250, 204, 21], 1);
      drawLine(withGuides, guides[1].a, guides[1].b, [56, 189, 248], 1);
      const fullFrame = optical ? warp(image, { width, height }, optical) : image;
      const cropFrame = { ...fullFrame, data: new Uint8ClampedArray(fullFrame.data) };
      if (planned.plan.crop) drawRect(cropFrame, planned.plan.crop, [34, 197, 94]);

      const dir = join(root, 'case-b-tilted-horizon');
      await mkdir(dir, { recursive: true });
      await writePng(join(dir, '01-original.png'), image);
      await writePng(join(dir, '02-guides.png'), withGuides);
      await writePng(join(dir, '03-corrected.png'), corrected);
      await writePng(join(dir, '04-crop-rect-and-empty-area.png'), cropFrame);
      await writePng(join(dir, '05-crop-off.png'), fullFrame);

      const residual = optical
        ? guides.map((guide) => {
            const [a, b] = guideToCorrected(guide, { sourceAspect: aspect, rotation: 0, optical });
            const ma = toMetric(a, aspect);
            const mb = toMetric(b, aspect);
            return Math.abs(angleFromAxis({ x: mb.x - ma.x, y: mb.y - ma.y }, 'horizontal'));
          })
        : [0, 0];
      reports.push({
        id: 'case-b-tilted-horizon',
        title: 'Case B — tilted horizon (4°)',
        guides: guides.map((guide) => ({ a: { ...guide.a }, b: { ...guide.b } })),
        previewSize: { width, height },
        mode: 'horizontal',
        deviationDeg: [solved.solution.deviationDeg[0], solved.solution.deviationDeg[1]],
        residualDeg: [residual[0], residual[1]],
        parallelismDeg: solved.solution.parallelismDeg,
        cropCoverage: planned.plan.coverage,
        validCoverage: planned.plan.validCoverage,
        cropOnPixels: `${cropOn.width}×${cropOn.height}`,
        skipped: solved.solution.skipped,
        vanishingPoint: solved.solution.vanishingPoint,
        notes: 'Horizon and its parallel used; both land level because they are parallel guides.',
      });
    }

    // Case D — lens blur matte stays on the subject through the correction.
    {
      const width = PREVIEW_EDGE;
      const height = Math.round(PREVIEW_EDGE * 0.66);
      const { image, matte, facade } = portraitScene(width, height, 0.12);
      const guides = facadeGuides(facade);
      const aspect = width / height;
      const state = normalizeGuidedUpright({ mode: 'vertical', guides });
      const planned = planGuidedUpright({ state, sourceAspect: aspect });
      if (!planned.ok) throw new Error(planned.reason);
      const optical = planned.plan.optical ? normalizeOpticalTransform(planned.plan.optical) : null;
      const geometry = { ...IDENTITY_GEOMETRY, crop: planned.plan.crop };
      const output = geometryOutputSize(geometry, width, height);
      const corrected = optical ? warp(image, output, optical, geometry) : image;

      const projection = frameProjection(geometry, optical, aspect);
      const projected = projectAlphaToFrame(matte, projection) ?? matte;

      // Boundary error: the subject's right edge in the corrected photo against
      // the 50 % edge of the matte the lens stage would read, row by row.
      const boundaryError = (alpha: { width: number; height: number; data: Uint8Array | Uint8ClampedArray }) => {
        // Blue-minus-red: the subject is blue, the facade is warm, so this isolates
        // the subject edge from brick and mortar lines.
        const luminance = (x: number, y: number) => {
          const offset = (y * output.width + x) * 4;
          return corrected.data[offset + 2] - corrected.data[offset];
        };
        const matteAt = (x: number, y: number) => {
          const ax = Math.min(alpha.width - 1, Math.floor((x / output.width) * alpha.width));
          const ay = Math.min(alpha.height - 1, Math.floor((y / output.height) * alpha.height));
          return alpha.data[ay * alpha.width + ax];
        };
        const edgeOf = (value: (x: number, y: number) => number, y: number) => {
          let best = -1;
          let bestGradient = 0;
          for (let x = Math.round(output.width * 0.45); x < Math.round(output.width * 0.95); x++) {
            const gradient = Math.abs(value(x + 1, y) - value(x - 1, y));
            if (gradient > bestGradient) {
              bestGradient = gradient;
              best = x;
            }
          }
          return bestGradient >= 80 ? best : -1;
        };
        let sum = 0;
        let count = 0;
        let max = 0;
        for (let y = Math.round(output.height * 0.38); y < Math.round(output.height * 0.78); y += 2) {
          const photoEdge = edgeOf(luminance, y);
          const matteEdge = edgeOf(matteAt, y);
          if (photoEdge > 0 && matteEdge > 0) {
            const error = Math.abs(photoEdge - matteEdge);
            sum += error;
            max = Math.max(max, error);
            count++;
          }
        }
        return { mean: count ? sum / count : Number.NaN, max, count };
      };

      const aligned = boundaryError(projected);
      const unaligned = boundaryError(matte);

      const dir = join(root, 'case-d-lens-blur-boundary');
      await mkdir(dir, { recursive: true });
      await writePng(join(dir, '01-original.png'), image);
      const guidesImage = { ...image, data: new Uint8ClampedArray(image.data) };
      guides.forEach((guide, index) => drawLine(guidesImage, guide.a, guide.b, index === 0 ? [250, 204, 21] : [56, 189, 248], 1));
      await writePng(join(dir, '02-guides.png'), guidesImage);
      await writePng(join(dir, '03-corrected.png'), corrected);

      const matteImage: Rgba = { width: matte.width, height: matte.height, data: new Uint8ClampedArray(matte.width * matte.height * 4) };
      for (let index = 0; index < matte.width * matte.height; index++) {
        matteImage.data[index * 4] = matte.data[index];
        matteImage.data[index * 4 + 1] = matte.data[index];
        matteImage.data[index * 4 + 2] = matte.data[index];
        matteImage.data[index * 4 + 3] = 255;
      }
      const projectedImage: Rgba = { width: projected.width, height: projected.height, data: new Uint8ClampedArray(projected.width * projected.height * 4) };
      for (let index = 0; index < projected.width * projected.height; index++) {
        projectedImage.data[index * 4] = projected.data[index];
        projectedImage.data[index * 4 + 1] = projected.data[index];
        projectedImage.data[index * 4 + 2] = projected.data[index];
        projectedImage.data[index * 4 + 3] = 255;
      }
      await writePng(join(dir, '04-matte-source.png'), resizeRgbaNearest(matteImage, output.width, output.height));
      await writePng(join(dir, '05-matte-projected.png'), resizeRgbaNearest(projectedImage, output.width, output.height));

      reports.push({
        id: 'case-d-lens-blur-boundary',
        title: 'Case D — subject matte under Geometry correction',
        guides: guides.map((guide) => ({ a: { ...guide.a }, b: { ...guide.b } })),
        previewSize: { width, height },
        mode: 'vertical',
        deviationDeg: [planned.plan.solution.deviationDeg[0], planned.plan.solution.deviationDeg[1]],
        residualDeg: [planned.plan.solution.residualDeg[0], planned.plan.solution.residualDeg[1]],
        parallelismDeg: planned.plan.solution.parallelismDeg,
        cropCoverage: planned.plan.coverage,
        validCoverage: planned.plan.validCoverage,
        cropOnPixels: `${output.width}×${output.height}`,
        skipped: false,
        vanishingPoint: planned.plan.solution.vanishingPoint,
        notes: `Matte boundary vs subject edge: source-space matte ${unaligned.mean.toFixed(1)} px mean / ${unaligned.max} px max; projected matte ${aligned.mean.toFixed(1)} px mean / ${aligned.max} px max (${aligned.count} rows).`,
      });

      // The projection is what puts the matte back on the subject.
      expect(aligned.mean).toBeLessThan(unaligned.mean);
      expect(aligned.mean).toBeLessThan(4);
    }

    await writeFile(join(root, 'summary.json'), JSON.stringify(reports, null, 2));
    console.log(JSON.stringify(reports, null, 2));
    expect(reports).toHaveLength(4);
  }, 120000);
});
