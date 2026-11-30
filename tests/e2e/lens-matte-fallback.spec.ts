import { test, expect, type Page } from '@playwright/test';
import { resolve } from 'node:path';

const FIXTURE = resolve(process.cwd(), 'public/samples/portrait_test.png');

/**
 * Q00 ruling: WebGPU-only auto segmentation must fail visibly, not silently.
 * On a browser without a GPU adapter the panel shows the manual-path message,
 * Auto stays disabled, and no model bytes are requested. Skips where WebGPU is
 * available (the happy path lives in lens-matte-app.spec.ts).
 */
test('auto subject degrades to a clear manual-path message without WebGPU', async ({ page, browserName }) => {
  test.skip(browserName !== 'chromium', 'WebGPU fallback path is Chromium-only');
  test.setTimeout(120_000);

  const modelRequests: string[] = [];
  const ortRequests: string[] = [];
  page.on('request', (request) => {
    const url = request.url();
    if (url.includes('birefnet-lite-512-fp16')) modelRequests.push(url);
    if (url.includes('/ort/1.31.1/')) ortRequests.push(url);
  });

  if ((page.viewportSize()?.width ?? 0) >= 600) {
    await page.setViewportSize({ width: 1440, height: 900 });
  }
  const mobile = (page.viewportSize()?.width ?? 0) < 600;

  await page.goto('/');
  await page.locator('input[type=file]').first().setInputFiles(FIXTURE);
  await expect(page.getByTestId('image-workspace')).toBeVisible();
  if (mobile) {
    await page.getByTestId('mobile-tools-open').click();
    await expect(page.getByTestId('mobile-tools-panel')).toBeVisible();
  }
  const scope: Page | ReturnType<Page['getByTestId']> = mobile ? page.getByTestId('mobile-tools-panel') : page;
  const status = scope.getByTestId('matte-status').first();
  await expect(status).toBeVisible();
  // WebGPU probe starts only when the matte section enters the viewport (no
  // GPU work at boot); on mobile the sheet needs to scroll to it first.
  await status.scrollIntoViewIfNeeded();

  await expect
    .poll(async () => ((await status.textContent()) ?? '').trim(), { timeout: 60_000 })
    .toMatch(/^WebGPU unavailable$|^Model ready$|^Loads on Auto subject$|^Preparing model/);
  const state = (await status.textContent())?.trim() ?? '';
  test.skip(state !== 'WebGPU unavailable', 'WebGPU adapter available; fallback message not applicable');

  await expect(scope.getByTestId('matte-error').first()).toHaveText(
    'Auto subject needs WebGPU here. Paint the subject manually.',
  );
  await expect(scope.getByTestId('matte-auto').first()).toBeDisabled();
  await expect(scope.getByTestId('matte-size-notice')).toHaveCount(0);
  await expect(scope.getByTestId('matte-cancel')).toHaveCount(0);

  const paint = scope.getByTestId('lens-subject-paint').first();
  await expect(paint).toBeEnabled();
  await paint.click();
  await expect(paint).toHaveText('Painting');

  expect(modelRequests).toEqual([]);
  // Same-origin ORT assets are lazy too: no request when WebGPU is absent.
  expect(ortRequests).toEqual([]);
});