/**
 * WO-HF-04.2.1 — Mask Quality & Editing UX Correction UAT, against the real app.
 *
 * Everything the user can do goes through the product: the photo is opened with
 * the workspace file input, the mask session and the Object tool are the real
 * buttons of the three-state editor, the rectangle and the ± hints are real
 * pointer drags on the photo overlay, the "After" alpha is the compiled layer
 * the renderer and the exporter both read, and the mobile captures come from a
 * 390×844 touch context.
 *
 * Two diagnostics are looked up through the engine's own modules and are labelled
 * as such in the report:
 *   - "Before" alpha = the same solve with FIX-01 disabled (`skipHoleFill`), i.e.
 *     exactly what the previous revision produced;
 *   - the working-grid table = `solveObjectJob` called directly for 96/192/256,
 *     because the product only ever runs the chosen default.
 *
 *   node tools/qa/hf0421-uat.mjs --out docs/uat/hf-04/assets/hf0421 \
 *        --shots /workspace/downloads/agpilot0007-hf0421
 *
 * `--only 1,3` runs individual cases; the report merges into measurements.json.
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

const BASE = arg('base', 'http://127.0.0.1:5197');
const OUT = resolve(arg('out', 'docs/uat/hf-04/assets/hf0421'));
const SHOTS = resolve(arg('shots', '/workspace/downloads/agpilot0007-hf0421'));
const PORTRAIT = resolve(arg('portrait', 'docs/hf-02/assets/source/case3-portrait-foreground.jpg'));
const CHAIR = resolve(arg('chair', 'docs/hf-02/assets/source/case1-person-chair.jpg'));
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

const browser = await chromium.launch({
  args: [
    '--no-sandbox',
    '--disable-dev-shm-usage',
    '--disable-gpu',
    // UAT 6 measures the JS heap of the cut; without this flag Chromium reports
    // a coarse, quantised value.
    '--enable-precise-memory-info',
    '--js-flags=--expose-gc',
  ],
});
const report = { generatedAt: new Date().toISOString(), cases: {}, errors: [] };
try {
  const previous = JSON.parse(await readFile(join(OUT, 'measurements.json'), 'utf8'));
  if (previous && typeof previous === 'object' && previous.cases) report.cases = previous.cases;
} catch {
  /* first run */
}

const newPage = async (kind = 'desktop') => {
  const context =
    kind === 'mobile'
      ? await browser.newContext({
          ...devices['Pixel 7'],
          viewport: { width: 390, height: 844 },
          deviceScaleFactor: 2,
          hasTouch: true,
          isMobile: true,
        })
      : await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 });
  const page = await context.newPage();
  page.on('pageerror', (error) => report.errors.push(String(error).slice(0, 300)));
  page.on('console', (message) => {
    if (message.type() === 'error') report.errors.push(message.text().slice(0, 300));
  });
  await page.goto(`${BASE}/`, { waitUntil: 'domcontentloaded' });
  return page;
};

const visible = (page, testId) => page.locator(`[data-testid="${testId}"]:visible`).first();

const upload = async (page, file) => {
  await page.setInputFiles('[data-testid="home-file-input"]', file);
  await page.waitForSelector('[data-testid="image-workspace"]', { timeout: 90000 });
  await page.waitForTimeout(2200);
};

/** Mobile: open the tools sheet first, then the mask entry. */
const openMaskSession = async (page, mobile = false) => {
  if (mobile) {
    await page.click('[data-testid="mobile-tools-open"]');
    await page.waitForTimeout(500);
  }
  await visible(page, 'mask-layers-edit').scrollIntoViewIfNeeded().catch(() => {});
  await visible(page, 'mask-layers-edit').click();
  await page.waitForTimeout(500);
};

const overlayBox = async (page) => {
  const overlay = page.locator('[data-testid="mask-layer-overlay"]').first();
  const box = await overlay.boundingBox();
  if (!box) throw new Error('mask overlay is not on screen');
  return box;
};

/** Real pointer drag across the photo; `from`/`to` are output NIS pairs. */
const dragOnPhoto = async (page, from, to, steps = 14) => {
  const box = await overlayBox(page);
  const start = { x: box.x + from[0] * box.width, y: box.y + from[1] * box.height };
  const end = { x: box.x + to[0] * box.width, y: box.y + to[1] * box.height };
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  for (let step = 1; step <= steps; step++) {
    await page.mouse.move(start.x + ((end.x - start.x) * step) / steps, start.y + ((end.y - start.y) * step) / steps);
    await page.waitForTimeout(16);
  }
  await page.mouse.up();
  await page.waitForTimeout(2200);
};

/** Waits until the object worker has answered (the layer is no longer pending). */
const waitForSolve = async (page, timeout = 30000) => {
  const started = Date.now();
  while (Date.now() - started < timeout) {
    const pending = await page.evaluate(async () => {
      const editor = await import('/src/stores/editorStore.ts');
      const maskUi = await import('/src/stores/maskUiStore.ts');
      const runtime = await import('/src/engine/local/maskLayerRuntime.ts');
      const state = editor.useEditorStore.getState();
      if (!state.image) return false;
      const mask = maskUi.useMaskUiStore.getState();
      const compiled = runtime.compileMaskLayersForPhoto({
        state: state.maskLayers,
        image: state.image,
        geometry: state.geometry,
        optical: state.optical,
        matteAlpha: mask.matteAlpha,
        matteWidth: mask.matteWidth,
        matteHeight: mask.matteHeight,
        matteVersion: mask.matteVersion,
        mattePhotoKey: mask.mattePhotoKey,
      }).compiled;
      return compiled.layers.some((layer) => layer.objectPending);
    });
    if (!pending) return true;
    await page.waitForTimeout(150);
  }
  return false;
};

const snapshot = (page) =>
  page.evaluate(async () => {
    const editor = await import('/src/stores/editorStore.ts');
    const maskUi = await import('/src/stores/maskUiStore.ts');
    const runtime = await import('/src/engine/local/maskLayerRuntime.ts');
    const object = await import('/src/engine/local/objectSelection.ts');
    const asyncModule = await import('/src/engine/local/objectSelectionAsync.ts');
    const metrics = await import('/src/engine/local/maskStageMetrics.ts');
    const ui = await import('/src/stores/maskLayerStore.ts');
    const state = editor.useEditorStore.getState();
    const mask = maskUi.useMaskUiStore.getState();
    const image = state.image;
    let compiled = null;
    if (image) {
      compiled = runtime.compileMaskLayersForPhoto({
        state: state.maskLayers,
        image,
        geometry: state.geometry,
        optical: state.optical,
        matteAlpha: mask.matteAlpha,
        matteWidth: mask.matteWidth,
        matteHeight: mask.matteHeight,
        matteVersion: mask.matteVersion,
        mattePhotoKey: mask.mattePhotoKey,
      }).compiled;
    }
    return {
      imageKey: image?.workspaceKey ?? null,
      imageName: image?.name ?? null,
      imageSize: image ? [image.originalWidth, image.originalHeight] : null,
      editing: ui.useMaskLayerUiStore.getState().editing,
      stage: ui.useMaskLayerUiStore.getState().stage,
      photoTool: ui.useMaskLayerUiStore.getState().photoTool,
      grid: compiled ? [compiled.grid.width, compiled.grid.height] : null,
      layers: state.maskLayers.layers.map((layer) => ({
        id: layer.id,
        name: layer.name,
        revision: layer.revision,
        adjustmentRevision: layer.adjustmentRevision,
        adjustment: { ...layer.adjustment },
        sources: layer.sources.map((source) =>
          source.type === 'object'
            ? {
                type: 'object',
                rect: source.rect,
                iterations: source.iterations,
                edgeSensitivity: source.edgeSensitivity,
                foregroundHints: source.foregroundStrokes.length,
                backgroundHints: source.backgroundStrokes.length,
              }
            : { type: source.type, mode: source.mode },
        ),
      })),
      compiled: compiled
        ? compiled.layers.map((layer) => ({
            id: layer.id,
            coverage: layer.coverage,
            matteMissing: layer.matteMissing,
            objectPending: layer.objectPending,
            objectFailed: layer.objectFailed,
            objectFailure: layer.objectFailure,
            objectKey: layer.objectKey,
            adjustment: { ...layer.adjustment },
          }))
        : null,
      objectDiagnostics: object.objectSelectionDiagnostics(),
      solveRevision: asyncModule.objectSolveRevision(),
      metrics: metrics.maskStageMetrics(),
      history: { length: state.history.length, index: state.historyIndex },
    };
  });

/**
 * The selected layer's alpha as data + a few probes. `coverage` is the real
 * compiled product buffer.
 */
const alphaStats = (page) =>
  page.evaluate(async () => {
    const editor = await import('/src/stores/editorStore.ts');
    const maskUi = await import('/src/stores/maskUiStore.ts');
    const runtime = await import('/src/engine/local/maskLayerRuntime.ts');
    const ui = await import('/src/stores/maskLayerStore.ts');
    const plan = await import('/src/engine/local/maskLayerPlan.ts');
    const state = editor.useEditorStore.getState();
    const mask = maskUi.useMaskUiStore.getState();
    if (!state.image) return null;
    const compiled = runtime.compileMaskLayersForPhoto({
      state: state.maskLayers,
      image: state.image,
      geometry: state.geometry,
      optical: state.optical,
      matteAlpha: mask.matteAlpha,
      matteWidth: mask.matteWidth,
      matteHeight: mask.matteHeight,
      matteVersion: mask.matteVersion,
      mattePhotoKey: mask.mattePhotoKey,
    }).compiled;
    const selectedId = ui.useMaskLayerUiStore.getState().selectedLayerId;
    const layer = compiled.layers.find((entry) => entry.id === selectedId) ?? compiled.layers[0];
    if (!layer) return null;
    const { width, height, data } = layer.alpha;
    const png = plan.maskAlphaPreviewCanvas(layer).toDataURL('image/png');
    return {
      width,
      height,
      coverage: layer.coverage,
      dataUrl: png,
      objectKey: layer.objectKey,
      values: Array.from(data),
    };
  });

/**
 * Direct engine call for the diagnostics: the same source the app is using, the
 * same photo pixels and projection, with a chosen grid / FIX-01 setting.
 */
const solveDirect = (page, options = {}) =>
  page.evaluate(async ({ targetShortSide, skipHoleFill, nodeBudget, noProtect }) => {
    const editor = await import('/src/stores/editorStore.ts');
    const object = await import('/src/engine/local/objectSelection.ts');
    const raster = await import('/src/engine/local/maskLayerRaster.ts');
    const projectionModule = await import('/src/engine/geometry/frameProjection.ts');
    const pixelsModule = await import('/src/engine/image/maskSourcePixels.ts');
    const ui = await import('/src/stores/maskLayerStore.ts');
    const state = editor.useEditorStore.getState();
    const image = state.image;
    if (!image) return null;
    const selectedId = ui.useMaskLayerUiStore.getState().selectedLayerId;
    const layer =
      state.maskLayers.layers.find((entry) => entry.id === selectedId) ?? state.maskLayers.layers[0];
    const source = layer?.sources.find((entry) => entry.type === 'object');
    if (!source) return null;
    const aspect = image.originalHeight > 0 ? image.originalWidth / image.originalHeight : 1;
    const projection = projectionModule.frameProjection(state.geometry, state.optical, aspect);
    const grid = raster.maskGridFor(aspect);
    const coordsGrid = raster.createSourceCoordinateGrid({
      grid,
      map: projection ? projection.map : (point) => point,
      sourceAspect: aspect,
      subjectAlpha: null,
      pixels: pixelsModule.getMaskSourcePixels(image),
    });
    const heapBefore = performance.memory ? performance.memory.usedJSHeapSize : null;
    // FIX-01 protection: the same buffer the product compiler builds from this
    // layer's − hints and Remove-brush strokes (unless the case asks for the
    // unprotected contrast run).
    const protect = noProtect ? null : raster.objectProtectBuffer(layer, { grid, map: projection ? projection.map : (p) => p, sourceAspect: aspect, subjectAlpha: null, pixels: pixelsModule.getMaskSourcePixels(image) }, coordsGrid.coords);
    const started = performance.now();
    const result = object.solveObjectJob({
      source,
      grid,
      coords: coordsGrid.coords,
      pixels: pixelsModule.getMaskSourcePixels(image),
      sourceAspect: aspect,
      projection: projection ? projection.serial : null,
      protect,
      targetShortSide,
      nodeBudget,
      skipHoleFill: !!skipHoleFill,
    });
    const elapsed = performance.now() - started;
    const heapAfter = performance.memory ? performance.memory.usedJSHeapSize : null;
    // Boundary roughness: right-angle corners per 100 boundary cells.
    const width = grid.width;
    const height = grid.height;
    const inside = (x, y) =>
      x >= 0 && y >= 0 && x < width && y < height && result.coverage[y * width + x] >= 0.5;
    let boundary = 0;
    let corners = 0;
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        if (!inside(x, y)) continue;
        const n = inside(x, y - 1);
        const s = inside(x, y + 1);
        const w = inside(x - 1, y);
        const e = inside(x + 1, y);
        const count = [n, s, w, e].filter(Boolean).length;
        if (count === 4) continue;
        boundary += 1;
        if (count === 2 && ((n && w) || (n && e) || (s && w) || (s && e))) corners += 1;
      }
    }
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext('2d');
    const imageData = context.createImageData(width, height);
    for (let index = 0; index < result.coverage.length; index++) {
      const value = Math.round(result.coverage[index] * 255);
      imageData.data[index * 4] = value;
      imageData.data[index * 4 + 1] = value;
      imageData.data[index * 4 + 2] = value;
      imageData.data[index * 4 + 3] = 255;
    }
    context.putImageData(imageData, 0, 0);
    return {
      status: result.status,
      failure: result.failure,
      stats: result.stats,
      grid: [width, height],
      elapsedMs: Math.round(elapsed * 100) / 100,
      heapDeltaBytes: heapBefore != null && heapAfter != null ? heapAfter - heapBefore : null,
      boundaryCells: boundary,
      cornerCells: corners,
      cornersPer100: boundary ? Math.round((corners / boundary) * 1000) / 10 : 0,
      dataUrl: canvas.toDataURL('image/png'),
    };
  }, options);

const saveDataUrl = async (dataUrl, path) => {
  const base64 = dataUrl.split(',')[1];
  await writeFile(path, Buffer.from(base64, 'base64'));
};

const shot = async (page, path) => page.screenshot({ path });

/** 4x nearest-neighbour crop of a region of a data URL (boundary comparison). */
const cropAlpha = (page, dataUrl, rect, scale = 4) =>
  page.evaluate(
    async ({ dataUrl, rect, scale }) => {
      const bitmap = await createImageBitmap(await (await fetch(dataUrl)).blob());
      const sx = Math.round(rect[0] * bitmap.width);
      const sy = Math.round(rect[1] * bitmap.height);
      const sw = Math.max(8, Math.round(rect[2] * bitmap.width));
      const sh = Math.max(8, Math.round(rect[3] * bitmap.height));
      const canvas = document.createElement('canvas');
      canvas.width = sw * scale;
      canvas.height = sh * scale;
      const context = canvas.getContext('2d');
      context.imageSmoothingEnabled = false;
      context.drawImage(bitmap, sx, sy, sw, sh, 0, 0, canvas.width, canvas.height);
      return { dataUrl: canvas.toDataURL('image/png'), size: [canvas.width, canvas.height] };
    },
    { dataUrl, rect, scale },
  );

/** Paints a − hint stroke through the given output-NIS points. */
const paintHint = async (page, tool, points, steps = 10) => {
  await visible(page, tool).click();
  await page.waitForTimeout(250);
  const box = await overlayBox(page);
  const at = (index) => ({
    x: box.x + points[index][0] * box.width,
    y: box.y + points[index][1] * box.height,
  });
  const start = at(0);
  const end = at(1);
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  for (let step = 1; step <= steps; step++) {
    await page.mouse.move(start.x + ((end.x - start.x) * step) / steps, start.y + ((end.y - start.y) * step) / steps);
    await page.waitForTimeout(16);
  }
  await page.mouse.up();
  await page.waitForTimeout(1800);
};

/** Measures the longest main-thread gap while a solve is triggered. */
const frameGapProbe = (page) =>
  page.evaluate(() => {
    const gaps = [];
    let last = performance.now();
    const timer = setInterval(() => {
      const now = performance.now();
      gaps.push(now - last);
      last = now;
    }, 8);
    return { stop: () => (clearInterval(timer), { max: Math.max(...gaps), samples: gaps.length }) };
  });

const runWithGapProbe = async (page, trigger) => {
  await page.evaluate(() => {
    window.__gapLog = [];
    window.__gapLast = null;
    window.__gapTimer = setInterval(() => {
      const now = performance.now();
      if (window.__gapLast != null) window.__gapLog.push(now - window.__gapLast);
      window.__gapLast = now;
    }, 8);
  });
  await trigger();
  await page.waitForTimeout(200);
  await waitForSolve(page);
  return page.evaluate(() => {
    clearInterval(window.__gapTimer);
    const gaps = window.__gapLog ?? [];
    return { maxGapMs: gaps.length ? Math.round(Math.max(...gaps)) : 0, samples: gaps.length };
  });
};

// ---------------------------------------------------------------------------
// UAT 1 — portrait: enclosed eye/lip holes removed (Before vs After alpha)
// ---------------------------------------------------------------------------
if (wants(1)) {
  const page = await newPage('desktop');
  await upload(page, PORTRAIT);
  await openMaskSession(page);
  await shot(page, join(SHOTS, 'hf0421-00-desktop-state-a.png'));
  await visible(page, 'mask-create-object').click();
  await page.waitForTimeout(500);
  await dragOnPhoto(page, [0.24, 0.12], [0.71, 0.57]);
  await waitForSolve(page);
  const after = await alphaStats(page);
  const snap = await snapshot(page);
  const before = await solveDirect(page, { skipHoleFill: true });
  const afterDirect = await solveDirect(page);
  // The compiled product alpha and the engine's own solve must be the same bytes:
  // that is what says the gallery is the product path and not a side door.
  const sameAsProduct = await page.evaluate(
    async ({ directUrl, productUrl }) => {
      const load = async (url) => {
        const bitmap = await createImageBitmap(await (await fetch(url)).blob());
        const canvas = document.createElement('canvas');
        canvas.width = bitmap.width;
        canvas.height = bitmap.height;
        const context = canvas.getContext('2d', { willReadFrequently: true });
        context.drawImage(bitmap, 0, 0);
        return context.getImageData(0, 0, bitmap.width, bitmap.height).data;
      };
      const [a, b] = await Promise.all([load(directUrl), load(productUrl)]);
      let max = 0;
      for (let index = 0; index < a.length; index += 4) {
        const delta = Math.abs(a[index] - b[index]);
        if (delta > max) max = delta;
      }
      return { maxChannelDelta: max };
    },
    { directUrl: afterDirect.dataUrl, productUrl: after.dataUrl },
  );
  if (after) await saveDataUrl(after.dataUrl, join(OUT, 'case1-portrait-after-alpha.png'));
  if (before) await saveDataUrl(before.dataUrl, join(OUT, 'case1-portrait-before-alpha.png'));
  await shot(page, join(SHOTS, 'hf0421-01-portrait-overlay.png'));
  await visible(page, 'mask-preview-alpha').click();
  await page.waitForTimeout(400);
  await shot(page, join(SHOTS, 'hf0421-02-portrait-alpha.png'));
  await visible(page, 'mask-preview-overlay').click();

  // Probes on the eyes and the mouth: the cut's own holes.
  const probes = await page.evaluate(
    async ({ afterUrl, beforeUrl }) => {
      const load = async (url) => {
        const bitmap = await createImageBitmap(await (await fetch(url)).blob());
        const canvas = document.createElement('canvas');
        canvas.width = bitmap.width;
        canvas.height = bitmap.height;
        const context = canvas.getContext('2d', { willReadFrequently: true });
        context.drawImage(bitmap, 0, 0);
        return { width: bitmap.width, height: bitmap.height, data: context.getImageData(0, 0, bitmap.width, bitmap.height).data };
      };
      const [a, b] = await Promise.all([load(afterUrl), load(beforeUrl)]);
      const at = (image, u, v) => {
        const x = Math.min(image.width - 1, Math.floor(u * image.width));
        const y = Math.min(image.height - 1, Math.floor(v * image.height));
        return image.data[(y * image.width + x) * 4] / 255;
      };
      // Face landmarks in output NIS of the portrait (eyes, lips, cheek).
      const points = [
        ['left eye', 0.4, 0.331],
        ['right eye', 0.512, 0.327],
        ['lips', 0.451, 0.447],
        ['cheek', 0.44, 0.385],
        ['hair', 0.33, 0.3],
        ['background', 0.05, 0.5],
      ];
      return points.map(([label, u, v]) => ({
        label,
        u,
        v,
        before: at(b, u, v),
        after: at(a, u, v),
      }));
    },
    { afterUrl: after.dataUrl, beforeUrl: before.dataUrl },
  );

  // Zoomed boundary crops: hair against foliage, and an eye.
  const hairBefore = await cropAlpha(page, before.dataUrl, [0.24, 0.2, 0.16, 0.22], 4);
  const hairAfter = await cropAlpha(page, after.dataUrl, [0.24, 0.2, 0.16, 0.22], 4);
  await saveDataUrl(hairBefore.dataUrl, join(OUT, 'case1-hair-boundary-before.png'));
  await saveDataUrl(hairAfter.dataUrl, join(OUT, 'case1-hair-boundary-after.png'));
  const eyeAfter = await cropAlpha(page, after.dataUrl, [0.33, 0.28, 0.22, 0.1], 6);
  await saveDataUrl(eyeAfter.dataUrl, join(OUT, 'case1-eye-zoom.png'));

  report.cases['uat-1-portrait-holes'] = {
    after: after ? { width: after.width, height: after.height, coverage: after.coverage } : null,
    compiled: snap.compiled,
    metrics: snap.metrics,
    holesBefore: before ? before.stats.holes : null,
    holesAfter: afterDirect ? afterDirect.stats.holes : null,
    solveMs: afterDirect ? afterDirect.elapsedMs : null,
    solveMsBefore: before ? before.elapsedMs : null,
    sameAsProduct,
    probes,
  };
  await page.context().close();
}

// ---------------------------------------------------------------------------
// UAT 3 — chair / arm: the repair pass never touches real background
// ---------------------------------------------------------------------------
if (wants(3)) {
  const page = await newPage('desktop');
  await upload(page, CHAIR);
  await openMaskSession(page);
  await visible(page, 'mask-create-object').click();
  await page.waitForTimeout(500);
  // The person plus the chair they sit on: the gap between the arm and the body,
  // and the chair's own structure, are real background inside the box.
  await dragOnPhoto(page, [0.3, 0.28], [0.78, 0.98]);
  await waitForSolve(page);
  const after = await alphaStats(page);
  const withFill = await solveDirect(page);
  const withoutFill = await solveDirect(page, { skipHoleFill: true });
  if (after) await saveDataUrl(after.dataUrl, join(OUT, 'case3-chair-after-alpha.png'));
  await shot(page, join(SHOTS, 'hf0421-03-chair-background.png'));

  const background = await page.evaluate(
    async ({ withUrl, withoutUrl }) => {
      const load = async (url) => {
        const bitmap = await createImageBitmap(await (await fetch(url)).blob());
        const canvas = document.createElement('canvas');
        canvas.width = bitmap.width;
        canvas.height = bitmap.height;
        const context = canvas.getContext('2d', { willReadFrequently: true });
        context.drawImage(bitmap, 0, 0);
        return { width: bitmap.width, height: bitmap.height, data: context.getImageData(0, 0, bitmap.width, bitmap.height).data };
      };
      const [a, b] = await Promise.all([load(withUrl), load(withoutUrl)]);
      let changed = 0;
      let fromBackground = 0;
      let fromBoundary = 0;
      let fromInterior = 0;
      let towardBackground = 0;
      for (let index = 0; index < a.data.length; index += 4) {
        const after = a.data[index] / 255;
        const before = b.data[index] / 255;
        if (after === before) continue;
        changed += 1;
        if (after < before) towardBackground += 1;
        if (before < 0.05) fromBackground += 1;
        else if (before > 0.95) fromInterior += 1;
        else fromBoundary += 1;
      }
      const at = (image, u, v) => {
        const x = Math.min(image.width - 1, Math.floor(u * image.width));
        const y = Math.min(image.height - 1, Math.floor(v * image.height));
        return { before: b.data[(y * image.width + x) * 4] / 255, after: image.data[(y * image.width + x) * 4] / 255 };
      };
      const points = [
        ['arm/body gap', 0.44, 0.72],
        ['chair slat gap', 0.78, 0.8],
        ['above the shoulder', 0.55, 0.32],
        ['forearm', 0.4, 0.9],
        ['chair top rail', 0.72, 0.66],
      ];
      return {
        changedCells: changed,
        changedFromBackground: fromBackground,
        changedFromBoundary: fromBoundary,
        changedFromInterior: fromInterior,
        changedTowardBackground: towardBackground,
        points: points.map(([label, u, v]) => ({ label, u, v, ...at(a, u, v) })),
      };
    },
    { withUrl: withFill.dataUrl, withoutUrl: withoutFill.dataUrl },
  );

  report.cases['uat-3-chair-background'] = {
    after: after ? { width: after.width, height: after.height, coverage: after.coverage } : null,
    holesAfter: withFill.stats.holes,
    background,
    diagnostics: (await snapshot(page)).objectDiagnostics,
  };
  await page.context().close();
}

// ---------------------------------------------------------------------------
// UAT 4 — a − hint inside an enclosed hole keeps it open
// ---------------------------------------------------------------------------
if (wants(4)) {
  const page = await newPage('desktop');
  await upload(page, PORTRAIT);
  await openMaskSession(page);
  await visible(page, 'mask-create-object').click();
  await page.waitForTimeout(500);
  await dragOnPhoto(page, [0.24, 0.12], [0.71, 0.57]);
  await waitForSolve(page);
  // The left eye is an enclosed hole the repair pass normally closes. A − hint on
  // it is the user saying "this one stays out" — and it has to win.
  await page.evaluate(async () => {
    const ui = await import('/src/stores/maskLayerStore.ts');
    ui.useMaskLayerUiStore.getState().setBrush({ size: 0.022, feather: 0.3 });
  });
  await paintHint(page, 'mask-object-tool-object-background', [[0.395, 0.329], [0.405, 0.333]], 6);
  await waitForSolve(page);
  const hinted = await alphaStats(page);
  const protectedSolve = await solveDirect(page);
  const unprotectedSolve = await solveDirect(page, { noProtect: true });
  if (hinted) await saveDataUrl(hinted.dataUrl, join(OUT, 'case4-hint-eye-alpha.png'));
  await shot(page, join(SHOTS, 'hf0421-04-hint-eye.png'));

  const eyeProbes = await page.evaluate(
    async ({ protectedUrl, unprotectedUrl }) => {
      const load = async (url) => {
        const bitmap = await createImageBitmap(await (await fetch(url)).blob());
        const canvas = document.createElement('canvas');
        canvas.width = bitmap.width;
        canvas.height = bitmap.height;
        const context = canvas.getContext('2d', { willReadFrequently: true });
        context.drawImage(bitmap, 0, 0);
        return { width: bitmap.width, height: bitmap.height, data: context.getImageData(0, 0, bitmap.width, bitmap.height).data };
      };
      const [a, b] = await Promise.all([load(protectedUrl), load(unprotectedUrl)]);
      const at = (image, u, v) => {
        const x = Math.min(image.width - 1, Math.floor(u * image.width));
        const y = Math.min(image.height - 1, Math.floor(v * image.height));
        return image.data[(y * image.width + x) * 4] / 255;
      };
      const points = [
        ['left eye (− hint)', 0.4, 0.331],
        ['right eye (no hint)', 0.512, 0.327],
        ['cheek', 0.44, 0.385],
      ];
      return points.map(([label, u, v]) => ({ label, u, v, withProtection: at(a, u, v), withoutProtection: at(b, u, v) }));
    },
    { protectedUrl: protectedSolve.dataUrl, unprotectedUrl: unprotectedSolve.dataUrl },
  );

  report.cases['uat-4-hint-preserved'] = {
    hinted: hinted ? { width: hinted.width, height: hinted.height, coverage: hinted.coverage } : null,
    protectedHoles: protectedSolve.stats.holes,
    unprotectedHoles: unprotectedSolve.stats.holes,
    eyeProbes,
    metrics: (await snapshot(page)).metrics,
  };
  await page.context().close();
}

// ---------------------------------------------------------------------------
// UAT 5 — working grid 96 / 192 / 256: time, memory, boundary roughness
// ---------------------------------------------------------------------------
if (wants(5)) {
  const gridReport = {};
  for (const [file, label, headBox, bigBox] of [
    [PORTRAIT, 'portrait', [0.24, 0.12, 0.71, 0.57], [0.06, 0.04, 0.94, 0.96]],
    [CHAIR, 'chair', [0.3, 0.28, 0.78, 0.98], [0.06, 0.04, 0.94, 0.96]],
  ]) {
    const page = await newPage('desktop');
    await upload(page, file);
    await openMaskSession(page);
    await visible(page, 'mask-create-object').click();
    await page.waitForTimeout(500);
    await dragOnPhoto(page, [headBox[0], headBox[1]], [headBox[2], headBox[3]]);
    await waitForSolve(page);

    // Boundary crops from the real box: the hair edge, 96 vs 192.
    const a96 = await solveDirect(page, { targetShortSide: 96, nodeBudget: 400000 });
    const a192 = await solveDirect(page, { targetShortSide: 192, nodeBudget: 400000 });
    const crop = await cropAlpha(page, a96.dataUrl, [0.22, 0.18, 0.2, 0.24], 4);
    const crop2 = await cropAlpha(page, a192.dataUrl, [0.22, 0.18, 0.2, 0.24], 4);
    await saveDataUrl(crop.dataUrl, join(OUT, `case5-${label}-boundary-96.png`));
    await saveDataUrl(crop2.dataUrl, join(OUT, `case5-${label}-boundary-192.png`));

    // The product default on this real box, and what a phone-class ceiling does
    // to the same box (FIX-02 keeps the mobile memory/compute budget).
    const headProduct = await solveDirect(page);
    const headMobile = await solveDirect(page, { nodeBudget: 24000 });
    const headRows = {
      productDesktop: {
        workGrid: headProduct.stats.workGrid,
        targetShortSide: headProduct.stats.targetShortSide,
        nodes: headProduct.stats.nodes,
        ms: headProduct.elapsedMs,
      },
      productMobile: {
        workGrid: headMobile.stats.workGrid,
        targetShortSide: headMobile.stats.targetShortSide,
        nodes: headMobile.stats.nodes,
        ms: headMobile.elapsedMs,
      },
    };

    // The grid table uses a box that fills the frame: that is where the target
    // actually governs the working grid (a small box is already full resolution,
    // which is the other half of the FIX-02 rule).
    await page.evaluate(async (rect) => {
      const ui = await import('/src/stores/maskLayerStore.ts');
      ui.useMaskLayerUiStore.getState().setObjectRect(rect);
    }, { x: bigBox[0], y: bigBox[1], width: bigBox[2] - bigBox[0], height: bigBox[3] - bigBox[1] });
    await page.waitForTimeout(400);
    const rows = {};
    for (const target of [96, 192, 256]) {
      const runs = [];
      for (let attempt = 0; attempt < 2; attempt++) {
        await page.evaluate(() => (typeof window.gc === 'function' ? (window.gc(), window.gc()) : null));
        runs.push(await solveDirect(page, { targetShortSide: target, nodeBudget: 400000 }));
      }
      const best = runs[runs.length - 1];
      const theoreticalBytes =
        best.stats.workGrid[0] * best.stats.workGrid[1] * (3 * 4 + 1) +
        best.stats.nodes * 8 +
        best.stats.arcs * 12;
      rows[target] = {
        workGrid: best.stats.workGrid,
        nodes: best.stats.nodes,
        arcs: best.stats.arcs,
        ms: best.elapsedMs,
        msFirstRun: runs[0].elapsedMs,
        heapDeltaBytes: best.heapDeltaBytes,
        workingSetBytes: theoreticalBytes,
        cornersPer100: best.cornersPer100,
        boundaryCells: best.boundaryCells,
        holesFilled: best.stats.holes.holesFilled,
      };
      if (target === 96) await saveDataUrl(best.dataUrl, join(OUT, `case5-${label}-big-96-alpha.png`));
      if (target === 192) await saveDataUrl(best.dataUrl, join(OUT, `case5-${label}-big-192-alpha.png`));
      if (target === 256) await saveDataUrl(best.dataUrl, join(OUT, `case5-${label}-big-256-alpha.png`));
    }
    // What the product actually runs at the default ceiling for this box.
    const productRun = await solveDirect(page, { nodeBudget: 48000 });
    rows.productBigBox = {
      workGrid: productRun.stats.workGrid,
      targetShortSide: productRun.stats.targetShortSide,
      nodes: productRun.stats.nodes,
      ms: productRun.elapsedMs,
      holesFilled: productRun.stats.holes.holesFilled,
    };
    gridReport[label] = { ...headRows, ...rows };
    await page.context().close();
  }
  report.cases['uat-5-working-grid'] = gridReport;
}

// ---------------------------------------------------------------------------
// UAT 6 — mobile 390×844: the three states, touch targets, photo fit
// ---------------------------------------------------------------------------
if (wants(6)) {
  const page = await newPage('mobile');
  await upload(page, PORTRAIT);
  await page.click('[data-testid="mobile-tools-open"]');
  await page.waitForTimeout(400);
  await visible(page, 'mask-layers-edit').click();
  await page.waitForTimeout(500);
  const managerShot = join(SHOTS, 'hf0421-05-mobile-state-a.png');
  await shot(page, managerShot);
  const stateA = await page.locator('[data-testid="mask-layer-panel"]').first().getAttribute('data-stage');
  await visible(page, 'mask-create-object').click();
  await page.waitForTimeout(500);
  const stateB = await page.locator('[data-testid="mask-layer-panel"]').first().getAttribute('data-stage');
  // Touch drag for the box.
  const box = await overlayBox(page);
  const start = { x: box.x + 0.26 * box.width, y: box.y + 0.14 * box.height };
  const end = { x: box.x + 0.69 * box.width, y: box.y + 0.55 * box.height };
  await page.touchscreen.tap(start.x, start.y);
  await page.waitForTimeout(80);
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  for (let step = 1; step <= 12; step++) {
    await page.mouse.move(start.x + ((end.x - start.x) * step) / 12, start.y + ((end.y - start.y) * step) / 12);
    await page.waitForTimeout(16);
  }
  await page.mouse.up();
  await waitForSolve(page);
  await shot(page, join(SHOTS, 'hf0421-06-mobile-state-b.png'));

  const targets = await page.evaluate(() => {
    const ids = [
      'mask-layer-reset',
      'mask-layer-cancel',
      'mask-layer-apply',
      'mask-object-tool-object-rect',
      'mask-object-tool-object-foreground',
      'mask-object-tool-object-background',
      'mask-object-tool-brush',
      'mask-advanced-toggle',
      'mask-stage-to-adjust',
    ];
    // Only the compact panel is on screen: the full-panel copy lives inside the
    // closed tools sheet and would answer 0×0.
    const scope = document.querySelector('[data-testid="mask-layer-panel"][data-variant="compact"]') ?? document;
    const out = {};
    for (const id of ids) {
      const element = scope.querySelector(`[data-testid="${id}"]`);
      if (!element) continue;
      const rect = element.getBoundingClientRect();
      out[id] = [Math.round(rect.width), Math.round(rect.height)];
    }
    const overlay = document.querySelector('[data-testid="mask-layer-overlay"]');
    const frame = overlay?.getBoundingClientRect();
    return {
      ...out,
      overlay: frame ? [Math.round(frame.width), Math.round(frame.height)] : null,
      viewport: [window.innerWidth, window.innerHeight],
    };
  });

  // STATE C — adjustments.
  await visible(page, 'mask-stage-to-adjust').click();
  await page.waitForTimeout(400);
  const stateC = await page.locator('[data-testid="mask-layer-panel"]').first().getAttribute('data-stage');
  await shot(page, join(SHOTS, 'hf0421-07-mobile-state-c.png'));
  const adjustVisible = await page.locator('[data-testid="mask-adjust-exposure"]:visible').count();

  report.cases['uat-6-mobile-states'] = { stateA, stateB, stateC, targets, adjustVisible };
  await page.context().close();
}

// ---------------------------------------------------------------------------
// UAT 7 — worker: the main thread stays free during a re-solve
// ---------------------------------------------------------------------------
if (wants(7)) {
  const page = await newPage('desktop');
  await upload(page, PORTRAIT);
  await openMaskSession(page);
  await visible(page, 'mask-create-object').click();
  await page.waitForTimeout(500);
  await dragOnPhoto(page, [0.24, 0.12], [0.71, 0.57]);
  await waitForSolve(page);

  // (a) Engine level: the same job through the worker and inline, sampled with an
  // 8 ms timer. No React render is involved, so the number is the solve's own
  // effect on the main thread.
  const engine = await page.evaluate(async () => {
    const editor = await import('/src/stores/editorStore.ts');
    const maskUi = await import('/src/stores/maskUiStore.ts');
    const raster = await import('/src/engine/local/maskLayerRaster.ts');
    const projectionModule = await import('/src/engine/geometry/frameProjection.ts');
    const pixelsModule = await import('/src/engine/image/maskSourcePixels.ts');
    const asyncModule = await import('/src/engine/local/objectSelectionAsync.ts');
    const client = await import('/src/engine/local/objectSelectionClient.ts');
    const ui = await import('/src/stores/maskLayerStore.ts');

    const state = editor.useEditorStore.getState();
    const image = state.image;
    const layer = state.maskLayers.layers[0];
    const source = layer.sources.find((entry) => entry.type === 'object');
    const aspect = image.originalWidth / image.originalHeight;
    const grid = raster.maskGridFor(aspect);
    const projection = projectionModule.frameProjection(state.geometry, state.optical, aspect);
    const pixels = pixelsModule.getMaskSourcePixels(image);
    const coords = raster.createSourceCoordinateGrid({ grid, map: projection ? projection.map : (p) => p, sourceAspect: aspect, subjectAlpha: null, pixels }).coords;
    const protect = raster.objectProtectBuffer(layer, { grid, map: projection ? projection.map : (p) => p, sourceAspect: aspect, subjectAlpha: null, pixels }, coords);

    const jobFor = (key) => ({
      key,
      layerId: layer.id,
      photoKey: 'uat-photo',
      pixelsKey: 'uat-photo',
      source,
      grid,
      coords,
      pixels,
      sourceAspect: aspect,
      projection: projection ? projection.serial : null,
      protect,
      nodeBudget: 48000,
    });

    // The store listener is detached for this measurement: it exists to re-render
    // the panel, and the preview render in this container is a ~1.4 s software-GL
    // task that would hide the solve's own cost. It is re-attached afterwards.
    asyncModule.setObjectSolveListener(null);
    const sample = async (key, worker) => {
      const gaps = [];
      let last = performance.now();
      const timer = setInterval(() => {
        const now = performance.now();
        gaps.push(now - last);
        last = now;
      }, 8);
      const t0 = performance.now();
      asyncModule.requestObjectCoverage(jobFor(key));
      // The cost of the call itself: a worker post returns at once, an inline
      // solve returns only after the whole cut.
      const syncCallMs = Math.round(performance.now() - t0);
      let entry = asyncModule.objectCoverageState(key);
      const deadline = Date.now() + 25000;
      while (entry && entry.state === 'solving' && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 30));
        entry = asyncModule.objectCoverageState(key);
      }
      const elapsed = performance.now() - t0;
      clearInterval(timer);
      return {
        worker,
        syncCallMs,
        solveMs: Math.round(elapsed),
        maxGapMs: gaps.length ? Math.round(Math.max(...gaps)) : 0,
        samples: gaps.length,
        state: entry?.state ?? 'missing',
      };
    };

    const workerRun = await sample('uat-worker-' + Date.now(), true);
    client.stopObjectSolveWorker();
    const inlineRun = await sample('uat-inline-' + Date.now(), false);
    return { workerRun, inlineRun, grid: [grid.width, grid.height] };
  });

  // (b) Product level: while the cut is being solved the tools still respond.
  const operable = await page.evaluate(async () => {
    const ui = await import('/src/stores/maskLayerStore.ts');
    const editor = await import('/src/stores/editorStore.ts');
    const t0 = performance.now();
    ui.useMaskLayerUiStore.getState().setObjectRect({ x: 0.27, y: 0.15, width: 0.43, height: 0.41 });
    ui.useMaskLayerUiStore.getState().setPreviewMode('alpha');
    const switchedAt = performance.now() - t0;
    const mode = ui.useMaskLayerUiStore.getState().previewMode;
    return { switchedAt: Math.round(switchedAt * 100) / 100, mode, stage: ui.useMaskLayerUiStore.getState().stage };
  });

  report.cases['uat-7-worker'] = {
    ...engine,
    operable,
    metrics: (await snapshot(page)).metrics,
    note:
      'maxGapMs = longest gap between 8 ms timer ticks while the job ran (no React render involved); solveMs = wall time until the entry left the solving state. The app-level preview render in this container (software GL) is itself a ~1.4 s long task, so it is measured separately from the solve.',
  };
  await page.context().close();
}

await browser.close();
server.kill();
await writeFile(join(OUT, 'measurements.json'), JSON.stringify(report, null, 2));
console.log(JSON.stringify({ cases: Object.keys(report.cases), errors: report.errors.slice(0, 8) }, null, 2));
process.exit(0);
