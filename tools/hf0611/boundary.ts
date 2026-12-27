import { chromium } from 'playwright';
import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { Sample } from './product';

const out = resolve(process.env.HF0611_OUT ?? '.private/hf-06-1-1');
mkdirSync(out, { recursive: true });
const url = process.env.HF0611_URL ?? 'http://127.0.0.1:5191';
const code = process.env.HF0611_CODE_SHA;
if (!code) throw new Error('Supply HF0611_CODE_SHA');
const browser = await chromium.launch({ channel: 'chrome', args: ['--enable-gpu'] });

try {
  const page = await browser.newPage();
  await page.goto(`${url}/tools/hf0611/product.html`);
  await page.waitForFunction(() => !!window.opticalProduct);
  const samples: Sample[] = [
    { pattern: 'red-green', mode: 'subject' },
    { pattern: 'black-white', mode: 'subject' },
    { pattern: 'hair', mode: 'subject' },
    { pattern: 'red-green', mode: 'depth-plate' },
    { pattern: 'red-green', mode: 'depth', sameDepth: true },
    { pattern: 'red-green', mode: 'depth-no-matte' },
  ];
  const results = await page.evaluate(async samples => {
    const p = await window.opticalProduct.createProduct();
    const width = 256, height = 192;
    const roi = { x: 96, y: 36, width: 64, height: 120 };
    const rows = [];
    for (const sample of samples) {
      const fixture = await p.prepare({ ...sample, width, height });
      const get = () => p.renderer.readPixels(0, 0, width, height)!;
      fixture.render();
      const on = get();
      const pathOn = p.renderer.lensMipPaths;
      p.renderOffscreenFallback(() => fixture.render(), true);
      const off = get();
      const pathOff = p.renderer.lensMipPaths;
      let worstIncrease = 0, increasedPixels = 0, onMax = 0, offMax = 0;
      for (let y = roi.y; y < roi.y + roi.height; y++) for (let x = roi.x; x < roi.x + roi.width; x++) {
        const pixel = (y * width + x) * 4;
        const source = ((height - y - 1) * width + x) * 4;
        const grayscale = sample.pattern === 'black-white';
        const foreground = fixture.rgba[source] === (grayscale ? 0 : 255);
        const leak = (values: Uint8Array) => grayscale
          ? (foreground ? values[pixel] : 255 - values[pixel])
          : values[pixel + (foreground ? 1 : 0)];
        const a = leak(on), b = leak(off);
        onMax = Math.max(onMax, a);
        offMax = Math.max(offMax, b);
        worstIncrease = Math.max(worstIncrease, a - b);
        if (a > b) increasedPixels++;
      }
      rows.push({ sample, pathOn, pathOff, onMax, offMax, worstIncrease, increasedPixels });
    }
    p.renderer.destroy();
    return { environment: p.environment, roi, rows };
  }, samples);
  writeFileSync(resolve(out, 'boundary-comparison.json'), JSON.stringify({ validatedCode: code, ...results }, null, 2));
} finally {
  await browser.close();
}
