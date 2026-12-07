/**
 * WO-HF-04.3 — Semantic Segmentation UAT, against the real app.
 *
 * Everything goes through the product: the photo is opened with the workspace
 * file input, the mask session and the Semantic tool are the real buttons of the
 * three-state editor, the categories are the real chips, the scene labels are the
 * shipped 24 MB graph running in the semantic worker (WASM), the "After" alpha is
 * the compiled layer the renderer and the exporter both read, and the exports are
 * the same `prepareExportImage` call the Export dialog makes.
 *
 *   node tools/qa/hf043-uat.mjs --out docs/uat/hf-04/assets/hf043 \
 *        --shots /workspace/downloads/agpilot0007-hf043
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

const BASE = arg('base', 'http://127.0.0.1:5198');
const OUT = resolve(arg('out', 'docs/uat/hf-04/assets/hf043'));
const SHOTS = resolve(arg('shots', '/workspace/downloads/agpilot0007-hf043'));
const LANDSCAPE = resolve(arg('landscape', 'docs/uat/hf-04/assets/case-b-01-original.png'));
const PORTRAIT = resolve(arg('portrait', 'docs/uat/hf-04/assets/case-a-01-original.png'));
/** Real park/forest photo already in the repo (HF-02 case 1); its scene is 45 % tree. */
const PARK = resolve(arg('park', 'docs/hf-02/assets/source/case1-person-chair.jpg'));
const PORT = Number(new URL(BASE).port);
const ONLY = (arg('only', '') || '').toLowerCase();
const wants = (n) => !ONLY || ONLY.split(',').includes(String(n));

await mkdir(OUT, { recursive: true });
await mkdir(SHOTS, { recursive: true });

const server = spawn('node_modules/.bin/vite', ['--port', String(PORT), '--strictPort', '--host', '127.0.0.1'], {
  cwd: resolve('.'),
  stdio: 'ignore',
});
let serverUp = false;
for (let attempt = 0; attempt < 80; attempt++) {
  try {
    if ((await fetch(`${BASE}/`)).ok) {
      serverUp = true;
      break;
    }
  } catch {
    /* not up yet */
  }
  await delay(500);
}
if (!serverUp) throw new Error(`vite did not answer on ${BASE} — is the port already in use?`);

const browser = await chromium.launch({
  args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu', '--enable-precise-memory-info'],
});
const report = { generatedAt: new Date().toISOString(), cases: {}, errors: [] };
try {
  const previous = JSON.parse(await readFile(join(OUT, 'measurements.json'), 'utf8'));
  if (previous && typeof previous === 'object' && previous.cases) report.cases = previous.cases;
} catch {
  /* first run */
}

const visible = (page, testId) => page.locator(`[data-testid="${testId}"]:visible`).first();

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

const upload = async (page, file) => {
  // A case that runs alone starts on the home screen; a later case finds the
  // editor still open, so go back to the importer first.
  if ((await page.locator('[data-testid="home-file-input"]').count()) === 0) {
    await page.goto(`${BASE}/`, { waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(700);
  }
  await page.setInputFiles('[data-testid="home-file-input"]', file);
  await page.waitForSelector('[data-testid="image-workspace"]', { timeout: 90000 });
  await page.waitForTimeout(2200);
};

const openMaskSession = async (page, mobile = false) => {
  if (mobile) {
    await page.click('[data-testid="mobile-tools-open"]');
    await page.waitForTimeout(500);
  }
  await visible(page, 'mask-layers-edit').scrollIntoViewIfNeeded().catch(() => {});
  await visible(page, 'mask-layers-edit').click();
  await page.waitForTimeout(500);
};

/** Compiles the product's own layer state and reports it. */
const snapshot = (page) =>
  page.evaluate(async () => {
    const editor = await import('/src/stores/editorStore.ts');
    const maskUi = await import('/src/stores/maskUiStore.ts');
    const runtime = await import('/src/engine/local/maskLayerRuntime.ts');
    const asyncModule = await import('/src/engine/local/semanticSolveAsync.ts');
    const ui = await import('/src/stores/maskLayerStore.ts');
    const state = editor.useEditorStore.getState();
    const mask = maskUi.useMaskUiStore.getState();
    const image = state.image;
    const started = performance.now();
    const compiled = image
      ? runtime.compileMaskLayersForPhoto({
          state: state.maskLayers,
          image,
          geometry: state.geometry,
          optical: state.optical,
          matteAlpha: mask.matteAlpha,
          matteWidth: mask.matteWidth,
          matteHeight: mask.matteHeight,
          matteVersion: mask.matteVersion,
          mattePhotoKey: mask.mattePhotoKey,
        }).compiled
      : null;
    const compileMs = performance.now() - started;
    const selectedId = ui.useMaskLayerUiStore.getState().selectedLayerId;
    const layer = state.maskLayers.layers.find((entry) => entry.id === selectedId) ?? state.maskLayers.layers[0];
    const compiledLayer = compiled?.layers.find((entry) => entry.id === layer?.id) ?? null;
    const entry = compiledLayer?.semanticKey ? asyncModule.semanticCoverageState(compiledLayer.semanticKey) : null;
    const classMeans = entry?.maps
      ? Object.fromEntries(
          Object.entries(entry.maps).map(([id, map]) => {
            let sum = 0;
            for (let index = 0; index < map.length; index++) sum += map[index];
            return [id, Math.round((sum / map.length) * 1000) / 1000];
          }),
        )
      : null;
    return {
      imageKey: image?.workspaceKey ?? null,
      imageSize: image ? [image.originalWidth, image.originalHeight] : null,
      stage: ui.useMaskLayerUiStore.getState().stage,
      grid: compiled ? [compiled.grid.width, compiled.grid.height] : null,
      compileMs: Math.round(compileMs * 10) / 10,
      layers: state.maskLayers.layers.map((entry) => ({
        id: entry.id,
        name: entry.name,
        adjustment: { ...entry.adjustment },
        revision: entry.revision,
        adjustmentRevision: entry.adjustmentRevision,
        sources: entry.sources.map((source) =>
          source.type === 'semantic'
            ? {
                type: 'semantic',
                classes: source.classes,
                confidence: source.confidence,
                softness: source.softness,
                perClass: source.perClass,
                mode: source.mode,
              }
            : { type: source.type, mode: source.mode },
        ),
      })),
      compiled: compiled
        ? compiled.layers.map((entry) => ({
            id: entry.id,
            coverage: entry.coverage,
            semanticPending: entry.semanticPending,
            semanticFailed: entry.semanticFailed,
            semanticFailure: entry.semanticFailure,
            semanticKey: entry.semanticKey,
            alphaKey: entry.alphaKey,
          }))
        : null,
      semantic: entry
        ? { state: entry.state, stats: entry.stats, failure: entry.failure, message: entry.message }
        : null,
      classMeans,
      uiNotice: ui.useMaskLayerUiStore.getState().notice,
      history: { length: state.history.length, index: state.historyIndex },
    };
  });

/** Waits until the worker has answered for the selected layer. */
const waitForSemantic = async (page, timeout = 120000) => {
  const started = Date.now();
  while (Date.now() - started < timeout) {
    const state = await page.evaluate(async () => {
      const editor = await import('/src/stores/editorStore.ts');
      const maskUi = await import('/src/stores/maskUiStore.ts');
      const runtime = await import('/src/engine/local/maskLayerRuntime.ts');
      const editorState = editor.useEditorStore.getState();
      if (!editorState.image) return 'no-image';
      const mask = maskUi.useMaskUiStore.getState();
      const compiled = runtime.compileMaskLayersForPhoto({
        state: editorState.maskLayers,
        image: editorState.image,
        geometry: editorState.geometry,
        optical: editorState.optical,
        matteAlpha: mask.matteAlpha,
        matteWidth: mask.matteWidth,
        matteHeight: mask.matteHeight,
        matteVersion: mask.matteVersion,
        mattePhotoKey: mask.mattePhotoKey,
      }).compiled;
      const layer = compiled.layers[0];
      if (!layer) return 'no-layer';
      if (layer.semanticPending) return 'pending';
      if (layer.semanticFailed) return `failed:${layer.semanticFailure}`;
      return 'ready';
    });
    if (state !== 'pending' && state !== 'no-layer') return { state, waitedMs: Date.now() - started };
    await page.waitForTimeout(250);
  }
  return { state: 'timeout', waitedMs: Date.now() - started };
};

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
    const png = plan.maskAlphaPreviewCanvas(layer).toDataURL('image/png');
    // Probes: the four corners and the centre of the grid, as coverage.
    const { width, height, data } = layer.alpha;
    const at = (u, v) => data[Math.min(height - 1, Math.floor(v * height)) * width + Math.min(width - 1, Math.floor(u * width))];
    return {
      width,
      height,
      coverage: layer.coverage,
      dataUrl: png,
      alphaKey: layer.alphaKey,
      semanticKey: layer.semanticKey,
      probes: {
        'top centre': at(0.5, 0.03),
        'top right': at(0.95, 0.05),
        'middle': at(0.5, 0.5),
        'bottom centre': at(0.5, 0.95),
        'bottom left': at(0.05, 0.9),
      },
    };
  });

const saveDataUrl = async (dataUrl, path) => {
  const base64 = dataUrl.split(',')[1];
  await writeFile(path, Buffer.from(base64, 'base64'));
};

const shot = async (page, path) => page.screenshot({ path });

/** The Export dialog's own call, once with the layers and once without. */
const runExport = async (page, { active, targetWidth } = { active: true, targetWidth: 0 }) =>
  page.evaluate(
    async ({ active, targetWidth }) => {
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
        ? state.maskLayers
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
          adjustment: layer.adjustment,
        })),
        stageGroups: plan.planMaskLayerStage(compiled, 256, 256)?.groups.length ?? 0,
      };
    },
    { active, targetWidth: targetWidth ?? 0 },
  );

/** Splits the on/off export difference by mask coverage (0–255 scale). */
const compareExports = async (page, aUrl, bUrl, alphaUrl) =>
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
      let alphaData = null;
      if (alpha) {
        const alphaCanvas = document.createElement('canvas');
        alphaCanvas.width = a.width;
        alphaCanvas.height = a.height;
        const alphaContext = alphaCanvas.getContext('2d', { willReadFrequently: true });
        alphaContext.imageSmoothingEnabled = true;
        alphaContext.drawImage(alpha, 0, 0, a.width, a.height);
        alphaData = alphaContext.getImageData(0, 0, a.width, a.height).data;
      }
      let insideSum = 0;
      let insideCount = 0;
      let outsideSum = 0;
      let outsideCount = 0;
      let maxInside = 0;
      let maxOutside = 0;
      let changed = 0;
      for (let index = 0; index < first.length; index += 4) {
        const delta =
          (Math.abs(first[index] - second[index]) +
            Math.abs(first[index + 1] - second[index + 1]) +
            Math.abs(first[index + 2] - second[index + 2])) /
          3;
        if (delta > 0.5) changed += 1;
        const coverage = alphaData ? alphaData[index] / 255 : 0;
        if (coverage >= 0.6) {
          insideSum += delta;
          insideCount += 1;
          if (delta > maxInside) maxInside = delta;
        } else if (coverage <= 0.02) {
          outsideSum += delta;
          outsideCount += 1;
          if (delta > maxOutside) maxOutside = delta;
        }
      }
      return {
        size: [a.width, a.height],
        changedPixels: changed,
        inside: { meanDelta: insideCount ? insideSum / insideCount : 0, maxDelta: maxInside, pixels: insideCount },
        outside: { meanDelta: outsideCount ? outsideSum / outsideCount : 0, maxDelta: maxOutside, pixels: outsideCount },
      };
    },
    { aUrl, bUrl, alphaUrl },
  );

/** Resamples two exports to the smaller size and reports the mean delta. */
const compareScale = async (page, aUrl, bUrl) =>
  page.evaluate(
    async ({ aUrl, bUrl }) => {
      const load = async (url) => createImageBitmap(await (await fetch(url)).blob());
      const [a, b] = await Promise.all([load(aUrl), load(bUrl)]);
      const width = Math.min(a.width, b.width);
      const height = Math.min(a.height, b.height);
      const draw = (bitmap) => {
        const canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = height;
        const context = canvas.getContext('2d', { willReadFrequently: true });
        context.imageSmoothingEnabled = true;
        context.drawImage(bitmap, 0, 0, width, height);
        return context.getImageData(0, 0, width, height).data;
      };
      const first = draw(a);
      const second = draw(b);
      let sum = 0;
      let max = 0;
      for (let index = 0; index < first.length; index += 4) {
        const delta =
          (Math.abs(first[index] - second[index]) +
            Math.abs(first[index + 1] - second[index + 1]) +
            Math.abs(first[index + 2] - second[index + 2])) /
          3;
        sum += delta;
        if (delta > max) max = delta;
      }
      return { size: [width, height], meanDelta: sum / (first.length / 4), maxDelta: max };
    },
    { aUrl, bUrl },
  );

const setRange = async (page, testId, value) => {
  await page.locator(`[data-testid="${testId}"]:visible`).first().evaluate((element, next) => {
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
    setter.call(element, String(next));
    element.dispatchEvent(new Event('input', { bubbles: true }));
    element.dispatchEvent(new Event('change', { bubbles: true }));
  }, value);
  await page.waitForTimeout(250);
};

const toggleCategory = async (page, id) => {
  await visible(page, `mask-semantic-class-${id}`).click();
  await page.waitForTimeout(350);
};

const goToAdjust = async (page) => {
  await visible(page, 'mask-stage-to-adjust').click();
  await page.waitForTimeout(350);
};

const goToRefine = async (page) => {
  await visible(page, 'mask-stage-to-refine').click();
  await page.waitForTimeout(350);
};

const applyMasks = async (page) => {
  await visible(page, 'mask-layer-apply').click();
  await page.waitForTimeout(500);
};

/** Creates a Semantic layer, picks categories, waits for the worker. */
const createSemantic = async (page, { categories = ['sky'], drop = [], mobile = false } = {}) => {
  const started = Date.now();
  await openMaskSession(page, mobile);
  await visible(page, 'mask-create-semantic').click();
  await page.waitForTimeout(500);
  for (const id of categories) {
    const pressed = await visible(page, `mask-semantic-class-${id}`).getAttribute('aria-pressed');
    if (pressed !== 'true') await toggleCategory(page, id);
  }
  for (const id of drop) {
    const pressed = await visible(page, `mask-semantic-class-${id}`).getAttribute('aria-pressed');
    if (pressed === 'true') await toggleCategory(page, id);
  }
  const result = await waitForSemantic(page);
  return { ...result, totalMs: Date.now() - started };
};

const base = await newPage('desktop');

// ---------------------------------------------------------------------------
// 1 — Sky + Temperature / Exposure (Braies lake)
// ---------------------------------------------------------------------------
if (wants(1)) {
  await upload(base, LANDSCAPE);
  const created = await createSemantic(base);
  const afterSolve = await snapshot(base);
  // Semantic re-compile cost with the class maps already in memory (no model).
  const recompile = await base.evaluate(async () => {
    const runtime = await import('/src/engine/local/maskLayerRuntime.ts');
    const editor = await import('/src/stores/editorStore.ts');
    const maskUi = await import('/src/stores/maskUiStore.ts');
    runtime.resetMaskLayerRuntimeCache();
    const state = editor.useEditorStore.getState();
    const mask = maskUi.useMaskUiStore.getState();
    const times = [];
    for (let run = 0; run < 3; run++) {
      runtime.resetMaskLayerRuntimeCache();
      const started = performance.now();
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
      times.push({ ms: Math.round((performance.now() - started) * 10) / 10, coverage: compiled.layers[0]?.coverage });
    }
    return times;
  });
  await shot(base, join(SHOTS, 'hf043-01-sky-overlay.png'));
  await visible(base, 'mask-preview-alpha').click();
  await base.waitForTimeout(400);
  const alpha = await alphaStats(base);
  if (alpha) await saveDataUrl(alpha.dataUrl, join(OUT, 'case1-sky-alpha-384.png'));
  await shot(base, join(OUT, 'case1-sky-alpha-ui.png'));
  await visible(base, 'mask-preview-overlay').click();
  await base.waitForTimeout(300);

  await goToAdjust(base);
  await setRange(base, 'mask-adjust-temperature', 32);
  await setRange(base, 'mask-adjust-exposure', 0.45);
  await base.waitForTimeout(500);
  await shot(base, join(SHOTS, 'hf043-02-sky-temperature-exposure.png'));
  await goToRefine(base);
  await visible(base, 'mask-preview-off').click();
  await base.waitForTimeout(400);
  await shot(base, join(OUT, 'case1-sky-result-preview.png'));
  await visible(base, 'mask-preview-overlay').click();
  await applyMasks(base);

  const on = await runExport(base, { active: true });
  const off = await runExport(base, { active: false });
  if (on.png) await saveDataUrl(on.png, join(OUT, 'case1-sky-export.png'));
  if (on.alpha) await saveDataUrl(on.alpha, join(OUT, 'case1-sky-export-alpha.png'));
  report.cases['hf043-1-sky'] = {
    created,
    recompile,
    solved: afterSolve.semantic,
    structure: {
      grid: afterSolve.grid,
      layers: afterSolve.layers,
      compiled: afterSolve.compiled,
      compileMs: afterSolve.compileMs,
    },
    alpha: alpha
      ? { width: alpha.width, height: alpha.height, coverage: alpha.coverage, probes: alpha.probes }
      : null,
    export: { size: [on.width, on.height], bytes: on.bytes, layers: on.layers, stageGroups: on.stageGroups },
    delta: await compareExports(base, off.png, on.png, on.alpha),
  };
  console.log('case 1', JSON.stringify(report.cases['hf043-1-sky']).slice(0, 600));
}

// ---------------------------------------------------------------------------
// 2 — Multi-class: Vegetation + Water (the same lake)
// ---------------------------------------------------------------------------
if (wants(2)) {
  await upload(base, LANDSCAPE);
  const created = await createSemantic(base, { categories: ['water'], drop: [] });
  await shot(base, join(SHOTS, 'hf043-03-sky-water-multiclass.png'));
  await visible(base, 'mask-preview-alpha').click();
  await base.waitForTimeout(400);
  const alpha = await alphaStats(base);
  if (alpha) await saveDataUrl(alpha.dataUrl, join(OUT, 'case2-vegetation-water-alpha.png'));
  await visible(base, 'mask-preview-overlay').click();
  await base.waitForTimeout(300);
  const solved = await snapshot(base);

  await goToAdjust(base);
  await setRange(base, 'mask-adjust-saturation', 38);
  await base.waitForTimeout(400);
  await goToRefine(base);
  await visible(base, 'mask-preview-off').click();
  await base.waitForTimeout(400);
  await shot(base, join(OUT, 'case2-multiclass-result.png'));
  await visible(base, 'mask-preview-overlay').click();
  await applyMasks(base);
  const on = await runExport(base, { active: true });
  const off = await runExport(base, { active: false });
  if (on.png) await saveDataUrl(on.png, join(OUT, 'case2-multiclass-export.png'));
  report.cases['hf043-2-multiclass'] = {
    created,
    solved: solved.semantic,
    classMeans: solved.classMeans,
    structure: { layers: solved.layers, compiled: solved.compiled },
    alpha: alpha ? { coverage: alpha.coverage, probes: alpha.probes } : null,
    export: { size: [on.width, on.height], bytes: on.bytes, layers: on.layers },
    delta: await compareExports(base, off.png, on.png, on.alpha),
  };
  console.log('case 2', JSON.stringify(report.cases['hf043-2-multiclass']).slice(0, 600));

  // 2b — Vegetation alone on a real forest/park photo (45 % tree in the graph).
  await upload(base, PARK);
  const veg = await createSemantic(base, { categories: ['vegetation'], drop: ['sky'] });
  await shot(base, join(OUT, 'case2b-vegetation.png'));
  await visible(base, 'mask-preview-alpha').click();
  await base.waitForTimeout(400);
  const vegAlpha = await alphaStats(base);
  if (vegAlpha) await saveDataUrl(vegAlpha.dataUrl, join(OUT, 'case2b-vegetation-alpha.png'));
  await visible(base, 'mask-preview-overlay').click();
  await base.waitForTimeout(300);
  const vegSolved = await snapshot(base);
  await goToAdjust(base);
  await setRange(base, 'mask-adjust-saturation', 30);
  await base.waitForTimeout(400);
  await applyMasks(base);
  const vegOn = await runExport(base, { active: true });
  const vegOff = await runExport(base, { active: false });
  if (vegOn.png) await saveDataUrl(vegOn.png, join(OUT, 'case2b-vegetation-export.png'));
  report.cases['hf043-2b-vegetation'] = {
    created: veg,
    solved: vegSolved.semantic,
    classMeans: vegSolved.classMeans,
    structure: { layers: vegSolved.layers, compiled: vegSolved.compiled },
    alpha: vegAlpha ? { coverage: vegAlpha.coverage, probes: vegAlpha.probes } : null,
    export: { size: [vegOn.width, vegOn.height], bytes: vegOn.bytes, layers: vegOn.layers },
    delta: await compareExports(base, vegOff.png, vegOn.png, vegOn.alpha),
  };
  console.log('case 2b', JSON.stringify(report.cases['hf043-2b-vegetation']).slice(0, 600));
}

// ---------------------------------------------------------------------------
// 3 — Skin (portrait)
// ---------------------------------------------------------------------------
if (wants(3)) {
  await upload(base, PORTRAIT);
  const created = await createSemantic(base, { categories: ['skin'], drop: ['sky'] });
  await shot(base, join(SHOTS, 'hf043-04-skin-portrait.png'));
  await visible(base, 'mask-preview-alpha').click();
  await base.waitForTimeout(400);
  const alpha = await alphaStats(base);
  if (alpha) await saveDataUrl(alpha.dataUrl, join(OUT, 'case3-skin-alpha.png'));
  await visible(base, 'mask-preview-overlay').click();
  await base.waitForTimeout(300);
  const solved = await snapshot(base);
  await goToAdjust(base);
  await setRange(base, 'mask-adjust-exposure', 0.45);
  await base.waitForTimeout(400);
  await goToRefine(base);
  await visible(base, 'mask-preview-off').click();
  await base.waitForTimeout(300);
  await shot(base, join(OUT, 'case3-skin-result.png'));
  await visible(base, 'mask-preview-overlay').click();
  await applyMasks(base);
  const on = await runExport(base, { active: true });
  const off = await runExport(base, { active: false });
  if (on.png) await saveDataUrl(on.png, join(OUT, 'case3-skin-export.png'));
  report.cases['hf043-3-skin'] = {
    created,
    solved: solved.semantic,
    structure: { layers: solved.layers, compiled: solved.compiled },
    alpha: alpha ? { coverage: alpha.coverage, probes: alpha.probes } : null,
    export: { size: [on.width, on.height], bytes: on.bytes, layers: on.layers },
    delta: await compareExports(base, off.png, on.png, on.alpha),
  };
  console.log('case 3', JSON.stringify(report.cases['hf043-3-skin']).slice(0, 600));
}

// ---------------------------------------------------------------------------
// 4 — Guided Upright + Export parity (mask stays on the content)
// ---------------------------------------------------------------------------
if (wants(4)) {
  await upload(base, LANDSCAPE);
  // 1) Guided Upright on the cliff edges (real pointer drags on the overlay).
  await visible(base, 'guided-upright-toggle').click();
  await base.waitForTimeout(400);
  const overlay = await base.locator('[data-testid="guided-upright-overlay"]').first();
  const box = await overlay.boundingBox();
  if (!box) throw new Error('guided upright overlay is not on screen');
  const drawGuide = async (from, to) => {
    const start = { x: box.x + from[0] * box.width, y: box.y + from[1] * box.height };
    const end = { x: box.x + to[0] * box.width, y: box.y + to[1] * box.height };
    await base.mouse.move(start.x, start.y);
    await base.mouse.down();
    for (let step = 1; step <= 12; step++) {
      await base.mouse.move(start.x + ((end.x - start.x) * step) / 12, start.y + ((end.y - start.y) * step) / 12);
      await base.waitForTimeout(18);
    }
    await base.mouse.up();
    await base.waitForTimeout(600);
  };
  await drawGuide([0.04, 0.2], [0.06, 0.55]);
  await drawGuide([0.94, 0.35], [0.96, 0.7]);
  await visible(base, 'guided-upright-apply').click();
  await base.waitForTimeout(900);
  const geometry = await base.evaluate(async () => {
    const editor = await import('/src/stores/editorStore.ts');
    return editor.useEditorStore.getState().geometry;
  });

  // 2) Semantic sky mask on the warped frame.
  const created = await createSemantic(base);
  await shot(base, join(SHOTS, 'hf043-05-upright-sky.png'));
  const alphaStatsWarped = await alphaStats(base);
  if (alphaStatsWarped) await saveDataUrl(alphaStatsWarped.dataUrl, join(OUT, 'case4-upright-sky-alpha.png'));
  await goToAdjust(base);
  await setRange(base, 'mask-adjust-exposure', 0.5);
  await base.waitForTimeout(400);
  await applyMasks(base);

  const full = await runExport(base, { active: true });
  const preview = await runExport(base, { active: true, targetWidth: 1024 });
  const off = await runExport(base, { active: false });
  if (full.png) await saveDataUrl(full.png, join(OUT, 'case4-upright-sky-export.png'));
  report.cases['hf043-4-upright-parity'] = {
    created,
    geometry: geometry ? { rotation: geometry.rotation, crop: geometry.crop } : null,
    structure: await snapshot(base).then((s) => ({ layers: s.layers, compiled: s.compiled })),
    alpha: alphaStatsWarped ? { coverage: alphaStatsWarped.coverage, probes: alphaStatsWarped.probes } : null,
    export: { size: [full.width, full.height], bytes: full.bytes },
    delta: await compareExports(base, off.png, full.png, full.alpha),
    parity: await compareScale(base, preview.png, full.png),
  };
  console.log('case 4', JSON.stringify(report.cases['hf043-4-upright-parity']).slice(0, 800));
}

// ---------------------------------------------------------------------------
// 5 — Mobile 390×844: touch targets, photo not covered, chips reachable
// ---------------------------------------------------------------------------
if (wants(5)) {
  const page = await newPage('mobile');
  await upload(page, LANDSCAPE);
  const created = await createSemantic(page, { categories: ['sky', 'water'], drop: [], mobile: true });
  await page.waitForTimeout(400);
  await shot(page, join(SHOTS, 'hf043-06-mobile-390.png'));
  const layoutData = await page.evaluate(() => {
    // The app renders the PC sidebar and the compact mobile panel with the same
    // test ids; only one has a box, so pick the painted one.
    const rect = (selector) => {
      for (const element of document.querySelectorAll(selector)) {
        const box = element.getBoundingClientRect();
        if (box.width > 1 && box.height > 1) {
          return { x: Math.round(box.x), y: Math.round(box.y), width: Math.round(box.width), height: Math.round(box.height) };
        }
      }
      return null;
    };
    const chipRects = ['sky', 'vegetation', 'water', 'skin', 'building', 'foreground'].map((id) => ({
      id,
      ...(rect(`[data-testid="mask-semantic-class-${id}"]`) ?? {}),
    }));
    const panel = rect('[data-testid="mask-layer-panel"]');
    const canvas = rect('[data-testid="image-workspace"] canvas');
    const viewport = { width: innerWidth, height: innerHeight };
    const overlap = panel && canvas
      ? Math.max(0, Math.min(panel.y + panel.height, canvas.y + canvas.height) - Math.max(panel.y, canvas.y)) *
        Math.max(0, Math.min(panel.x + panel.width, canvas.x + canvas.width) - Math.max(panel.x, canvas.x))
      : null;
    return {
      viewport,
      chips: chipRects,
      minTouchHeight: Math.min(...chipRects.filter((entry) => entry.height).map((entry) => entry.height)),
      minTouchWidth: Math.min(...chipRects.filter((entry) => entry.width).map((entry) => entry.width)),
      panel,
      canvas,
      panelBelowPhoto: panel && canvas ? panel.y >= canvas.y + canvas.height - 1 : null,
      overlapArea: overlap,
      horizontalOverflow: document.documentElement.scrollWidth > innerWidth + 1,
    };
  });
  report.cases['hf043-5-mobile'] = { created, layout: layoutData };
  console.log('case 5', JSON.stringify(report.cases['hf043-5-mobile']).slice(0, 800));
  await page.context().close();
}

// ---------------------------------------------------------------------------
// 6 — Engine timing in the browser (diagnostic, not a UI path)
// ---------------------------------------------------------------------------
if (wants(6)) {
  await upload(base, LANDSCAPE);
  const timing = await base.evaluate(async () => {
    const runner = await import('/src/engine/local/semanticInferenceRunner.ts');
    const pixelsModule = await import('/src/engine/image/maskSourcePixels.ts');
    const editor = await import('/src/stores/editorStore.ts');
    const image = editor.useEditorStore.getState().image;
    const pixels = pixelsModule.getMaskSourcePixels(image);
    if (!pixels) return null;
    const ortUrl = new URL('ort/1.31.1/ort.webgpu.min.mjs', document.baseURI).href;
    const modelUrl = new URL('models/pp-mobileseg-base-ade20k.onnx', document.baseURI).href;
    const heapBefore = performance.memory ? performance.memory.usedJSHeapSize : null;
    const buildStart = performance.now();
    const session = await runner.createSemanticSession({ ortUrl, modelUrl, cacheStorage: caches });
    const buildMs = Math.round(performance.now() - buildStart);
    const runs = [];
    for (let run = 0; run < 3; run++) {
      const { stats } = await runner.runSemanticInference(session, pixels, { width: 576, height: 384 });
      runs.push(stats);
    }
    const heapAfter = performance.memory ? performance.memory.usedJSHeapSize : null;
    await session.session.release?.();
    return { buildMs, runs, heapBefore, heapAfter, pixels: [pixels.width, pixels.height] };
  });
  report.cases['hf043-6-engine-timing'] = timing;
  console.log('case 6', JSON.stringify(timing).slice(0, 600));
}

await base.context().close();
await writeFile(join(OUT, 'measurements.json'), JSON.stringify(report, null, 2));
console.log('errors', report.errors.slice(0, 10));
await browser.close();
server.kill('SIGKILL');
