/**
 * WO-HF-04 — UI smoke run against the dev server.
 *
 * Real photo, real pointer input: creates a Color Range mask from the sand,
 * arms the eyedropper, samples the photo, sets Temperature/Contrast, and reads
 * the editor store back to prove the product path (not a mock) produced the
 * state. Prints a JSON summary and writes screenshots.
 *
 *   node tools/qa/hf04-smoke.mjs --base http://127.0.0.1:5188 --out .tmp/hf04-smoke
 */
import { chromium } from 'playwright';
import { mkdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';

const arg = (name, fallback) => {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 ? process.argv[index + 1] : fallback;
};

const BASE = arg('base', 'http://127.0.0.1:5188');
const OUT = resolve(arg('out', '.tmp/hf04-smoke'));
const PHOTO = resolve(arg('photo', '/workspace/hf04-photos/desert.jpg'));

await mkdir(OUT, { recursive: true });

// The dev server is spawned here: a background process from a previous shell
// call does not survive, and a dead server looks like an app failure.
const PORT = Number(new URL(BASE).port || 5188);
const server = spawn('node_modules/.bin/vite', ['--port', String(PORT), '--strictPort', '--host', '127.0.0.1'], {
  cwd: resolve('.'),
  stdio: 'ignore',
});
const waitForServer = async () => {
  for (let attempt = 0; attempt < 60; attempt++) {
    try {
      const response = await fetch(`${BASE}/`);
      if (response.ok) return;
    } catch {
      // not up yet
    }
    await delay(500);
  }
  throw new Error(`dev server did not start on ${BASE}`);
};
await waitForServer();

const browser = await chromium.launch({ args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu'] });
const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 });
const errors = [];
page.on('pageerror', (error) => errors.push(String(error).slice(0, 300)));
page.on('console', (message) => {
  if (message.type() === 'error') errors.push(message.text().slice(0, 300));
});

const report = { steps: [] };
try {
  await page.goto(`${BASE}/`, { waitUntil: 'domcontentloaded' });
  await page.setInputFiles('[data-testid="home-file-input"]', PHOTO);
  await page.waitForSelector('[data-testid="image-workspace"]', { timeout: 60000 });
  await page.waitForTimeout(2000);
  await page.screenshot({ path: join(OUT, '01-editor.png') });

  const panel = page.locator('[data-testid="mask-layer-panel"]');
  await panel.scrollIntoViewIfNeeded();
  await page.click('[data-testid="mask-layers-edit"]');
  await page.waitForTimeout(300);
  report.steps.push('opened mask session');

  await page.click('[data-testid="mask-create-color"]');
  await page.waitForTimeout(500);
  await page.screenshot({ path: join(OUT, '02-color-mask.png') });

  await page.click('[data-testid="mask-color-add-sample"]');
  const photo = await page.$('[data-testid="image-workspace"] canvas');
  const box = await photo.boundingBox();
  // Sand foreground, bottom-left of the frame.
  await page.mouse.click(box.x + box.width * 0.28, box.y + box.height * 0.86);
  await page.waitForTimeout(600);
  await page.screenshot({ path: join(OUT, '03-sampled.png') });

  const stateAfterSample = await page.evaluate(async () => {
    const store = await import('/src/stores/editorStore.ts');
    const layers = store.useEditorStore.getState().maskLayers;
    return layers.layers.map((layer) => ({
      name: layer.name,
      sources: layer.sources.map((source) => ({
        type: source.type,
        samples: source.type === 'color' ? source.samples.length : undefined,
      })),
      revision: layer.revision,
    }));
  });
  report.stateAfterSample = stateAfterSample;

  await page.fill('[data-testid="mask-color-tolerance"]', '0.35');
  await page.fill('[data-testid="mask-adjust-temperature"]', '22');
  await page.fill('[data-testid="mask-adjust-contrast"]', '25');
  await page.waitForTimeout(900);
  await page.screenshot({ path: join(OUT, '04-adjusted.png') });

  await page.click('[data-testid="mask-preview-alpha"]');
  await page.waitForTimeout(400);
  await page.screenshot({ path: join(OUT, '05-alpha.png') });
  await page.click('[data-testid="mask-preview-overlay"]');
  await page.waitForTimeout(200);

  const finalState = await page.evaluate(async () => {
    const store = await import('/src/stores/editorStore.ts');
    const state = store.useEditorStore.getState();
    const layer = state.maskLayers.layers[0];
    return {
      layerCount: state.maskLayers.layers.length,
      adjustment: layer?.adjustment ?? null,
      sessionOpen: state.maskLayerSession !== null,
      editingHistoryGrowth: state.history.length - 1,
    };
  });
  report.finalState = finalState;

  await page.click('[data-testid="mask-layer-apply"]');
  await page.waitForTimeout(400);
  const applied = await page.evaluate(async () => {
    const store = await import('/src/stores/editorStore.ts');
    const state = store.useEditorStore.getState();
    return {
      session: state.maskLayerSession,
      historyIndex: state.historyIndex,
      historyLength: state.history.length,
      lastSnapshotLayers: state.history[state.historyIndex].maskLayers?.layers.length ?? 0,
    };
  });
  report.applied = applied;
  await page.screenshot({ path: join(OUT, '06-applied.png') });
  report.errors = errors;
} catch (error) {
  report.error = String(error);
  report.errors = errors;
  await page.screenshot({ path: join(OUT, 'error.png') }).catch(() => {});
} finally {
  await browser.close();
  server.kill('SIGTERM');
  console.log(JSON.stringify(report, null, 2));
}
