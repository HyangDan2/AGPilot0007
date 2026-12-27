/**
 * WO-HF-03.1 — desktop panel capture (transaction + collapsible details).
 * Run against the dev server; writes the PC panel screenshots the gallery links.
 */
import { chromium } from 'playwright';
import { mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';

const arg = (name, fallback) => {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 ? process.argv[index + 1] : fallback;
};
const BASE = arg('base', 'http://localhost:5199');
const PHOTO = resolve(arg('photo', '/workspace/.tmp/photos/person2.jpg'));
const OUT = resolve(arg('out', 'docs/uat/hf-03/assets/uat-real/pc'));
await mkdir(OUT, { recursive: true });

const GUIDES = [
  { a: { x: 0.118, y: 0.05 }, b: { x: 0.128, y: 0.8 } },
  { a: { x: 0.845, y: 0.22 }, b: { x: 0.875, y: 0.75 } },
];

const drawGuide = async (page, from, to) => {
  const overlay = await page.$('[data-testid="guided-upright-overlay"]');
  const box = await overlay.boundingBox();
  const point = (p) => ({ x: box.x + p.x * box.width, y: box.y + p.y * box.height });
  const start = point(from);
  const end = point(to);
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  for (let step = 1; step <= 12; step++) {
    const t = step / 12;
    await page.mouse.move(start.x + (end.x - start.x) * t, start.y + (end.y - start.y) * t);
    await page.waitForTimeout(16);
  }
  await page.mouse.up();
  await page.waitForTimeout(600);
};

const browser = await chromium.launch({
  executablePath: process.env.CHROME_PATH || undefined,
  args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu'],
});
const report = {};
try {
  const page = await browser.newPage({
    viewport: { width: 1440, height: 900 },
    userAgent:
      'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1',
  });
  const errors = [];
  page.on('pageerror', (error) => errors.push(String(error).slice(0, 200)));
  await page.goto(`${BASE}/`, { waitUntil: 'domcontentloaded' });
  await page.setInputFiles('[data-testid="home-file-input"]', PHOTO);
  await page.waitForSelector('[data-testid="image-workspace"]', { timeout: 60000 });
  await page.waitForTimeout(1800);

  const panel = page.locator('[data-testid="guided-upright-panel"]').first();
  await panel.scrollIntoViewIfNeeded();
  await page.locator('[data-testid="guided-upright-toggle"]').first().click();
  await page.waitForTimeout(400);
  await drawGuide(page, GUIDES[0].a, GUIDES[0].b);
  await drawGuide(page, GUIDES[1].a, GUIDES[1].b);
  await page.waitForTimeout(900);
  await panel.screenshot({ path: resolve(OUT, 'pc-panel-draft.png') });
  report.draftMetrics = await page.evaluate(() => {
    const el = document.querySelector('[data-testid="guided-upright-panel"] [data-testid="guided-upright-metrics"]');
    return el ? el.textContent?.replace(/\s+/g, ' ').trim() : null;
  });
  report.historyWhileDrafting = await page.evaluate(() => {
    const undo = document.querySelector('[data-testid="guided-upright-panel"] [data-testid="guided-upright-undo"]');
    return { undoDisabled: undo ? undo.hasAttribute('disabled') : null };
  });

  // Folding the numbers away must leave the actions in place.
  await page.locator('[data-testid="guided-upright-details-toggle"]').first().click();
  await page.waitForTimeout(300);
  await panel.screenshot({ path: resolve(OUT, 'pc-panel-collapsed.png') });
  report.collapsedKeepsActions = await page.evaluate(() => {
    const panel = document.querySelector('[data-testid="guided-upright-panel"]');
    const has = (id) => !!panel?.querySelector(`[data-testid="${id}"]`);
    return {
      metricsVisible: !!panel?.querySelector('[data-testid="guided-upright-metrics"]'),
      apply: has('guided-upright-apply'),
      cancel: has('guided-upright-cancel'),
      reset: has('guided-upright-reset'),
    };
  });

  await page.locator('[data-testid="guided-upright-apply"]').first().click();
  await page.waitForTimeout(1500);
  await panel.screenshot({ path: resolve(OUT, 'pc-panel-applied.png') });
  report.afterApply = await page.evaluate(() => ({
    active: document.querySelector('[data-testid="guided-upright-panel"] [data-testid="guided-upright-toggle"]')?.getAttribute('aria-pressed'),
    undoDisabled: document.querySelector('[data-testid="guided-upright-panel"] [data-testid="guided-upright-undo"]')?.hasAttribute('disabled'),
  }));
  report.errors = errors;
} finally {
  await browser.close();
}
console.log(JSON.stringify(report, null, 2));
