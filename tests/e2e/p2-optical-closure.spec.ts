import { expect, test } from '@playwright/test';
import type { RenderPipelineFrame } from '../../src/engine/pipeline/renderPipeline';

test.skip(({ browserName }) => browserName !== 'chromium', 'Uses the Chromium product WebGL harness.');

test.beforeEach(async ({ page }) => {
  await page.goto('/tools/hf0611/product.html');
  await page.waitForFunction(() => !!window.opticalProduct);
});

test('ordinary photos expose Guided Upright and local masks without RAW controls', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('button', { name: /Portrait/ }).filter({ visible: true }).first().click();
  await expect(page.getByTestId('image-workspace')).toBeVisible();
  await expect(page.getByTestId('phase-tools').filter({ visible: true }).getByTestId('guided-upright-panel')).toBeVisible();
  await expect(page.getByTestId('phase-tools').filter({ visible: true }).getByTestId('mask-layer-panel')).toBeVisible();
  await expect(page.getByTestId('develop-section')).toHaveCount(0);
});

test('depth discontinuities reject differently colored taps even when the CoC saturates', async ({ page }) => {
  const result = await page.evaluate(async () => {
    const { planLensStage } = await import('../../src/engine/optical/lensPlan');
    const { LENS_BLUR_DEFAULTS } = await import('../../src/engine/contracts/lensBlur');
    const p = await window.opticalProduct.createProduct();
    const width = 320;
    const height = 192;
    const sample = await p.prepare({ pattern: 'red-green', width, height, mode: 'depth-no-matte' });
    const state = { ...LENS_BLUR_DEFAULTS, enabled: true, blurMode: 'depth' as const,
      quality: 'export' as const, aperture: 1, depthFocus: 0.5, depthFocusRange: 0.04 };
    const depth = { width, height, data: Float32Array.from({ length: width * height },
      (_, index) => index % width < width / 2 ? 0.1 : 0.9) };
    const { plan, hybrid } = planLensStage(state, { width, height }, { maxTextureSize: 4096 }, null, { depth });
    if (!plan || !hybrid) throw new Error('Expected a hybrid plan.');
    const readRed = () => p.renderer.readPixels(width / 2 + 2, height / 2, 1, 1)![0];
    sample.render({ ...plan, guardStrength: 0 });
    const crossing = readRed();
    sample.render(plan);
    const guarded = readRed();
    const error = p.gl.getError();
    const failures = p.renderer.lensFailures;
    p.renderer.destroy();
    return { crossing, guarded, error, failures, deltaCoc: Math.abs(hybrid.coc[0] - hybrid.coc[width - 1]) };
  });
  expect(result.deltaCoc).toBeLessThanOrEqual(1e-6);
  expect(result.crossing).toBeGreaterThan(10);
  expect(result.guarded).toBeLessThanOrEqual(1);
  expect(result.error).toBe(0);
  expect(result.failures).toBe(0);
  console.log(JSON.stringify({ occlusion: result }));
});

test('an optical fallback remains usable in Preview and fails an edited Export', async ({ page }) => {
  const result = await page.evaluate(async () => {
    const { createWebGLPipelineBackend } = await import('../../src/engine/renderer/webglPipelineBackend');
    const { DEFAULT_ADJUSTMENTS } = await import('../../src/types/film');
    const p = await window.opticalProduct.createProduct();
    const width = 256;
    const height = 192;
    const sample = await p.prepare({ pattern: 'grid', width, height });
    const backend = createWebGLPipelineBackend(p.renderer);
    const opts = { width, height, dpr: 1, settings: { lensStage: sample.plan, adjustments: { ...DEFAULT_ADJUSTMENTS } } };
    const check = p.gl.checkFramebufferStatus.bind(p.gl);
    p.gl.checkFramebufferStatus = () => p.gl.FRAMEBUFFER_UNSUPPORTED;
    try {
      backend.render({ ...opts, target: 'preview' } as RenderPipelineFrame);
      const failures = p.renderer.lensFailures;
      let message = '';
      try {
        backend.render({ ...opts, target: 'export' } as RenderPipelineFrame);
      } catch (error) {
        message = String(error);
      }
      p.gl.checkFramebufferStatus = check;
      backend.render({ ...opts, target: 'export' } as RenderPipelineFrame);
      return { failures, message, ready: p.renderer.isReady(), error: p.gl.getError() };
    } finally {
      p.gl.checkFramebufferStatus = check;
      p.renderer.destroy();
    }
  });
  expect(result.failures).toBeGreaterThan(0);
  expect(result.message).toContain('could not complete the edited export');
  expect(result.ready).toBe(true);
  expect(result.error).toBe(0);
});
