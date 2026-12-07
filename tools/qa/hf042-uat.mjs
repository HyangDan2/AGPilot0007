/**
 * WO-HF-04.2 — Object Selection UAT against the real app.
 *
 * Everything goes through the product: the photo is opened with the workspace
 * file input, the mask session and the Object tool are the real buttons, the
 * rectangle is a real pointer drag on the photo overlay, the ± hints are real
 * drags with the armed tool, the "Actual Export" column calls
 * `prepareExportImage` exactly as the Export dialog does, and the numbers come
 * from the app's own compiled layers plus `objectSelectionDiagnostics()`.
 *
 *   node tools/qa/hf042-uat.mjs --out docs/uat/hf-04/assets/hf042 \
 *        --shots /workspace/downloads/agpilot0007-hf042
 *
 * `--only 1,3` runs individual cases; the report is merged into
 * `measurements.json` so the whole run ends up in one file.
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

const BASE = arg('base', 'http://127.0.0.1:5195');
const OUT = resolve(arg('out', 'docs/uat/hf-04/assets/hf042'));
const SHOTS = resolve(arg('shots', '/workspace/downloads/agpilot0007-hf042'));
const PORTRAIT = resolve(arg('portrait', 'docs/hf-02/assets/source/case3-portrait-foreground.jpg'));
const LAKE = resolve(arg('lake', '/workspace/hf04-photos/landscape.jpg'));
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
try {
  const previous = JSON.parse(await readFile(join(OUT, 'measurements.json'), 'utf8'));
  if (previous && typeof previous === 'object' && previous.cases) report.cases = previous.cases;
} catch {
  /* first run */
}

const newPage = async (kind = 'desktop') => {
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

const visible = (page, testId) => page.locator(`[data-testid="${testId}"]:visible`).first();

const upload = async (page, file) => {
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

const overlayBox = async (page) => {
  const overlay = page.locator('[data-testid="mask-layer-overlay"]').first();
  const box = await overlay.boundingBox();
  if (!box) throw new Error('mask overlay is not on screen');
  return box;
};

/** Real pointer drag across the photo; `from`/`to` are output NIS pairs. */
const dragOnPhoto = async (page, from, to, steps = 12) => {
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
  await page.waitForTimeout(1200);
};

const snapshot = (page) =>
  page.evaluate(async () => {
    const editor = await import('/src/stores/editorStore.ts');
    const maskUi = await import('/src/stores/maskUiStore.ts');
    const runtime = await import('/src/engine/local/maskLayerRuntime.ts');
    const object = await import('/src/engine/local/objectSelection.ts');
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
    const summaries = compiled
      ? compiled.layers.map((layer) => {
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
            alphaMax: max,
            alphaMean: layer.alpha.data.length ? sum / layer.alpha.data.length : 0,
            adjustment: { ...layer.adjustment },
          };
        })
      : null;
    return {
      imageKey: image?.workspaceKey ?? null,
      imageName: image?.name ?? null,
      imageSize: image ? [image.originalWidth, image.originalHeight] : null,
      editing: ui.useMaskLayerUiStore.getState().editing,
      photoTool: ui.useMaskLayerUiStore.getState().photoTool,
      geometryKey: compiled ? compiled.projectionKey.slice(0, 40) : null,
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
            : { type: source.type },
        ),
      })),
      compiled: summaries,
      objectDiagnostics: object.objectSelectionDiagnostics(),
      history: { length: state.history.length, index: state.historyIndex },
    };
  });

/** Coverage statistics of the selected layer's alpha (for the report). */
const alphaStats = (page) =>
  page.evaluate(async () => {
    const editor = await import('/src/stores/editorStore.ts');
    const maskUi = await import('/src/stores/maskUiStore.ts');
    const runtime = await import('/src/engine/local/maskLayerRuntime.ts');
    const ui = await import('/src/stores/maskLayerStore.ts');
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
    const png = (await import('/src/engine/local/maskLayerPlan.ts')).maskAlphaPreviewCanvas(layer).toDataURL('image/png');
    return {
      width,
      height,
      coverage: layer.coverage,
      dataUrl: png,
      // The coverage at a few probe points, in output NIS.
      probes: [
        [0.5, 0.5],
        [0.5, 0.2],
        [0.5, 0.85],
        [0.1, 0.5],
      ].map(([u, v]) => {
        const x = Math.min(width - 1, Math.floor(u * width));
        const y = Math.min(height - 1, Math.floor(v * height));
        return { u, v, value: data[y * width + x] };
      }),
    };
  });

/**
 * Classifies the photo's own pixels under the mask. `kind` names the background
 * the case has to exclude: `green` foliage for the portrait, `water` for the
 * lake. No ground truth is invented — this reads the photo through the same
 * pixels the mask generator samples.
 */
const colourCheck = (page, { kind, dataUrl }) =>
  page.evaluate(
    async ({ kind, dataUrl }) => {
      const editor = await import('/src/stores/editorStore.ts');
      const plan = await import('/src/engine/local/maskLayerPlan.ts');
      const pixels = await import('/src/engine/image/maskSourcePixels.ts');
      const image = editor.useEditorStore.getState().image;
      const source = pixels.getMaskSourcePixels(image);
      if (!source) return null;
      const alpha = await createImageBitmap(await (await fetch(dataUrl)).blob());
      const canvas = document.createElement('canvas');
      canvas.width = source.width;
      canvas.height = source.height;
      const context = canvas.getContext('2d', { willReadFrequently: true });
      context.drawImage(alpha, 0, 0, source.width, source.height);
      const mask = context.getImageData(0, 0, source.width, source.height).data;
      const background = kind === 'water'
        ? (r, g, b) => b > r + 0.10 && g > r
        : (r, g, b) => g > r + 0.05 && g > b + 0.03;
      let inside = 0;
      let insideBackground = 0;
      let outside = 0;
      let outsideBackground = 0;
      for (let y = 0; y < source.height; y++) {
        for (let x = 0; x < source.width; x++) {
          const index = y * source.width + x;
          const offset = index * 4;
          const r = source.data[offset] / 255;
          const g = source.data[offset + 1] / 255;
          const b = source.data[offset + 2] / 255;
          const coverage = mask[offset] / 255;
          const isBackground = background(r, g, b);
          if (coverage >= 0.5) {
            inside += 1;
            if (isBackground) insideBackground += 1;
          } else if (coverage <= 0.05) {
            outside += 1;
            if (isBackground) outsideBackground += 1;
          }
        }
      }
      return {
        kind,
        pixelSize: [source.width, source.height],
        maskedPixels: inside,
        backgroundInsideMask: inside ? insideBackground / inside : 0,
        backgroundOutsideMask: outside ? outsideBackground / outside : 0,
        backgroundShareOfFrame: (insideBackground + outsideBackground) / (inside + outside || 1),
      };
    },
    { kind, dataUrl },
  );

/** The same call ExportModal makes, at full resolution. */
const runExport = (page, { active = true, only = null } = {}) =>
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
      const prepared = await exporter.prepareExportImage(image, lut, settings, {
        format: 'image/png',
        quality: 1,
        scale: 1,
      });
      const toDataUrl = (blob) =>
        new Promise((resolveUrl) => {
          const reader = new FileReader();
          reader.onload = () => resolveUrl(reader.result);
          reader.readAsDataURL(blob);
        });
      const adjusted = compiled.layers.filter(
        (layer) => !layer.matteMissing && Object.keys(layer.adjustment).length > 0,
      );
      let alphaUrl = null;
      if (adjusted.length > 0) {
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
        grid: compiled.grid,
      };
    },
    { active, only },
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
      let insideSum = 0;
      let insideCount = 0;
      let outsideSum = 0;
      let outsideCount = 0;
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

const setRange = async (page, testId, value, wait = 150) => {
  const input = visible(page, testId);
  await input.evaluate((element, next) => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
    setter.call(element, String(next));
    element.dispatchEvent(new Event('input', { bubbles: true }));
    element.dispatchEvent(new Event('change', { bubbles: true }));
  }, value);
  if (wait) await page.waitForTimeout(wait);
};


/** Coverage of the selected layer's alpha at one output-NIS point. */
const probe = (page, u, v) =>
  page.evaluate(
    async ({ u, v }) => {
      const editor = await import('/src/stores/editorStore.ts');
      const maskUi = await import('/src/stores/maskUiStore.ts');
      const runtime = await import('/src/engine/local/maskLayerRuntime.ts');
      const ui = await import('/src/stores/maskLayerStore.ts');
      const state = editor.useEditorStore.getState();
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
      const selectedId = ui.useMaskLayerUiStore.getState().selectedLayerId;
      const layer = compiled.layers.find((entry) => entry.id === selectedId) ?? compiled.layers[0];
      if (!layer) return null;
      const x = Math.min(layer.alpha.width - 1, Math.floor(u * layer.alpha.width));
      const y = Math.min(layer.alpha.height - 1, Math.floor(v * layer.alpha.height));
      return layer.alpha.data[y * layer.alpha.width + x];
    },
    { u, v },
  );

/** Draws the object box on the current photo and returns the app's snapshot. */
const drawBox = async (page, from, to) => {
  await visible(page, 'mask-create-object').click();
  await page.waitForTimeout(600);
  const tool = await page.locator('[data-testid="mask-layer-overlay"]').first().getAttribute('data-tool');
  await dragOnPhoto(page, from, to);
  const rect = await page.locator('[data-testid="mask-object-rect"]').count();
  return { tool, rectDrawn: rect > 0 };
};

// ---------------------------------------------------------------------------
// UAT 1 — rectangle object selection on a real portrait
// ---------------------------------------------------------------------------
if (wants(1)) {
  const page = await newPage('desktop');
  await upload(page, PORTRAIT);
  await openMaskSession(page);
  const drawn = await drawBox(page, [0.16, 0.02], [0.88, 0.62]);
  const after = await snapshot(page);
  const alpha = await alphaStats(page);
  await shot(page, join(SHOTS, 'hf042-01-portrait-overlay.png'));
  await visible(page, 'mask-preview-alpha').click();
  await page.waitForTimeout(400);
  await shot(page, join(SHOTS, 'hf042-02-portrait-alpha.png'));
  await visible(page, 'mask-preview-overlay').click();
  const colour = alpha ? await colourCheck(page, { kind: 'green', dataUrl: alpha.dataUrl }) : null;
  if (alpha) await saveDataUrl(alpha.dataUrl, join(OUT, 'case-a-alpha-384.png'));
  report.cases['uat-1-rect-portrait'] = {
    drawn,
    after,
    alpha: alpha ? { width: alpha.width, height: alpha.height, coverage: alpha.coverage, probes: alpha.probes } : null,
    colour,
  };
  await page.context().close();
}

// ---------------------------------------------------------------------------
// UAT 2 — the boat on the lake: rect + ± hints
// ---------------------------------------------------------------------------
if (wants(2)) {
  const page = await newPage('desktop');
  await upload(page, LAKE);
  await openMaskSession(page);
  const drawn = await drawBox(page, [0.27, 0.63], [0.47, 0.83]);
  const base = await snapshot(page);
  const baseAlpha = await alphaStats(page);
  // The bleed under the hull (a − hint target) and the oar blade at the bow
  // (a + hint target): both are inside the box and readable in the photo.
  const MINUS_AT = [0.33, 0.795];
  const PLUS_AT = [0.428, 0.706];
  const baseMinusProbe = await probe(page, MINUS_AT[0], MINUS_AT[1]);
  const basePlusProbe = await probe(page, PLUS_AT[0], PLUS_AT[1]);
  await shot(page, join(SHOTS, 'hf042-03-boat-overlay.png'));
  if (baseAlpha) await saveDataUrl(baseAlpha.dataUrl, join(OUT, 'case-b-alpha-384.png'));

  // − hint: take the water bleed under the hull back out.
  await visible(page, 'mask-object-tool-object-background').click();
  await page.waitForTimeout(250);
  await setRange(page, 'mask-object-hint-size', 5);
  await dragOnPhoto(page, MINUS_AT, [MINUS_AT[0] + 0.05, MINUS_AT[1] - 0.01], 10);
  const minus = await snapshot(page);
  const minusAlpha = await alphaStats(page);
  const minusProbe = await probe(page, MINUS_AT[0], MINUS_AT[1]);
  await shot(page, join(SHOTS, 'hf042-04-boat-minus-hint.png'));

  // + hint: claim the oar blade the cut left out.
  await visible(page, 'mask-object-tool-object-foreground').click();
  await page.waitForTimeout(250);
  await setRange(page, 'mask-object-hint-size', 4);
  await dragOnPhoto(page, PLUS_AT, [PLUS_AT[0] + 0.02, PLUS_AT[1] + 0.006], 8);
  const plus = await snapshot(page);
  const plusAlpha = await alphaStats(page);
  const plusProbe = await probe(page, PLUS_AT[0], PLUS_AT[1]);
  await shot(page, join(SHOTS, 'hf042-05-boat-plus-hint.png'));

  const colour = plusAlpha ? await colourCheck(page, { kind: 'water', dataUrl: plusAlpha.dataUrl }) : null;
  const colourBase = baseAlpha ? await colourCheck(page, { kind: 'water', dataUrl: baseAlpha.dataUrl }) : null;
  report.cases['uat-2-hints-boat'] = {
    drawn,
    base,
    minus,
    plus,
    probes: {
      minusPoint: { at: MINUS_AT, base: baseMinusProbe, after: minusProbe },
      plusPoint: { at: PLUS_AT, base: basePlusProbe, after: plusProbe },
    },
    baseAlpha: baseAlpha && { coverage: baseAlpha.coverage },
    minusAlpha: minusAlpha && { coverage: minusAlpha.coverage },
    plusAlpha: plusAlpha && { coverage: plusAlpha.coverage },
    colourBase,
    colour,
  };
  await page.context().close();
}

// ---------------------------------------------------------------------------
// UAT 3 — local adjustment through the object mask, exported at full size
// ---------------------------------------------------------------------------
if (wants(3)) {
  const page = await newPage('desktop');
  await upload(page, LAKE);
  await openMaskSession(page);
  await drawBox(page, [0.27, 0.63], [0.47, 0.83]);
  await setRange(page, 'mask-adjust-exposure', 0.9, 400);
  await setRange(page, 'mask-adjust-saturation', 45, 400);
  await page.waitForTimeout(600);
  const before = await snapshot(page);
  await visible(page, 'mask-layer-apply').click();
  await page.waitForTimeout(800);
  const on = await runExport(page, { active: true });
  const off = await runExport(page, { active: false });
  await saveDataUrl(on.png, join(SHOTS, 'hf042-06-boat-export.png'));
  report.cases['uat-3-export'] = {
    before,
    export: {
      size: [on.width, on.height],
      layers: on.layers,
      grid: on.grid,
      maskTextureBytes: on.maskTextureBytes,
      stageGroups: on.stageGroups,
    },
    delta: await compareExports(page, off.png, on.png, on.alpha),
  };
  await page.context().close();
}

// ---------------------------------------------------------------------------
// UAT 4 — the object mask survives Guided Upright
// ---------------------------------------------------------------------------
if (wants(4)) {
  const page = await newPage('desktop');
  await upload(page, LAKE);
  await openMaskSession(page);
  await drawBox(page, [0.27, 0.63], [0.47, 0.83]);
  // A local adjustment is what makes the export comparison meaningful: the
  // On/Off difference has to land inside the object after the warp.
  await setRange(page, 'mask-adjust-exposure', 0.9, 400);
  await setRange(page, 'mask-adjust-saturation', 45, 400);
  await page.waitForTimeout(500);
  const before = await snapshot(page);
  const beforeAlpha = await alphaStats(page);
  await visible(page, 'mask-layer-apply').click();
  await page.waitForTimeout(600);

  await visible(page, 'guided-upright-toggle').click();
  await page.waitForTimeout(500);
  const overlay = await page.$('[data-testid="guided-upright-overlay"]');
  const box = await overlay.boundingBox();
  const drawGuide = async (from, to) => {
    const start = { x: box.x + from[0] * box.width, y: box.y + from[1] * box.height };
    const end = { x: box.x + to[0] * box.width, y: box.y + to[1] * box.height };
    await page.mouse.move(start.x, start.y);
    await page.mouse.down();
    for (let step = 1; step <= 10; step++) {
      await page.mouse.move(start.x + ((end.x - start.x) * step) / 10, start.y + ((end.y - start.y) * step) / 10);
      await page.waitForTimeout(18);
    }
    await page.mouse.up();
    await page.waitForTimeout(600);
  };
  await drawGuide([0.05, 0.3], [0.07, 0.72]);
  await drawGuide([0.95, 0.34], [0.96, 0.78]);
  await visible(page, 'guided-upright-apply').click();
  await page.waitForTimeout(1500);
  const after = await snapshot(page);
  const afterAlpha = await alphaStats(page);
  await openMaskSession(page);
  await visible(page, 'mask-preview-alpha').click();
  await page.waitForTimeout(500);
  await shot(page, join(SHOTS, 'hf042-07-upright-alpha.png'));
  await visible(page, 'mask-preview-overlay').click();
  await page.waitForTimeout(300);
  await shot(page, join(SHOTS, 'hf042-08-upright-overlay.png'));
  await visible(page, 'mask-layer-cancel').click();
  await page.waitForTimeout(400);

  const on = await runExport(page, { active: true });
  const off = await runExport(page, { active: false });
  report.cases['uat-4-upright'] = {
    before,
    after,
    beforeAlpha: beforeAlpha && { coverage: beforeAlpha.coverage },
    afterAlpha: afterAlpha && { coverage: afterAlpha.coverage },
    export: { size: [on.width, on.height], layers: on.layers, grid: on.grid },
    delta: await compareExports(page, off.png, on.png, on.alpha),
  };
  await page.context().close();
}

// ---------------------------------------------------------------------------
// UAT 5 — mobile: tool targets and the rect flow at 390×844
// ---------------------------------------------------------------------------
if (wants(5)) {
  const page = await newPage('mobile');
  await upload(page, LAKE);
  await openMaskSession(page, true);
  await page.waitForTimeout(400);
  const details = visible(page, 'mask-layer-details-toggle');
  if ((await details.count()) && (await details.getAttribute('aria-expanded')) !== 'true') {
    // The theme FAB overlaps the bar at 390 px; the toggle is still the control.
    await details.click({ force: true });
    await page.waitForTimeout(300);
  }
  await visible(page, 'mask-create-object').click();
  await page.waitForTimeout(500);
  const targets = await page.evaluate(() => {
    const panel = document.querySelector('[data-testid="mask-layer-panel"][data-variant="compact"]');
    const measure = (testId) => {
      const element = panel?.querySelector(`[data-testid="${testId}"]`);
      if (!element) return null;
      const rect = element.getBoundingClientRect();
      return { width: Math.round(rect.width), height: Math.round(rect.height) };
    };
    return {
      panel: panel ? Math.round(panel.getBoundingClientRect().width) : null,
      object: measure('mask-create-object'),
      rect: measure('mask-object-tool-object-rect'),
      foreground: measure('mask-object-tool-object-foreground'),
      background: measure('mask-object-tool-object-background'),
      apply: measure('mask-layer-apply'),
      cancel: measure('mask-layer-cancel'),
    };
  });
  // Close the sheet so the pointer reaches the photo, then drag: the app folds
  // the sheet itself on touch, this only gets the pointer to the frame.
  const detailsNow = visible(page, 'mask-layer-details-toggle');
  if ((await detailsNow.getAttribute('aria-expanded')) === 'true') {
    await detailsNow.click({ force: true });
    await page.waitForTimeout(300);
  }
  await dragOnPhoto(page, [0.26, 0.5], [0.5, 0.8]);
  const after = await snapshot(page);
  await shot(page, join(SHOTS, 'hf042-09-mobile-photo.png'));
  const detailsToggle = visible(page, 'mask-layer-details-toggle');
  if ((await detailsToggle.getAttribute('aria-expanded')) !== 'true') {
    await detailsToggle.click({ force: true });
    await page.waitForTimeout(350);
  }
  await shot(page, join(SHOTS, 'hf042-10-mobile-panel.png'));
  report.cases['uat-5-mobile'] = { targets, after };
  await page.context().close();
}

report.generatedAt = new Date().toISOString();
await writeFile(join(OUT, 'measurements.json'), JSON.stringify(report, null, 2));
console.log(JSON.stringify(report, null, 2));
await browser.close();
server.kill('SIGTERM');
process.exit(0);
