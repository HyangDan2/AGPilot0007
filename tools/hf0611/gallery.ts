import { chromium } from 'playwright';
import { mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { encodePng, decodePng, resizeNearest, crop, sheet, type RgbaImage } from '../hf061/png.ts';
import type { Sample } from './product';

const output = resolve('.private/hf-06-1-1/gallery');
const tag = process.env.HF0611_GALLERY_TAG ?? 'corrected';
const code = process.env.HF0611_CODE_SHA;
if (!code) throw new Error('Supply HF0611_CODE_SHA');
const url = process.env.HF0611_URL ?? 'http://127.0.0.1:5191';
const browser = await chromium.launch({ channel: 'chrome', args: ['--enable-gpu'] });
const page = await browser.newPage();
mkdirSync(output, { recursive: true });
const records = [];

function difference(a: RgbaImage, b: RgbaImage) {
  if (a.width !== b.width || a.height !== b.height) throw new Error('Compare like-sized captures');
  let sum = 0, max = 0;
  const data = new Uint8Array(a.data.length).fill(255);
  for (let i = 0; i < data.length; i++) if (i % 4 !== 3) {
    const delta = Math.abs(a.data[i] - b.data[i]);
    data[i] = delta;
    sum += delta * delta;
    max = Math.max(max, delta);
  }
  return { image: { ...a, data }, rmse: Math.sqrt(sum / (a.width * a.height * 3)), max };
}

const names: Array<{ id: string; sample: Sample; historical?: boolean }> = [
  { id: 'grid', sample: { pattern: 'grid' }, historical: true },
  { id: 'subject-grid', sample: { pattern: 'grid', mode: 'subject' }, historical: true },
  { id: 'depth-grid', sample: { pattern: 'grid', mode: 'depth' }, historical: true },
  { id: 'red-green-subject', sample: { pattern: 'red-green', mode: 'subject' }, historical: true },
  { id: 'red-green-depth-plate', sample: { pattern: 'red-green', mode: 'depth-plate' }, historical: true },
  { id: 'black-white-subject', sample: { pattern: 'black-white', mode: 'subject' } },
  { id: 'hair-subject', sample: { pattern: 'hair', mode: 'subject' }, historical: true },
  { id: 'same-depth', sample: { pattern: 'red-green', mode: 'depth', sameDepth: true } },
  { id: 'different-depth', sample: { pattern: 'red-green', mode: 'depth-no-matte' } },
  { id: 'equal-scene', sample: { pattern: 'equal' } },
  { id: 'equal-plate', sample: { pattern: 'equal', mode: 'subject' } },
  { id: 'equal-odd', sample: { pattern: 'equal', width: 259, height: 193 } },
  { id: 'uniform', sample: { pattern: 'flat' } },
  { id: 'lut', sample: { pattern: 'forest', lut: true } },
  { id: 'lut-grain', sample: { pattern: 'forest', lut: true, grain: 30 } },
  ...[5, 6, 8, 9].map(blades => ({ id: `impulse-${blades}`, sample: { pattern: 'impulse' as const, blades }, historical: true })),
  { id: 'forest-photo', sample: { pattern: 'flat', photo: '/docs/uat/hf-04/assets/case-b-01-original.png' }, historical: true },
  { id: 'desert-photo', sample: { pattern: 'flat', photo: '/docs/uat/hf-04/assets/case-c-01-original.png' }, historical: true },
  { id: 'portrait-hair', sample: { pattern: 'flat', photo: '/docs/qa/hf01_3/img/uat01-original.jpg',
    mattePhoto: '/docs/qa/hf01_3/img/uat01-alpha.png', mode: 'subject', lut: true, grain: 16 }, historical: true },
  { id: 'portrait-background', sample: { pattern: 'flat', photo: '/docs/qa/hf01_3/img/uat02-original.jpg',
    mattePhoto: '/docs/qa/hf01_3/img/uat02-alpha.png', mode: 'depth-plate' }, historical: true },
];

try {
  await page.goto(`${url}/tools/hf0611/product.html`);
  await page.waitForFunction(() => !!window.opticalProduct);
  for (const { id, sample, historical } of names) {
    if (tag !== 'corrected' && !historical) continue;
    const result = await page.evaluate(async ({ id, sample, compare }) => {
      const p = await window.opticalProduct.createProduct();
      let dimensions = { width: sample.width ?? 256, height: sample.height ?? 192 };
      if (sample.photo) {
        const photo = await createImageBitmap(await (await fetch(sample.photo)).blob());
        dimensions = { width: photo.width, height: photo.height };
        photo.close();
      }
      const { width, height } = dimensions;
      const input = { ...dimensions, ...sample, radius: sample.radius ?? Math.max(26, Math.min(width, height) * 0.06) };
      const pack = (data: Uint8Array) => {
        let binary = '';
        for (let i = 0; i < data.length; i += 32768) binary += String.fromCharCode(...data.subarray(i, i + 32768));
        return btoa(binary);
      };
      const capture = () => {
        const w = p.canvas.width;
        const h = p.canvas.height;
        const raw = p.renderer.readPixels(0, 0, w, h)!;
        const oriented = new Uint8Array(raw.length);
        for (let y = 0; y < h; y++) oriented.set(raw.subarray((h - 1 - y) * w * 4, (h - y) * w * 4), y * w * 4);
        return pack(oriented);
      };
      const s = await p.prepare(input);
      s.render();
      const main = capture();
      const paths = p.renderer.lensMipPaths;
      const files: Record<string, string> = { [compare ? 'corrected' : 'historical']: main };
      let nativeAttempts = 0;
      let customPaths;
      let tile;
      if (compare) {
        files.original = pack(s.rgba);
        s.render(null);
        files.off = capture();
        if (!sample.photo) {
          nativeAttempts = p.renderOffscreenFallback(() => s.render());
          customPaths = p.renderer.lensMipPaths;
          files.custom = capture();
          const preview = await p.prepare({ ...input, quality: 'preview' });
          preview.render();
          files.preview = capture();
          if (id === 'grid') {
            // Actual half-sized source and render surface, with half the CoC in
            // pixels. The planner is free to select a different tap tier.
            const half = await p.prepare({ ...input, width: width / 2, height: height / 2,
              radius: input.radius / 2, quality: 'preview' });
            half.render();
            files.half = capture();
          }
          if (width === 256 && height === 192) {
            const bounds = { x: 32, y: 32, width: 192, height: 128 };
            const region = await p.prepare({ ...input, tile: bounds });
            region.render();
            tile = { bounds, image: capture() };
          }
        }
      }
      const error = p.gl.getError();
      const failures = p.renderer.lensFailures;
      p.renderer.destroy();
      p.canvas.remove();
      return { dimensions, files, paths, customPaths, nativeAttempts, tile, error, failures, environment: p.environment };
    }, { id, sample, compare: tag === 'corrected' });

    const images = Object.fromEntries(Object.entries(result.files).map(([label, bytes]) => [
      label, { width: result.dimensions.width / (label === 'half' ? 2 : 1),
        height: result.dimensions.height / (label === 'half' ? 2 : 1), data: new Uint8Array(Buffer.from(bytes, 'base64')) },
    ]));
    for (const [label, image] of Object.entries(images)) {
      const name = label === 'historical' ? tag : label;
      writeFileSync(resolve(output, `${id}-${name}.png`), encodePng(image));
    }
    const comparisons: Record<string, { rmse: number; max: number }> = {};
    if (images.corrected) {
      for (const label of ['original', 'off', 'custom', 'preview']) if (images[label]) {
        const delta = difference(images.corrected, images[label]);
        comparisons[label] = { rmse: delta.rmse, max: delta.max };
        writeFileSync(resolve(output, `${id}-diff-${label}.png`), encodePng(delta.image));
      }
      if (result.tile) {
        const { x, y, width, height } = result.tile.bounds;
        const tile = { width, height, data: new Uint8Array(Buffer.from(result.tile.image, 'base64')) };
        const region = crop(images.corrected, x, y, width, height);
        const margin = 40;
        const roi = (image: RgbaImage) => crop(image, margin, margin, width - margin * 2, height - margin * 2);
        const delta = difference(roi(region), roi(tile));
        comparisons.tileInterior = { rmse: delta.rmse, max: delta.max };
        writeFileSync(resolve(output, `${id}-tile.png`), encodePng(tile));
        writeFileSync(resolve(output, `${id}-diff-tile.png`), encodePng(delta.image));
      }
      if (id === 'grid') {
        await page.reload();
        await page.waitForFunction(() => !!window.opticalProduct);
        await page.evaluate(async () => {
          const product = await window.opticalProduct.createProduct();
          (await product.prepare({ pattern: 'grid', width: 768, height: 512, radius: 48 })).render();
        });
        await page.locator('canvas').screenshot({ path: resolve(output, 'renderer-screenshot.png') });
        await page.reload();
        await page.waitForFunction(() => !!window.opticalProduct);
      }
    }
    const samplePixels = images.corrected && [0.42, 0.50, 0.63].map(position => {
      const { width, height, data } = images.corrected;
      const at = (Math.floor(height / 2) * width + Math.floor(width * position)) * 4;
      return Array.from(data.subarray(at, at + 4));
    });
    records.push({ id, dimensions: result.dimensions, paths: result.paths, customPaths: result.customPaths,
      nativeAttempts: result.nativeAttempts, error: result.error, failures: result.failures,
      comparisons, samplePixels, environment: result.environment });
  }
  writeFileSync(resolve(output, `manifest-${tag}.json`), JSON.stringify({ code, tag, records }, null, 2));
  if (tag === 'corrected') {
    const root = resolve('.private/hf-06-1-1/representative');
    mkdirSync(root, { recursive: true });
    for (const id of ['grid', 'subject-grid', 'depth-grid', 'red-green-subject', 'equal-scene', 'impulse-6']) {
      const files = ['original', 'hf05', 'hf061', 'corrected', 'custom', 'diff-off']
        .map(label => resolve(output, `${id}-${label}.png`));
      if (!files.every(existsSync)) continue;
      const cells = files.map(file => resizeNearest(decodePng(readFileSync(file)), 192, 144));
      writeFileSync(resolve(root, `${id}.png`), encodePng(sheet(cells, 3)));
    }
  }
} finally {
  await browser.close();
}
