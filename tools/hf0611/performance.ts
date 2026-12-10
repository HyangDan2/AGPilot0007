import { chromium } from 'playwright';
import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

const out = resolve(process.env.HF0611_OUT ?? '.private/hf-06-1-1');
mkdirSync(out, { recursive: true });
const endpoints = [
  { code: process.env.HF0611_BASE_SHA, url: process.env.HF0611_BASE_URL, label: 'baseline' },
  { code: process.env.HF0611_CODE_SHA, url: process.env.HF0611_URL ?? 'http://127.0.0.1:5191', label: 'candidate' },
].filter(endpoint => endpoint.url);
if (endpoints.some(endpoint => !endpoint.code)) throw new Error('Supply the code SHA for each endpoint');
const browser = await chromium.launch({ channel: 'chrome', args: ['--enable-gpu'] });
const samples = [];
const trials = Number.parseInt(process.env.HF0611_TRIALS ?? '1', 10);
if (!Number.isInteger(trials) || trials < 1) throw new Error('HF0611_TRIALS must be a positive integer');
try {
  for (let trial = 0; trial < trials; trial++) {
    const order = trial % 2 === 0 ? endpoints : [...endpoints].reverse();
    for (const endpoint of order) {
      const page = await browser.newPage();
      await page.goto(`${endpoint.url}/tools/hf0611/product.html`);
      await page.waitForFunction(() => !!window.opticalProduct);
      for (const mode of ['depth-no-matte', 'subject', 'depth', 'depth-plate'] as const) {
        const result = await page.evaluate(async ({ mode, candidate }) => {
          const p = await window.opticalProduct.createProduct();
          const { gl } = p;
          const ext = gl.getExtension('EXT_disjoint_timer_query_webgl2');
          const variants = candidate ? ['native', 'custom', 'odd'] : ['native', 'odd'];
          const runs = [];
          const owners = new WeakMap<WebGLProgram, string>();
          const getLocation = gl.getUniformLocation.bind(gl);
          const draw = gl.drawArrays.bind(gl);
          const mip = gl.generateMipmap.bind(gl);
          const blit = gl.blitFramebuffer.bind(gl);
          let stageTimers = false;
          let queries: { label: string; query: WebGLQuery }[] = [];
          function timed(label: string, callback: () => void) {
            if (!ext) return callback();
            const query = gl.createQuery()!;
            gl.beginQuery(ext.TIME_ELAPSED_EXT, query);
            try { callback(); } finally { gl.endQuery(ext.TIME_ELAPSED_EXT); }
            queries.push({ label, query });
          }
          gl.getUniformLocation = (program, name) => {
            const result = getLocation(program, name);
            if (name === 'u_film_strength') owners.set(program, 'scene');
            if (name === 'u_q02_lens_scene') owners.set(program, 'gather');
            if (name === 'u_q02_plate_scene') owners.set(program, 'plate');
            if (name === 'u_destination_size') owners.set(program, 'customMips');
            return result;
          };
          gl.drawArrays = (kind, start, count) => {
            const callback = () => draw(kind, start, count);
            const program = stageTimers ? gl.getParameter(gl.CURRENT_PROGRAM) as WebGLProgram : null;
            if (program && !owners.has(program) && getLocation(program, 'u_film_strength')) owners.set(program, 'scene');
            const label = program && owners.get(program);
            if (label) timed(label, callback);
            else callback();
          };
          gl.generateMipmap = target => {
            if (stageTimers) timed('nativeMips', () => mip(target)); else mip(target);
          };
          gl.blitFramebuffer = (...args) => {
            if (stageTimers) timed('customMips', () => blit(...args)); else blit(...args);
          };
          async function drain() {
            const result: Record<string, number> = {};
            let disjoint = !!ext && gl.getParameter(ext.GPU_DISJOINT_EXT);
            const deadline = performance.now() + 2000;
            if (queries.length) {
              while (!gl.getQueryParameter(queries.at(-1)!.query, gl.QUERY_RESULT_AVAILABLE) &&
                performance.now() < deadline && !disjoint) {
                await new Promise(resolve => setTimeout(resolve, 5));
                disjoint = gl.getParameter(ext!.GPU_DISJOINT_EXT);
              }
            }
            for (const { label, query } of queries) {
              if (!disjoint && gl.getQueryParameter(query, gl.QUERY_RESULT_AVAILABLE)) {
                const ms = gl.getQueryParameter(query, gl.QUERY_RESULT) / 1e6;
                if (Number.isFinite(ms) && ms > 0) result[label] = (result[label] ?? 0) + ms;
              }
              gl.deleteQuery(query);
            }
            queries = [];
            return { disjoint, gpuMs: result };
          }

          for (const path of variants) {
            const width = path === 'odd' ? 769 : 768;
            const height = path === 'odd' ? 513 : 512;
            const fixture = await p.prepare({ pattern: 'forest', mode, width, height, radius: 48, quality: 'preview', lut: true, grain: 20 });
            const render = path === 'custom'
              // The harness injects a WebGL error before native mip submission
              // so the same production failure branch builds the custom pyramid.
              ? () => p.renderOffscreenFallback(() => fixture.render())
              : () => fixture.render();
            for (let index = 0; index < 6; index++) { render(); gl.finish(); }
            const frames = [];
            for (let index = 0; index < 24; index++) {
              stageTimers = false;
              const start = performance.now();
              if (ext) timed('total', render); else render();
              gl.finish();
              const wallMs = performance.now() - start;
              frames.push({ wallMs, ...await drain() });
            }
            const stages = [];
            for (let index = 0; index < 8; index++) {
              stageTimers = true;
              render();
              gl.finish();
              stages.push(await drain());
            }
            stageTimers = false;
            const active = p.renderer.lensMipPaths;
            const mipLevels = p.renderer.lensPrefilterMipLevels;
            const wPlate = Math.round(width / 2), hPlate = Math.round(height / 2);
            function mipBytes(w: number, h: number, levels: number) {
              let bytes = 0;
              for (let level = 0; level <= levels; level++) bytes += (w >> level) * (h >> level) * 8;
              return bytes;
            }
            const plate = mode === 'subject' || mode === 'depth-plate';
            const sceneLevels = candidate && mode === 'subject' ? 0 : mipLevels;
            const plateLevels = !candidate || !plate ? 0 : Math.max(1, mipLevels - (mode === 'depth-plate' ? 1 : 0));
            const scratchBytes = active && (active.scene === 'custom' || active.plate === 'custom')
              ? (active.scene === 'custom' ? (width >> 1) * (height >> 1) : (wPlate >> 1) * (hPlate >> 1)) * 8 : 0;
            runs.push({ path, width, height, warmup: 6, taps: fixture.plan.tapCount, active, mipLevels, frames, stages,
              lensColorTextureBytesEstimate: mipBytes(width, height, sceneLevels) +
                (plate ? mipBytes(wPlate, hPlate, 0) + mipBytes(wPlate, hPlate, plateLevels) : 0) + scratchBytes,
              failures: p.renderer.lensFailures, error: gl.getError() });
          }
          p.renderer.destroy();
          return { environment: p.environment, timerExtension: !!ext, mode, runs };
        }, { mode, candidate: endpoint.label === 'candidate' });
        samples.push({ ...endpoint, trial, ...result });
      }
      await page.close();
    }
  }
  writeFileSync(resolve(out, 'gpu-performance.json'), JSON.stringify(samples, null, 2));
  const groups = new Map<string, (typeof samples)[number]>();
  for (const sample of samples) {
    const key = `${sample.label}:${sample.mode}`;
    const existing = groups.get(key);
    if (!existing) {
      groups.set(key, structuredClone(sample));
      continue;
    }
    for (const run of sample.runs) {
      const aggregate = existing.runs.find(entry => entry.path === run.path)!;
      aggregate.frames.push(...run.frames);
      aggregate.stages.push(...run.stages);
      aggregate.failures += run.failures;
      aggregate.error ||= run.error;
    }
  }
  const percentile = (values: number[], rank: number) => values.length
    ? [...values].sort((a, b) => a - b)[Math.ceil(rank * values.length) - 1] : null;
  console.log(JSON.stringify([...groups.values()].flatMap(sample => sample.runs.map(run => {
    const valid = run.frames.filter(frame => !frame.disjoint).flatMap(frame => frame.gpuMs.total ?? []);
    const stages = Object.fromEntries(['scene', 'plate', 'nativeMips', 'customMips', 'gather'].map(label => [
      label, percentile(run.stages.filter(frame => !frame.disjoint).flatMap(frame => frame.gpuMs[label] ?? []), 0.5),
    ]));
    return { version: sample.label, mode: sample.mode, path: run.path, active: run.active, valid: valid.length,
      medianGpuMs: percentile(valid, 0.5), p95GpuMs: percentile(valid, 0.95),
      medianWallMs: percentile(run.frames.map(frame => frame.wallMs), 0.5), stages,
      lensColorTextureBytesEstimate: run.lensColorTextureBytesEstimate, failures: run.failures, error: run.error };
  })), null, 2));
} finally {
  await browser.close();
}
