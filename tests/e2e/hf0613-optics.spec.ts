import { expect, test } from '@playwright/test';
import type { Sample } from '../../tools/hf0611/product';

test.skip(({ browserName }) => browserName !== 'chromium', 'Optical harness uses Chromium WebGL2');
test.beforeEach(async ({ page }) => {
  await page.goto('/tools/hf0611/product.html');
  await page.waitForFunction(() => !!window.opticalProduct);
});

test('float mip levels preserve validity and high-frequency color through each reduction', async ({ page }) => {
  const cases = await page.evaluate(async () => {
    const gl = document.createElement('canvas').getContext('webgl2')!;
    const modulePath = '/src/engine/renderer/linearMipDownsample.ts';
    const { LinearMipDownsample } = await import(/* @vite-ignore */ modulePath);
    const results = [];
    for (const [width, height, path] of [[32, 24, 'native'], [32, 24, 'custom'], [33, 25, 'hybrid'], [33, 25, 'tail-failure']] as const) {
      const levels = 3;
      const target = new window.opticalProduct.RenderTarget(gl, true);
      const texture = target.ensure(width, height, levels);
      const source = new Float32Array(width * height * 4);
      for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
        const i = (y * width + x) * 4;
        const validity = (x + y) % 5 / 4;
        source.set([validity * (x % 2), validity * (y % 2), validity * ((x + y) % 2), validity], i);
      }
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, texture);
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, width, height, gl.RGBA, gl.FLOAT, source);
      const downsample = new LinearMipDownsample(gl);
      const generate = gl.generateMipmap.bind(gl);
      let nativeCalls = 0;
      gl.generateMipmap = target => {
        nativeCalls++;
        generate(path === 'tail-failure' ? -1 : target);
      };
      if (path === 'native') {
        if (!target.generateMips()) throw new Error('Native reference failed');
      } else {
        downsample.build(texture, width, height, levels);
      }
      gl.generateMipmap = generate;
      gl.bindTexture(gl.TEXTURE_2D, texture);
      const base = gl.getTexParameter(gl.TEXTURE_2D, gl.TEXTURE_BASE_LEVEL);
      const max = gl.getTexParameter(gl.TEXTURE_2D, gl.TEXTURE_MAX_LEVEL);
      let previous = source;
      let prevWidth: number = width;
      let prevHeight: number = height;
      const errors = [];
      for (let level = 1; level <= levels; level++) {
        const w = width >> level, h = height >> level;
        const dst = new Float32Array(w * h * 4);
        const scaleX = prevWidth / w, scaleY = prevHeight / h;
        // Independent overlap of pixel rectangles, including NPOT end pixels.
        for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
          const loX = x * scaleX, hiX = (x + 1) * scaleX;
          const loY = y * scaleY, hiY = (y + 1) * scaleY;
          for (let sy = Math.floor(loY); sy < Math.ceil(hiY); sy++) {
            for (let sx = Math.floor(loX); sx < Math.ceil(hiX); sx++) {
              const weight = (Math.min(hiX, sx + 1) - Math.max(loX, sx)) *
                (Math.min(hiY, sy + 1) - Math.max(loY, sy)) / (scaleX * scaleY);
              if (weight <= 0 || sx >= prevWidth || sy >= prevHeight) continue;
              for (let c = 0; c < 4; c++) dst[(y * w + x) * 4 + c] += weight * previous[(sy * prevWidth + sx) * 4 + c];
            }
          }
        }
        gl.bindFramebuffer(gl.FRAMEBUFFER, target.handle);
        gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, level);
        if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) throw new Error('Incomplete mip readback');
        const measured = new Float32Array(dst.length);
        gl.readPixels(0, 0, w, h, gl.RGBA, gl.FLOAT, measured);
        errors.push(Math.max(...dst.map((v, i) => Math.abs(v - measured[i]))));
        previous = dst;
        prevWidth = w;
        prevHeight = h;
      }
      results.push({ path, nativeCalls, base, max, errors, glError: gl.getError() });
      target.dispose();
      downsample.dispose();
    }
    return results;
  });
  for (const row of cases) {
    expect(row.base).toBe(0);
    expect(row.max).toBe(3);
    expect(row.glError).toBe(0);
    expect(row.nativeCalls).toBe(row.path === 'custom' ? 0 : 1);
    expect(Math.max(...row.errors)).toBeLessThan(0.0025);
  }
  console.log(JSON.stringify({ mipPrecision: cases }));
});

test('certified fast paths agree with per-tap guards on sparse and partial mattes', async ({ page }) => {
  const cases: Sample[] = [
    { pattern: 'hair', mode: 'depth', width: 259, height: 193, radius: 30 },
    { pattern: 'red-green', mode: 'depth-plate', width: 256, height: 192, radius: 28 },
    { pattern: 'hair', mode: 'depth', width: 259, height: 193, tile: { x: 13, y: 7, width: 192, height: 128 } },
  ];
  const results = await page.evaluate(async (cases) => {
    const p = await window.opticalProduct.createProduct();
    const { gl } = p;
    const get = gl.getUniformLocation.bind(gl);
    const upload = gl.uniform4f.bind(gl);
    const guard = new WeakSet<WebGLUniformLocation>();
    let override = false;
    let gate = 0;
    let depthWeight = 0;
    gl.getUniformLocation = (program, name) => {
      const location = get(program, name);
      if (location && name === 'u_q02_lens_guard') guard.add(location);
      return location;
    };
    gl.uniform4f = (location, x, y, z, w) => {
      if (location && guard.has(location)) {
        gate = w;
        depthWeight = y;
        upload(location, x, y, z, override ? 0 : w);
      } else upload(location, x, y, z, w);
    };
    const records = [];
    for (const sample of cases) {
      const fixture = await p.prepare(sample);
      const matte = fixture.plan.alpha!;
      const data = matte.data.map((alpha, i) => alpha === 255 && i % 7 === 0 ? 112 : alpha);
      const plan = { ...fixture.plan, alpha: { ...matte, data } };
      const read = () => p.renderer.readPixels(0, 0, p.canvas.width, p.canvas.height)!;
      override = false;
      fixture.render(plan);
      const active = gate;
      const guarded = read();
      override = true;
      fixture.render(plan);
      const full = read();
      let difference = 0;
      for (let i = 0; i < guarded.length; i++) difference = Math.max(difference, Math.abs(guarded[i] - full[i]));
      records.push({ tile: !!sample.tile, gate: active, difference, error: gl.getError() });
    }
    const limited = await p.prepare(cases[0]);
    const parameter = gl.getParameter.bind(gl);
    gl.getParameter = name => name === gl.MAX_TEXTURE_SIZE ? 64 : parameter(name);
    override = false;
    limited.render();
    const limitedGate = gate;
    gl.getParameter = parameter;
    const depth = await p.prepare({ pattern: 'forest', mode: 'depth-no-matte', width: 192, height: 128, radius: 28 });
    depth.render();
    const constant = depthWeight;
    const updated = depth.plan.depth!.slice();
    updated[0] = 0.6;
    depth.render({ ...depth.plan, depth: updated });
    const varying = depthWeight;
    const error = gl.getError();
    p.renderer.destroy();
    return { records, limitedGate, constant, varying, error };
  }, cases);
  for (const row of results.records) {
    expect(row.gate).toBe(row.tile ? 0 : 1);
    expect(row.difference).toBeLessThanOrEqual(1);
    expect(row.error).toBe(0);
  }
  expect(results.limitedGate).toBe(0);
  expect(results.constant).toBe(0);
  expect(results.varying).toBe(1);
  expect(results.error).toBe(0);
  console.log(JSON.stringify({ matteGuard: results }));
});
