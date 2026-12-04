/**
 * WO-HF-03.2 — final crop & solver correction, real-photo UAT capture.
 *
 * The two cases the work order names are walked through the product again on
 * this branch: upload → guides drawn with real pointer drags → correction →
 * export through the Export dialog. Case A is Hotel Henri (keystone), Case B is
 * the Senator sign (tilted horizontal).
 *
 * What changed in 03.2 is where the crop comes from, so this script also records
 * the plan numbers the panel shows (crop rect, coverage, residual, whether the
 * near-parallel rotation approximation was used). The export files it writes are
 * measured afterwards by `tools/qa/hf03-2-margin.py`, which is what proves the
 * black strip along the edge is gone.
 *
 *   node tools/qa/hf03-2-uat-capture.mjs --out docs/uat/hf-03/assets/uat-real-03-2
 */
import { chromium } from 'playwright';
import { mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';

const arg = (name, fallback) => {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 ? process.argv[index + 1] : fallback;
};

const BASE = arg('base', 'http://127.0.0.1:5199/AGPilot0007/');
const PHOTOS = arg('photos', '/workspace/.tmp/photos');
const OUT = resolve(arg('out', 'docs/uat/hf-03/assets/uat-real-03-2'));

const CASES = [
  {
    id: 'case-a-building-vertical',
    title: 'Building — vertical perspective',
    photo: 'cand1.jpg',
    source: 'File:24th Street 5th 6th Avs Mid 02 - Hotel Henri.jpg',
    license: 'CC BY-SA 4.0, Wikimedia Commons',
    mode: 'vertical',
    guides: [
      { a: { x: 0.3, y: 0.9 }, b: { x: 0.345, y: 0.2 } },
      { a: { x: 0.69, y: 0.9 }, b: { x: 0.635, y: 0.2 } },
    ],
  },
  {
    id: 'case-b-sign-horizontal',
    title: 'Tilted hanging sign — horizontal correction',
    photo: 'sign1.jpg',
    source: 'File:Senator Restaurant neon sign and storefront - Toronto, Canada.jpg',
    license: 'CC0, Wikimedia Commons',
    mode: 'horizontal',
    guides: [
      { a: { x: 0.36, y: 0.16 }, b: { x: 0.785, y: 0.085 } },
      { a: { x: 0.37, y: 0.245 }, b: { x: 0.8, y: 0.175 } },
    ],
  },
];

const IPHONE_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1';

await mkdir(OUT, { recursive: true });

const drawGuide = async (page, from, to) => {
  const overlay = await page.$('[data-testid="guided-upright-overlay"]');
  if (!overlay) throw new Error('guided upright overlay is not mounted');
  const box = await overlay.boundingBox();
  const point = (p) => ({ x: box.x + p.x * box.width, y: box.y + p.y * box.height });
  const start = point(from);
  const end = point(to);
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  for (let step = 1; step <= 14; step++) {
    const t = step / 14;
    await page.mouse.move(start.x + (end.x - start.x) * t, start.y + (end.y - start.y) * t);
    await page.waitForTimeout(16);
  }
  await page.mouse.up();
  await page.waitForTimeout(700);
};

const browser = await chromium.launch({
  executablePath: process.env.CHROME_PATH || undefined,
  args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu'],
});

const summary = [];
try {
  for (const testCase of CASES) {
    const dir = resolve(OUT, testCase.id);
    await mkdir(dir, { recursive: true });
    const page = await browser.newPage({
      viewport: { width: 1440, height: 900 },
      userAgent: IPHONE_UA,
      deviceScaleFactor: 1,
    });
    const errors = [];
    page.on('pageerror', (error) => errors.push(String(error).slice(0, 200)));
    const entry = {
      id: testCase.id,
      title: testCase.title,
      photo: testCase.photo,
      source: testCase.source,
      license: testCase.license,
      errors,
    };
    await page.goto(BASE, { waitUntil: 'domcontentloaded' });
    await page.setInputFiles('[data-testid="home-file-input"]', resolve(PHOTOS, testCase.photo));
    await page.waitForSelector('[data-testid="image-workspace"]', { timeout: 60000 });
    await page.waitForTimeout(1800);

    const canvas = page.locator('[data-testid="image-workspace"] canvas').first();
    await canvas.screenshot({ path: resolve(dir, '01-original.png') });
    entry.original = '01-original.png';

    const geometry = page.locator('[data-testid="guided-upright-panel"]').first();
    await geometry.scrollIntoViewIfNeeded();
    await page.locator('[data-testid="guided-upright-toggle"]').first().click();
    await page.waitForTimeout(400);
    await page.locator(`[data-testid="guided-upright-mode-${testCase.mode}"]`).first().click();
    await page.waitForTimeout(300);
    await drawGuide(page, testCase.guides[0].a, testCase.guides[0].b);
    await drawGuide(page, testCase.guides[1].a, testCase.guides[1].b);
    await page.waitForTimeout(1200);

    const frame = page.locator('[data-testid="image-workspace"] > div').filter({
      has: page.locator('[data-testid="guided-upright-overlay"]'),
    }).first();
    await frame.screenshot({ path: resolve(dir, '02-guides.png') });
    entry.guides = '02-guides.png';

    entry.metrics = await page.evaluate(() => {
      const panel = document.querySelector('[data-testid="guided-upright-panel"]');
      const metrics = panel?.querySelector('[data-testid="guided-upright-metrics"]');
      return metrics ? metrics.textContent?.replace(/\s+/g, ' ').trim() ?? null : null;
    });
    entry.approximation = await page.evaluate(() => {
      const note = document.querySelector('[data-testid="guided-upright-approximation"]');
      return note ? note.textContent?.replace(/\s+/g, ' ').trim() ?? null : null;
    });

    await page.locator('[data-testid="guided-upright-apply"]').first().click();
    await page.waitForTimeout(1600);
    await canvas.screenshot({ path: resolve(dir, '03-corrected.png') });
    entry.corrected = '03-corrected.png';
    entry.historyAfterApply = await page.evaluate(() => {
      const undoButton = document.querySelector('[data-testid="guided-upright-undo"]');
      return { undoEnabled: undoButton ? !undoButton.hasAttribute('disabled') : null };
    });

    // Export through the product's Export dialog, at the app's own 50% preset.
    await page.getByRole('button', { name: /^Export/ }).first().click();
    await page.waitForTimeout(800);
    await page.getByRole('button', { name: /Prepare Photo/ }).first().click();
    await page.waitForSelector('text=Download File', { timeout: 240000 });
    const half = page.getByRole('button', { name: /^50%$/ }).first();
    if (await half.count()) {
      await half.click();
      await page.waitForTimeout(400);
      await page.getByRole('button', { name: /Prepare Photo/ }).first().click().catch(() => undefined);
      await page.waitForSelector('text=Download File', { timeout: 240000 });
    }
    const downloadPromise = page.waitForEvent('download', { timeout: 120000 });
    await page.getByRole('button', { name: /Download File/ }).first().click();
    const download = await downloadPromise;
    const exportPath = resolve(dir, '04-export' + (download.suggestedFilename().match(/\.\w+$/) ?? ['.png'])[0]);
    await download.saveAs(exportPath);
    entry.export = exportPath.split('/').slice(-1)[0];
    entry.exportSuggestedName = download.suggestedFilename();

    await page.keyboard.press('Escape').catch(() => undefined);
    await page.waitForTimeout(400);
    entry.errors = errors;
    summary.push(entry);
    await page.close();
  }
} finally {
  await browser.close();
}

await writeFile(resolve(OUT, 'summary.json'), JSON.stringify(summary, null, 2));
console.log(JSON.stringify(summary, null, 2));
