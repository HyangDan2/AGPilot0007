/**
 * WO-HF-04 — UAT capture + measurement run against the real app.
 *
 * Everything here goes through the product code: real photos are uploaded into
 * the editor, masks are created with real pointer input (eyedropper clicks,
 * brush drags, panel sliders), the subject matte is the model's own output, and
 * the "actual export" column is produced by the same `prepareExportImage` the
 * Export dialog calls.
 *
 *   node tools/qa/hf04-uat.mjs --out docs/uat/hf-04/assets
 *
 * Prints a JSON measurement report. Screenshots/PNGs land in --out.
 */
import { chromium, devices } from 'playwright';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { join, resolve } from 'node:path';

const arg = (name, fallback) => {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 ? process.argv[index + 1] : fallback;
};

const BASE = arg('base', 'http://127.0.0.1:5193');
const OUT = resolve(arg('out', 'docs/uat/hf-04/assets'));
const PHOTOS = resolve(arg('photos', '/workspace/hf04-photos'));
const PORT = Number(new URL(BASE).port);

await mkdir(OUT, { recursive: true });

const server = spawn('node_modules/.bin/vite', ['--port', String(PORT), '--strictPort', '--host', '127.0.0.1'], {
  cwd: resolve('.'),
  stdio: 'ignore',
});
for (let attempt = 0; attempt < 60; attempt++) {
  try {
    if ((await fetch(`${BASE}/`)).ok) break;
  } catch {
    /* not up yet */
  }
  await delay(500);
}

const browser = await chromium.launch({ args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu'] });

const ONLY = (arg('only', '') || '').toLowerCase();
const wants = (letter) => !ONLY || ONLY.split(',').includes(letter);
const report = { cases: {}, errors: [] };

const newPage = async (kind) => {
  const context =
    kind === 'mobile'
      ? await browser.newContext({ ...devices['Pixel 7'], viewport: { width: 390, height: 844 } })
      : await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 });
  const page = await context.newPage();
  page.on('pageerror', (error) => report.errors.push(String(error).slice(0, 240)));
  page.on('console', (message) => {
    if (message.type() === 'error') report.errors.push(message.text().slice(0, 240));
  });
  await page.goto(`${BASE}/`, { waitUntil: 'domcontentloaded' });
  return page;
};

const upload = async (page, file) => {
  await page.setInputFiles('[data-testid="home-file-input"]', file);
  await page.waitForSelector('[data-testid="image-workspace"]', { timeout: 60000 });
  await page.waitForTimeout(1800);
};

const visible = (page, testId) => page.locator(`[data-testid="${testId}"]:visible`).first();

const openMaskSession = async (page, kind) => {
  if (kind === 'mobile') {
    await page.click('[data-testid="mobile-tools-open"]');
    await page.waitForTimeout(300);
    await visible(page, 'mask-layers-edit').click();
    await page.waitForTimeout(300);
    // The compact bar replaces the sheet; details keep the controls reachable.
    const details = visible(page, 'mask-layer-details-toggle');
    if (await details.count()) {
      const expanded = await details.getAttribute('aria-expanded');
      if (expanded !== 'true') await details.click();
      await page.waitForTimeout(250);
    }
    return;
  }
  await visible(page, 'mask-layer-panel').scrollIntoViewIfNeeded();
  await visible(page, 'mask-layers-edit').click();
  await page.waitForTimeout(300);
};

const photoBox = async (page) => {
  const canvas = await page.$('[data-testid="image-workspace"] canvas');
  return canvas.boundingBox();
};

/** Mobile: the details sheet covers the lower photo, so it folds while tapping. */
const toggleDetails = async (page, open) => {
  const toggle = page.locator('[data-testid="mask-layer-details-toggle"]:visible').first();
  if (!(await toggle.count())) return;
  const expanded = (await toggle.getAttribute('aria-expanded')) === 'true';
  if (expanded !== open) {
    await toggle.click();
    await page.waitForTimeout(300);
  }
};

/** Arms the eyedropper and proves the overlay switched before a photo tap. */
const armEyedropper = async (page) => {
  for (let attempt = 0; attempt < 3; attempt++) {
    await visible(page, 'mask-color-add-sample').click();
    await page.waitForTimeout(250);
    const tool = await page
      .locator('[data-testid="mask-layer-overlay"]')
      .first()
      .getAttribute('data-tool')
      .catch(() => null);
    if (tool === 'eyedropper') return true;
  }
  throw new Error('eyedropper did not arm');
};

const sampleAt = async (page, u, v) => {
  const box = await photoBox(page);
  await page.mouse.click(box.x + box.width * u, box.y + box.height * v);
  await page.waitForTimeout(700);
};

const brushStroke = async (page, points) => {
  const box = await photoBox(page);
  const at = (point) => ({ x: box.x + box.width * point[0], y: box.y + box.height * point[1] });
  const start = at(points[0]);
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  for (let index = 1; index < points.length; index++) {
    const target = at(points[index]);
    await page.mouse.move(target.x, target.y, { steps: 8 });
    await page.waitForTimeout(30);
  }
  await page.mouse.up();
  await page.waitForTimeout(500);
};

const setRange = async (page, testId, value) => {
  const input = visible(page, testId);
  await input.evaluate((element, next) => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
    setter.call(element, String(next));
    element.dispatchEvent(new Event('input', { bubbles: true }));
    element.dispatchEvent(new Event('change', { bubbles: true }));
  }, value);
  await page.waitForTimeout(350);
};

const applyMasks = async (page) => {
  await visible(page, 'mask-layer-apply').click();
  await page.waitForTimeout(500);
};

/**
 * The "actual export": the same call ExportModal makes, in-page, twice — once
 * with the local layers active and once with them disabled — plus the mask
 * coverage so the measurement knows which pixels were supposed to change.
 */
const runExport = async (page, { active, targetWidth, only } = { active: true, targetWidth: 0 }) =>
  page.evaluate(
    async ({ active, targetWidth, only }) => {
      const editor = await import('/src/stores/editorStore.ts');
      const maskStore = await import('/src/stores/maskUiStore.ts');
      const depthStore = await import('/src/stores/depthUiStore.ts');
      const runtime = await import('/src/engine/local/maskLayerRuntime.ts');
      const projectionModule = await import('/src/engine/geometry/frameProjection.ts');
      const exporter = await import('/src/engine/export/imageExporter.ts');
      const lutModule = await import('/src/engine/color/lutLoader.ts');
      const develop = await import('/src/engine/contracts/develop.ts');
      const films = await import('/src/films/registry.ts');
      const plan = await import('/src/engine/local/maskLayerPlan.ts');

      const state = editor.useEditorStore.getState();
      const image = state.image;
      const lut = await lutModule.loadCubeLut(films.FILM_PROFILES[state.activeFilmId].lutFile);
      const maskUi = maskStore.useMaskUiStore.getState();
      const layers = active
        ? {
            ...state.maskLayers,
            // `only` isolates one layer so a per-layer delta has one owner.
            layers: state.maskLayers.layers.map((layer) => ({
              ...layer,
              enabled: only ? layer.id === only : layer.enabled,
            })),
          }
        : { ...state.maskLayers, enabled: false };
      const compiled = runtime.compileMaskLayersForPhoto({
        state: layers,
        image,
        geometry: state.geometry,
        optical: state.optical,
        matteAlpha: maskUi.matteAlpha,
        matteWidth: maskUi.matteWidth,
        matteHeight: maskUi.matteHeight,
        matteVersion: maskUi.matteVersion,
      }).compiled;
      const projection = projectionModule.frameProjection(
        state.geometry,
        state.optical,
        image.originalHeight > 0 ? image.originalWidth / image.originalHeight : 1,
      );
      const exportAlpha = projectionModule.projectAlphaToFrame(
        maskUi.matteAlpha ? { width: maskUi.matteWidth, height: maskUi.matteHeight, data: maskUi.matteAlpha } : null,
        projection,
      );
      const exportDepth = projectionModule.projectDepthToFrame(depthStore.useDepthUiStore.getState().field, projection);
      const settings = develop.composeDevelop(
        {
          adjustments: state.adjustments,
          camera: state.camera,
          filmId: state.activeFilmId,
          curves: state.curves,
          colorMixer: state.colorMixer,
          sharpening: state.sharpening,
          geometry: state.geometry,
          optical: state.optical ?? undefined,
          localAdjustments: state.localAdjustments,
          maskLayerCompiled: compiled,
          lensBlur: state.lensBlur,
          alphaMatte: exportAlpha,
          depthField: exportDepth,
        },
        develop.rawDevelopStateFromInfo(state.rawDevelop),
        { developBaked: true },
      );
      await editor.useEditorStore.getState().flushDevelop();
      const prepared = await exporter.prepareExportImage(
        image,
        lut,
        settings,
        { format: 'image/png', quality: 1, scale: 1, ...(targetWidth ? { targetWidth } : {}) },
      );
      const toDataUrl = (blob) =>
        new Promise((resolve) => {
          const reader = new FileReader();
          reader.onload = () => resolve(reader.result);
          reader.readAsDataURL(blob);
        });
      // Coverage the measurement splits on: the single measured layer, or the
      // union (max) of every enabled layer.
      let alphaUrl = null;
      const adjusted = compiled.layers.filter((layer) => Object.keys(layer.adjustment).length > 0);
      if (adjusted.length === 1) {
        alphaUrl = plan.maskAlphaPreviewCanvas(adjusted[0]).toDataURL('image/png');
      } else if (adjusted.length > 1) {
        const first = adjusted[0].alpha;
        const union = new Float32Array(first.data.length);
        for (const layer of adjusted) {
          if (layer.alpha.width !== first.width || layer.alpha.height !== first.height) continue;
          for (let index = 0; index < union.length; index++) {
            union[index] = Math.max(union[index], layer.alpha.data[index]);
          }
        }
        alphaUrl = plan
          .maskAlphaPreviewCanvas({ ...adjusted[0], alpha: { ...first, data: union } })
          .toDataURL('image/png');
      }
      return {
        png: await toDataUrl(prepared.blob),
        width: prepared.width,
        height: prepared.height,
        bytes: prepared.fileSize,
        alpha: alphaUrl,
        layers: compiled.layers.map((layer) => ({
          id: layer.id,
          coverage: layer.coverage,
          opacity: layer.opacity,
          adjustment: layer.adjustment,
        })),
        stageGroups: plan.planMaskLayerStage(compiled, 256, 256)?.groups.length ?? 0,
        lensActive: !!state.lensBlur?.enabled,
      };
    },
    { active, targetWidth: targetWidth ?? 0, only: only ?? null },
  );

/** Compares two exported PNGs inside the browser and splits the delta by mask. */
const compareExports = async (page, aUrl, bUrl, alphaUrl) =>
  page.evaluate(
    async ({ aUrl, bUrl, alphaUrl }) => {
      const load = async (url) => {
        const response = await fetch(url);
        const blob = await response.blob();
        return createImageBitmap(blob);
      };
      const [a, b, alpha] = await Promise.all([load(aUrl), load(bUrl), alphaUrl ? load(alphaUrl) : Promise.resolve(null)]);
      const canvas = document.createElement('canvas');
      canvas.width = a.width;
      canvas.height = a.height;
      const context = canvas.getContext('2d', { willReadFrequently: true });
      context.drawImage(a, 0, 0);
      const first = context.getImageData(0, 0, a.width, a.height).data;
      context.clearRect(0, 0, a.width, a.height);
      context.drawImage(b, 0, 0);
      const second = context.getImageData(0, 0, a.width, a.height).data;
      let insideSum = 0;
      let insideCount = 0;
      let outsideSum = 0;
      let outsideCount = 0;
      let insideMax = 0;
      let outsideMax = 0;
      const hasMask = !!alpha;
      const alphaCanvas = document.createElement('canvas');
      if (hasMask) {
        alphaCanvas.width = alpha.width;
        alphaCanvas.height = alpha.height;
      }
      let alphaData = null;
      if (hasMask) {
        const actx = alphaCanvas.getContext('2d', { willReadFrequently: true });
        actx.drawImage(alpha, 0, 0);
        alphaData = actx.getImageData(0, 0, alpha.width, alpha.height).data;
      }
      const coverageAt = (u, v) => {
        if (!alphaData) return 0;
        const x = Math.min(alpha.width - 1, Math.floor(u * alpha.width));
        const y = Math.min(alpha.height - 1, Math.floor(v * alpha.height));
        return alphaData[(y * alpha.width + x) * 4] / 255;
      };
      for (let y = 0; y < a.height; y++) {
        for (let x = 0; x < a.width; x++) {
          const offset = (y * a.width + x) * 4;
          const delta =
            (Math.abs(first[offset] - second[offset]) +
              Math.abs(first[offset + 1] - second[offset + 1]) +
              Math.abs(first[offset + 2] - second[offset + 2])) /
            3;
          const coverage = coverageAt((x + 0.5) / a.width, (y + 0.5) / a.height);
          if (coverage >= 0.5) {
            insideSum += delta;
            insideCount += 1;
            insideMax = Math.max(insideMax, delta);
          } else if (coverage <= 0.05) {
            outsideSum += delta;
            outsideCount += 1;
            outsideMax = Math.max(outsideMax, delta);
          }
        }
      }
      return {
        size: [a.width, a.height],
        insideMean: insideCount ? insideSum / insideCount : 0,
        insideMax,
        insidePixels: insideCount,
        outsideMean: outsideCount ? outsideSum / outsideCount : 0,
        outsideMax,
        outsidePixels: outsideCount,
      };
    },
    { aUrl, bUrl, alphaUrl },
  );

/** Preview-scale vs export-scale parity of the same settings. */
const compareScale = async (page, smallUrl, largeUrl) =>
  page.evaluate(
    async ({ smallUrl, largeUrl }) => {
      const load = async (url) => createImageBitmap(await (await fetch(url)).blob());
      const [small, large] = await Promise.all([load(smallUrl), load(largeUrl)]);
      const canvas = document.createElement('canvas');
      canvas.width = small.width;
      canvas.height = small.height;
      const context = canvas.getContext('2d', { willReadFrequently: true });
      context.imageSmoothingEnabled = true;
      context.imageSmoothingQuality = 'high';
      context.drawImage(large, 0, 0, small.width, small.height);
      const resampled = context.getImageData(0, 0, small.width, small.height).data;
      context.clearRect(0, 0, small.width, small.height);
      context.drawImage(small, 0, 0);
      const original = context.getImageData(0, 0, small.width, small.height).data;
      let sum = 0;
      let max = 0;
      const count = small.width * small.height;
      for (let index = 0; index < count; index++) {
        const offset = index * 4;
        const delta =
          (Math.abs(original[offset] - resampled[offset]) +
            Math.abs(original[offset + 1] - resampled[offset + 1]) +
            Math.abs(original[offset + 2] - resampled[offset + 2])) /
          3;
        sum += delta;
        max = Math.max(max, delta);
      }
      return { preview: [small.width, small.height], export: [large.width, large.height], mean: sum / count, max };
    },
    { smallUrl, largeUrl },
  );

/**
 * Per-layer delta: one export with only that layer active, compared against the
 * same photo with every local layer off, split by that layer's own coverage.
 */
const perLayerDelta = async (page, offPng) => {
  const ids = await page.evaluate(async () => {
    const editor = await import('/src/stores/editorStore.ts');
    return editor.useEditorStore.getState().maskLayers.layers
      .filter((layer) => Object.keys(layer.adjustment).length > 0)
      .map((layer) => layer.id);
  });
  const out = [];
  for (const id of ids) {
    const only = await runExport(page, { active: true, only: id });
    out.push({
      id,
      adjustment: only.layers[0]?.adjustment ?? null,
      coverage: only.layers[0]?.coverage ?? null,
      delta: await compareExports(page, offPng, only.png, only.alpha),
    });
  }
  return out;
};

const saveDataUrl = async (dataUrl, path) => {
  const base64 = dataUrl.split(',')[1];
  await writeFile(path, Buffer.from(base64, 'base64'));
};

const shoot = async (page, name, locator) => {
  if (locator) {
    await locator.screenshot({ path: join(OUT, name) });
  } else {
    await page.screenshot({ path: join(OUT, name) });
  }
};

/** The photo rect as the user sees it (canvas box clipped to the viewport). */
const photoShot = async (page, name) => {
  const canvas = await page.$('[data-testid="image-workspace"] canvas');
  const box = await canvas.boundingBox();
  const viewport = page.viewportSize() ?? { width: 1440, height: 900 };
  const x = Math.max(0, box.x);
  const y = Math.max(0, box.y);
  const width = Math.min(box.width, viewport.width - x);
  const height = Math.min(box.height, viewport.height - y);
  await page.screenshot({ path: join(OUT, name), clip: { x, y, width, height } });
};

const structure = (page) =>
  page.evaluate(async () => {
    const editor = await import('/src/stores/editorStore.ts');
    const state = editor.useEditorStore.getState();
    return {
      layers: state.maskLayers.layers.map((layer) => ({
        name: layer.name,
        enabled: layer.enabled,
        inverted: layer.inverted,
        feather: layer.feather,
        adjustment: layer.adjustment,
        sources: layer.sources.map((source) => ({
          type: source.type,
          mode: source.mode,
          ...(source.type === 'color' ? { samples: source.samples.length, space: source.space, tolerance: source.tolerance } : {}),
          ...(source.type === 'luminance' ? { min: source.min, max: source.max, softness: source.softness } : {}),
          ...(source.type === 'brush' ? { strokes: source.strokes.length } : {}),
        })),
      })),
      history: { index: state.historyIndex, length: state.history.length },
    };
  });

// ---------------------------------------------------------------------------
// Case A — portrait: Select Subject + Exposure (mobile profile: the matte model)
// ---------------------------------------------------------------------------
if (wants('a')) {
  const page = await newPage('mobile');
  const id = 'case-a-portrait-subject';
  const dir = join(OUT, id);
  await mkdir(dir, { recursive: true });
  await upload(page, join(resolve('.'), 'docs/hf-02/assets/source/case3-portrait-foreground.jpg'));
  await photoShot(page, 'case-a-01-original.png');
  await openMaskSession(page, 'mobile');
  await visible(page, 'mask-create-subject').click();
  for (let attempt = 0; attempt < 120; attempt++) {
    await page.waitForTimeout(1000);
    const status = await page.evaluate(async () => (await import('/src/stores/maskUiStore.ts')).useMaskUiStore.getState().matteStatus);
    if (status === 'ready' || status === 'error') break;
  }
  await page.waitForTimeout(800);
  await photoShot(page, 'case-a-02-mask-overlay.png');
  await visible(page, 'mask-preview-alpha').click();
  await page.waitForTimeout(400);
  await photoShot(page, 'case-a-03-alpha-mask.png');
  await visible(page, 'mask-preview-overlay').click();
  await setRange(page, 'mask-adjust-exposure', 1);
  await page.waitForTimeout(700);
  await photoShot(page, 'case-a-04-adjustment.png');
  await visible(page, 'mask-preview-off').click();
  await page.waitForTimeout(400);
  await photoShot(page, 'case-a-05-result-preview.png');
  await visible(page, 'mask-layer-apply').click();
  await page.waitForTimeout(600);
  await shoot(page, 'case-a-06-ui-mobile.png');

  const on = await runExport(page, { active: true });
  const off = await runExport(page, { active: false });
  await saveDataUrl(on.png, join(dir, 'case-a-07-export.png'));
  await saveDataUrl(off.png, join(dir, 'case-a-08-export-without-mask.png'));
  if (on.alpha) await saveDataUrl(on.alpha, join(dir, 'case-a-09-alpha-export-grid.png'));
  report.cases[id] = {
    structure: await structure(page),
    export: { size: [on.width, on.height], bytes: on.bytes, layers: on.layers },
    delta: await compareExports(page, off.png, on.png, on.alpha),
    perLayer: await perLayerDelta(page, off.png),
  };
  await page.context().close();
}

// ---------------------------------------------------------------------------
// Case B — landscape: sky and vegetation colour ranges + saturation
// ---------------------------------------------------------------------------
if (wants('b')) {
  const page = await newPage('desktop');
  const id = 'case-b-landscape-color';
  const dir = join(OUT, id);
  await mkdir(dir, { recursive: true });
  await upload(page, join(PHOTOS, 'landscape.jpg'));
  await photoShot(page, 'case-b-01-original.png');
  await openMaskSession(page, 'desktop');

  await visible(page, 'mask-create-color').click();
  await page.waitForTimeout(300);
  await armEyedropper(page);
  await sampleAt(page, 0.45, 0.1); // sky
  await setRange(page, 'mask-color-tolerance', '0.18');
  await setRange(page, 'mask-adjust-saturation', -55);
  await setRange(page, 'mask-adjust-exposure', -0.3);
  await page.waitForTimeout(500);
  await photoShot(page, 'case-b-02-sky-overlay.png');
  await visible(page, 'mask-preview-alpha').click();
  await page.waitForTimeout(400);
  await photoShot(page, 'case-b-03-sky-alpha.png');
  await visible(page, 'mask-preview-overlay').click();

  // Second layer: vegetation, saturation up.
  await visible(page, 'mask-create-color').click();
  await page.waitForTimeout(300);
  await armEyedropper(page);
  await sampleAt(page, 0.93, 0.42); // forest on the right bank
  await setRange(page, 'mask-color-tolerance', '0.22');
  await setRange(page, 'mask-adjust-saturation', 45);
  await page.waitForTimeout(600);
  await photoShot(page, 'case-b-04-vegetation-overlay.png');
  await visible(page, 'mask-preview-off').click();
  await page.waitForTimeout(300);
  await photoShot(page, 'case-b-05-result-preview.png');
  await shoot(page, 'case-b-06-ui-pc.png');
  await applyMasks(page);

  const on = await runExport(page, { active: true });
  const off = await runExport(page, { active: false });
  await saveDataUrl(on.png, join(dir, 'case-b-07-export.png'));
  if (on.alpha) await saveDataUrl(on.alpha, join(dir, 'case-b-08-alpha-layer1.png'));
  report.cases[id] = {
    structure: await structure(page),
    export: { size: [on.width, on.height], bytes: on.bytes, layers: on.layers },
    delta: await compareExports(page, off.png, on.png, on.alpha),
    perLayer: await perLayerDelta(page, off.png),
  };
  await page.context().close();
}

// ---------------------------------------------------------------------------
// Case C — desert sand: colour range + Temperature/Contrast + brush fix-ups
// ---------------------------------------------------------------------------
if (wants('c')) {
  const page = await newPage('desktop');
  const id = 'case-c-desert-sand';
  const dir = join(OUT, id);
  await mkdir(dir, { recursive: true });
  await upload(page, join(PHOTOS, 'desert.jpg'));
  await photoShot(page, 'case-c-01-original.png');
  await openMaskSession(page, 'desktop');

  await visible(page, 'mask-create-color').click();
  await page.waitForTimeout(300);
  await armEyedropper(page);
  await sampleAt(page, 0.3, 0.88); // foreground sand
  await setRange(page, 'mask-color-tolerance', '0.24');
  await setRange(page, 'mask-adjust-temperature', 26);
  await setRange(page, 'mask-adjust-contrast', 28);
  await page.waitForTimeout(500);
  await photoShot(page, 'case-c-02-sand-overlay.png');

  // Brush fix-ups: add over a cold shadow, remove over a stray bush.
  await visible(page, 'mask-add-source-subtract-brush').click();
  await page.waitForTimeout(300);
  await brushStroke(page, [
    [0.52, 0.9],
    [0.6, 0.92],
    [0.68, 0.9],
  ]);
  await photoShot(page, 'case-c-03-brush-subtract.png');
  await visible(page, 'mask-add-source-brush').click();
  await page.waitForTimeout(300);
  await visible(page, 'mask-brush-mode-add').click();
  await brushStroke(page, [
    [0.28, 0.955],
    [0.34, 0.96],
    [0.38, 0.955],
  ]);
  await visible(page, 'mask-preview-alpha').click();
  await page.waitForTimeout(400);
  await photoShot(page, 'case-c-04-alpha-mask.png');
  await visible(page, 'mask-preview-off').click();
  await page.waitForTimeout(300);
  await photoShot(page, 'case-c-05-result-preview.png');
  await shoot(page, 'case-c-06-ui-pc.png');
  await applyMasks(page);

  const on = await runExport(page, { active: true });
  const off = await runExport(page, { active: false });
  await saveDataUrl(on.png, join(dir, 'case-c-07-export.png'));
  if (on.alpha) await saveDataUrl(on.alpha, join(dir, 'case-c-08-alpha-export-grid.png'));
  report.cases[id] = {
    structure: await structure(page),
    export: { size: [on.width, on.height], bytes: on.bytes, layers: on.layers },
    delta: await compareExports(page, off.png, on.png, on.alpha),
    perLayer: await perLayerDelta(page, off.png),
  };
  await page.context().close();
}

// ---------------------------------------------------------------------------
// Case D — luminance shadows/highlights + two masks, enable/disable, undo/redo
// ---------------------------------------------------------------------------
if (wants('d')) {
  const page = await newPage('desktop');
  const id = 'case-d-luminance-multi';
  const dir = join(OUT, id);
  await mkdir(dir, { recursive: true });
  await upload(page, join(PHOTOS, 'contrast.jpg'));
  await photoShot(page, 'case-d-01-original.png');
  await openMaskSession(page, 'desktop');

  await visible(page, 'mask-create-luminance').click();
  await page.waitForTimeout(300);
  await visible(page, 'mask-luminance-shadows').click();
  await setRange(page, 'mask-adjust-shadows', 55);
  await setRange(page, 'mask-adjust-exposure', 0.35);
  await page.waitForTimeout(500);
  await photoShot(page, 'case-d-02-shadows-overlay.png');
  await visible(page, 'mask-preview-alpha').click();
  await page.waitForTimeout(400);
  await photoShot(page, 'case-d-03-shadows-alpha.png');

  await visible(page, 'mask-create-luminance').click();
  await page.waitForTimeout(300);
  await visible(page, 'mask-luminance-highlights').click();
  await setRange(page, 'mask-adjust-highlights', -60);
  await setRange(page, 'mask-adjust-exposure', -0.3);
  await page.waitForTimeout(500);
  await photoShot(page, 'case-d-04-highlights-overlay.png');
  await visible(page, 'mask-preview-alpha').click();
  await page.waitForTimeout(400);
  await photoShot(page, 'case-d-04b-highlights-alpha.png');
  await visible(page, 'mask-preview-off').click();
  await page.waitForTimeout(300);
  await photoShot(page, 'case-d-05-result-preview.png');
  await shoot(page, 'case-d-06-ui-pc.png');

  // Enable/disable the second layer inside the same draft session.
  const secondId = await page.evaluate(async () => {
    const editor = await import('/src/stores/editorStore.ts');
    return editor.useEditorStore.getState().maskLayers.layers[1]?.id ?? null;
  });
  const toggle = page.locator(`[data-testid="mask-layer-enabled-${secondId}"]:visible`).first();
  await toggle.uncheck();
  await page.waitForTimeout(600);
  await photoShot(page, 'case-d-07-highlights-disabled.png');
  await toggle.check();
  await page.waitForTimeout(400);
  await applyMasks(page);

  // Undo/redo through the editor history: one entry for the whole session.
  await page.evaluate(async () => {
    const editor = await import('/src/stores/editorStore.ts');
    editor.useEditorStore.getState().undo();
  });
  await page.waitForTimeout(500);
  const afterUndo = await structure(page);
  await page.evaluate(async () => {
    const editor = await import('/src/stores/editorStore.ts');
    editor.useEditorStore.getState().redo();
  });
  await page.waitForTimeout(500);

  const on = await runExport(page, { active: true });
  const off = await runExport(page, { active: false });
  await saveDataUrl(on.png, join(dir, 'case-d-08-export.png'));
  if (on.alpha) await saveDataUrl(on.alpha, join(dir, 'case-d-09-alpha-export-grid.png'));
  report.cases[id] = {
    structure: await structure(page),
    afterUndo,
    export: { size: [on.width, on.height], bytes: on.bytes, layers: on.layers },
    delta: await compareExports(page, off.png, on.png, on.alpha),
    perLayer: await perLayerDelta(page, off.png),
  };
  await page.context().close();
}

// ---------------------------------------------------------------------------
// Case E — combined: Guided Upright + Lens Blur + local mask, preview/export
// ---------------------------------------------------------------------------
if (wants('e')) {
  const page = await newPage('mobile');
  const id = 'case-e-combined';
  const dir = join(OUT, id);
  await mkdir(dir, { recursive: true });
  await upload(page, join(PHOTOS, 'desert.jpg'));
  await photoShot(page, 'case-e-01-original.png');

  // 1) Guided Upright on the two cliff edges.
  await page.click('[data-testid="mobile-tools-open"]');
  await page.waitForTimeout(400);
  await visible(page, 'guided-upright-toggle').click();
  await page.waitForTimeout(300);
  const overlay = await page.$('[data-testid="guided-upright-overlay"]');
  const box = await overlay.boundingBox();
  const drawGuide = async (from, to) => {
    const startPoint = { x: box.x + from[0] * box.width, y: box.y + from[1] * box.height };
    const endPoint = { x: box.x + to[0] * box.width, y: box.y + to[1] * box.height };
    await page.mouse.move(startPoint.x, startPoint.y);
    await page.mouse.down();
    for (let step = 1; step <= 10; step++) {
      await page.mouse.move(
        startPoint.x + ((endPoint.x - startPoint.x) * step) / 10,
        startPoint.y + ((endPoint.y - startPoint.y) * step) / 10,
      );
      await page.waitForTimeout(18);
    }
    await page.mouse.up();
    await page.waitForTimeout(700);
  };
  await drawGuide([0.08, 0.24], [0.1, 0.62]);
  await drawGuide([0.9, 0.42], [0.93, 0.78]);
  await visible(page, 'guided-upright-apply').click();
  await page.waitForTimeout(900);
  await photoShot(page, 'case-e-02-upright.png');

  // 2) Local mask on the warped frame: Select Subject (this is also the matte
  //    the lens stage blurs against) + Exposure. The subject is what the lens
  //    plate keeps, so the local correction and the blur act on the same pixels.
  await page.click('[data-testid="mobile-tools-open"]');
  await page.waitForTimeout(400);
  await visible(page, 'mask-layers-edit').click();
  await page.waitForTimeout(300);
  await visible(page, 'mask-create-subject').click();
  for (let attempt = 0; attempt < 120; attempt++) {
    await page.waitForTimeout(1000);
    const status = await page.evaluate(async () => (await import('/src/stores/maskUiStore.ts')).useMaskUiStore.getState().matteStatus);
    if (status === 'ready' || status === 'error') break;
  }
  await toggleDetails(page, true);
  await setRange(page, 'mask-adjust-exposure', 0.8);
  await page.waitForTimeout(400);
  await toggleDetails(page, false);
  await page.waitForTimeout(400);
  await photoShot(page, 'case-e-03-mask-overlay-on-warped-frame.png');
  await toggleDetails(page, true);
  await visible(page, 'mask-preview-alpha').click();
  await toggleDetails(page, false);
  await page.waitForTimeout(400);
  await photoShot(page, 'case-e-04-alpha-on-warped-frame.png');
  await toggleDetails(page, true);
  await visible(page, 'mask-preview-off').click();
  await toggleDetails(page, false);
  await visible(page, 'mask-layer-apply').click();
  await page.waitForTimeout(600);

  // 3) Lens blur on that same matte.
  await page.evaluate(async () => {
    const editor = await import('/src/stores/editorStore.ts');
    editor.useEditorStore.getState().setLensBlur({ enabled: true, blurAmount: 35 });
  });
  await page.waitForTimeout(1200);
  await photoShot(page, 'case-e-05-lensblur-upright-mask.png');
  await shoot(page, 'case-e-06-ui-mobile.png');

  const full = await runExport(page, { active: true });
  const preview = await runExport(page, { active: true, targetWidth: 1024 });
  const off = await runExport(page, { active: false });
  await saveDataUrl(full.png, join(dir, 'case-e-07-export.png'));
  await saveDataUrl(preview.png, join(dir, 'case-e-08-export-preview-scale.png'));
  if (full.alpha) await saveDataUrl(full.alpha, join(dir, 'case-e-09-alpha-export-grid.png'));
  report.cases[id] = {
    structure: await structure(page),
    export: { size: [full.width, full.height], bytes: full.bytes, layers: full.layers, stageGroups: full.stageGroups, lens: full.lensActive },
    delta: await compareExports(page, off.png, full.png, full.alpha),
    perLayer: await perLayerDelta(page, off.png),
    parity: await compareScale(page, preview.png, full.png),
    deltaBeforeLens: await compareExports(page, beforeLensOff.png, beforeLensOn.png, beforeLensOn.alpha),
    stageGroupsBeforeLens: beforeLensOn.stageGroups,
    lensOnVsOffSameMask: await compareScale(page, beforeLensOn.png, full.png),
  };
  await page.context().close();
}

// ---------------------------------------------------------------------------
// Case F — mobile 390×844 UI states (panel, sheet, touch targets)
// ---------------------------------------------------------------------------
if (wants('f')) {
  const page = await newPage('mobile');
  const id = 'case-f-mobile';
  const dir = join(OUT, id);
  await mkdir(dir, { recursive: true });
  await upload(page, join(PHOTOS, 'desert.jpg'));
  await shoot(page, 'case-f-01-editor.png');
  await page.click('[data-testid="mobile-tools-open"]');
  await page.waitForTimeout(400);
  await shoot(page, 'case-f-02-tools-sheet.png');
  await visible(page, 'mask-layers-edit').click();
  await page.waitForTimeout(400);
  await visible(page, 'mask-create-color').click();
  const details = visible(page, 'mask-layer-details-toggle');
  if ((await details.getAttribute('aria-expanded')) !== 'true') await details.click();
  await page.waitForTimeout(300);
  await armEyedropper(page);
  // The details sheet covers the lower photo: fold it while tapping, reopen after.
  await toggleDetails(page, false);
  await sampleAt(page, 0.5, 0.9);
  await toggleDetails(page, true);
  await page.waitForTimeout(500);
  await shoot(page, 'case-f-03-mask-bar.png');
  await shoot(page, 'case-f-04-details-absolute.png', await page.$('[data-testid="mask-layer-details"]'));
  await visible(page, 'mask-preview-alpha').click();
  await page.waitForTimeout(400);
  await shoot(page, 'case-f-05-alpha-mobile.png');
  const targets = await page.evaluate(() => {
    const ids = ['mask-layer-apply', 'mask-layer-cancel', 'mask-layer-reset', 'mask-layer-details-toggle', 'mask-create-brush'];
    return ids.map((id) => {
      const element = Array.from(document.querySelectorAll(`[data-testid="${id}"]`)).find(
        (candidate) => candidate.getBoundingClientRect().width > 0,
      );
      if (!element) return { id, missing: true };
      const rect = element.getBoundingClientRect();
      return { id, width: Math.round(rect.width), height: Math.round(rect.height) };
    });
  });
  report.cases[id] = { targets };
}

await browser.close();
server.kill('SIGTERM');
// Case-by-case runs merge into the existing report so `--only` cannot drop a case.
try {
  const previous = JSON.parse(await readFile(join(OUT, 'measurements.json'), 'utf8'));
  report.cases = { ...(previous.cases ?? {}), ...report.cases };
  report.errors = [...(previous.errors ?? []), ...report.errors];
} catch {
  // first run
}
await writeFile(join(OUT, 'measurements.json'), JSON.stringify(report, null, 2));
console.log(JSON.stringify(report, null, 2));
