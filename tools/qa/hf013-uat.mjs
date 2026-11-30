#!/usr/bin/env node
/**
 * WO-HF-01.3 UAT harness (Q02-owned).
 *
 * Drives the real app in Chromium with WebGPU enabled, runs Auto Subject on a
 * real photo (no mock alpha), enables lens blur, captures the UI + canvas and
 * downloads the full-resolution export. Evidence lands in --out; the gallery
 * generator (tools/qa/hf013-gallery.mjs) turns it into docs/qa/hf01_3/.
 *
 * The sandbox host caps user processes/threads at 256 and its software GPU can
 * drop the WebGL context under the model's memory pressure, so the run is split
 * into phases that each fit one shell call:
 *
 *   --phase inspect  load photo, open the panel, run Auto Subject, capture alpha views + UI
 *   --phase blur     load photo, open the panel, run Auto Subject, enable blur, capture + export
 *   --phase mobile   same as inspect but in the mobile layout (tools sheet)
 *   --phase ui       panel/UI contract only (no inference)
 *
 * Example:
 *   node tools/qa/hf013-uat.mjs --phase blur --case portrait \
 *        --photo public/samples/film_test_portrait.jpg \
 *        --url http://127.0.0.1:4173/ --out /workspace/downloads/hf01-3-qa/raw/portrait
 */
import { chromium } from 'playwright';
import fs from 'node:fs/promises';
import path from 'node:path';

const argv = process.argv.slice(2);
const flag = (name, fallback = null) => {
  const index = argv.indexOf(`--${name}`);
  return index >= 0 ? argv[index + 1] : fallback;
};
const has = (name) => argv.includes(`--${name}`);

const url = flag('url', 'http://127.0.0.1:4173/');
const outDir = flag('out', '/workspace/downloads/hf01-3-qa/raw/case');
const photo = flag('photo', 'public/samples/film_test_portrait.jpg');
const caseName = flag('case', 'portrait');
const phase = flag('phase', 'inspect');
const mobile = has('mobile') || phase === 'mobile';
const aperture = Number(flag('aperture', '1.8'));
const blurAmount = Number(flag('blur', '1'));
const timeoutInfer = Number(flag('infer-timeout', '180000'));

const reportFile = path.join(outDir, `report-${phase}.json`);
const report = { case: caseName, phase, url, photo, mobile, startedAt: new Date().toISOString(), steps: [] };
const step = (name, data = {}) => {
  report.steps.push({ name, at: new Date().toISOString(), ...data });
  console.log(`[uat:${phase}] ${name}`, JSON.stringify(data));
};

async function shoot(page, target, file) {
  const full = path.join(outDir, file);
  if (target) await target.screenshot({ path: full });
  else await page.screenshot({ path: full });
  return full;
}

/** A blank WebGL canvas compresses to a few KB; real photo content does not. */
async function waitForCanvasContent(page, canvas, label, budgetMs = 20000) {
  const deadline = Date.now() + budgetMs;
  let lastSize = 0;
  while (Date.now() < deadline) {
    const buffer = await canvas.screenshot();
    lastSize = buffer.length;
    if (lastSize > 40000) return { ok: true, bytes: lastSize };
    await page.waitForTimeout(800);
  }
  await shoot(page, null, `99-blank-${label}.png`);
  return { ok: false, bytes: lastSize };
}

async function openEditor(page) {
  await page.goto(url, { waitUntil: 'domcontentloaded' });
  step('navigated');
  await page.locator('[data-testid="home-file-input"]').setInputFiles(photo);
  await page.waitForSelector('[data-testid="image-workspace"] canvas', { timeout: 60000 });
  await page.waitForTimeout(2500);
  step('photo-loaded');
  if (mobile) {
    await page.locator('[data-testid="mobile-tools-open"]').click({ timeout: 15000 });
    await page.locator('[data-testid="mobile-tab-tools"]').click({ timeout: 15000 });
  }
  // Both layouts mount a panel; only one is visible at a time.
  const panel = page.locator('[data-testid="lens-blur-panel"]:visible').first();
  await panel.waitFor({ state: 'visible', timeout: 30000 });
  step('lens-panel-open');
  return panel;
}

async function runAutoSubject(page, panel) {
  const auto = panel.locator('[data-testid="matte-auto"]');
  await auto.scrollIntoViewIfNeeded();
  const startedAt = Date.now();
  await auto.click({ timeout: 20000 });
  await page.waitForFunction(
    () => {
      const nodes = [...document.querySelectorAll('[data-testid="matte-status"]')];
      return nodes.some((node) => /Ready|Failed|unavailable/.test(node.textContent || ''));
    },
    { timeout: timeoutInfer },
  );
  const statusText = ((await panel.locator('[data-testid="matte-status"]').first().textContent()) ?? '').trim();
  const timing = ((await panel.locator('[data-testid="matte-timing"]').textContent().catch(() => '')) ?? '').trim();
  step('auto-subject', { statusText, inferMs: Date.now() - startedAt, timing });
  if (!/Ready/.test(statusText)) throw new Error(`Auto subject did not become ready: ${statusText}`);
  return { statusText, timing };
}

async function captureAlpha(page, panel, prefix) {
  const inspector = panel.locator('[data-testid="matte-inspector-canvas"]').first();
  for (const view of ['cutout', 'alpha', 'edges']) {
    await panel.locator(`[data-testid="matte-view-${view}"]`).first().click();
    await page.waitForTimeout(350);
    await shoot(page, inspector, `${prefix}-${view}.png`);
  }
  await panel.locator('[data-testid="matte-view-alpha"]').first().click();
  await page.waitForTimeout(250);
  await shoot(page, null, `${prefix}-ui.png`);
  // The inspector canvas is displayed downscaled; grab its backing store so the
  // gallery shows the matte at its real resolution.
  const nativeAlpha = await page.evaluate(() => {
    const canvases = [...document.querySelectorAll('[data-testid="matte-inspector-canvas"]')];
    const visible = canvases.find((node) => node.getClientRects().length > 0) ?? canvases[0];
    return visible ? visible.toDataURL('image/png') : null;
  });
  if (nativeAlpha) {
    await fs.writeFile(path.join(outDir, `${prefix}-native.png`), Buffer.from(nativeAlpha.split(',')[1], 'base64'));
  }
}

async function readUiContract(page) {
  return page.evaluate(() => {
    const panels = [...document.querySelectorAll('[data-testid="lens-blur-panel"]')];
    const visible = panels.find((node) => node.getClientRects().length > 0) ?? panels[0];
    const text = visible?.textContent ?? '';
    return {
      hasGeometryPanel: !!document.querySelector('[data-testid="geometry-crop-toggle"]'),
      hasLegacyMasks: text.includes('Local mask') || text.includes('Luminance') || text.includes('Radial'),
      hasPaintSubject: text.includes('Paint subject'),
      hasAdvanced: !!document.querySelector('[data-testid="lens-advanced"]'),
      hasEdgeFeather: !!document.querySelector('[data-testid="lens-edge-feather"]'),
      hasHaloSuppression: !!document.querySelector('[data-testid="lens-halo-suppression"]'),
      hasDepthControls: !!(document.querySelector('[data-testid="lens-focus-plane"]') || document.querySelector('[data-testid="lens-depth-clear"]')),
      exposedControls: [
        'lens-blur-enabled',
        'matte-auto',
        'matte-clear',
        'lens-paint-mode-subject',
        'lens-paint-mode-erase',
        'lens-brush-size',
        'matte-undo',
        'matte-redo',
        'lens-blur-amount',
        'lens-aperture',
        'lens-bokeh-shape',
        'matte-inspector',
      ].filter((id) => [...document.querySelectorAll(`[data-testid="${id}"]`)].some((node) => node.getClientRects().length > 0)),
    };
  });
}

async function main() {
  await fs.mkdir(outDir, { recursive: true });
  const browser = await chromium.launch({
    channel: 'chromium',
    args: [
      '--enable-unsafe-webgpu',
      '--enable-unsafe-swiftshader',
      '--enable-features=Vulkan',
      '--renderer-process-limit=1',
      '--disable-gpu-sandbox',
      '--disable-dev-shm-usage',
    ],
  });
  const context = await browser.newContext(
    mobile
      ? { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true }
      : { viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 },
  );
  const page = await context.newPage();
  // Host constraint (documented in docs/qa/hf01_3): this sandbox's software
  // WebGPU cannot run the 192 MB BiRefNet 512 FP32 graph and dies mid-session,
  // taking the WebGL preview context with it. Blocking that weight lets the app
  // take its own documented WASM fallback (U2-Netp 320) so preview/export can
  // be exercised with real inference. Set HF013_ALLOW_WEBGPU_MODEL=1 to keep it.
  if (!process.env.HF013_ALLOW_WEBGPU_MODEL) {
    await page.route('**/models/birefnet-lite-512-fp32.onnx', (route) => route.abort());
    await page.route('**/models/birefnet-lite-1024-fp16.onnx', (route) => route.abort());
    // The worker retries the pinned upstream export when the local copy fails.
    await page.route('**/huggingface.co/**', (route) => route.abort());
    await page.route('**/studioludens/**', (route) => route.abort());
  }
  const logs = [];
  page.on('console', (message) => {
    const text = `[${message.type()}] ${message.text()}`;
    logs.push(text);
    if (/subject matte|error|context lost/i.test(text)) console.log(`[page] ${text.slice(0, 240)}`);
  });
  page.on('pageerror', (error) => logs.push(`[pageerror] ${error.message}`));

  try {
    const panel = await openEditor(page);
    const canvas = page.locator('[data-testid="image-workspace"] canvas').first();
    await canvas.waitFor({ state: 'visible', timeout: 30000 });
    const before = await waitForCanvasContent(page, canvas, 'before');
    step('canvas-before', before);
    await shoot(page, null, '01-ui-original.png');
    await shoot(page, canvas, '01-original.png');
    await shoot(page, null, '02-ui-panel-clean.png');
    report.ui = await readUiContract(page);
    step('ui-contract', report.ui);

    if (phase === 'ui') {
      // Legacy entry points must be gone from both layouts.
      const legacy = await page.evaluate(() => ({
        geometry: !!document.querySelector('[data-testid="geometry-crop-toggle"]'),
        masks: !!document.querySelector('[data-testid="mask-list"]'),
      }));
      step('legacy-hidden', legacy);
    }

    if (phase === 'inspect' || phase === 'mobile' || phase === 'blur') {
      await runAutoSubject(page, panel);
      await captureAlpha(page, panel, '03-alpha');
      const afterMatte = await waitForCanvasContent(page, canvas, 'after-matte', 30000);
      step('canvas-after-matte', afterMatte);
    }

    if (phase === 'inspect' || phase === 'mobile' || phase === 'blur') {
      report.uiAfterMatte = await readUiContract(page);
      step('ui-contract-after-matte', report.uiAfterMatte);
    }

    if (phase === 'blur' || phase === 'mobile') {
      await panel.locator('[data-testid="lens-blur-enabled"]').first().check();
      await panel.locator('[data-testid="lens-blur-amount"]').first().fill(String(blurAmount));
      await panel.locator('[data-testid="lens-aperture"]').first().fill(String(aperture));
      await page.waitForTimeout(1500);
      const afterBlur = await waitForCanvasContent(page, canvas, 'after-blur', 30000);
      step('canvas-after-blur', afterBlur);
      if (!afterBlur.ok) throw new Error('Preview canvas is blank after enabling lens blur');
      await shoot(page, null, '04-ui-blur.png');
      await shoot(page, canvas, '04-blur.png');

      // WO-02: a manual matte stroke must reach the preview.
      try {
        await shoot(page, canvas, '06-brush-before.png');
        await panel.locator('[data-testid="lens-paint-mode-subject"]').first().click({ timeout: 8000 });
        const box = await canvas.boundingBox();
        if (!box) throw new Error('canvas box unavailable');
        const startX = box.x + box.width * 0.06;
        const startY = box.y + box.height * 0.12;
        await page.mouse.move(startX, startY);
        await page.mouse.down();
        for (let step = 1; step <= 8; step++) {
          await page.mouse.move(startX + (box.width * 0.12 * step) / 8, startY + (box.height * 0.1 * step) / 8, { steps: 3 });
        }
        await page.mouse.up();
        await page.waitForTimeout(2000);
        await shoot(page, null, '06-ui-brush.png');
        await shoot(page, canvas, '06-brush-after.png');
        const undoEnabled = await panel.locator('[data-testid="matte-undo"]').first().isEnabled().catch(() => false);
        step('brush-stroke', { undoEnabled });
        await panel.locator('[data-testid="matte-undo"]').first().click({ timeout: 8000 }).catch(() => undefined);
        await panel.locator('[data-testid="lens-paint-mode-subject"]').first().click({ timeout: 8000 }).catch(() => undefined);
        await page.waitForTimeout(800);
      } catch (error) {
        step('brush-stroke', { error: String(error).split('\n')[0] });
      }
    }

    if (phase === 'blur') {
      const exportStart = Date.now();
      await page.locator('button[aria-label="Export photo"]').click({ timeout: 15000 });
      await page.getByRole('button', { name: /PNG \(Lossless\)/ }).click();
      await page.getByRole('button', { name: /Prepare Photo/ }).click();
      await page.getByText('Photo Prepared in Memory').waitFor({ timeout: 240000 });
      const preparedMeta = ((await page.locator('text=/\\d+ × \\d+ px/').first().textContent().catch(() => '')) ?? '').trim();
      await shoot(page, null, '05-ui-export-ready.png');
      // The prepared file is the exact blob the download button writes; reading
      // it from the page avoids headless download events and proves the bytes.
      const prepared = await page.evaluate(async () => {
        const image = [...document.querySelectorAll('img')].find((node) => node.src.startsWith('blob:'));
        if (!image) return null;
        const response = await fetch(image.src);
        const buffer = await response.arrayBuffer();
        const bytes = new Uint8Array(buffer);
        let binary = '';
        for (let index = 0; index < bytes.length; index += 0x8000) {
          binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
        }
        return { base64: btoa(binary), byteLength: bytes.length };
      });
      if (!prepared) throw new Error('Prepared export image was not found in the dialog');
      const exportPath = path.join(outDir, '05-export.png');
      await fs.writeFile(exportPath, Buffer.from(prepared.base64, 'base64'));
      step('export', { preparedMeta, exportPath, bytes: prepared.byteLength, ms: Date.now() - exportStart });
    }
  } catch (error) {
    report.error = String(error && error.message ? error.message : error);
    console.error(`[uat:${phase}] FAILED`, report.error);
    await shoot(page, null, `99-failure-${phase}.png`).catch(() => undefined);
  } finally {
    report.logs = logs.filter((line) => /subject matte|error|context lost|webgpu/i.test(line)).slice(-80);
    report.finishedAt = new Date().toISOString();
    await fs.writeFile(reportFile, JSON.stringify(report, null, 2));
    await browser.close();
  }
  if (report.error) process.exitCode = 1;
}

main();
