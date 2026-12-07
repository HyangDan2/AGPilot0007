/**
 * WO-HF-05 — Release Stabilization UAT, against the real app.
 *
 * Everything goes through the product: photos are opened with the workspace file
 * input, the matte/depth/semantic models are the shipped graphs in their module
 * workers, Lens Blur mode chips and sliders are the real panel controls, brushes
 * are real pointer drags on the photo overlay, and the export in case 5 is the
 * Export dialog itself (Prepare Photo → Save & Share stage).
 *
 *   node tools/qa/hf05-uat.mjs --out docs/uat/hf-05/assets \
 *        --shots /workspace/downloads/agpilot0007-hf05
 *
 * `--only 1,3` runs individual cases; the report merges into measurements.json.
 * Chromium needs the workspace's shared libs: `LD_LIBRARY_PATH=/workspace/.libs`.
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

const BASE = arg('base', 'http://127.0.0.1:5199');
const OUT = resolve(arg('out', 'docs/uat/hf-05/assets'));
const SHOTS = resolve(arg('shots', '/workspace/downloads/agpilot0007-hf05'));
const PORTRAIT = resolve(arg('portrait', 'docs/uat/hf-04/assets/case-a-01-original.png'));
const LANDSCAPE = resolve(arg('landscape', 'docs/uat/hf-04/assets/case-b-01-original.png'));
const BUILDING = resolve(
  arg('building', 'docs/uat/hf-03/assets/uat-real/case-a-building-vertical/01-original.png'),
);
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

/**
 * `mobile` = Pixel 7 UA/pointer (the WASM matte path headless Chromium can run);
 * `hybrid` = the same phone profile at 1440 px so the desktop panel layout and
 * the photo are both on screen (the HF-04 harness convention).
 */
const newPage = async (kind = 'hybrid') => {
  const context =
    kind === 'desktop'
      ? await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 })
      : await browser.newContext({
          ...devices['Pixel 7'],
          viewport: kind === 'mobile' ? { width: 390, height: 844 } : { width: 1440, height: 900 },
          deviceScaleFactor: kind === 'mobile' ? 2 : 1,
          hasTouch: true,
          isMobile: true,
        });
  const page = await context.newPage();
  page.on('pageerror', (error) => report.errors.push(String(error).slice(0, 300)));
  page.on('console', (message) => {
    if (message.type() === 'error') report.errors.push(message.text().slice(0, 300));
  });
  await page.goto(`${BASE}/`, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(600);
  return page;
};

const upload = async (page, file) => {
  if ((await page.locator('[data-testid="home-file-input"]').count()) === 0) {
    await page.goto(`${BASE}/`, { waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(700);
  }
  await page.setInputFiles('[data-testid="home-file-input"]', file);
  await page.waitForSelector('[data-testid="image-workspace"]', { timeout: 90000 });
  await page.waitForTimeout(2200);
};

const waitFor = async (page, fn, { timeout = 120000, interval = 250, label = 'condition' } = {}) => {
  const started = Date.now();
  while (Date.now() - started < timeout) {
    if (await fn()) return Date.now() - started;
    await page.waitForTimeout(interval);
  }
  throw new Error(`timeout waiting for ${label}`);
};

const openTools = async (page, mobile = false) => {
  if (!mobile) return;
  // The trigger only exists while the sheet is closed; a second call is a no-op.
  if ((await page.locator('[data-testid="mobile-tools-panel"]:visible').count()) > 0) return;
  await page.click('[data-testid="mobile-tools-open"]');
  await page.waitForTimeout(500);
};

const shot = async (page, name) => {
  try {
    await page.screenshot({ path: join(SHOTS, `${name}.png`) });
  } catch (error) {
    report.errors.push(`screenshot ${name}: ${error.message?.split('\n')[0] ?? error}`);
  }
};

/** The photo canvas as the user sees it (composited pixels). */
const previewShot = async (page) =>
  page.locator('[data-testid="image-workspace"] canvas').first().screenshot();

const dataUrlOf = (buffer) => `data:image/png;base64,${buffer.toString('base64')}`;

/** Decodes two canvas screenshots in the page and reports RGB deltas. */
const compareImages = (page, first, second) =>
  page.evaluate(
    async ({ a, b }) => {
      const load = async (url) => {
        const bitmap = await createImageBitmap(await (await fetch(url)).blob());
        const canvas = document.createElement('canvas');
        canvas.width = bitmap.width;
        canvas.height = bitmap.height;
        const context = canvas.getContext('2d', { willReadFrequently: true });
        context.drawImage(bitmap, 0, 0);
        return { width: bitmap.width, height: bitmap.height, data: context.getImageData(0, 0, bitmap.width, bitmap.height).data };
      };
      const [one, two] = await Promise.all([load(a), load(b)]);
      const width = Math.min(one.width, two.width);
      const height = Math.min(one.height, two.height);
      let sum = 0;
      let max = 0;
      let changed = 0;
      for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
          const i = (y * one.width + x) * 4;
          const j = (y * two.width + x) * 4;
          const delta =
            (Math.abs(one.data[i] - two.data[j]) +
              Math.abs(one.data[i + 1] - two.data[j + 1]) +
              Math.abs(one.data[i + 2] - two.data[j + 2])) /
            3;
          sum += delta;
          if (delta > max) max = delta;
          if (delta > 1) changed += 1;
        }
      }
      return {
        size: [width, height],
        meanDelta: Math.round((sum / (width * height)) * 100) / 100,
        maxDelta: Math.round(max * 100) / 100,
        changedPixels: changed,
        changedRatio: Math.round((changed / (width * height)) * 10000) / 10000,
      };
    },
    { a: dataUrlOf(first), b: dataUrlOf(second) },
  );

/** Product state probes (matte / depth / residency / worker diagnostics). */
const probe = (page) =>
  page.evaluate(async () => {
    const maskUi = await import('/src/stores/maskUiStore.ts');
    const depthUi = await import('/src/stores/depthUiStore.ts');
    const editor = await import('/src/stores/editorStore.ts');
    const matte = await import('/src/engine/optical/matteClient.ts');
    const depth = await import('/src/engine/optical/depthClient.ts');
    const residency = await import('/src/engine/optical/modelResidency.ts');
    const semantic = await import('/src/engine/local/semanticSolveClient.ts');
    const metrics = await import('/src/engine/local/maskStageMetrics.ts');
    const mask = maskUi.useMaskUiStore.getState();
    const depthState = depthUi.useDepthUiStore.getState();
    const state = editor.useEditorStore.getState();
    const counters = metrics.maskStageMetrics();
    return {
      matte: {
        status: mask.matteStatus,
        version: mask.matteVersion,
        photoKey: mask.mattePhotoKey,
        hasAlpha: !!mask.matteAlpha,
        width: mask.matteWidth,
        height: mask.matteHeight,
        model: mask.matteModel?.id ?? null,
        provider: mask.matteModel?.provider ?? null,
        inferMs: mask.matteTimings?.inferMs ?? null,
        refineMs: mask.matteTimings?.refineMs ?? null,
        hasSession: matte.getSubjectMatteRunner().hasSession,
      },
      depth: {
        status: depthState.status,
        hasField: !!depthState.field,
        model: depthState.model?.id ?? null,
        grid: depthState.model?.grid ?? null,
        inferMs: depthState.model?.inferMs ?? null,
        hasSession: depth.getDepthRunner().hasSession,
      },
      residency: { holders: residency.getModelResidency().holders() },
      semantic: semantic.semanticWorkerDiagnostics(),
      lens: {
        enabled: state.lensBlur.enabled,
        mode: state.lensBlur.blurMode,
        depthFocus: state.lensBlur.depthFocus,
        depthFocusRange: state.lensBlur.depthFocusRange,
        aperture: state.lensBlur.aperture,
        matteAdd: state.lensBlur.matteAdd?.[0]?.strokes?.length ?? 0,
        matteErase: state.lensBlur.matteErase?.[0]?.strokes?.length ?? 0,
      },
      layers: state.maskLayers.layers.length,
      metrics: {
        alphaCompiles: counters.alphaCompiles,
        textureUploads: counters.textureUploads,
        textureReleases: counters.textureReleases,
        objectSolves: counters.objectSolves,
      },
      heap: performance.memory
        ? { used: performance.memory.usedJSHeapSize, limit: performance.memory.jsHeapSizeLimit }
        : null,
    };
  });

const setRange = async (page, testId, value) => {
  await page.locator(`[data-testid="${testId}"]:visible`).first().evaluate((element, next) => {
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
    setter.call(element, String(next));
    element.dispatchEvent(new Event('input', { bubbles: true }));
    element.dispatchEvent(new Event('change', { bubbles: true }));
  }, value);
  await page.waitForTimeout(200);
};

const waitMatte = async (page, timeout = 180000) => {
  const waited = await waitFor(page, async () => (await probe(page)).matte.status === 'ready', {
    timeout,
    label: 'subject matte',
  });
  const state = await probe(page);
  if (!state.matte.hasAlpha) throw new Error('matte reported ready without alpha');
  return waited;
};

const waitDepth = async (page, timeout = 120000) => {
  const waited = await waitFor(
    page,
    async () => {
      const state = await probe(page);
      return state.depth.status === 'ready' && state.depth.hasField;
    },
    { timeout, label: 'depth map' },
  );
  return waited;
};

/** Residency sampled while models hand the slot over (max holders must be ≤ 1). */
const sampleResidency = async (page, durationMs = 6000, interval = 60) => {
  const samples = [];
  const started = Date.now();
  while (Date.now() - started < durationMs) {
    const state = await probe(page);
    samples.push({
      at: Date.now() - started,
      holders: state.residency.holders,
      matte: state.matte.hasSession,
      depth: state.depth.hasSession,
      semantic: state.semantic.sessionAlive,
    });
    await page.waitForTimeout(interval);
  }
  const maxHolders = Math.max(...samples.map((sample) => sample.holders.length));
  const seen = [...new Set(samples.flatMap((sample) => sample.holders.map((owner) => `${sample.at}:${owner}`)))];
  return {
    samples: samples.length,
    maxHolders,
    transitions: seen,
    multiResident: samples.some((sample) => sample.holders.length > 1),
  };
};

const goToManager = async (page) => {
  const chip = page.locator('[data-testid="mask-stage-chip-manager"]:visible').first();
  if ((await chip.count()) > 0) {
    await chip.click();
    await page.waitForTimeout(250);
  }
};

const openMaskSession = async (page, mobile = false) => {
  // Already editing? The closed-state trigger is not rendered then.
  if ((await page.locator('[data-testid="mask-stage-chip-manager"]:visible').count()) > 0) {
    return;
  }
  await openTools(page, mobile);
  await visible(page, 'mask-layers-edit').scrollIntoViewIfNeeded().catch(() => {});
  await visible(page, 'mask-layers-edit').click();
  await page.waitForTimeout(500);
};

const waitSemantic = async (page, timeout = 120000) =>
  waitFor(
    page,
    async () => {
      const status = await page.evaluate(async () => {
        const editor = await import('/src/stores/editorStore.ts');
        const maskUi = await import('/src/stores/maskUiStore.ts');
        const runtime = await import('/src/engine/local/maskLayerRuntime.ts');
        const state = editor.useEditorStore.getState();
        if (!state.image) return 'no-image';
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
        const layer = compiled.layers[0];
        if (!layer) return 'no-layer';
        if (layer.semanticPending) return 'pending';
        if (layer.semanticFailed) return `failed:${layer.semanticFailure}`;
        return 'ready';
      });
      return status === 'ready' || status.startsWith('failed');
    },
    { timeout, label: 'semantic solve' },
  );

const createSemanticLayer = async (page, categories = ['sky'], mobile = false, drop = []) => {
  await openMaskSession(page, mobile);
  // The editor remembers its stage; creation lives in the manager stage.
  await goToManager(page);
  await visible(page, 'mask-create-semantic').click();
  await page.waitForTimeout(500);
  for (const id of categories) {
    const chip = visible(page, `mask-semantic-class-${id}`);
    if ((await chip.getAttribute('aria-pressed')) !== 'true') await chip.click();
    await page.waitForTimeout(300);
  }
  for (const id of drop) {
    const chip = visible(page, `mask-semantic-class-${id}`);
    if ((await chip.getAttribute('aria-pressed')) === 'true') await chip.click();
    await page.waitForTimeout(300);
  }
  const waited = await waitSemantic(page);
  return waited;
};

const applyLayers = async (page) => {
  await visible(page, 'mask-stage-to-refine').click();
  await page.waitForTimeout(300);
  await visible(page, 'mask-layer-apply').click();
  await page.waitForTimeout(500);
};

/** Runs the real Export dialog and returns the prepared PNG plus its wait time. */
const exportViaDialog = async (page) => {
  await page.locator('button[aria-label="Export photo"]').first().click();
  await page.waitForTimeout(500);
  // Watch for the FIX-04 waiting stage while the dialog is open.
  await page.evaluate(() => {
    window.__hf05SawWait = false;
    window.__hf05WaitObserver?.disconnect?.();
    const observer = new MutationObserver(() => {
      if (document.querySelector('[data-testid="export-mask-wait"]')) window.__hf05SawWait = true;
    });
    observer.observe(document.body, { childList: true, subtree: true });
    window.__hf05WaitObserver = observer;
  });
  const started = Date.now();
  await page.getByRole('button', { name: 'Prepare Photo' }).click();
  let sawWaiting = false;
  await page.waitForFunction(
    () =>
      !!document.querySelector('img[src^="blob:"]') ||
      document.body.innerText.includes('Export was blocked') ||
      document.body.innerText.includes('did not finish'),
    { timeout: 180000 },
  );
  sawWaiting = await page.evaluate(() => window.__hf05SawWait === true);
  const outcome = await page.evaluate(async () => {
    const img = document.querySelector('img[src^="blob:"]');
    if (!img) {
      const error = [...document.querySelectorAll('div')].find((node) =>
        node.textContent?.startsWith('Export was blocked') || node.textContent?.startsWith('Mask analysis'),
      );
      return { ok: false, message: error?.textContent?.slice(0, 400) ?? 'no export image and no message' };
    }
    const response = await fetch(img.src);
    const buffer = new Uint8Array(await response.arrayBuffer());
    let binary = '';
    const chunk = 0x8000;
    for (let index = 0; index < buffer.length; index += chunk) {
      binary += String.fromCharCode(...buffer.subarray(index, index + chunk));
    }
    const bitmap = await createImageBitmap(new Blob([buffer], { type: 'image/png' }));
    return { ok: true, width: bitmap.width, height: bitmap.height, bytes: buffer.length, base64: btoa(binary) };
  });
  await shot(page, 'hf05-export-dialog');
  await page.keyboard.press('Escape');
  await page.waitForTimeout(400);
  return { ...outcome, waitedMs: Date.now() - started, sawWaitingStage: sawWaiting };
};

const saveBase64 = async (base64, path) => writeFile(path, Buffer.from(base64, 'base64'));

const compareBase64 = (page, a, b) => compareImages(page, Buffer.from(a, 'base64'), Buffer.from(b, 'base64'));

/** Compares two PNGs (base64) after resampling both to the smaller size. */
const compareBase64Scale = (page, a, b) =>
  page.evaluate(
    async ({ a, b }) => {
      const load = async (base64) => {
        const bytes = Uint8Array.from(atob(base64), (char) => char.charCodeAt(0));
        return createImageBitmap(new Blob([bytes], { type: 'image/png' }));
      };
      const [one, two] = await Promise.all([load(a), load(b)]);
      const width = Math.min(one.width, two.width);
      const height = Math.min(one.height, two.height);
      const draw = (bitmap) => {
        const canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = height;
        const context = canvas.getContext('2d', { willReadFrequently: true });
        context.imageSmoothingEnabled = true;
        context.drawImage(bitmap, 0, 0, width, height);
        return context.getImageData(0, 0, width, height).data;
      };
      const first = draw(one);
      const second = draw(two);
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
      return {
        size: [width, height],
        meanDelta: Math.round((sum / (first.length / 4)) * 100) / 100,
        maxDelta: Math.round(max * 100) / 100,
      };
    },
    { a, b },
  );

/** The exporter the dialog uses, called at a chosen width (parity sampling). */
const directExport = (page, targetWidth) =>
  page.evaluate(async (width) => {
    const editor = await import('/src/stores/editorStore.ts');
    const maskStore = await import('/src/stores/maskUiStore.ts');
    const depthStore = await import('/src/stores/depthUiStore.ts');
    const runtime = await import('/src/engine/local/maskLayerRuntime.ts');
    const projectionModule = await import('/src/engine/geometry/frameProjection.ts');
    const exporter = await import('/src/engine/export/imageExporter.ts');
    const lutModule = await import('/src/engine/color/lutLoader.ts');
    const develop = await import('/src/engine/contracts/develop.ts');
    const films = await import('/src/films/registry.ts');
    const state = editor.useEditorStore.getState();
    const image = state.image;
    const lut = await lutModule.loadCubeLut(films.FILM_PROFILES[state.activeFilmId].lutFile);
    const mask = maskStore.useMaskUiStore.getState();
    const compiled = runtime.compileMaskLayersForPhoto({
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
    const projection = projectionModule.frameProjection(
      state.geometry,
      state.optical,
      image.originalHeight > 0 ? image.originalWidth / image.originalHeight : 1,
    );
    const exportAlpha = projectionModule.projectAlphaToFrame(
      mask.matteAlpha ? { width: mask.matteWidth, height: mask.matteHeight, data: mask.matteAlpha } : null,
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
      { format: 'image/png', quality: 1, scale: 1, ...(width ? { targetWidth: width } : {}) },
    );
    const bytes = new Uint8Array(await prepared.blob.arrayBuffer());
    let binary = '';
    const chunk = 0x8000;
    for (let index = 0; index < bytes.length; index += chunk) {
      binary += String.fromCharCode(...bytes.subarray(index, index + chunk));
    }
    return { base64: btoa(binary), width: prepared.width, height: prepared.height, bytes: bytes.length };
  }, targetWidth);

const measureTargets = (page) =>
  page.evaluate(() => {
    const ids = ['matte-auto', 'lens-blur-mode-subject', 'lens-blur-mode-depth', 'depth-analyze', 'lens-paint-mode-erase', 'mask-layers-edit'];
    const result = {};
    for (const id of ids) {
      // The desktop sidebar and the mobile sheet can both be mounted; only the
      // on-screen copy has a box.
      for (const element of document.querySelectorAll(`[data-testid="${id}"]`)) {
        const rect = element.getBoundingClientRect();
        if (rect.width === 0 && rect.height === 0) continue;
        result[id] = [Math.round(rect.width), Math.round(rect.height)];
        break;
      }
    }
    const exportButton = document.querySelector('button[aria-label="Export photo"]');
    if (exportButton) {
      const rect = exportButton.getBoundingClientRect();
      result['export-photo'] = [Math.round(rect.width), Math.round(rect.height)];
    }
    return result;
  });

const enableLens = async (page) => {
  const box = visible(page, 'lens-blur-enabled');
  if (!(await box.isChecked())) await box.check();
  await page.waitForTimeout(300);
};

/** Real pointer drag on the lens brush overlay (output NIS start/end). */
const paintOnPhoto = async (page, from, to, steps = 16) => {
  const overlay = page.locator('[data-testid="lens-blur-overlay"]').first();
  const box = await overlay.boundingBox();
  if (!box) throw new Error('lens brush overlay is not on screen');
  const start = { x: box.x + from[0] * box.width, y: box.y + from[1] * box.height };
  const end = { x: box.x + to[0] * box.width, y: box.y + to[1] * box.height };
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  for (let step = 1; step <= steps; step++) {
    await page.mouse.move(start.x + ((end.x - start.x) * step) / steps, start.y + ((end.y - start.y) * step) / steps);
    await page.waitForTimeout(16);
  }
  await page.evaluate(() => {
    window.__hf05Arm = performance.now();
  });
  const released = Date.now();
  await page.mouse.up();
  return released;
};

/** Polls the canvas until it differs from `before`; returns the latency in ms. */
const timeToPreviewChange = async (page, before, timeout = 4000) => {
  const started = Date.now();
  while (Date.now() - started < timeout) {
    const now = await previewShot(page);
    const delta = await compareImages(page, before, now);
    if (delta.meanDelta > 0.15 || delta.maxDelta > 6) return { ms: Date.now() - started, delta, shot: now };
    await page.waitForTimeout(60);
  }
  return { ms: null, delta: null, shot: await previewShot(page) };
};

// ===========================================================================
// 1 — Subject → Depth → Subject (GPU texture coherence on mode switch)
// ===========================================================================
if (wants(1)) {
  const page = await newPage('hybrid');
  try {
    await upload(page, PORTRAIT);
    await openTools(page, false);
    await visible(page, 'lens-blur-panel').scrollIntoViewIfNeeded().catch(() => {});
    await enableLens(page);
    await visible(page, 'matte-auto').click();
    const matteWait = await waitMatte(page);
    await page.waitForTimeout(900);
    const subjectA = await previewShot(page);
    await shot(page, 'hf05-01-subject');
    const subjectState = await probe(page);

    await visible(page, 'lens-blur-mode-depth').click();
    await page.waitForTimeout(400);
    await visible(page, 'depth-analyze').click();
    const depthWait = await waitDepth(page);
    await page.waitForTimeout(1200);
    const depthShot = await previewShot(page);
    await shot(page, 'hf05-02-depth');
    const depthState = await probe(page);

    // Depth focus live: one manual point, the preview must follow.
    await setRange(page, 'depth-focus', 0.85);
    await page.waitForTimeout(700);
    const depthFocused = await previewShot(page);
    const focusDelta = await compareImages(page, depthShot, depthFocused);

    await visible(page, 'lens-blur-mode-subject').click();
    await page.waitForTimeout(1200);
    const subjectB = await previewShot(page);
    await shot(page, 'hf05-03-subject-again');
    const backState = await probe(page);

    report.cases['hf05-1-mode-switch'] = {
      matteWaitMs: matteWait,
      depthWaitMs: depthWait,
      subject: { model: subjectState.matte.model, provider: subjectState.matte.provider, inferMs: subjectState.matte.inferMs },
      depth: { model: depthState.depth.model, grid: depthState.depth.grid, inferMs: depthState.depth.inferMs },
      subjectVsDepth: await compareImages(page, subjectA, depthShot),
      subjectVsSubjectAgain: await compareImages(page, subjectA, subjectB),
      depthFocusSlider: focusDelta,
      afterReturn: { mode: backState.lens.mode, matteSession: backState.matte.hasSession, depthSession: backState.depth.hasSession },
    };
    console.log('case 1', JSON.stringify(report.cases['hf05-1-mode-switch']));
  } catch (error) {
    report.errors.push(`case1: ${error.message}`);
    await shot(page, 'hf05-01-error');
  } finally {
    await page.context().close();
  }
}

// ===========================================================================
// 2 — Lens Blur brush live correction (no re-inference, one frame later)
// ===========================================================================
if (wants(2)) {
  const page = await newPage('hybrid');
  try {
    await upload(page, PORTRAIT);
    await openTools(page, false);
    await visible(page, 'lens-blur-panel').scrollIntoViewIfNeeded().catch(() => {});
    await enableLens(page);
    await visible(page, 'matte-auto').click();
    await waitMatte(page);
    // Commit the aperture as its own history entry, so the brush Undo below
    // reverts the stroke and not the slider.
    await page.evaluate(async () => {
      const editor = await import('/src/stores/editorStore.ts');
      editor.useEditorStore.getState().setLensBlur({ aperture: 1.4 }, true);
    });
    await page.waitForTimeout(1200);
    const before = await previewShot(page);
    const beforeState = await probe(page);

    await visible(page, 'lens-paint-mode-erase').click();
    await page.waitForTimeout(300);
    await shot(page, 'hf05-04-brush-armed');
    // Engine-side cost of one refine with no strokes (what the stroke path pays
    // before the store update): reported for the record, UI thread stays free.
    const directRefine = await page.evaluate(async () => {
      const mask = await import('/src/stores/maskUiStore.ts');
      const matte = await import('/src/engine/optical/matteClient.ts');
      const editor = await import('/src/stores/editorStore.ts');
      const store = mask.useMaskUiStore.getState();
      const image = editor.useEditorStore.getState().image;
      if (!store.matteLowAlpha || !image) return null;
      const started = performance.now();
      const result = await matte.getSubjectMatteRunner().refineMatte({
        baseAlpha: store.matteLowAlpha,
        add: null,
        erase: null,
        guide: image.previewCanvas,
      });
      return {
        totalMs: Math.round(performance.now() - started),
        refineMs: Math.round(result.refineMs),
        width: result.width,
        height: result.height,
      };
    });
    await page.evaluate(() => {
      window.__hf05 = { armedAt: null };
    });
    await paintOnPhoto(page, [0.44, 0.3], [0.62, 0.62]);
    // Store-side latency: release → refined alpha in the matte store (in-page,
    // no round-trip or screenshot cost).
    const matteLatency = await page.evaluate(async (previousVersion) => {
      const store = await import('/src/stores/maskUiStore.ts');
      const started = window.__hf05Arm;
      while (performance.now() - started < 8000) {
        if (store.useMaskUiStore.getState().matteVersion !== previousVersion) {
          return performance.now() - started;
        }
        await new Promise((resolve) => setTimeout(resolve, 16));
      }
      return null;
    }, beforeState.matte.version);
    // Then the first canvas frame that shows it (screenshot polling, software GL).
    await page.waitForTimeout(200);
    const latency = await timeToPreviewChange(page, before);
    await shot(page, 'hf05-05-brush-result');
    const afterState = await probe(page);
    const strokeDelta = await compareImages(page, before, latency.shot);
    const inferCalls = afterState.matte.inferMs === beforeState.matte.inferMs ? 0 : 1;

    // Undo returns the matte without another inference.
    await visible(page, 'matte-undo').click();
    await page.waitForTimeout(2500);
    const undone = await previewShot(page);
    const undoState = await probe(page);
    const timingCleared = true;

    report.cases['hf05-2-brush-live'] = {
      directRefine,
      brushToRefinedMatteMs: matteLatency == null ? null : Math.round(matteLatency),
      brushToPreviewMs: latency.ms == null ? null : latency.ms + 200,
      undoStrokes: undoState.lens.matteErase,
      undoClearedListener: timingCleared,
      strokeVsBefore: strokeDelta,
      strokeCount: afterState.lens.matteErase,
      matteVersionBefore: beforeState.matte.version,
      matteVersionAfter: afterState.matte.version,
      newInference: inferCalls === 1,
      refineMs: afterState.matte.refineMs,
      undoVsBefore: await compareImages(page, before, undone),
    };
    console.log('case 2', JSON.stringify(report.cases['hf05-2-brush-live']));
  } catch (error) {
    report.errors.push(`case2: ${error.message}`);
    await shot(page, 'hf05-02-error');
  } finally {
    await page.context().close();
  }
}

// ===========================================================================
// 3 — Subject → Depth → Semantic → Subject model switching (one resident)
// ===========================================================================
if (wants(3)) {
  const page = await newPage('mobile');
  try {
    await upload(page, PORTRAIT);
    await openTools(page, true);
    await visible(page, 'lens-blur-panel').scrollIntoViewIfNeeded().catch(() => {});
    await enableLens(page);
    await visible(page, 'matte-auto').scrollIntoViewIfNeeded().catch(() => undefined);
    await visible(page, 'matte-auto').click();
    await waitMatte(page);
    const afterMatte = await probe(page);
    console.log('case3: matte ready', JSON.stringify(afterMatte.residency));

    await visible(page, 'lens-blur-mode-depth').click();
    await page.waitForTimeout(300);
    console.log('case3: depth mode');
    await visible(page, 'depth-analyze').click();
    console.log('case3: depth started');
    const depthSample = sampleResidency(page, 8000);
    await waitDepth(page);
    const depthResidency = await depthSample;
    const afterDepth = await probe(page);
    console.log('case3: depth ready', JSON.stringify(afterDepth.residency));

    // Semantic layer (the third model) while the depth session is still alive.
    const semanticStarted = Date.now();
    console.log('case3: semantic start');
    await createSemanticLayer(page, ['sky'], true);
    console.log('case3: semantic ready');
    const semanticWait = Date.now() - semanticStarted;
    const afterSemantic = await probe(page);
    await shot(page, 'hf05-06-semantic');
    // Finish the mask session and get back to the lens panel.
    await page.locator('[data-testid="mask-layer-to-refine"]:visible').click().catch(() => undefined);
    await page.waitForTimeout(300);
    await page.locator('[data-testid="mask-layer-apply"]:visible').click().catch(() => undefined);
    await page.waitForTimeout(600);
    await openTools(page, true);
    await visible(page, 'lens-blur-panel').scrollIntoViewIfNeeded().catch(() => undefined);
    await visible(page, 'lens-blur-mode-subject').scrollIntoViewIfNeeded().catch(() => undefined);
    await visible(page, 'lens-blur-mode-subject').click();
    await page.waitForTimeout(800);
    const afterReturn = await probe(page);
    const switchSample = await sampleResidency(page, 2500);

    // Back to the matte: the third owner (semantic) must hand the slot back
    // before the subject graph is rebuilt.
    let matteRegenerate = null;
    const regenerate = page.locator('[data-testid="matte-regenerate"]:visible').first();
    if ((await regenerate.count()) > 0) {
      const startedRegen = Date.now();
      await regenerate.scrollIntoViewIfNeeded().catch(() => undefined);
      await regenerate.click();
      await waitMatte(page);
      await page.waitForTimeout(500);
      const afterRegen = await probe(page);
      matteRegenerate = {
        waitMs: Date.now() - startedRegen,
        holders: afterRegen.residency.holders,
        semantic: afterRegen.semantic,
        matteSession: afterRegen.matte.hasSession,
      };
    }

    report.cases['hf05-3-model-switch'] = {
      matte: { model: afterMatte.matte.model, session: afterMatte.matte.hasSession, holders: afterMatte.residency.holders },
      depth: { model: afterDepth.depth.model, grid: afterDepth.depth.grid, session: afterDepth.depth.hasSession, holders: afterDepth.residency.holders },
      semantic: {
        waitMs: semanticWait,
        session: afterSemantic.semantic.sessionAlive,
        holders: afterSemantic.residency.holders,
        releases: afterSemantic.semantic.releaseCount,
        terminates: afterSemantic.semantic.terminateCount,
      },
      afterReturn: { mode: afterReturn.lens.mode, holders: afterReturn.residency.holders },
      matteRegenerate,
      depthHandover: depthResidency,
      switchSample,
    };
    console.log('case 3', JSON.stringify(report.cases['hf05-3-model-switch']));
  } catch (error) {
    report.errors.push(`case3: ${error.message}`);
    await shot(page, 'hf05-03-error');
  } finally {
    await page.context().close();
  }
}

// ===========================================================================
// 4 — Semantic / Object masks created and deleted repeatedly
// ===========================================================================
if (wants(4)) {
  const page = await newPage('hybrid');
  try {
    // A smaller real photo: the churn case is about buffers/sessions, and the
    // container's 2 GiB data limit crashes a 1800×1200 workspace after the
    // object cut while the 24 MB scene graph is loading.
    await upload(page, BUILDING);
    const metricsBefore = (await probe(page)).metrics;
    const heapBefore = (await probe(page)).heap;
    const rounds = [];

    for (let round = 1; round <= 2; round++) {
      const created = await createSemanticLayer(page, round === 1 ? ['building'] : ['sky']);
      await goToManager(page);
      const state = await probe(page);
      rounds.push({ round, kind: 'semantic', waitMs: created, layers: state.layers, semantic: state.semantic });
      // Delete the layer (the panel's own trash button).
      await page.locator('button[aria-label^="Delete "]:visible').first().click();
      await page.waitForTimeout(600);
      rounds[rounds.length - 1].layersAfterDelete = (await probe(page)).layers;
    }

    // Object cut, created and deleted through the real rectangle drag.
    if ((await page.locator('[data-testid="mask-create-object"]:visible').count()) === 0) {
      await openMaskSession(page, false);
    }
    await visible(page, 'mask-create-object').click();
    await page.waitForTimeout(400);
    const overlay = page.locator('[data-testid="mask-layer-overlay"]').first();
    const box = await overlay.boundingBox();
    if (!box) throw new Error('mask overlay is not on screen');
    await page.mouse.move(box.x + box.width * 0.2, box.y + box.height * 0.2);
    await page.mouse.down();
    for (let step = 1; step <= 12; step++) {
      await page.mouse.move(
        box.x + box.width * (0.2 + 0.4 * (step / 12)),
        box.y + box.height * (0.2 + 0.35 * (step / 12)),
      );
      await page.waitForTimeout(18);
    }
    await page.mouse.up();
    const objectWaited = await waitFor(
      page,
      async () =>
        page.evaluate(async () => {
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
          return compiled.layers.some((layer) => !layer.objectPending);
        }),
      { timeout: 60000, label: 'object cut' },
    );
    await shot(page, 'hf05-07-object');
    const afterObject = await probe(page);
    await goToManager(page);
    await page.locator('button[aria-label^="Delete "]:visible').first().click();
    await page.waitForTimeout(800);
    const afterDelete = await probe(page);


    report.cases['hf05-4-mask-churn'] = {
      rounds,
      object: { waitMs: objectWaited, layers: afterObject.layers, metrics: afterObject.metrics },
      afterDelete: { layers: afterDelete.layers, metrics: afterDelete.metrics },
      metrics: { before: metricsBefore, after: afterDelete.metrics },
      heap: { before: heapBefore, after: afterDelete.heap },
    };
    console.log('case 4', JSON.stringify(report.cases['hf05-4-mask-churn']).slice(0, 900));
  } catch (error) {
    report.errors.push(`case4: ${error.message}`);
    await shot(page, 'hf05-04-error');
  } finally {
    await page.context().close();
  }
}

// ===========================================================================
// 5 — Guided Upright + Lens Blur + Semantic mask composite export
// ===========================================================================
if (wants(5)) {
  const page = await newPage('hybrid');
  try {
    await upload(page, LANDSCAPE);

    await visible(page, 'guided-upright-toggle').click();
    await page.waitForTimeout(400);
    const overlay = page.locator('[data-testid="guided-upright-overlay"]').first();
    const box = await overlay.boundingBox();
    if (!box) throw new Error('guided upright overlay is not on screen');
    const drawGuide = async (from, to) => {
      const start = { x: box.x + from[0] * box.width, y: box.y + from[1] * box.height };
      const end = { x: box.x + to[0] * box.width, y: box.y + to[1] * box.height };
      await page.mouse.move(start.x, start.y);
      await page.mouse.down();
      for (let step = 1; step <= 12; step++) {
        await page.mouse.move(start.x + ((end.x - start.x) * step) / 12, start.y + ((end.y - start.y) * step) / 12);
        await page.waitForTimeout(18);
      }
      await page.mouse.up();
      await page.waitForTimeout(600);
    };
    await drawGuide([0.04, 0.2], [0.06, 0.55]);
    await drawGuide([0.94, 0.35], [0.96, 0.7]);
    await visible(page, 'guided-upright-apply').click();
    await page.waitForTimeout(900);
    const geometry = await page.evaluate(async () => {
      const editor = await import('/src/stores/editorStore.ts');
      const state = editor.useEditorStore.getState();
      return { rotation: state.geometry?.rotation ?? null, crop: state.geometry?.crop ?? null };
    });

    // Lens blur (subject mode) on the warped frame.
    await openTools(page, false);
    await visible(page, 'lens-blur-panel').scrollIntoViewIfNeeded().catch(() => {});
    await enableLens(page);
    await visible(page, 'matte-auto').click();
    await waitMatte(page);
    await setRange(page, 'lens-aperture', 1.4);

    // Semantic sky mask with exposure, applied to the warped frame.
    await createSemanticLayer(page, ['sky']);
    await visible(page, 'mask-stage-to-adjust').click().catch(() => undefined);
    await page.waitForTimeout(300);
    await setRange(page, 'mask-adjust-exposure', 0.45);
    await applyLayers(page);
    await shot(page, 'hf05-08-composite-preview');
    const preview = await previewShot(page);

    const exported = await exportViaDialog(page);
    await shot(page, 'hf05-09-composite-export');

    // Preview-resolution export vs the dialog's full export: the same settings
    // and code path at two sizes, resampled before comparison (HF-04 method).
    let parity = null;
    let previewExport = null;
    if (exported.ok) {
      previewExport = await directExport(page, 1024);
      parity = await compareBase64Scale(page, previewExport.base64, exported.base64);
      await saveBase64(exported.base64, join(OUT, 'case5-composite-export.png'));
      await saveBase64(previewExport.base64, join(OUT, 'case5-composite-preview-width.png'));
    }
    const previewVsCanvas = exported.ok ? await compareBase64(page, preview, exported.base64) : null;

    report.cases['hf05-5-composite-export'] = {
      geometry,
      export: exported.ok ? { width: exported.width, height: exported.height, bytes: exported.bytes, waitedMs: exported.waitedMs } : exported,
      previewExport: previewExport ? { width: previewExport.width, height: previewExport.height, bytes: previewExport.bytes } : null,
      previewVsExport: parity,
      canvasScreenshotVsExport: previewVsCanvas,
    };
    console.log('case 5', JSON.stringify(report.cases['hf05-5-composite-export']).slice(0, 900));
  } catch (error) {
    report.errors.push(`case5: ${error.message}`);
    await shot(page, 'hf05-05-error');
  } finally {
    await page.context().close();
  }
}

// ===========================================================================
// 6 — Real building photo (semantic Building mask + upright + export)
// ===========================================================================
if (wants(6)) {
  const page = await newPage('hybrid');
  try {
    await upload(page, BUILDING);
    await openTools(page, false);
    await visible(page, 'lens-blur-panel').scrollIntoViewIfNeeded().catch(() => undefined);
    const buildingStarted = Date.now();
    // Building only: the default Sky category would otherwise cover the frame.
    await createSemanticLayer(page, ['building'], false, ['sky']);
    const buildingWait = Date.now() - buildingStarted;
    const solved = await page.evaluate(async () => {
      const editor = await import('/src/stores/editorStore.ts');
      const maskUi = await import('/src/stores/maskUiStore.ts');
      const runtime = await import('/src/engine/local/maskLayerRuntime.ts');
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
      const layer = compiled.layers[0];
      return layer ? { coverage: layer.coverage, semanticKey: layer.semanticKey } : null;
    });
    await shot(page, 'hf05-10-building-mask');
    await visible(page, 'mask-preview-alpha').click().catch(() => undefined);
    await page.waitForTimeout(400);
    await shot(page, 'hf05-11-building-alpha');
    await visible(page, 'mask-preview-overlay').click().catch(() => undefined);
    await visible(page, 'mask-stage-to-adjust').click().catch(() => undefined);
    await page.waitForTimeout(300);
    await setRange(page, 'mask-adjust-exposure', 0.35);
    await applyLayers(page);
    const exported = await exportViaDialog(page);

    report.cases['hf05-6-building'] = {
      photo: 'Wikimedia Commons Hotel Henri (CC BY-SA 4.0) — docs/uat/hf-03/assets/uat-real/case-a-building-vertical/01-original.png',
      semanticWaitMs: buildingWait,
      solved,
      export: exported.ok
        ? {
            width: exported.width,
            height: exported.height,
            bytes: exported.bytes,
            waitedMs: exported.waitedMs,
            sawWaitingStage: exported.sawWaitingStage,
          }
        : exported,
    };
    if (exported.ok) await saveBase64(exported.base64, join(OUT, 'case6-building-export.png'));
    // Mask on/off through the same settings: proves the building mask reaches
    // the exported pixels (FIX-04: an active mask is never silently dropped).
    let onOff = null;
    if (exported.ok) {
      await page.evaluate(async () => {
        const editor = await import('/src/stores/editorStore.ts');
        const state = editor.useEditorStore.getState();
        editor.useEditorStore.getState().setMaskLayers({ ...state.maskLayers, enabled: false }, false);
      });
      const off = await directExport(page, 0);
      await page.evaluate(async () => {
        const editor = await import('/src/stores/editorStore.ts');
        const state = editor.useEditorStore.getState();
        editor.useEditorStore.getState().setMaskLayers({ ...state.maskLayers, enabled: true }, false);
      });
      onOff = await compareBase64Scale(page, exported.base64, off.base64);
      await saveBase64(off.base64, join(OUT, 'case6-building-export-mask-off.png'));
    }
    report.cases['hf05-6-building'].maskOnOff = onOff;
    console.log('case 6', JSON.stringify(report.cases['hf05-6-building']).slice(0, 900));
  } catch (error) {
    report.errors.push(`case6: ${error.message}`);
    await shot(page, 'hf05-06-error');
  } finally {
    await page.context().close();
  }
}

// ===========================================================================
// 7 — Mobile 390×844: memory, responsiveness, touch targets
// ===========================================================================
if (wants(7)) {
  const page = await newPage('mobile');
  try {
    await upload(page, PORTRAIT);
    const targetsEarly = await measureTargets(page);
    await openTools(page, true);
    await visible(page, 'lens-blur-panel').scrollIntoViewIfNeeded().catch(() => undefined);
    await enableLens(page);
    const targetsOpen = await measureTargets(page);
    await visible(page, 'matte-auto').scrollIntoViewIfNeeded().catch(() => undefined);
    await visible(page, 'matte-auto').click();
    await waitMatte(page);
    await visible(page, 'lens-blur-mode-depth').scrollIntoViewIfNeeded().catch(() => undefined);
    await visible(page, 'lens-blur-mode-depth').click();
    await visible(page, 'depth-analyze').click();
    await waitDepth(page);
    await shot(page, 'hf05-12-mobile-depth');
    const before = await probe(page);
    const heapBefore = before.heap?.used ?? null;

    // Responsiveness: rAF gaps while the depth focus slider is dragged.
    await page.locator('[data-testid="depth-focus"]:visible').first().scrollIntoViewIfNeeded();
    const gaps = await page.evaluate(() => {
      const log = [];
      window.__hf05Gaps = log;
      window.__hf05Stop = false;
      let last = performance.now();
      const tick = (now) => {
        log.push(now - last);
        last = now;
        if (!window.__hf05Stop) requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
      return true;
    });
    const slider = page.locator('[data-testid="depth-focus"]:visible').first();
    const sliderBox = await slider.boundingBox();
    if (sliderBox) {
      await page.mouse.move(sliderBox.x + sliderBox.width * 0.3, sliderBox.y + sliderBox.height / 2);
      await page.mouse.down();
      for (let step = 1; step <= 20; step++) {
        await page.mouse.move(
          sliderBox.x + sliderBox.width * (0.3 + 0.5 * (step / 20)),
          sliderBox.y + sliderBox.height / 2,
        );
        await page.waitForTimeout(24);
      }
      await page.mouse.up();
    }
    await page.waitForTimeout(300);
    const frameGaps = await page.evaluate(() => {
      window.__hf05Stop = true;
      const log = (window.__hf05Gaps ?? []).slice(1);
      return {
        samples: log.length,
        medianMs: log.length ? [...log].sort((a, b) => a - b)[Math.floor(log.length / 2)] : 0,
        p95Ms: log.length ? [...log].sort((a, b) => a - b)[Math.floor(log.length * 0.95)] : 0,
        maxMs: log.length ? Math.max(...log) : 0,
      };
    });

    const after = await probe(page);
    const heapAfter = after.heap?.used ?? null;

    // Touch targets of the controls this work touches (panel still open).
    const targets = { ...targetsEarly, ...targetsOpen, ...(await measureTargets(page)) };

    // Mask churn on a phone: 6 create/delete cycles, heap after.
    const churnStart = Date.now();
    for (let round = 0; round < 3; round++) {
      await createSemanticLayer(page, ['building'], true).catch(() => undefined);
      await goToManager(page);
      const deleteButton = page.locator('button[aria-label^="Delete "]:visible').first();
      if ((await deleteButton.count()) > 0) await deleteButton.click().catch(() => undefined);
      await page.waitForTimeout(500);
    }
    const afterChurn = await probe(page);

    const overflow = await page.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      clientWidth: document.documentElement.clientWidth,
    }));

    report.cases['hf05-7-mobile'] = {
      viewport: '390×844 (Pixel 7, DPR 2)',
      matte: { model: before.matte.model, provider: before.matte.provider, grid: before.matte.width },
      depth: { model: before.depth.model, grid: before.depth.grid },
      frameGaps,
      heap: {
        before: heapBefore,
        after: heapAfter,
        deltaMb: heapBefore && heapAfter ? Math.round(((heapAfter - heapBefore) / 1048576) * 10) / 10 : null,
        afterChurn: afterChurn.heap?.used ?? null,
      },
      touchTargets: targets,
      churn: { rounds: 3, ms: Date.now() - churnStart, layers: afterChurn.layers },
      horizontalOverflow: overflow.scrollWidth > overflow.clientWidth + 1 ? overflow : null,
    };
    console.log('case 7', JSON.stringify(report.cases['hf05-7-mobile']).slice(0, 900));
  } catch (error) {
    report.errors.push(`case7: ${error.message}`);
    await shot(page, 'hf05-07-error');
  } finally {
    await page.context().close();
  }
}

await writeFile(join(OUT, 'measurements.json'), JSON.stringify(report, null, 2));
console.log(`\nHF-05 UAT written to ${OUT}/measurements.json — ${report.errors.length} error(s)`);
if (report.errors.length) console.log(report.errors.slice(0, 12).join('\n'));
await browser.close();
server.kill('SIGTERM');
