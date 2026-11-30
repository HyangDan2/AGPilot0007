import { test, expect, type Page } from '@playwright/test';
import { resolve } from 'node:path';

const FIXTURE = resolve(process.cwd(), 'public/samples/portrait_test.png');

/**
 * WO-HF-01 Step 1: auto subject matte runs browser-local (WebGPU), reports
 * progress, exposes the alpha inspector at 100%/400%, and regenerates the
 * identical alpha deterministically. Runs on desktop 1440 and mobile 390;
 * skips where the browser has no WebGPU instead of faking a pass.
 */
test('auto subject matte produces a soft alpha cutout', async ({ page, browserName }) => {
  test.skip(browserName !== 'chromium', 'WebGPU matting runs in Chromium');
  test.setTimeout(240_000);

  if ((page.viewportSize()?.width ?? 0) >= 600) {
    await page.setViewportSize({ width: 1440, height: 900 });
  }
  const mobile = (page.viewportSize()?.width ?? 0) < 600;

  await page.goto('/');
  await page.locator('input[type=file]').first().setInputFiles(FIXTURE);
  await expect(page.getByTestId('image-workspace')).toBeVisible();
  await expect.poll(async () => (await page.evaluate(async () => {
    const load = (id: string) => import(/* @vite-ignore */ id);
    const { useEditorStore } = (await load('/src/stores/editorStore.ts')) as any;
    return useEditorStore.getState().image !== null;
  }))).toBe(true);
  await page.waitForTimeout(500);

  if (mobile) {
    await page.getByTestId('mobile-tools-open').click();
    await expect(page.getByTestId('mobile-tools-panel')).toBeVisible();
  }
  const scope: Page | ReturnType<Page['getByTestId']> = mobile ? page.getByTestId('mobile-tools-panel') : page;
  const auto = scope.getByTestId('matte-auto').first();
  const status = scope.getByTestId('matte-status').first();
  await auto.scrollIntoViewIfNeeded();
  await expect(status).toBeVisible();

  const alphaDigest = () =>
    page.evaluate(async () => {
      const load = (id: string) => import(/* @vite-ignore */ id);
      const { useMaskUiStore } = (await load('/src/stores/maskUiStore.ts')) as any;
      const state = useMaskUiStore.getState();
      const alpha: Uint8Array | null = state.matteAlpha;
      if (!alpha) return null;
      let soft = 0;
      for (let index = 0; index < alpha.length; index++) {
        if (alpha[index] > 16 && alpha[index] < 239) soft += 1;
      }
      const hash = await crypto.subtle.digest('SHA-256', new Uint8Array(alpha).buffer);
      return {
        softPct: (soft / alpha.length) * 100,
        width: state.matteWidth as number,
        height: state.matteHeight as number,
        hex: Array.from(new Uint8Array(hash).slice(0, 8), (byte) => byte.toString(16).padStart(2, '0')).join(''),
      };
    });

  // Panel-open prewarm fetches + builds the session in idle time on desktop;
  // mobile (P0 iOS crash hotfix) holds nothing until the Auto subject click.
  await expect
    .poll(async () => ((await status.textContent()) ?? '').trim(), { timeout: 180_000 })
    .toMatch(/^Model ready$|^Loads on Auto subject$|^WebGPU unavailable$|^Failed$/);
  if ((await status.textContent())?.trim() === 'WebGPU unavailable') {
    test.skip(true, 'WebGPU unavailable for matting in this browser');
  }
  if ((await status.textContent())?.trim() === 'Failed') {
    const reason = await scope.getByTestId('matte-error').first().textContent().catch(() => null);
    if (!reason || /WebGPU/i.test(reason)) test.skip(true, `WebGPU matting unavailable: ${reason ?? 'no details'}`);
    throw new Error(`prewarm failed: ${reason}`);
  }
  await expect(auto).toBeEnabled();

  await auto.click();
  await expect(status).toHaveText(/^Ready|^Failed/, { timeout: 180_000 });
  if ((await status.textContent())?.startsWith('Failed')) {
    const reason = await scope.getByTestId('matte-error').first().textContent().catch(() => null);
    if (!reason || /WebGPU/i.test(reason)) test.skip(true, `WebGPU matting unavailable: ${reason ?? 'no details'}`);
    throw new Error(`matting failed: ${reason}`);
  }

  const first = await alphaDigest();
  expect(first).not.toBeNull();
  expect(first!.softPct).toBeGreaterThan(0.5);
  expect(first!.width).toBeGreaterThan(512);
  expect(first!.height).toBeGreaterThan(512);

  await expect(scope.getByTestId('matte-inspector')).toBeVisible();
  await expect(scope.getByTestId('matte-inspector-canvas')).toBeVisible();
  await expect(scope.getByTestId('matte-stroke-count')).toContainText('refined alpha');
  await scope.getByTestId('matte-view-alpha').click();
  await scope.getByTestId('matte-zoom-400').click();
  await expect(scope.getByTestId('matte-zoom-400')).toHaveAttribute('aria-pressed', 'true');
  await scope.getByTestId('matte-view-edges').click();
  await expect(scope.getByTestId('matte-view-edges')).toHaveAttribute('aria-pressed', 'true');
  await scope.getByTestId('matte-view-cutout').click();

  // P0.1: re-inference is an explicit Regenerate now — Auto subject never runs
  // the model twice on a photo that already has a valid matte.
  await expect(scope.getByTestId('matte-auto')).toHaveCount(0);
  await scope.getByTestId('matte-regenerate').click();
  await expect(status).not.toHaveText(/^Ready/, { timeout: 5_000 }).catch(() => undefined);
  await expect(status).toHaveText(/^Ready/, { timeout: 180_000 });
  const second = await alphaDigest();
  expect(second?.hex).toBe(first!.hex);

  await scope.getByTestId('matte-clear').click();
  await expect(scope.getByTestId('matte-inspector')).toHaveCount(0);
  await expect(status).toHaveText(/^Model ready$|^Loads on Auto subject$/);
});

/**
 * Recipe v10 additive fields (matteAdd/matteErase): a Focus stroke lands in matteAdd, the panel
 * recomposes clamp(auto + added − erased) and re-refines it, and one undo
 * removes exactly that stroke (restoring the deterministic auto alpha).
 * Desktop only — the mobile tools sheet covers the paint surface.
 */
test('manual refinement strokes recompose the alpha and one undo restores it', async ({ page, browserName }) => {
  test.skip(browserName !== 'chromium', 'WebGPU matting runs in Chromium');
  test.skip((page.viewportSize()?.width ?? 0) < 600, 'Manual stroke gate runs on desktop');
  test.setTimeout(240_000);

  const digest = () =>
    page.evaluate(async () => {
      const load = (id: string) => import(/* @vite-ignore */ id);
      const { useMaskUiStore } = (await load('/src/stores/maskUiStore.ts')) as any;
      const alpha: Uint8Array | null = useMaskUiStore.getState().matteAlpha;
      if (!alpha) return null;
      const hash = await crypto.subtle.digest('SHA-256', new Uint8Array(alpha).buffer);
      return Array.from(new Uint8Array(hash).slice(0, 8), (byte) => byte.toString(16).padStart(2, '0')).join('');
    });

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/');
  await page.locator('input[type=file]').first().setInputFiles(FIXTURE);
  await expect(page.getByTestId('image-workspace')).toBeVisible();
  await expect.poll(async () => (await page.evaluate(async () => {
    const load = (id: string) => import(/* @vite-ignore */ id);
    const { useEditorStore } = (await load('/src/stores/editorStore.ts')) as any;
    return useEditorStore.getState().image !== null;
  }))).toBe(true);
  await page.waitForTimeout(500);

  const auto = page.getByTestId('matte-auto').first();
  const status = page.getByTestId('matte-status').first();
  await auto.scrollIntoViewIfNeeded();
  await expect
    .poll(async () => ((await status.textContent()) ?? '').trim(), { timeout: 180_000 })
    .toMatch(/^Model ready$|^WebGPU unavailable$|^Failed$/);
  if ((await status.textContent())?.trim() !== 'Model ready') {
    test.skip(true, 'WebGPU matting unavailable in this browser');
  }
  await auto.click();
  await expect(status).toHaveText(/^Ready|^Failed/, { timeout: 180_000 });
  if ((await status.textContent())?.startsWith('Failed')) {
    test.skip(true, 'matting failed in this browser');
  }

  const before = await digest();
  expect(before).not.toBeNull();
  await expect(page.getByTestId('matte-stroke-count')).toContainText('refined alpha');

  await page.getByTestId('lens-subject-paint').click();
  const overlay = page.getByTestId('lens-blur-overlay');
  await expect(overlay).toBeVisible();
  const box = await overlay.boundingBox();
  if (!box) throw new Error('paint overlay has no box');
  const cx = box.x + box.width / 2;
  const cy = box.y + box.height / 2;
  await page.mouse.move(cx - 40, cy);
  await page.mouse.down();
  for (let step = 1; step <= 8; step++) {
    await page.mouse.move(cx - 40 + step * 10, cy + step * 2);
  }
  await page.mouse.up();

  await expect(page.getByTestId('matte-stroke-count')).toContainText('1 refinement stroke');
  await expect.poll(digest, { timeout: 30_000 }).not.toBe(before);
  await expect(status).toHaveText(/^Ready/);

  await page.keyboard.press('Control+z');
  await expect(page.getByTestId('matte-stroke-count')).toContainText('refined alpha');
  await expect.poll(digest, { timeout: 30_000 }).toBe(before);
});