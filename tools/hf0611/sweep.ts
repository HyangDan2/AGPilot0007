import { chromium } from 'playwright';
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { encodePng, sheet, type RgbaImage } from '../hf061/png.ts';
import type { Sample } from './product';

const out = resolve(process.env.HF0611_OUT ?? '.private/hf-06-1-1');
const experiments = process.env.HF0611_EXPERIMENTS === '1';
mkdirSync(out, { recursive: true });
const url = process.env.HF0611_URL ?? 'http://127.0.0.1:5191';
const browser = await chromium.launch({ channel: 'chrome', args: ['--enable-gpu'] });
const page = await browser.newPage();
try {
  await page.goto(`${url}/tools/hf0611/product.html`);
  await page.waitForFunction(() => !!window.opticalProduct);
  const report = await page.evaluate(async experiments => {
    const { rmse, bokehDiameter, bokehEdgeWidth } = await import('/tools/hf061/metrics.ts');
    const { outerEdge } = await import('/tools/hf0611/bokehDiagnostics.ts');
    const { denseApertureKernel } = await import('/tools/hf061/reference.ts');
    const product = await window.opticalProduct.createProduct();
    const { gl } = product;
    const size = { width: 256, height: 192 };
    const target = new window.opticalProduct.RenderTarget(gl, true);
    const names = new WeakMap<WebGLUniformLocation, string>();
    const lensPrograms = new WeakSet<WebGLProgram>();
    let scale: number | undefined;
    let mipBias = 0;
    let rim = 1;
    let reference: Float32Array | null = null;
    const renderer = product.renderer as unknown as {
      requestedMips(plan: { maxCocShortSide: number; tapCount: number }, width: number, height: number): number;
    };
    const requestedMips = renderer.requestedMips.bind(renderer);
    if (experiments) renderer.requestedMips = (plan, width, height) => {
      const levels = requestedMips(plan, width, height);
      if (!scale || scale <= 0.50) return levels;
      return Math.max(0, Math.min(4, Math.floor(Math.log2(Math.min(width, height))),
        Math.ceil(Math.log2(plan.maxCocShortSide * Math.min(width, height) * Math.sqrt(Math.PI / plan.tapCount) * scale * 2 ** mipBias))));
    };
    const source = gl.shaderSource.bind(gl);
    const location = gl.getUniformLocation.bind(gl);
    const uniform1i = gl.uniform1i.bind(gl);
    const uniform3f = gl.uniform3f.bind(gl);
    const uniform4f = gl.uniform4f.bind(gl);
    const upload = gl.texImage2D.bind(gl);
    const draw = gl.drawArrays.bind(gl);
    gl.shaderSource = (shader, code) => source(shader, code
      .replace('linearToSrgb(q02_lens_composite(scene.rgb, uv))', 'q02_lens_composite(scene.rgb, uv)')
      .replace('i < 64; i++', 'i < 256; i++')
      .replace('vec2 suv = uv + tap.xy * step_uv;', `vec2 suv = uv + tap.xy * step_uv;
        float tapLod = max(0.0, lod + log2(mix(1.0, u_q02_lens_guard.z,
          smoothstep(0.45, 0.98, length(tap.xy)))));`)
      .replace('q02_lens_source(color, suv, lod)', 'q02_lens_source(color, suv, tapLod)')
      .replace('checkBoundary ? q02_lens_scene_lod(suv, lod) : lod', 'checkBoundary ? q02_lens_scene_lod(suv, tapLod) : tapLod'));
    gl.getUniformLocation = (program, name) => {
      const result = location(program, name);
      if (result) names.set(result, name);
      if (name === 'u_q02_lens_scene' && result) lensPrograms.add(program);
      return result;
    };
    gl.uniform1i = (uniform, value) => uniform1i(uniform,
      uniform && names.get(uniform) === 'u_q02_lens_taps' && reference ? reference.length / 4 : value);
    gl.uniform4f = (uniform, x, y, z, w) => uniform4f(uniform, x, y,
      uniform && names.get(uniform) === 'u_q02_lens_guard' ? rim : z, w);
    gl.uniform3f = (uniform, x, levels, shortSide) => {
      if (uniform && names.get(uniform)?.endsWith('prefilter') && scale !== undefined) {
        const nextScale = x * scale / 0.5 * 2 ** mipBias;
        uniform3f(uniform, nextScale, scale > 0 ? levels : 0, shortSide);
      } else {
        uniform3f(uniform, x, levels, shortSide);
      }
    };
    gl.texImage2D = (...args: Parameters<WebGL2RenderingContext['texImage2D']>) => {
      // Only the PSF upload is RGBA32F 64x1. Production otherwise binds the
      // same scene, plate, guard, transfer function and true tap geometry.
      if (reference && args[2] === gl.RGBA32F && args[3] === 64 && args[4] === 1) {
        upload(gl.TEXTURE_2D, 0, gl.RGBA32F, reference.length / 4, 1, 0, gl.RGBA, gl.FLOAT, reference);
      } else Reflect.apply(upload, gl, args);
    };
    gl.drawArrays = (mode, start, count) => {
      if (lensPrograms.has(gl.getParameter(gl.CURRENT_PROGRAM))) gl.bindFramebuffer(gl.FRAMEBUFFER, target.handle);
      draw(mode, start, count);
    };

    function psf(taps: number, blades: number): Float32Array {
      const golden = Math.PI * (3 - Math.sqrt(5));
      const sector = 2 * Math.PI / blades;
      for (let budget = taps; budget < taps * 2; budget++) {
        const points = [];
        for (let i = 0; i < budget; i++) {
          const theta = i * golden;
          const radius = Math.sqrt((i + 0.5) / budget);
          const limit = Math.cos(sector / 2) / Math.cos(theta % sector - sector / 2);
          if (radius <= limit) points.push(radius * Math.cos(theta), -radius * Math.sin(theta), 1 / taps, 0);
        }
        if (points.length >= taps * 4) return Float32Array.from(points.slice(0, taps * 4));
      }
      throw new Error(`Unable to sample an aperture with ${taps} taps`);
    }

    // Warp Golden Angle points into equal-area sectors of the polygon.
    // The atan of a uniform tangent coordinate gives the angular CDF inverse.
    function polygonPsf(taps: number, blades: number, inset: number, phase: number): Float32Array {
      const goldenFraction = (3 - Math.sqrt(5)) / 2;
      const halfSector = Math.PI / blades;
      return Float32Array.from({ length: taps * 4 }, (_, channel) => {
        const i = channel >> 2;
        const u = ((i * goldenFraction + phase) % 1) * blades;
        const local = Math.atan((2 * (u - Math.floor(u)) - 1) * Math.tan(halfSector));
        const theta = Math.floor(u) * 2 * halfSector + halfSector + local;
        const radius = Math.sqrt((i + 0.5) / taps) * inset * Math.cos(halfSector) / Math.cos(local);
        switch (channel % 4) {
          case 0: return radius * Math.cos(theta);
          case 1: return -radius * Math.sin(theta);
          case 2: return 1 / taps;
          default: return 0;
        }
      });
    }

    const fixtures: Array<{ id: string; sample: Sample; g08?: boolean }> = [
      { id: 'grid', sample: { pattern: 'grid' }, g08: true },
      { id: 'forest-synthetic', sample: { pattern: 'forest' }, g08: true },
      { id: 'desert-synthetic', sample: { pattern: 'desert' }, g08: true },
      { id: 'forest-photo', sample: { pattern: 'flat', photo: '/docs/uat/hf-04/assets/case-b-01-original.png' }, g08: true },
      { id: 'desert-photo', sample: { pattern: 'flat', photo: '/docs/uat/hf-04/assets/case-c-01-original.png' }, g08: true },
      ...[5, 6, 8, 9].map(blades => ({ id: `impulse-${blades}`, sample: { pattern: 'impulse' as const, blades } })),
      { id: 'impulse-small', sample: { pattern: 'impulse', blades: 6, radius: 14 } },
    ];
    const defaultVariants = [
      ...[0.25, 0.35, 0.40, 0.45, 0.50].map(scale => ({ scale, mipBias: 0, rim: 1, shape: 'current', inset: 1, phase: 0 })),
      { scale: 0.50, mipBias: -0.25, rim: 1, shape: 'current', inset: 1, phase: 0 },
      { scale: 0.50, mipBias: 0.25, rim: 1, shape: 'current', inset: 1, phase: 0 },
      { scale: 0.55, mipBias: 0, rim: 0.80, shape: 'current', inset: 1, phase: 0 },
      { scale: 0.60, mipBias: 0, rim: 0.70, shape: 'current', inset: 1, phase: 0 },
      { scale: 0.65, mipBias: 0, rim: 0.75, shape: 'current', inset: 1, phase: 0 },
    ];
    const variants = experiments ? [
      defaultVariants[4],
      ...[0.7, 0.9, 1.1, 1.3].map(scale => ({ scale, mipBias: 0, rim: 1, shape: 'current', inset: 1, phase: 0 })),
      ...[0.5, 1.0, 1.15, 1.3].flatMap(scale => [0.72, 0.9, 1].map(rim => (
        { scale, mipBias: 0, rim, shape: 'polygon', inset: 1, phase: 0.31 }
      ))),
    ] : defaultVariants;
    const margin = 44;
    const roi = { x: margin, y: margin, width: size.width - 2 * margin, height: size.height - 2 * margin };
    const rows = [];
    let linearGallery: Record<string, string> = {};
    function pixelsBase64(pixels: Float32Array) {
      const bytes = new Uint8Array(pixels.buffer, pixels.byteOffset, pixels.byteLength);
      let text = '';
      for (let i = 0; i < bytes.length; i += 32768) text += String.fromCharCode(...bytes.subarray(i, i + 32768));
      return btoa(text);
    }
    for (const quality of ['preview', 'export'] as const) for (const fixture of fixtures) {
      const s = await product.prepare({ ...size, ...fixture.sample, quality });
      target.ensure(size.width, size.height);
      const sourcePlan = s.plan;
      function render(footprint: number, bias: number, taps = 0, rimFactor = 1, custom?: Float32Array) {
        scale = footprint;
        mipBias = bias;
        rim = rimFactor;
        reference = custom ?? (taps ? psf(taps, fixture.sample.blades ?? 6) : null);
        s.render({ ...sourcePlan }); // Force a fresh PSF upload for each reference.
        const pixels = new Float32Array(size.width * size.height * 4);
        gl.bindFramebuffer(gl.FRAMEBUFFER, target.handle);
        gl.readPixels(0, 0, size.width, size.height, gl.RGBA, gl.FLOAT, pixels);
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        const error = gl.getError();
        if (error || product.renderer.lensFailures) throw new Error(`Product float capture failed (${error})`);
        return pixels;
      }
      function cropped(data: Float32Array) {
        const result = new Float32Array(roi.width * roi.height * 4);
        for (let y = 0; y < roi.height; y++) {
          const start = ((roi.y + y) * size.width + roi.x) * 4;
          result.set(data.subarray(start, start + roi.width * 4), y * roi.width * 4);
        }
        return result;
      }
      function bokeh(data: Float32Array) {
        if (fixture.g08) return null;
        const x = size.width >> 1, y = (size.height >> 1) - 1;
        return { diameter: bokehDiameter(data, size.width, size.height, x, y),
          edgeWidth: bokehEdgeWidth(data, size.width, size.height, x, y),
          outer: outerEdge(data, size.width, size.height, x, y, fixture.sample.radius ?? 26) };
      }
      const half = render(0, 0, 128);
      const full = render(0, 0, 256);
      const gt = cropped(full);
      const baseline = render(0, 0);
      const baselineRmse = rmse(cropped(baseline), gt, roi.width, roi.height).rmse;
      const refConvergence = rmse(cropped(half), gt, roi.width, roi.height).rmse;
      const high = bokeh(full);
      let dense = null;
      if (!fixture.g08) {
        const kernel = denseApertureKernel(fixture.sample.radius ?? 26, fixture.sample.blades ?? 6, 0);
        const image = new Float32Array(size.width * size.height * 4);
        const radius = kernel.size >> 1;
        for (let y = 0; y < kernel.size; y++) for (let x = 0; x < kernel.size; x++) {
          const index = (((size.height >> 1) - 1 + y - radius) * size.width + (size.width >> 1) + x - radius) * 4;
          image.fill(kernel.weights[y * kernel.size + x], index, index + 3);
        }
        dense = bokeh(image);
      }
      if (fixture.id === 'grid' && quality === 'export') {
        const selected = cropped(render(0.50, 0));
        linearGallery = { gt: pixelsBase64(gt), off: pixelsBase64(cropped(baseline)), on: pixelsBase64(selected) };
      }
      const candidates = variants.map(variant => {
        const custom = variant.shape === 'polygon'
          ? polygonPsf(sourcePlan.tapCount, fixture.sample.blades ?? 6, variant.inset, variant.phase) : undefined;
        const rendered = render(variant.scale, variant.mipBias, 0, variant.rim, custom);
        const candidateRmse = rmse(cropped(rendered), gt, roi.width, roi.height).rmse;
        const profile = bokeh(rendered);
        return {
          ...variant, candidateRmse,
          improvement: baselineRmse > 1e-9 ? 100 * (1 - candidateRmse / baselineRmse) : null,
          bokeh: profile,
          diameterError: dense && profile ? 100 * (profile.diameter / dense.diameter - 1) : null,
          edgeError: dense && profile && dense.edgeWidth > 0 ? 100 * (profile.edgeWidth / dense.edgeWidth - 1) : null,
        };
      });
      rows.push({ fixture: fixture.id, g08: !!fixture.g08, quality, taps: sourcePlan.tapCount,
        baselineRmse, refConvergence, bokehBaseline: bokeh(baseline), bokehHighSample: high, bokehReference: dense, candidates });
    }
    const flat = await product.prepare({ ...size, pattern: 'flat' });
    scale = 0.50;
    mipBias = 0;
    reference = null;
    rim = 1;
    flat.render();
    gl.bindFramebuffer(gl.FRAMEBUFFER, target.handle);
    const dcPixel = new Float32Array(4);
    gl.readPixels(size.width >> 1, size.height >> 1, 1, 1, gl.RGBA, gl.FLOAT, dcPixel);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    const expectedDc = ((128 / 255 + 0.055) / 1.055) ** 2.4;
    const dcGain = { expected: expectedDc, measured: dcPixel[0], percentError: 100 * (dcPixel[0] / expectedDc - 1) };
    target.dispose();
    product.renderer.destroy();
    return { environment: product.environment, roi, size, referenceTaps: [128, 256], variants, rows, dcGain, linearGallery };
  }, experiments);
  const code = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  const { linearGallery, ...metrics } = report;
  writeFileSync(resolve(out, 'footprint-sweep.json'), JSON.stringify({ validatedCode: code, ...metrics }, null, 2));
  const folder = resolve(out, 'gallery', 'linear');
  mkdirSync(folder, { recursive: true });
  const raw = Object.fromEntries(Object.entries(linearGallery).map(([name, encoded]) => {
    const buffer = Buffer.from(encoded, 'base64');
    writeFileSync(resolve(folder, `grid-${name}.rgba32f`), buffer);
    const array = Uint8Array.from(buffer);
    return [name, new Float32Array(array.buffer)];
  }));
  raw.difference = raw.on.map((value, i) => Math.abs(value - raw.gt[i]));
  function image(name: string): RgbaImage {
    const { width, height } = report.roi;
    const source = raw[name];
    const data = new Uint8Array(source.length).fill(255);
    for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) for (let c = 0; c < 3; c++) {
      const v = source[((height - y - 1) * width + x) * 4 + c];
      const encoded = name === 'difference' ? v * 4 : v <= 0.0031308 ? 12.92 * v : 1.055 * v ** (1 / 2.4) - 0.055;
      data[(y * width + x) * 4 + c] = Math.round(255 * Math.max(0, Math.min(1, encoded)));
    }
    return { width, height, data };
  }
  const labels = ['gt', 'off', 'on', 'difference'];
  for (const label of labels) writeFileSync(resolve(folder, `grid-${label}.png`), encodePng(image(label)));
  writeFileSync(resolve(folder, 'grid-sheet.png'), encodePng(sheet(labels.map(image), 2)));

  const csv = ['fixture,quality,taps,scale,bias,rim,baseline_rmse,candidate_rmse,improvement_percent,reference_128_vs_256,diameter,edge_width,diameter_error_percent,edge_error_percent'];
  for (const row of report.rows) for (const candidate of row.candidates) {
    csv.push([row.fixture, row.quality, row.taps, candidate.scale, candidate.mipBias, candidate.rim, row.baselineRmse,
      candidate.candidateRmse, candidate.improvement, row.refConvergence, candidate.bokeh?.diameter,
      candidate.bokeh?.edgeWidth, candidate.diameterError, candidate.edgeError].join(','));
  }
  writeFileSync(resolve(out, 'footprint-sweep.csv'), csv.join('\n') + '\n');
  console.log(JSON.stringify(report.variants.map((variant, index) => {
    const rows = report.rows.filter(row => row.g08);
    const baseline = Math.sqrt(rows.reduce((sum, row) => sum + row.baselineRmse ** 2, 0) / rows.length);
    const candidate = Math.sqrt(rows.reduce((sum, row) => sum + row.candidates[index].candidateRmse ** 2, 0) / rows.length);
    const bokeh = report.rows.filter(row => !row.g08);
    const validEdges = bokeh.flatMap(row => {
      const ref = row.bokehReference?.outer;
      const actual = row.candidates[index].bokeh?.outer;
      return ref?.status === 'valid' && actual?.status === 'valid' && ref.width > 0
        ? [(actual.width / ref.width - 1) * 100] : [];
    });
    return { ...variant, baseline, candidate, validEdges: validEdges.length,
      maxDiagnosticEdgeError: validEdges.length ? Math.max(...validEdges) : null,
      improvement: 100 * (1 - candidate / baseline),
      maxAbsDiameterError: Math.max(...bokeh.map(row => Math.abs(row.candidates[index].diameterError ?? 0))),
      maxEdgeError: Math.max(...bokeh.map(row => row.candidates[index].edgeError ?? 0)) };
  }), null, 2));
} finally {
  await browser.close();
}
