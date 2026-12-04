/**
 * WO-HF-03.1 — FIX-02 zoom-reset check: a zoomed photo must be refitted when the
 * upright editor opens, otherwise the user cannot see the edge they must draw on.
 */
import { chromium } from 'playwright';

const BASE = process.argv.includes('--base') ? process.argv[process.argv.indexOf('--base') + 1] : 'http://localhost:5199';
const PHOTO = process.argv[process.argv.indexOf('--photo') + 1];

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
  await page.goto(`${BASE}/`, { waitUntil: 'domcontentloaded' });
  await page.setInputFiles('[data-testid="home-file-input"]', PHOTO);
  await page.waitForSelector('[data-testid="image-workspace"]', { timeout: 60000 });
  await page.waitForTimeout(1800);

  // The photo's own transform is the zoom in force (the "100%" chips in the UI
  // also include film strength, so read the canvas container instead).
  const zoomLabel = () => page.evaluate(() => {
    const workspace = document.querySelector('[data-testid="image-workspace"]');
    const scaled = workspace ? [...workspace.querySelectorAll('div')].find((el) => /scale\(/.test(el.getAttribute('style') ?? '')) : null;
    const match = scaled?.getAttribute('style')?.match(/scale\(([\d.]+)\)/);
    return match ? `${Math.round(Number(match[1]) * 100)}%` : null;
  });
  report.zoomBefore = await zoomLabel();

  // Pinch — the touch gesture the viewport actually listens to.
  const box = await page.locator('[data-testid="image-workspace"]').boundingBox();
  const client = await page.context().newCDPSession(page);
  await client.send('Input.synthesizePinchGesture', {
    x: Math.round(box.x + box.width / 2),
    y: Math.round(box.y + box.height / 2),
    scaleFactor: 2.5,
    relativeSpeed: 800,
    gestureSourceType: 'touch',
  }).catch((error) => { report.pinchError = String(error).slice(0, 160); });
  await page.waitForTimeout(900);
  report.zoomZoomed = await zoomLabel();

  await page.click('[data-testid="mobile-tools-open"]');
  await page.waitForTimeout(600);
  const panel = page.locator('[data-testid="mobile-tools-panel"]');
  const toggle = panel.locator('[data-testid="guided-upright-toggle"]');
  await toggle.scrollIntoViewIfNeeded();
  await toggle.click();
  await page.waitForTimeout(1200);
  report.zoomAfterEnteringUpright = await zoomLabel();
  report.overlay = await page.evaluate(() => {
    const overlay = document.querySelector('[data-testid="guided-upright-overlay"]');
    const workspace = document.querySelector('[data-testid="image-workspace"]');
    const rect = (el) => (el ? el.getBoundingClientRect().toJSON() : null);
    const o = rect(overlay);
    const w = rect(workspace);
    return {
      overlay: o ? { top: Math.round(o.top), bottom: Math.round(o.bottom), height: Math.round(o.height) } : null,
      workspace: w ? { top: Math.round(w.top), bottom: Math.round(w.bottom), height: Math.round(w.height) } : null,
      photoFitsWorkspace: o && w ? o.top >= w.top - 1 && o.bottom <= w.bottom + 1 : null,
    };
  });
  await page.screenshot({ path: '/workspace/.tmp/uat-real/mobile/mobile-08-zoom-reset.png' });
} finally {
  await browser.close();
}
console.log(JSON.stringify(report, null, 2));
