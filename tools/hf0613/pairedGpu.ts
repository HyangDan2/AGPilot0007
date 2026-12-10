import { chromium, type Page } from 'playwright';
import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { Sample, Mode } from '../hf0611/product';

const output = resolve(process.env.HF0613_OUT ?? '.private/hf-06-1-3/gpu');
const endpoints = [
  { label: process.env.HF0613_BASE_LABEL ?? 'B0', sha: process.env.HF0613_BASE_SHA ?? 'db6ee33804e05b6b37dcc69a263dcf553b0ca0f6', url: process.env.HF0613_BASE_URL ?? 'http://127.0.0.1:5192' },
  { label: process.env.HF0613_LABEL ?? 'B1', sha: process.env.HF0613_CODE_SHA ?? 'f9382bb005ab4b3fbe782a7ed7323e065d2f6081',
    url: process.env.HF0613_URL ?? 'http://127.0.0.1:5191' },
];
const official = (['depth-no-matte', 'subject', 'depth', 'depth-plate'] as Mode[]).flatMap(mode =>
  (['native', 'custom', 'odd'] as const).map(path => ({
    id: `${mode}:${path}`, official: true, path, sample: {
      pattern: 'forest', mode, width: path === 'odd' ? 769 : 768, height: path === 'odd' ? 513 : 512,
      radius: 48, quality: 'preview', lut: true, grain: 20,
    } satisfies Sample,
  })));
const profiles = [
  { id: 'export:step-depth', official: false, path: 'odd', sample: { pattern: 'hair', mode: 'depth', width: 769, height: 513,
    radius: 48, quality: 'export', lut: true } satisfies Sample },
  { id: 'export:real-photo-matte', official: false, path: 'native', sample: { pattern: 'red-green', mode: 'depth-plate',
    photo: '/docs/qa/hf01_3/img/uat01-original.jpg', mattePhoto: '/docs/qa/hf01_3/img/uat01-alpha.png',
    width: 768, height: 512, radius: 26, quality: 'export', lut: true } satisfies Sample },
];
const realDepthPath = '/docs/hf-02/assets/case3-portrait-foreground';
const realDepth = { id: 'export:inferred-depth', official: false, path: 'odd',
  depthPhoto: `${realDepthPath}/03-depth-map.png`, sample: {
    pattern: 'flat', photo: `${realDepthPath}/01-original.png`, mattePhoto: `${realDepthPath}/02-subject-matte.png`,
    mode: 'depth-plate', width: 427, height: 640, radius: 19, quality: 'export', lut: true,
  } satisfies Sample };
const scenarios = process.env.HF0613_REAL_DEPTH_ONLY === '1' ? [realDepth] : [...official, ...profiles];
const blocks = 6;
const perBlock = 12;
mkdirSync(output, { recursive: true });

async function prepare(page: Page, sample: Sample, force: boolean, depthPhoto?: string) {
  return page.evaluate(async ({ sample, force, depthPhoto }) => {
    const p = await window.opticalProduct.createProduct();
    const fixture = await p.prepare(sample);
    if (depthPhoto) {
      const response = await fetch(depthPhoto);
      if (!response.ok) throw new Error(`Unavailable depth fixture: ${response.status}`);
      const bitmap = await createImageBitmap(await response.blob());
      const { width, height } = fixture.plan;
      const canvas = new OffscreenCanvas(width, height);
      const ctx = canvas.getContext('2d')!;
      ctx.drawImage(bitmap, 0, 0, width, height);
      bitmap.close();
      const pixels = ctx.getImageData(0, 0, width, height).data;
      fixture.plan.depth = Float32Array.from({ length: width * height }, (_, i) => 1 - pixels[i * 4] / 255);
      fixture.plan.focusPlane = 0.818;
      fixture.plan.focusRange = 0.17;
    }
    const { gl } = p;
    const ext = gl.getExtension('EXT_disjoint_timer_query_webgl2');
    if (!ext) throw new Error('GPU timer query is unavailable');
    if (!p.environment.renderer || /swiftshader|software|llvmpipe/i.test(p.environment.renderer)) {
      throw new Error(`Hardware GPU required, detected ${p.environment.renderer}`);
    }
    const render = () => force ? p.renderOffscreenFallback(() => fixture.render()) : fixture.render();
    const names = new WeakMap<WebGLProgram, string>();
    const getLocation = gl.getUniformLocation.bind(gl);
    gl.getUniformLocation = (program, name) => {
      if (name === 'u_q02_lens_scene') names.set(program, 'gatherComposite');
      if (name === 'u_q02_plate_scene') names.set(program, 'plate');
      if (name === 'u_destination_size') names.set(program, 'customMip');
      return getLocation(program, name);
    };
    const draw = gl.drawArrays.bind(gl);
    const generate = gl.generateMipmap.bind(gl);
    const blit = gl.blitFramebuffer.bind(gl);

    async function measure(stages: boolean, cacheMiss = false) {
      const frame = cacheMiss ? () => fixture.render({ ...fixture.plan }) : render;
      const queries: { query: WebGLQuery; label: string }[] = [];
      const query = (label: string, run: () => void) => {
        const queryObject = gl.createQuery();
        if (!queryObject) throw new Error('GPU query allocation failed');
        gl.beginQuery(ext.TIME_ELAPSED_EXT, queryObject);
        try { run(); } finally { gl.endQuery(ext.TIME_ELAPSED_EXT); }
        queries.push({ query: queryObject, label });
      };
      if (stages) {
        gl.drawArrays = (kind, first, count) => {
          const program = gl.getParameter(gl.CURRENT_PROGRAM) as WebGLProgram;
          query(names.get(program) ?? 'scene', () => draw(kind, first, count));
        };
        gl.generateMipmap = target => {
          // An injected failure has no GPU interval and is expected on this route.
          if (target !== gl.TEXTURE_2D) generate(target);
          else query('nativeMip', () => generate(target));
        };
        gl.blitFramebuffer = (...args) => query('customMip', () => blit(...args));
      }
      const start = performance.now();
      try {
        if (stages) frame();
        else query('total', frame);
      } finally {
        if (stages) {
          gl.drawArrays = draw;
          gl.generateMipmap = generate;
          gl.blitFramebuffer = blit;
        }
      }
      const submitMs = performance.now() - start;
      gl.finish();
      const wallMs = performance.now() - start;
      let disjoint = !!gl.getParameter(ext.GPU_DISJOINT_EXT);
      const deadline = performance.now() + 2000;
      while (!disjoint && performance.now() < deadline &&
          queries.some(({ query }) => !gl.getQueryParameter(query, gl.QUERY_RESULT_AVAILABLE))) {
        await new Promise(resolve => setTimeout(resolve, 4));
        disjoint = !!gl.getParameter(ext.GPU_DISJOINT_EXT);
      }
      const gpu: Record<string, number> = {};
      let excluded = disjoint ? 'disjoint' : null;
      for (const { query, label } of queries) {
        if (!excluded) {
          const ns = gl.getQueryParameter(query, gl.QUERY_RESULT_AVAILABLE)
            ? gl.getQueryParameter(query, gl.QUERY_RESULT) : null;
          if (!ns || !Number.isFinite(ns)) excluded = 'query-unavailable-or-zero';
          else gpu[label] = (gpu[label] ?? 0) + ns / 1e6;
        }
        gl.deleteQuery(query);
      }
      return { gpu: excluded ? {} : gpu, submitMs, wallMs, excluded };
    }
    Object.assign(window, { hf0613Perf: {
      async batch(count: number, stages = false) {
        const rows = [];
        for (let i = 0; i < count; i++) rows.push(await measure(stages));
        return { rows, paths: p.renderer.lensMipPaths ?? null, failures: p.renderer.lensFailures, error: gl.getError() };
      },
      warm() { for (let i = 0; i < 6; i++) { render(); gl.finish(); } },
      coldPlan() { return force ? null : measure(false, true); },
      dispose() { p.renderer.destroy(); p.canvas.remove(); },
    } });
    return { environment: p.environment, opticalTaps: fixture.plan.tapCount };
  }, { sample, force, depthPhoto });
}

const browser = await chromium.launch({ channel: 'chrome', args: ['--enable-gpu'] });
const results = [];
try {
  const pages = await Promise.all(endpoints.map(async endpoint => {
    const page = await browser.newPage();
    await page.goto(`${endpoint.url}/tools/hf0611/product.html`);
    await page.waitForFunction(() => !!window.opticalProduct);
    return page;
  }));
  const indices = [0, 1];
  for (const [index, scenario] of scenarios.entries()) {
    const captures = [];
    for (const i of indices) {
      const metadata = await prepare(pages[i], scenario.sample,
        endpoints[i].label !== 'B0' && scenario.path === 'custom', 'depthPhoto' in scenario ? scenario.depthPhoto : undefined);
      const cold = await pages[i].evaluate(() => (window as any).hf0613Perf.batch(1));
      await pages[i].evaluate(() => (window as any).hf0613Perf.warm());
      const cacheMiss = await pages[i].evaluate(() => (window as any).hf0613Perf.coldPlan());
      captures[i] = { ...endpoints[i], metadata, cold, cacheMiss, paired: [], stages: null };
    }
    for (let block = 0; block < blocks; block++) {
      const order = (block + index) % 2 ? [1, 0] : indices;
      for (const i of order) {
        const result = await pages[i].evaluate((count) => (window as any).hf0613Perf.batch(count), perBlock);
        captures[i].paired.push({ block, order, ...result });
      }
    }
    for (const i of indices) {
      captures[i].stages = await pages[i].evaluate(() => (window as any).hf0613Perf.batch(4, true));
      await pages[i].evaluate(() => (window as any).hf0613Perf.dispose());
    }
    results.push({ scenario, captures });
    writeFileSync(resolve(output, 'timer-raw.json'), JSON.stringify({ blocks, perBlock, results }, null, 2));
    process.stderr.write(`Measured ${scenario.id}\n`);
  }

  function percentile(values: number[], p: number) {
    return values.length ? values.sort((a, b) => a - b)[Math.ceil(values.length * p) - 1] : null;
  }
  const table = results.map(({ scenario, captures }) => {
    const metrics = captures.map(capture => {
      const rows = capture.paired.flatMap(batch => batch.rows);
      const valid = rows.filter(row => !row.excluded && row.gpu.total !== undefined);
      return { label: capture.label, valid: valid.length, excluded: rows.length - valid.length,
        median: percentile(valid.map(row => row.gpu.total), 0.5),
        p95: percentile(valid.map(row => row.gpu.total), 0.95),
        cpuWallP95: percentile(valid.map(row => row.wallMs), 0.95),
        failures: capture.paired.at(-1)?.failures, errors: capture.paired.map(batch => batch.error).filter(Boolean),
      };
    });
    function increase(stat: 'median' | 'p95') {
      const baseline = metrics[0][stat], candidate = metrics[1][stat];
      return baseline && candidate ? (candidate / baseline - 1) * 100 : null;
    }
    return { id: scenario.id, official: scenario.official, metrics, medianIncrease: increase('median'), p95Increase: increase('p95') };
  });
  writeFileSync(resolve(output, 'timer-summary.json'), JSON.stringify(table, null, 2));
} finally {
  await browser.close();
}
