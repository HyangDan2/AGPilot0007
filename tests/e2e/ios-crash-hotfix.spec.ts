import { test, expect, type Page } from '@playwright/test';
import { resolve } from 'node:path';

/**
 * P0 HOTFIX — iOS browser crash.
 *
 * These specs are host-side browser checks, NOT iOS device verification: they
 * prove the policy in a real engine (Chromium / WebKit) with a phone user agent
 * and viewport. The iOS Chrome run itself stays UNVERIFIED until the PO repeats
 * it on the handset.
 *
 * Checked here:
 *  - no segmentation weights and no ONNX runtime are requested while a mobile
 *    app enters, opens a photo, or opens the adjustments tools sheet (item 1/2);
 *  - the mobile preview surface is capped at 1024 px and the full-resolution
 *    decode is not retained (item 4);
 *  - an aperture drag re-uses the lens textures and the depth upload instead of
 *    allocating per event (item 5/6).
 */

const FIXTURE = resolve(process.cwd(), 'public/samples/portrait_test.png');

/** Requests the matte pipeline would make if it touched the model. */
const MODEL_REQUEST = /\/(models\/|ort\/)/;

async function openPhoto(page: Page) {
  await page.goto('/');
  await page.locator('input[type=file]').first().setInputFiles(FIXTURE);
  await expect(page.getByTestId('image-workspace')).toBeVisible();
  await expect
    .poll(async () =>
      page.evaluate(async () => {
        const load = (id: string) => import(/* @vite-ignore */ id);
        const { useEditorStore } = (await load('/src/stores/editorStore.ts')) as any;
        return useEditorStore.getState().image !== null;
      }),
    )
    .toBe(true);
}

async function imageGeometry(page: Page) {
  return page.evaluate(async () => {
    const load = (id: string) => import(/* @vite-ignore */ id);
    const { useEditorStore } = (await load('/src/stores/editorStore.ts')) as any;
    const image = useEditorStore.getState().image;
    return {
      previewWidth: image.previewWidth as number,
      previewHeight: image.previewHeight as number,
      originalWidth: image.originalWidth as number,
      originalHeight: image.originalHeight as number,
      originalIsImage: image.originalElement instanceof HTMLImageElement,
      hasLazyOriginal: typeof image.resolveOriginal === 'function',
    };
  });
}

test.describe('mobile entry never loads the matte model', () => {
  test('no weights, no runtime, 1024 px preview', async ({ page }) => {
    const requests: string[] = [];
    page.on('request', (request) => requests.push(request.url()));

    await openPhoto(page);

    await page.getByTestId('mobile-tools-open').click();
    await expect(page.getByTestId('mobile-tools-panel')).toBeVisible();
    const status = page.getByTestId('mobile-tools-panel').getByTestId('matte-status');
    await status.scrollIntoViewIfNeeded();
    await expect(status).toBeVisible();

    // Give the panel's idle callbacks a chance to misbehave.
    await page.waitForTimeout(2500);

    expect(requests.filter((url) => MODEL_REQUEST.test(url))).toEqual([]);
    await expect(status).toHaveText('Not loaded');

    const geometry = await imageGeometry(page);
    expect(geometry.previewWidth).toBeLessThanOrEqual(1024);
    expect(geometry.previewHeight).toBeLessThanOrEqual(1024);
    expect(Math.max(geometry.previewWidth, geometry.previewHeight)).toBe(1024);
    // The full-resolution decode is released and re-decoded lazily on export.
    expect(geometry.originalIsImage).toBe(false);
    expect(geometry.hasLazyOriginal).toBe(true);
    expect(geometry.originalWidth).toBe(1200);
    expect(geometry.originalHeight).toBe(900);
  });
});

test.describe('lens textures are reused across an aperture drag', () => {
  test.skip(({ browserName }) => browserName !== 'chromium', 'WebGL texture counters need Chromium');
  test.skip(({ viewport }) => (viewport?.width ?? 0) < 600, 'desktop WebGL check');

  test('texture and depth uploads do not grow per slider event', async ({ page }) => {
    await page.addInitScript(() => {
      const stats = { createTexture: 0, deleteTexture: 0, depthUploads: 0, frames: 0 };
      (window as any).__glStats = stats;
      const proto = WebGL2RenderingContext.prototype;
      const createTexture = proto.createTexture;
      proto.createTexture = function patchedCreateTexture(this: WebGL2RenderingContext) {
        stats.createTexture += 1;
        return createTexture.call(this);
      };
      const deleteTexture = proto.deleteTexture;
      proto.deleteTexture = function patchedDeleteTexture(this: WebGL2RenderingContext, texture: WebGLTexture | null) {
        if (texture) stats.deleteTexture += 1;
        return deleteTexture.call(this, texture);
      };
      const texImage2D = proto.texImage2D;
      (proto as any).texImage2D = function patchedTexImage2D(this: WebGL2RenderingContext, ...args: any[]) {
        // R32F depth field upload (internalformat 0x822E).
        if (args[2] === 0x822e) stats.depthUploads += 1;
        return (texImage2D as any).apply(this, args);
      };
      window.addEventListener('film-preview-rendered', () => {
        stats.frames += 1;
      });
    });

    await openPhoto(page);

    // A synthetic subject matte stands in for the segmentation model, so the
    // lens stage can run without WebGPU or the 94 MiB download.
    await page.evaluate(async () => {
      const load = (id: string) => import(/* @vite-ignore */ id);
      const { useMaskUiStore } = (await load('/src/stores/maskUiStore.ts')) as any;
      const { useEditorStore } = (await load('/src/stores/editorStore.ts')) as any;
      const size = 512;
      const alpha = new Uint8Array(size * size);
      for (let y = 0; y < size; y++) {
        for (let x = 0; x < size; x++) {
          alpha[y * size + x] = x < size / 2 ? 255 : 0;
        }
      }
      useMaskUiStore.getState().setMatteAlpha(alpha, { width: size, height: size, lowAlpha: alpha });
      useEditorStore.getState().setLensBlur({ enabled: true, aperture: 1.4, edgeFeather: 0.4 }, true);
    });

    // First lens frame allocates the lens textures and uploads the depth once.
    await expect
      .poll(async () => page.evaluate(() => (window as any).__glStats.frames), { timeout: 30_000 })
      .toBeGreaterThan(1);
    await page.waitForTimeout(600);

    const before = await page.evaluate(() => ({ ...(window as any).__glStats }));

    // 20 aperture steps stand in for a slider drag (each one is a store change).
    for (let step = 1; step <= 20; step++) {
      await page.evaluate(async (aperture: number) => {
        const load = (id: string) => import(/* @vite-ignore */ id);
        const { useEditorStore } = (await load('/src/stores/editorStore.ts')) as any;
        useEditorStore.getState().setLensBlur({ aperture }, false);
      }, 1.4 + step * 0.1);
    }
    await expect
      .poll(async () => page.evaluate(() => (window as any).__glStats.frames), { timeout: 30_000 })
      .toBeGreaterThan(before.frames + 1);
    await page.waitForTimeout(500);

    const after = await page.evaluate(() => ({ ...(window as any).__glStats }));

    // Depth is a function of the matte + frame, so it must not be re-uploaded.
    expect(after.depthUploads - before.depthUploads).toBe(0);
    // No new GL textures per slider event: the pool is reused.
    expect(after.createTexture - before.createTexture).toBe(0);

    // Turning the stage off gives the lens GPU memory back.
    await page.evaluate(async () => {
      const load = (id: string) => import(/* @vite-ignore */ id);
      const { useEditorStore } = (await load('/src/stores/editorStore.ts')) as any;
      useEditorStore.getState().setLensBlur({ enabled: false }, true);
    });
    await expect
      .poll(async () => page.evaluate(() => (window as any).__glStats.deleteTexture), { timeout: 30_000 })
      .toBeGreaterThan(after.deleteTexture);
  });
});
