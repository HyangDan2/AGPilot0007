/**
 * WO-HF-03.1 — FIX-02 mobile editing-mode capture and measurements.
 *
 * The phone layout is checked on a 390×844 viewport with touch: the adjustment
 * sheet that used to sit over the photo must be gone while the tool is open, the
 * whole photo must be visible above the bar, the guide handles must be finger
 * sized, Apply / Cancel / Reset must be reachable without scrolling, and the
 * numbers must fold away.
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
const OUT = resolve(arg('out', 'docs/uat/hf-03/assets/uat-real/mobile'));
await mkdir(OUT, { recursive: true });

const GUIDES = [
  { a: { x: 0.118, y: 0.05 }, b: { x: 0.128, y: 0.8 } },
  { a: { x: 0.845, y: 0.22 }, b: { x: 0.875, y: 0.75 } },
];

const drawTouchGuide = async (page, from, to) => {
  const overlay = await page.$('[data-testid="guided-upright-overlay"]');
  if (!overlay) throw new Error('overlay is not mounted');
  const box = await overlay.boundingBox();
  const point = (p) => ({ x: box.x + p.x * box.width, y: box.y + p.y * box.height });
  const start = point(from);
  const end = point(to);
  // Touch-driven drag (CDP touch events through Playwright's touchscreen).
  await page.touchscreen.tap(start.x, start.y);
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  for (let step = 1; step <= 12; step++) {
    const t = step / 12;
    await page.mouse.move(start.x + (end.x - start.x) * t, start.y + (end.y - start.y) * t);
    await page.waitForTimeout(18);
  }
  await page.mouse.up();
  await page.waitForTimeout(700);
};

const browser = await chromium.launch({
  executablePath: process.env.CHROME_PATH || undefined,
  args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu'],
});

const report = {};
try {
  const page = await browser.newPage({
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: 2,
    isMobile: true,
    hasTouch: true,
    userAgent:
      'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1',
  });
  const errors = [];
  page.on('pageerror', (error) => errors.push(String(error).slice(0, 200)));

  await page.goto(`${BASE}/`, { waitUntil: 'domcontentloaded' });
  await page.setInputFiles('[data-testid="home-file-input"]', PHOTO);
  await page.waitForSelector('[data-testid="image-workspace"]', { timeout: 60000 });
  await page.waitForTimeout(1800);
  await page.screenshot({ path: resolve(OUT, 'mobile-01-editor.png') });

  await page.click('[data-testid="mobile-tools-open"]');
  await page.waitForTimeout(700);
  await page.screenshot({ path: resolve(OUT, 'mobile-02-adjustment-sheet.png') });
  report.beforeArm = await page.evaluate(() => {
    const sheet = document.querySelector('[data-testid="adjustment-sheet"]');
    const workspace = document.querySelector('[data-testid="image-workspace"]');
    const rect = (el) => (el ? el.getBoundingClientRect().toJSON() : null);
    const s = rect(sheet);
    const w = rect(workspace);
    return {
      sheetPresent: !!sheet,
      sheetTop: s ? Math.round(s.top) : null,
      workspaceBottom: w ? Math.round(w.bottom) : null,
      // How much of the photo the sheet covers, in viewport pixels.
      coversPhotoPx: s && w ? Math.max(0, Math.round(w.bottom - s.top)) : 0,
    };
  });

  const sheetScope = page.locator('[data-testid="mobile-tools-panel"]');
  const toggle = sheetScope.locator('[data-testid="guided-upright-toggle"]');
  await toggle.scrollIntoViewIfNeeded();
  await toggle.click();
  await page.waitForTimeout(900);
  await page.screenshot({ path: resolve(OUT, 'mobile-03-upright-mode.png') });

  const bar = page.locator('[data-testid="mobile-upright-editor"]');
  report.afterArm = await page.evaluate(() => {
    const bar = document.querySelector('[data-testid="mobile-upright-editor"]');
    const sheet = document.querySelector('[data-testid="adjustment-sheet"]');
    const workspace = document.querySelector('[data-testid="image-workspace"]');
    const overlay = document.querySelector('[data-testid="guided-upright-overlay"]');
    const rect = (el) => (el ? el.getBoundingClientRect().toJSON() : null);
    const barRect = rect(bar);
    const overlayRect = rect(overlay);
    const buttons = ['guided-upright-apply', 'guided-upright-cancel', 'guided-upright-reset'].map((id) => {
      const el = bar?.querySelector(`[data-testid="${id}"]`);
      if (!el) return { id, present: false };
      const r = el.getBoundingClientRect();
      return {
        id,
        present: true,
        width: Math.round(r.width),
        height: Math.round(r.height),
        insideViewport: r.top >= 0 && r.bottom <= window.innerHeight + 0.5,
      };
    });
    return {
      sheetPresent: !!sheet,
      barHeight: barRect ? Math.round(barRect.height) : null,
      barBottom: barRect ? Math.round(barRect.bottom) : null,
      viewportHeight: window.innerHeight,
      workspace: rect(workspace),
      overlay: overlayRect ? { top: Math.round(overlayRect.top), bottom: Math.round(overlayRect.bottom), height: Math.round(overlayRect.height) } : null,
      photoAboveBar: barRect && overlayRect ? overlayRect.bottom <= barRect.top + 1 : null,
      buttons,
    };
  });

  await drawTouchGuide(page, GUIDES[0].a, GUIDES[0].b);
  await drawTouchGuide(page, GUIDES[1].a, GUIDES[1].b);
  await page.waitForTimeout(900);
  await page.screenshot({ path: resolve(OUT, 'mobile-04-guides-touch.png') });
  report.afterDraw = await page.evaluate(() => {
    const bar = document.querySelector('[data-testid="mobile-upright-editor"]');
    const overlay = document.querySelector('[data-testid="guided-upright-overlay"]');
    const handles = [...(document.querySelectorAll('[data-testid^="guided-upright-handle-"]') ?? [])].map((el) => {
      const r = el.getBoundingClientRect();
      return { w: Math.round(r.width), h: Math.round(r.height), hitPx: el.getAttribute('data-touch-target-px') };
    });
    return {
      guides: overlay?.getAttribute('data-guides') ?? null,
      handles,
      metrics: bar?.querySelector('[data-testid="guided-upright-metrics"]')?.textContent?.replace(/\s+/g, ' ').trim() ?? null,
      detailsOpenByDefault: !!bar?.querySelector('[data-testid="guided-upright-details"]'),
    };
  });

  await bar.locator('[data-testid="guided-upright-details-toggle"]').click();
  await page.waitForTimeout(400);
  await page.screenshot({ path: resolve(OUT, 'mobile-05-details.png') });
  report.details = await page.evaluate(() => {
    const bar = document.querySelector('[data-testid="mobile-upright-editor"]');
    const details = bar?.querySelector('[data-testid="guided-upright-details"]');
    const overlay = document.querySelector('[data-testid="guided-upright-overlay"]');
    const rect = (el) => (el ? el.getBoundingClientRect().toJSON() : null);
    const d = rect(details);
    const o = rect(overlay);
    return {
      details: d ? { top: Math.round(d.top), bottom: Math.round(d.bottom), height: Math.round(d.height) } : null,
      overlay: o ? { top: Math.round(o.top), bottom: Math.round(o.bottom) } : null,
      // The details sheet is allowed to cover the lower photo only when the
      // user opens it; the guides stay above it.
      metrics: details?.querySelector('[data-testid="guided-upright-metrics"]')?.textContent?.replace(/\s+/g, ' ').trim() ?? null,
    };
  });
  await bar.locator('[data-testid="guided-upright-details-toggle"]').click();
  await page.waitForTimeout(300);

  // Apply leaves the tool and paints the corrected photo.
  await bar.locator('[data-testid="guided-upright-apply"]').click();
  await page.waitForTimeout(1800);
  await page.screenshot({ path: resolve(OUT, 'mobile-06-applied.png') });
  report.afterApply = await page.evaluate(() => ({
    editorBarPresent: !!document.querySelector('[data-testid="mobile-upright-editor"]'),
    sheetPresent: !!document.querySelector('[data-testid="adjustment-sheet"]'),
  }));

  // Re-enter, draw, then Cancel: the photo and the history must be back.
  await page.click('[data-testid="mobile-tools-open"]');
  await page.waitForTimeout(700);
  const again = page.locator('[data-testid="mobile-tools-panel"]');
  await again.locator('[data-testid="guided-upright-toggle"]').click();
  await page.waitForTimeout(800);
  await drawTouchGuide(page, { x: 0.3, y: 0.2 }, { x: 0.32, y: 0.7 });
  await page.locator('[data-testid="mobile-upright-editor"]').locator('[data-testid="guided-upright-cancel"]').click();
  await page.waitForTimeout(1200);
  await page.screenshot({ path: resolve(OUT, 'mobile-07-cancelled.png') });
  report.afterCancel = await page.evaluate(() => ({
    editorBarPresent: !!document.querySelector('[data-testid="mobile-upright-editor"]'),
    overlayPresent: !!document.querySelector('[data-testid="guided-upright-overlay"]'),
  }));

  report.errors = errors;
} finally {
  await browser.close();
}

console.log(JSON.stringify(report, null, 2));
