/**
 * WO-HF-04.1 — targeted UAT 1~7 against the real app.
 *
 * Everything goes through the product: photos are loaded through the workspace
 * / file input, masks are created with real pointer input, the subject matte is
 * the model's own output (mobile WASM profile, the only one this container's
 * Chromium can run), the "actual export" column calls `prepareExportImage`, and
 * the fast-path counts come from the app's own counters
 * (`window.__filmMaskMetrics`, FIX-03).
 *
 *   node tools/qa/hf041-uat.mjs --out docs/uat/hf-04/assets/hf041 \
 *        --shots /workspace/downloads/agpilot0007-hf041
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

const BASE = arg('base', 'http://127.0.0.1:5194');
const OUT = resolve(arg('out', 'docs/uat/hf-04/assets/hf041'));
const SHOTS = resolve(arg('shots', '/workspace/downloads/agpilot0007-hf041'));
const PHOTOS = resolve(arg('photos', '/workspace/hf04-photos'));
const OFFICE_PORTRAIT = resolve(arg('portrait', 'docs/hf-02/assets/source/case3-portrait-foreground.jpg'));
const WORKSPACE = resolve(arg('workspace', '/workspace/hf041-photos'));
const PORT = Number(new URL(BASE).port);
const ONLY = (arg('only', '') || '').toLowerCase();
const wants = (n) => !ONLY || ONLY.split(',').includes(String(n));

await mkdir(OUT, { recursive: true });
await mkdir(SHOTS, { recursive: true });

const server = spawn('node_modules/.bin/vite', ['--port', String(PORT), '--strictPort', '--host', '127.0.0.1'], {
  cwd: resolve('.'),
  stdio: 'ignore',
});
for (let attempt = 0; attempt < 80; attempt++) {
  try {
    if ((await fetch(`${BASE}/`)).ok) break;
  } catch {
    /* not up yet */
  }
  await delay(500);
}

const browser = await chromium.launch({ args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu'] });
const report = { generatedAt: new Date().toISOString(), cases: {}, errors: [] };
// `--only` runs one case at a time; merge into the existing report so all seven
// measurements end up in one file.
try {
  const previous = JSON.parse(await readFile(join(OUT, 'measurements.json'), 'utf8'));
  if (previous && typeof previous === 'object' && previous.cases) report.cases = previous.cases;
} catch {
  /* first run */
}

const newPage = async (kind = 'hybrid') => {
  const context =
    kind === 'mobile'
      ? await browser.newContext({ ...devices['Pixel 7'], viewport: { width: 390, height: 844 } })
      : kind === 'hybrid'
        ? // Phone-class UA (so the subject model runs the WASM path this
          // container can execute) on a desktop-sized surface (so the workspace
          // strip and the full mask panel are the ones under test).
          await browser.newContext({
            ...devices['Pixel 7'],
            viewport: { width: 1440, height: 900 },
            deviceScaleFactor: 1,
            isMobile: false,
            hasTouch: false,
          })
        : await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 });
  const page = await context.newPage();
  page.on('pageerror', (error) => report.errors.push(String(error).slice(0, 240)));
  page.on('console', (message) => {
    if (message.type() === 'error') report.errors.push(message.text().slice(0, 240));
  });
  await page.goto(`${BASE}/`, { waitUntil: 'domcontentloaded' });
  return page;
};

const visible = (page, testId) => page.locator(`[data-testid="${testId}"]:visible`).first();

const enterEditor = async (page) => {
  await page.getByRole('button', { name: /Portrait/ }).filter({ visible: true }).first().click();
  await page.waitForSelector('[data-testid="image-workspace"]', { timeout: 60000 });
  await page.waitForTimeout(1200);
};

const upload = async (page, file) => {
  await page.setInputFiles('[data-testid="home-file-input"]', file);
  await page.waitForSelector('[data-testid="image-workspace"]', { timeout: 60000 });
  await page.waitForTimeout(1800);
};

const openWorkspace = async (page, dir) => {
  await enterEditor(page);
  await page.getByRole('button', { name: 'Open photo', exact: true }).click();
  const modal = page.getByRole('dialog', { name: 'Open photo or workspace' });
  await modal.getByTestId('workspace-folder-input').setInputFiles(dir);
  await page.waitForTimeout(2500);
  await page.waitForSelector('[data-testid="workspace-thumbnail"]', { timeout: 30000 });
};

const openWorkspacePhoto = async (page, name) => {
  const thumb = page.locator(`[data-testid="workspace-thumbnail"][aria-label="Edit ${name}"]`).first();
  await thumb.scrollIntoViewIfNeeded();
  await thumb.click();
  await page.waitForTimeout(1800);
};

const openMaskSession = async (page) => {
  await visible(page, 'mask-layer-panel').scrollIntoViewIfNeeded().catch(() => {});
  await visible(page, 'mask-layers-edit').click();
  await page.waitForTimeout(400);
};

const photoBox = async (page) => {
  const canvas = await page.$('[data-testid="image-workspace"] canvas');
  return canvas.boundingBox();
};

const sampleAt = async (page, u, v) => {
  const box = await photoBox(page);
  await page.mouse.click(box.x + box.width * u, box.y + box.height * v);
  await page.waitForTimeout(700);
};

const armEyedropper = async (page) => {
  for (let attempt = 0; attempt < 4; attempt++) {
    await visible(page, 'mask-color-add-sample').click();
    await page.waitForTimeout(200);
    const tool = await page
      .locator('[data-testid="mask-layer-overlay"]')
      .first()
      .getAttribute('data-tool')
      .catch(() => null);
    if (tool === 'eyedropper') return;
  }
  throw new Error('eyedropper did not arm');
};

const setRange = async (page, testId, value, wait = 90) => {
  const input = visible(page, testId);
  await input.evaluate((element, next) => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
    setter.call(element, String(next));
    element.dispatchEvent(new Event('input', { bubbles: true }));
    element.dispatchEvent(new Event('change', { bubbles: true }));
  }, value);
  if (wait) await page.waitForTimeout(wait);
};

const waitMatte = async (page, attempts = 90) => {
  for (let attempt = 0; attempt < attempts; attempt++) {
    await page.waitForTimeout(1000);
    const status = await page.evaluate(async () => (await import('/src/stores/maskUiStore.ts')).useMaskUiStore.getState().matteStatus);
    if (status === 'ready' || status === 'error') return status;
  }
  return 'timeout';
};

const metrics = (page) => page.evaluate(() => (window.__filmMaskMetrics ? { ...window.__filmMaskMetrics } : null));
const resetMetrics = (page) =>
  page.evaluate(async () => (await import('/src/engine/local/maskStageMetrics.ts')).resetMaskStageMetrics());

const snapshot = (page) =>
  page.evaluate(async () => {
    const editor = await import('/src/stores/editorStore.ts');
    const maskUi = await import('/src/stores/maskUiStore.ts');
    const runtime = await import('/src/engine/local/maskLayerRuntime.ts');
    const state = editor.useEditorStore.getState();
    const mask = maskUi.useMaskUiStore.getState();
    const image = state.image;
    let compiled = null;
    let projectionRevision = null;
    if (image) {
      const result = runtime.compileMaskLayersForPhoto({
        state: state.maskLayers,
        image,
        geometry: state.geometry,
        optical: state.optical,
        matteAlpha: mask.matteAlpha,
        matteWidth: mask.matteWidth,
        matteHeight: mask.matteHeight,
        matteVersion: mask.matteVersion,
        mattePhotoKey: mask.mattePhotoKey,
      });
      compiled = result.compiled;
      projectionRevision = result.projectionRevision;
    }
    return {
      imageKey: image?.workspaceKey ?? null,
      imageName: image?.name ?? null,
      imageSize: image ? [image.originalWidth, image.originalHeight] : null,
      layers: state.maskLayers.layers.map((layer) => ({
        id: layer.id,
        name: layer.name,
        enabled: layer.enabled,
        inverted: layer.inverted,
        feather: layer.feather,
        opacity: layer.opacity,
        adjustment: { ...layer.adjustment },
        revision: layer.revision,
        adjustmentRevision: layer.adjustmentRevision,
        sources: layer.sources.map((source) => source.type),
      })),
      matte: {
        status: mask.matteStatus,
        photoKey: mask.mattePhotoKey,
        photoKeyMatches:
          (mask.mattePhotoKey ?? null) ===
          (image ? (image.workspaceKey ?? image.sourceUrl ?? image.name ?? null) : null),
        hasAlpha: !!mask.matteAlpha,
        version: mask.matteVersion,
        model: mask.matteModel?.id ?? null,
        sessionReused: mask.matteModel?.sessionReused ?? null,
        error: mask.matteError,
      },
      compiled: compiled
        ? {
            alphaIdentity: compiled.alphaIdentity.slice(0, 16),
            projectionKey: compiled.projectionKey.slice(0, 24),
            projectionRevision,
            matteVersion: compiled.matteVersion,
            grid: [compiled.grid.width, compiled.grid.height],
            layers: compiled.layers.map((layer) => {
              let max = 0;
              let sum = 0;
              for (let index = 0; index < layer.alpha.data.length; index++) {
                const value = layer.alpha.data[index];
                if (value > max) max = value;
                sum += value;
              }
              return {
                id: layer.id,
                coverage: layer.coverage,
                matteMissing: layer.matteMissing,
                alphaSize: [layer.alpha.width, layer.alpha.height],
                alphaMax: max,
                alphaMean: layer.alpha.data.length ? sum / layer.alpha.data.length : 0,
                adjustment: { ...layer.adjustment },
              };
            }),
          }
        : null,
      metrics: window.__filmMaskMetrics ? { ...window.__filmMaskMetrics } : null,
      history: { length: state.history.length, index: state.historyIndex },
      editing: (await import('/src/stores/maskLayerStore.ts')).useMaskLayerUiStore.getState().editing,
    };
  });

/** The same call ExportModal makes, at full resolution. */
const runExport = (page, { active, only } = { active: true }) =>
  page.evaluate(
    async ({ active, only }) => {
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

      await editor.useEditorStore.getState().flushDevelop();
      const state = editor.useEditorStore.getState();
      const image = state.image;
      const lut = await lutModule.loadCubeLut(films.FILM_PROFILES[state.activeFilmId].lutFile);
      const maskUi = maskStore.useMaskUiStore.getState();
      const layers = active
        ? {
            ...state.maskLayers,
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
        mattePhotoKey: maskUi.mattePhotoKey,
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
      const prepared = await exporter.prepareExportImage(
        image,
        lut,
        settings,
        { format: 'image/png', quality: 1, scale: 1 },
      );
      const toDataUrl = (blob) =>
        new Promise((resolveUrl) => {
          const reader = new FileReader();
          reader.onload = () => resolveUrl(reader.result);
          reader.readAsDataURL(blob);
        });
      let alphaUrl = null;
      const adjusted = compiled.layers.filter(
        (layer) => !layer.matteMissing && Object.keys(layer.adjustment).length > 0,
      );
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
      const stage = plan.planMaskLayerStage(compiled, image.originalWidth, image.originalHeight);
      const maskTextureBytes = compiled.layers
        .filter((layer) => layer.enabled && !layer.matteMissing && Object.keys(layer.adjustment).length > 0)
        .reduce((sum, layer) => sum + layer.alpha.width * layer.alpha.height * 4, 0);
      const fullSizeMaskBytes = stage ? stage.groups.length * image.originalWidth * image.originalHeight * 4 : 0;
      return {
        png: await toDataUrl(prepared.blob),
        width: prepared.width,
        height: prepared.height,
        bytes: prepared.fileSize,
        alpha: alphaUrl,
        layers: compiled.layers.map((layer) => ({
          id: layer.id,
          coverage: layer.coverage,
          matteMissing: layer.matteMissing,
          adjustment: layer.adjustment,
        })),
        stageGroups: stage?.groups.length ?? 0,
        maskTextureBytes,
        fullSizeMaskBytes,
        grid: compiled.grid,
      };
    },
    { active, only: only ?? null },
  );

const compareExports = (page, aUrl, bUrl, alphaUrl) =>
  page.evaluate(
    async ({ aUrl, bUrl, alphaUrl }) => {
      const load = async (url) => createImageBitmap(await (await fetch(url)).blob());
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
      let alphaData = null;
      if (alpha) {
        const alphaCanvas = document.createElement('canvas');
        alphaCanvas.width = alpha.width;
        alphaCanvas.height = alpha.height;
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
          } else if (coverage <= 0.05) {
            outsideSum += delta;
            outsideCount += 1;
          }
        }
      }
      return {
        size: [a.width, a.height],
        insideMean: insideCount ? insideSum / insideCount : 0,
        insidePixels: insideCount,
        outsideMean: outsideCount ? outsideSum / outsideCount : 0,
        outsidePixels: outsideCount,
      };
    },
    { aUrl, bUrl, alphaUrl },
  );

const saveDataUrl = async (dataUrl, path) => {
  const base64 = dataUrl.split(',')[1];
  await writeFile(path, Buffer.from(base64, 'base64'));
};

const shot = async (page, path) => page.screenshot({ path });

const drawGuide = async (page, box, from, to) => {
  const start = { x: box.x + from[0] * box.width, y: box.y + from[1] * box.height };
  const end = { x: box.x + to[0] * box.width, y: box.y + to[1] * box.height };
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  for (let step = 1; step <= 10; step++) {
    await page.mouse.move(start.x + ((end.x - start.x) * step) / 10, start.y + ((end.y - start.y) * step) / 10);
    await page.waitForTimeout(18);
  }
  await page.mouse.up();
  await page.waitForTimeout(700);
};

// ---------------------------------------------------------------------------
// UAT 1 — photo A inferring, switch to photo B
// ---------------------------------------------------------------------------
if (wants(1)) {
  const page = await newPage('hybrid');
  await openWorkspace(page, WORKSPACE);
  await openWorkspacePhoto(page, 'a-portrait.jpg');
  await openMaskSession(page);
  await visible(page, 'mask-create-subject').click();
  // Invert while the matte is still missing: this used to select everything.
  await visible(page, 'mask-layer-invert').check();
  await page.waitForTimeout(250);
  const pending = await snapshot(page);
  await visible(page, 'mask-layer-apply').click();
  await page.waitForTimeout(200);

  // Switch to B while A's inference is still in flight.
  await openWorkspacePhoto(page, 'b-landscape.jpg');
  await page.waitForTimeout(12000);
  const onB = await snapshot(page);
  await shot(page, join(SHOTS, 'hf041-01-photo-switch-isolation.png'));

  // Back to A: the matte must be restored from the per-photo result cache.
  await openWorkspacePhoto(page, 'a-portrait.jpg');
  await page.waitForTimeout(600);
  const early = await snapshot(page);
  if (!early.matte.hasAlpha) await waitMatte(page);
  const backA = await snapshot(page);
  report.cases['uat-1-photo-isolation'] = { pending, onB, backA: { ...backA, early }, };
  await page.context().close();
}

// ---------------------------------------------------------------------------
// UAT 2 — mask created, then Guided Upright
// ---------------------------------------------------------------------------
if (wants(2)) {
  const page = await newPage('hybrid');
  await upload(page, join(PHOTOS, 'landscape.jpg'));
  await openMaskSession(page);
  await visible(page, 'mask-create-color').click();
  await page.waitForTimeout(300);
  await armEyedropper(page);
  await sampleAt(page, 0.45, 0.1);
  await setRange(page, 'mask-color-tolerance', 0.18);
  await setRange(page, 'mask-adjust-saturation', -55);
  await page.waitForTimeout(500);
  const before = await snapshot(page);
  await visible(page, 'mask-preview-alpha').click();
  await page.waitForTimeout(300);
  await shot(page, join(SHOTS, 'hf041-02-mask-before-upright.png'));
  await visible(page, 'mask-preview-overlay').click();
  await visible(page, 'mask-layer-apply').click();
  await page.waitForTimeout(500);

  await visible(page, 'guided-upright-toggle').click();
  await page.waitForTimeout(500);
  const overlay = await page.$('[data-testid="guided-upright-overlay"]');
  const box = await overlay.boundingBox();
  await drawGuide(page, box, [0.08, 0.24], [0.1, 0.62]);
  await drawGuide(page, box, [0.9, 0.42], [0.93, 0.78]);
  await visible(page, 'guided-upright-apply').click();
  await page.waitForTimeout(1200);
  const after = await snapshot(page);
  await page.waitForTimeout(500);
  await openMaskSession(page);
  await visible(page, 'mask-preview-alpha').click();
  await page.waitForTimeout(400);
  await shot(page, join(SHOTS, 'hf041-03-mask-after-upright.png'));
  await visible(page, 'mask-preview-off').click();
  await visible(page, 'mask-layer-cancel').click();
  await page.waitForTimeout(300);

  const on = await runExport(page, { active: true });
  const off = await runExport(page, { active: false });
  report.cases['uat-2-upright'] = {
    before,
    after,
    export: { size: [on.width, on.height], layers: on.layers, grid: on.grid },
    delta: await compareExports(page, off.png, on.png, on.alpha),
  };
  await page.context().close();
}

// ---------------------------------------------------------------------------
// UAT 3 — 30 slider moves: alpha compiles and texture uploads
// ---------------------------------------------------------------------------
if (wants(3)) {
  const page = await newPage('hybrid');
  await upload(page, join(PHOTOS, 'desert.jpg'));
  await openMaskSession(page);
  await visible(page, 'mask-create-luminance').click();
  await page.waitForTimeout(300);
  await visible(page, 'mask-luminance-shadows').click();
  await setRange(page, 'mask-adjust-shadows', 45, 200);
  await setRange(page, 'mask-adjust-exposure', 0.4, 300);
  await page.waitForTimeout(900);
  const before = await snapshot(page);
  await resetMetrics(page);
  for (let index = 0; index < 30; index++) {
    const value = 0.5 + Math.sin(index / 3) * 0.5;
    await setRange(page, 'mask-adjust-exposure', value.toFixed(3), 70);
  }
  await page.waitForTimeout(1200);
  const after = await snapshot(page);
  await shot(page, join(SHOTS, 'hf041-04-slider-fast-path.png'));
  report.cases['uat-3-slider-fast-path'] = { before, after, deltaMetrics: after.metrics };
  await page.context().close();
}

// ---------------------------------------------------------------------------
// UAT 4 — several masks, original-resolution export
// ---------------------------------------------------------------------------
if (wants(4)) {
  const page = await newPage('hybrid');
  await upload(page, join(PHOTOS, 'contrast.jpg'));
  await openMaskSession(page);
  await visible(page, 'mask-create-luminance').click();
  await page.waitForTimeout(300);
  await visible(page, 'mask-luminance-shadows').click();
  await setRange(page, 'mask-adjust-shadows', 55, 150);
  await setRange(page, 'mask-adjust-exposure', 0.35, 150);
  await visible(page, 'mask-create-luminance').click();
  await page.waitForTimeout(300);
  await visible(page, 'mask-luminance-highlights').click();
  await setRange(page, 'mask-adjust-highlights', -60, 150);
  await setRange(page, 'mask-adjust-exposure', -0.3, 400);
  await visible(page, 'mask-layer-apply').click();
  await page.waitForTimeout(600);
  const state = await snapshot(page);
  const on = await runExport(page, { active: true });
  const off = await runExport(page, { active: false });
  await saveDataUrl(on.png, join(SHOTS, 'hf041-05-export-two-masks.png'));
  report.cases['uat-4-export-multi-mask'] = {
    state,
    export: {
      size: [on.width, on.height],
      layers: on.layers,
      grid: on.grid,
      maskTextureBytes: on.maskTextureBytes,
      fullSizeMaskBytes: on.fullSizeMaskBytes,
    },
    delta: await compareExports(page, off.png, on.png, on.alpha),
  };
  await page.context().close();
}

// ---------------------------------------------------------------------------
// UAT 5 — Workspace A → B → A
// ---------------------------------------------------------------------------
if (wants(5)) {
  const page = await newPage('hybrid');
  await openWorkspace(page, WORKSPACE);
  await openWorkspacePhoto(page, 'a-portrait.jpg');
  await openMaskSession(page);
  await visible(page, 'mask-create-subject').click();
  await waitMatte(page);
  await setRange(page, 'mask-adjust-exposure', 0.7, 300);
  await visible(page, 'mask-layer-apply').click();
  await page.waitForTimeout(500);
  const onA = await snapshot(page);
  const historyOnA = onA.history;
  await openWorkspacePhoto(page, 'b-landscape.jpg');
  const onB = await snapshot(page);
  await openWorkspacePhoto(page, 'a-portrait.jpg');
  await page.waitForTimeout(800);
  const restored = await snapshot(page);
  const compiledCoverage = restored.compiled?.layers.map((layer) => layer.coverage) ?? [];
  report.cases['uat-5-workspace-abc'] = { onA, onB, restored, historyOnA, compiledCoverage };
  await shot(page, join(SHOTS, 'hf041-06-workspace-restored.png'));
  await page.context().close();
}

// ---------------------------------------------------------------------------
// UAT 6 — Recipe save and restore
// ---------------------------------------------------------------------------
if (wants(6)) {
  const page = await newPage('hybrid');
  await upload(page, join(OFFICE_PORTRAIT));
  await openMaskSession(page);
  await visible(page, 'mask-create-subject').click();
  await waitMatte(page);
  await setRange(page, 'mask-adjust-exposure', 0.7, 300);
  await visible(page, 'mask-layer-apply').click();
  await page.waitForTimeout(500);
  const saved = await page.evaluate(async () => {
    const editor = await import('/src/stores/editorStore.ts');
    const maskUi = await import('/src/stores/maskUiStore.ts');
    const recipe = await editor.useEditorStore.getState().saveCurrentAsRecipe('UAT HF041');
    const layerCount = editor.useEditorStore.getState().maskLayers.layers.length;
    // Drop both the live matte and the layers: the recipe has to bring them
    // back, and the alpha must come from the per-photo result cache (no second
    // inference).
    maskUi.useMaskUiStore.getState().clearMatte();
    editor.useEditorStore.getState().resetMaskLayers();
    return { recipe: { id: recipe.id, schema: recipe.schemaVersion, layers: recipe.maskLayers?.layers.length ?? 0 }, layerCount };
  });
  const cleared = await snapshot(page);
  const applied = await page.evaluate(async () => {
    const editor = await import('/src/stores/editorStore.ts');
    const recipe = editor.useEditorStore.getState().recipes.find((entry) => entry.name === 'UAT HF041');
    editor.useEditorStore.getState().applyRecipe(recipe);
    return { layers: editor.useEditorStore.getState().maskLayers.layers.length };
  });
  await openMaskSession(page);
  const status = await waitMatte(page);
  await page.waitForTimeout(400);
  const restored = await snapshot(page);
  report.cases['uat-6-recipe'] = { saved, clearedLayers: cleared.layers.length, applied, status, restored };
  await page.context().close();
}

// ---------------------------------------------------------------------------
// UAT 7 — mobile repeated mask create/delete
// ---------------------------------------------------------------------------
if (wants(7)) {
  const page = await newPage('mobile');
  await upload(page, join(PHOTOS, 'landscape.jpg'));
  await page.click('[data-testid="mobile-tools-open"]');
  await page.waitForTimeout(400);
  await visible(page, 'mask-layers-edit').click();
  await page.waitForTimeout(400);
  const details = visible(page, 'mask-layer-details-toggle');
  if ((await details.count()) && (await details.getAttribute('aria-expanded')) !== 'true') {
    await details.click();
    await page.waitForTimeout(250);
  }
  const heap = [];
  const cycles = [];
  for (let index = 0; index < 10; index++) {
    await visible(page, 'mask-create-luminance').click();
    await page.waitForTimeout(350);
    // Give the layer an adjustment so the stage really uploads a grid texture;
    // deleting it must hand that texture back (FIX-04 resource rule).
    await setRange(page, 'mask-adjust-exposure', 0.25, 400);
    const state = await snapshot(page);
    const id = state.layers[state.layers.length - 1]?.id;
    await visible(page, `mask-layer-delete-${id}`).click();
    await page.waitForTimeout(350);
    const after = await snapshot(page);
    cycles.push({ created: state.layers.length, afterDelete: after.layers.length, metrics: after.metrics });
    heap.push(await page.evaluate(() => performance.memory?.usedJSHeapSize ?? null));
  }
  await shot(page, join(SHOTS, 'hf041-07-mobile-repeat.png'));
  report.cases['uat-7-mobile-repeat'] = { cycles, heapBytes: heap };
  await page.context().close();
}

await writeFile(join(OUT, 'measurements.json'), JSON.stringify(report, null, 2));
console.log(JSON.stringify(report, null, 2));
await browser.close();
server.kill('SIGTERM');
process.exit(0);
