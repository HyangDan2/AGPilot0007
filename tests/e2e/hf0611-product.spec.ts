import { expect, test } from '@playwright/test';
import type { Sample } from '../../tools/hf0611/product';

test.skip(({ browserName }) => browserName !== 'chromium', 'Optical harness uses Chromium WebGL2');

test.beforeEach(async ({ page }) => {
  await page.goto('/tools/hf0611/product.html');
  await page.waitForFunction(() => !!window.opticalProduct);
});

test('native and forced custom mips preserve equal energy and refresh after source changes', async ({ page }) => {
  const result = await page.evaluate(async () => {
    const p = await window.opticalProduct.createProduct();
    const width = 256, height = 192;
    const equal = await p.prepare({ pattern: 'equal', width, height });
    const center = () => Array.from(p.renderer.readPixels(p.canvas.width >> 1, p.canvas.height >> 1, 1, 1)!);
    equal.render();
    const native = { pixel: center(), path: p.renderer.lensMipPaths.scene };
    const attempts = p.renderOffscreenFallback(() => equal.render());
    const custom = { pixel: center(), path: p.renderer.lensMipPaths.scene };
    p.renderOffscreenFallback(() => equal.render(), true);
    const safe = { pixel: center(), path: p.renderer.lensMipPaths.scene, levels: p.renderer.lensPrefilterMipLevels };
    const plate = await p.prepare({ pattern: 'equal', mode: 'subject', width, height });
    plate.render();
    const nativePlate = { pixel: center(), path: p.renderer.lensMipPaths.plate };
    p.renderOffscreenFallback(() => plate.render());
    const customPlate = { pixel: center(), path: p.renderer.lensMipPaths.plate };
    const changed = await p.prepare({ pattern: 'flat', width, height, exposure: 0.25 });
    changed.render();
    const changedOn = center();
    changed.render(null);
    const changedOff = center();
    equal.load();
    equal.render();
    const repeat = center();
    const odd = await p.prepare({ pattern: 'equal' });
    odd.render();
    const resized = { pixel: center(), path: p.renderer.lensMipPaths.scene };
    const tiny = await p.prepare({ pattern: 'grid', smallCoc: true });
    tiny.render();
    const neutral = center();
    tiny.render(null);
    const neutralOff = center();
    const failures = p.renderer.lensFailures;
    const error = p.gl.getError();
    p.renderer.destroy();
    return { native, custom, attempts, safe, nativePlate, customPlate, changedOn, changedOff, repeat, resized, neutral, neutralOff, failures, error };
  });
  expect(result.native.path).toBe('native');
  expect(result.custom.path).toBe('custom');
  expect(result.nativePlate.path).toBe('native');
  expect(result.customPlate.path).toBe('custom');
  expect(result.attempts).toBeGreaterThan(0);
  expect(result.safe.path).toBe('level-0');
  expect(result.safe.levels).toBe(0);
  for (const pixel of [result.native.pixel, result.custom.pixel, result.nativePlate.pixel, result.customPlate.pixel, result.repeat, result.resized.pixel]) {
    expect(Math.abs(pixel[0] - 188)).toBeLessThanOrEqual(2);
    expect(pixel[3]).toBe(255);
  }
  expect(result.resized.path).toBe('custom');
  expect(result.changedOn).toEqual(result.changedOff);
  expect(result.neutral).toEqual(result.neutralOff);
  expect(result.failures).toBe(0);
  expect(result.error).toBe(0);
});

test('product Subject and Depth use the appropriate matte and plate paths', async ({ page }) => {
  const cases: Sample[] = [
    { pattern: 'red-green', mode: 'subject' },
    { pattern: 'black-white', mode: 'subject' },
    { pattern: 'hair', mode: 'subject' },
    { pattern: 'red-green', mode: 'depth-plate' },
    { pattern: 'red-green', mode: 'depth', sameDepth: true },
    { pattern: 'red-green', mode: 'depth-no-matte' },
  ];
  const results = await page.evaluate(async (fixtures) => {
    const p = await window.opticalProduct.createProduct();
    const results = [];
    for (const input of fixtures) {
      const s = await p.prepare({ ...input, width: 256, height: 192 });
      const samples = () => [108, 160].map(x => Array.from(p.renderer.readPixels(x, 96, 1, 1)!));
      s.render();
      const native = { values: samples(), paths: p.renderer.lensMipPaths };
      p.renderOffscreenFallback(() => s.render());
      const custom = { values: samples(), paths: p.renderer.lensMipPaths };
      results.push({ input, native, custom, failures: p.renderer.lensFailures, error: p.gl.getError() });
    }
    p.renderer.destroy();
    return results;
  }, cases);
  for (const { input, native, custom, failures, error } of results) {
    if (input.mode === 'subject' || input.mode === 'depth-plate') {
      expect(native.paths.plate).toBe('native');
      expect(custom.paths.plate).toBe('custom');
    } else {
      expect(native.paths.plate).toBe('off');
      expect(native.paths.scene).toBe('native');
      expect(custom.paths.scene).toBe('custom');
    }
    for (const { values: [left, right] } of [native, custom]) {
      if (input.pattern === 'black-white') {
        expect(left[0]).toBe(0);
        expect(right[0]).toBeGreaterThan(252);
      } else {
        expect(left[0]).toBeGreaterThan(245);
        expect(right[1]).toBeGreaterThan(245);
        expect(right[0]).toBeLessThan(10);
      }
    }
    expect(failures).toBe(0);
    expect(error).toBe(0);
  }
});

test('a lost context can rebuild the linear source and mip chain', async ({ page }) => {
  const result = await page.evaluate(async () => {
    const p = await window.opticalProduct.createProduct();
    const s = await p.prepare({ pattern: 'equal', width: 256, height: 192 });
    s.render();
    const ext = p.gl.getExtension('WEBGL_lose_context')!;
    const lost = new Promise<void>(resolve => p.canvas.addEventListener('webglcontextlost', () => resolve(), { once: true }));
    const restored = new Promise<void>(resolve => p.canvas.addEventListener('webglcontextrestored', () => resolve(), { once: true }));
    ext.loseContext();
    await lost;
    const wasReady = p.renderer.isReady();
    await new Promise(resolve => setTimeout(resolve, 50));
    ext.restoreContext();
    await restored;
    const ready = p.renderer.isReady();
    s.load();
    s.render();
    const pixel = p.renderer.readPixels(128, 96, 1, 1)![0];
    const path = p.renderer.lensMipPaths.scene;
    p.renderer.destroy();
    return { wasReady, ready, pixel, path };
  });
  expect(result.wasReady).toBe(false);
  expect(result.ready).toBe(true);
  expect(Math.abs(result.pixel - 188)).toBeLessThanOrEqual(2);
  expect(result.path).toBe('native');
});

test('odd scene and plate enter the even native tail without changing the area result', async ({ page }) => {
  const results = await page.evaluate(async () => {
    const p = await window.opticalProduct.createProduct();
    const results = [];
    for (const mode of ['depth-no-matte', 'subject'] as const) {
      const fixture = await p.prepare({ pattern: 'equal', width: 257, height: 193, radius: 48, mode });
      fixture.render();
      const before = p.renderer.readPixels(64, 48, 128, 96)!;
      const attempts = p.renderOffscreenFallback(() => fixture.render());
      const after = p.renderer.readPixels(64, 48, 128, 96)!;
      let maxDiff = 0;
      for (let i = 0; i < before.length; i++) maxDiff = Math.max(maxDiff, Math.abs(before[i] - after[i]));
      results.push({ attempts, maxDiff, pixel: before[0], errors: p.gl.getError() });
    }
    p.renderer.destroy();
    return results;
  });
  for (const result of results) {
    expect(result.attempts).toBeGreaterThan(0);
    expect(result.maxDiff).toBeLessThanOrEqual(1);
    expect(result.pixel).toBeGreaterThanOrEqual(186);
    expect(result.pixel).toBeLessThanOrEqual(189);
    expect(result.errors).toBe(0);
  }
});
