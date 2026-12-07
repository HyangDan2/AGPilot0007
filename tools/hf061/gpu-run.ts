/**
 * HF-06.1 GPU driver — renders the shipped GLSL gather in WebGL2 (software
 * SwiftShader in this container), compares it to the CPU reference and the dense
 * aperture reference, and writes the comparison gallery.
 *
 *   LD_LIBRARY_PATH=/workspace/.libs node_modules/.bin/vite-node tools/hf061/gpu-run.ts
 */
import { chromium } from 'playwright';
import { spawn } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { join } from 'node:path';
import { decodePng, encodePng, imageToFloat, floatToImage, crop, sheet, type RgbaImage } from './png';
import { referenceBlur } from './reference';
import { rmse, bokehDiameter, bokehEdgeWidth, spectralPeakRatio, diffImage } from './metrics';
import { apertureTapWeights, blurRgbaReference, planPrefilterLevel, psfCellPx } from '../../src/engine/optical/lensBlur';
import type { LensBlurPlan } from '../../src/engine/contracts/lensBlur';

const OUT = '/workspace/downloads/agpilot0007_hf061';
const PORT = 5188;
mkdirSync(OUT, { recursive: true });

const server = spawn('node_modules/.bin/vite', ['--port', String(PORT), '--strictPort', '--host', '127.0.0.1'], {
  cwd: process.cwd(),
  stdio: 'ignore',
  env: process.env,
});
let up = false;
for (let i = 0; i < 120; i++) {
  try {
    if ((await fetch(`http://127.0.0.1:${PORT}/tools/hf061/gpu-lab.html`)).ok) { up = true; break; }
  } catch { /* not yet */ }
  await delay(500);
}
if (!up) throw new Error('vite did not answer');

const CHROME = process.env.HF061_CHROME || '/workspace/.cache/ms-playwright/chromium-1255/chrome-linux64/chrome';
const browser = await chromium.launch({
  executablePath: CHROME,
  args: ['--no-sandbox', '--disable-dev-shm-usage', '--enable-unsafe-swiftshader', '--disable-gpu'],
});

interface CaseSpec {
  name: string;
  pixels: Float32Array;
  width: number;
  height: number;
  cocShortSide: number;
  taps: number;
  blades: number;
  image: RgbaImage;
}

function planFor(spec: CaseSpec, prefilter: boolean): LensBlurPlan {
  const weights = apertureTapWeights({ blades: spec.blades, rotation: 0, roundness: 0 }, spec.taps);
  const psf = new Float32Array(64 * 4);
  weights.forEach((tap, index) => {
    psf[index * 4] = tap.offset.x;
    psf[index * 4 + 1] = tap.offset.y;
    psf[index * 4 + 2] = tap.weight;
  });
  return {
    quality: 'export',
    outputWidth: spec.width,
    outputHeight: spec.height,
    width: spec.width,
    height: spec.height,
    halfRes: false,
    aperture: 1.4,
    focusPlane: 0,
    focusRange: 1,
    falloff: 0.05,
    maxCocShortSide: spec.cocShortSide,
    maxCocPx: spec.cocShortSide * spec.height,
    taps: weights.length,
    tapCount: weights.length,
    psf,
    depth: new Float32Array(spec.width * spec.height).fill(1),
    guardBand: 0.08,
    guardStrength: 0,
    highlightBoost: 0,
    alpha: null,
    alphaMode: false,
    alphaRect: [0, 0, 1, 1],
    prefilter: prefilter ? undefined : undefined,
  } as LensBlurPlan;
}

function base64Float(pixels: Float32Array): string {
  return Buffer.from(pixels.buffer, pixels.byteOffset, pixels.byteLength).toString('base64');
}

const page = await browser.newPage({ viewport: { width: 900, height: 900 } });
page.on('console', (message) => {
  if (message.type() === 'error') console.log('[page]', message.text());
});
await page.goto(`http://127.0.0.1:${PORT}/tools/hf061/gpu-lab.html`);
await page.waitForFunction(() => (window as never as { hf061?: unknown }).hf061 !== undefined, null, { timeout: 30000 })
  .catch(() => undefined);
const support = await page.evaluate(() => (window as never as { hf061: { support: () => unknown } }).hf061.support());
console.log('GL support:', support);

const caseA = decodePng(readFileSync('docs/uat/hf-04/assets/case-a-01-original.png'));
const caseB = decodePng(readFileSync('docs/uat/hf-04/assets/case-b-01-original.png'));
const caseE = decodePng(readFileSync('docs/uat/hf-04/assets/case-e-01-original.png'));

function pointImage(size: number, radius: number): RgbaImage {
  const data = new Uint8Array(size * size * 4);
  for (let i = 0; i < size * size; i++) data[i * 4 + 3] = 255;
  const c = size >> 1;
  for (let y = -radius; y <= radius; y++) {
    for (let x = -radius; x <= radius; x++) {
      if (Math.hypot(x, y) > radius + 0.5) continue;
      const i = ((c + y) * size + c + x) * 4;
      data[i] = data[i + 1] = data[i + 2] = 255;
    }
  }
  return { width: size, height: size, data };
}

const specs: CaseSpec[] = [
  { name: 'A-foliage', image: crop(caseA, 40, 40, 256, 256), width: 256, height: 256, cocShortSide: 0.08, taps: 64, blades: 6 } as never,
  { name: 'B-forest', image: crop(caseB, 40, 290, 256, 256), width: 256, height: 256, cocShortSide: 0.08, taps: 64, blades: 6 } as never,
  { name: 'E-desert', image: crop(caseE, 300, 330, 256, 256), width: 256, height: 256, cocShortSide: 0.08, taps: 64, blades: 6 } as never,
  { name: 'P-point', image: pointImage(256, 3), width: 256, height: 256, cocShortSide: 0.1, taps: 64, blades: 6 } as never,
];
for (const spec of specs) spec.pixels = imageToFloat(spec.image);

const rows: Record<string, unknown>[] = [];
const summary: string[] = [];

for (const spec of specs) {
  const reference = referenceBlur(spec.pixels, spec.width, spec.height, spec.cocShortSide * spec.height, spec.blades, 0, 18);
  const gpu: Record<string, Float32Array> = {};
  const timings: Record<string, { median: number; p95: number; mips: number; mipMs: number }> = {};
  for (const prefilter of [false, true]) {
    const result = await page.evaluate(
      async ({ payload, coc, taps, blades, prefilter: usePrefilter }) => {
        const binary = atob(payload);
        const bytes = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
        const pixels = new Float32Array(bytes.buffer, 0, bytes.length / 4);
        const width = 256;
        const height = 256;
        const out = (window as never as { hf061: { run: (input: unknown) => unknown } }).hf061.run({
          width, height, pixels, cocShortSide: coc, blades, rotationDeg: 0, taps, prefilter: usePrefilter,
        }) as { pixelsBase64: string; msMedian: number; msP95: number; mipLevels: number };
        return out;
      },
      { payload: base64Float(spec.pixels), coc: spec.cocShortSide, taps: spec.taps, blades: spec.blades, prefilter },
    );
    const bytes = Buffer.from(result.pixelsBase64, 'base64');
    const pixels = new Float32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 4);
    gpu[prefilter ? 'prefilter' : 'baseline'] = pixels;
    timings[prefilter ? 'prefilter' : 'baseline'] = {
      median: result.msMedian,
      p95: result.msP95,
      mips: result.mipLevels,
      mipMs: (result as { mipMsMedian?: number }).mipMsMedian ?? 0,
    };
  }

  // CPU mirrors of both paths
  const cpuBaseline = blurRgbaReference(spec.pixels, spec.width, spec.height, planFor(spec, false), { guard: false, prefilter: false });
  const cpuPrefilter = blurRgbaReference(spec.pixels, spec.width, spec.height, planFor(spec, true), { guard: false });

  const level = planPrefilterLevel(planFor(spec, true), spec.cocShortSide, spec.taps);
  const measurements = {
    case: spec.name,
    cocPx: spec.cocShortSide * spec.height,
    taps: apertureTapWeights({ blades: spec.blades, rotation: 0, roundness: 0 }, spec.taps).length,
    cellPx: Number(psfCellPx(spec.cocShortSide * spec.height, spec.taps).toFixed(2)),
    prefilterLevel: Number(level.toFixed(2)),
    rmse: {
      gpuBaseline: rmse(gpu.baseline, reference, spec.width, spec.height).rmse,
      gpuPrefilter: rmse(gpu.prefilter, reference, spec.width, spec.height).rmse,
      cpuBaseline: rmse(cpuBaseline, reference, spec.width, spec.height).rmse,
      cpuPrefilter: rmse(cpuPrefilter, reference, spec.width, spec.height).rmse,
    },
    gpuCpuParity: {
      baseline: rmse(gpu.baseline, cpuBaseline, spec.width, spec.height).rmse,
      prefilter: rmse(gpu.prefilter, cpuPrefilter, spec.width, spec.height).rmse,
    },
    peakRatio: {
      baseline: spectralPeakRatio(diffImage(gpu.baseline, reference, spec.width, spec.height, 1), spec.width, spec.height, 8),
      prefilter: spectralPeakRatio(diffImage(gpu.prefilter, reference, spec.width, spec.height, 1), spec.width, spec.height, 8),
    },
    frameMs: timings,
    bokeh: {
      referenceDiameter: bokehDiameter(reference, spec.width, spec.height, 128, 128, 0.5, 160),
      baselineDiameter: bokehDiameter(gpu.baseline, spec.width, spec.height, 128, 128, 0.5, 160),
      prefilterDiameter: bokehDiameter(gpu.prefilter, spec.width, spec.height, 128, 128, 0.5, 160),
      referenceEdge: bokehEdgeWidth(reference, spec.width, spec.height, 128, 128, 150),
      baselineEdge: bokehEdgeWidth(gpu.baseline, spec.width, spec.height, 128, 128, 150),
      prefilterEdge: bokehEdgeWidth(gpu.prefilter, spec.width, spec.height, 128, 128, 150),
    },
  };
  rows.push(measurements);
  summary.push(
    `${spec.name}: L=${measurements.prefilterLevel} RMSE ref ${measurements.rmse.gpuBaseline.toFixed(4)}→${measurements.rmse.gpuPrefilter.toFixed(4)} ` +
    `(${(((measurements.rmse.gpuPrefilter - measurements.rmse.gpuBaseline) / measurements.rmse.gpuBaseline) * 100).toFixed(0)}%) ` +
    `GPU/CPU Δ ${measurements.gpuCpuParity.prefilter.toFixed(5)} ` +
    `Ø ${measurements.bokeh.baselineDiameter.toFixed(0)}→${measurements.bokeh.prefilterDiameter.toFixed(0)} (ref ${measurements.bokeh.referenceDiameter.toFixed(0)}) ` +
    `edge ${measurements.bokeh.baselineEdge.toFixed(0)}→${measurements.bokeh.prefilterEdge.toFixed(0)} (ref ${measurements.bokeh.referenceEdge.toFixed(0)}) ` +
    `ms ${timings.baseline.median.toFixed(1)}→${timings.prefilter.median.toFixed(1)}`,
  );

  const cells = [
    floatToImage(spec.pixels, spec.width, spec.height),
    floatToImage(reference, spec.width, spec.height),
    floatToImage(gpu.baseline, spec.width, spec.height),
    floatToImage(gpu.prefilter, spec.width, spec.height),
    floatToImage(diffImage(gpu.baseline, reference, spec.width, spec.height, 8), spec.width, spec.height),
    floatToImage(diffImage(gpu.prefilter, reference, spec.width, spec.height, 8), spec.width, spec.height),
  ];
  writeFileSync(join(OUT, `gpu_${spec.name}.png`), encodePng(sheet(cells, 3, 6)));
  writeFileSync(join(OUT, `gpu_${spec.name}-baseline.png`), encodePng(floatToImage(gpu.baseline, spec.width, spec.height)));
  writeFileSync(join(OUT, `gpu_${spec.name}-prefilter.png`), encodePng(floatToImage(gpu.prefilter, spec.width, spec.height)));
}

writeFileSync(join(OUT, 'gpu_measurements.json'), JSON.stringify({ support, rows }, null, 1));
console.log(summary.join('\n'));

await browser.close();
server.kill('SIGTERM');
