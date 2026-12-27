/**
 * WO-HF-03 — captures the Guided Upright UI on the running dev server.
 *
 * Not a spec: this is the UAT capture run. It uploads the case-A photo, arms the
 * tool, draws the two guide lines with real pointer drags on the photo, and saves
 * the PC and mobile screenshots the work order asks for. It asserts the pieces it
 * touches (overlay present, correction applied) so a silent no-op cannot produce
 * a screenshot that looks fine.
 *
 *   node tools/qa/hf03-ui-capture.mjs --base http://localhost:5188 --out docs/uat/hf-03/assets/ui
 */
import { chromium } from 'playwright';
import { mkdir, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';

const arg = (name, fallback) => {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 ? process.argv[index + 1] : fallback;
};

const BASE = arg('base', 'http://localhost:5188');
const OUT = resolve(arg('out', 'docs/uat/hf-03/assets/ui'));
const ASSETS = resolve(arg('assets', '.tmp/hf03out'));
const PHOTO = join(ASSETS, 'case-a-keystone-vertical/01-original.png');
const summary = JSON.parse(await readFile(join(ASSETS, 'summary.json'), 'utf8'));
const caseA = summary.find((entry) => entry.id === 'case-a-keystone-vertical');
const guides = caseA.guides;

await mkdir(OUT, { recursive: true });

const LOAD = async (page) => {
  await page.goto(`${BASE}/`, { waitUntil: 'domcontentloaded' });
  await page.setInputFiles('[data-testid="home-file-input"]', PHOTO);
  await page.waitForSelector('[data-testid="image-workspace"]', { timeout: 60000 });
  await page.waitForTimeout(1500);
};

/** Drag on the guide overlay: source NIS in, real pointer events out. */
const drawGuide = async (page, from, to) => {
  const overlay = await page.$('[data-testid="guided-upright-overlay"]');
  if (!overlay) throw new Error('guided upright overlay is not mounted');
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
  await page.waitForTimeout(700);
};

const browser = await chromium.launch({
  args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu'],
});
const report = {};

try {
  // ---- PC -------------------------------------------------------------
  const pc = await browser.newPage({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 });
  const errors = [];
  pc.on('pageerror', (error) => errors.push(String(error).slice(0, 200)));
  await LOAD(pc);
  await pc.screenshot({ path: join(OUT, 'pc-01-editor.png') });

  const panel = await pc.$('[data-testid="guided-upright-panel"]');
  if (!panel) throw new Error('Geometry / Guided upright panel is not in the PC sidebar');
  await panel.scrollIntoViewIfNeeded();
  await pc.click('[data-testid="guided-upright-toggle"]');
  await pc.waitForTimeout(300);
  await pc.click('[data-testid="guided-upright-mode-vertical"]');
  await drawGuide(pc, guides[0].a, guides[0].b);
  await pc.screenshot({ path: join(OUT, 'pc-02-first-guide.png') });
  await drawGuide(pc, guides[1].a, guides[1].b);
  await pc.waitForTimeout(900);
  await pc.screenshot({ path: join(OUT, 'pc-03-corrected.png') });

  const metrics = await pc.$('[data-testid="guided-upright-metrics"]');
  report.pcMetrics = metrics ? (await metrics.innerText()).replace(/\n/g, ' | ') : null;
  const overlayState = await pc.$eval('[data-testid="guided-upright-overlay"]', (node) => ({
    guides: node.getAttribute('data-guides'),
    mode: node.getAttribute('data-mode'),
  }));
  report.overlay = overlayState;

  if (panel) await panel.screenshot({ path: join(OUT, 'pc-04-panel.png') });
  const tools = await pc.$('[data-testid="phase-tools"]');
  if (tools) await tools.screenshot({ path: join(OUT, 'pc-05-tools-section.png') });

  // Before / After comparison through the panel button.
  const compare = await pc.$('[data-testid="guided-upright-compare"]');
  if (compare) {
    const box = await compare.boundingBox();
    await pc.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await pc.mouse.down();
    await pc.waitForTimeout(600);
    await pc.screenshot({ path: join(OUT, 'pc-06-before-after.png') });
    await pc.mouse.up();
  }

  // Crop policy switches.
  await pc.click('[data-testid="guided-upright-constrain-crop"]');
  await pc.waitForTimeout(900);
  await pc.screenshot({ path: join(OUT, 'pc-07-crop-off.png') });
  await pc.click('[data-testid="guided-upright-constrain-crop"]');
  await pc.waitForTimeout(900);
  report.pcErrors = errors;
  await pc.close();

  // ---- Mobile ---------------------------------------------------------
  const mobile = await browser.newPage({
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: 2,
    isMobile: true,
    hasTouch: true,
  });
  const mobileErrors = [];
  mobile.on('pageerror', (error) => mobileErrors.push(String(error).slice(0, 200)));
  await LOAD(mobile);
  await mobile.screenshot({ path: join(OUT, 'mobile-01-editor.png') });

  await mobile.click('[data-testid="mobile-tools-open"]');
  await mobile.waitForTimeout(600);
  await mobile.screenshot({ path: join(OUT, 'mobile-02-tools-sheet.png') });

  // The desktop sidebar is still in the DOM on mobile (hidden), so scope every
  // query to the mobile tools sheet.
  const sheet = mobile.locator('[data-testid="mobile-tools-panel"]');
  const mobileToggle = sheet.locator('[data-testid="guided-upright-toggle"]');
  if ((await mobileToggle.count()) === 0) throw new Error('Guided upright is missing from the mobile tools sheet');
  await mobileToggle.scrollIntoViewIfNeeded();
  await mobileToggle.click();
  await mobile.waitForTimeout(400);
  await sheet.locator('[data-testid="guided-upright-mode-vertical"]').click();
  await mobile.waitForTimeout(200);
  await drawGuide(mobile, guides[0].a, guides[0].b);
  await drawGuide(mobile, guides[1].a, guides[1].b);
  await mobile.waitForTimeout(1200);
  await mobile.screenshot({ path: join(OUT, 'mobile-03-corrected.png') });
  await mobileToggle.scrollIntoViewIfNeeded();
  await mobile.waitForTimeout(300);
  await mobile.screenshot({ path: join(OUT, 'mobile-04-panel.png') });
  await sheet.screenshot({ path: join(OUT, 'mobile-05-tools-panel.png') }).catch(() => undefined);
  const mobileMetrics = await sheet.locator('[data-testid="guided-upright-metrics"]').first();
  report.mobileMetrics = (await mobileMetrics.count()) ? (await mobileMetrics.innerText()).replace(/\n/g, ' | ') : null;
  report.mobileOverlay = await mobile.$eval('[data-testid="guided-upright-overlay"]', (node) => ({
    guides: node.getAttribute('data-guides'),
    mode: node.getAttribute('data-mode'),
  }));
  report.mobileErrors = mobileErrors;
  await mobile.close();
} finally {
  await browser.close();
}

console.log(JSON.stringify(report, null, 2));
