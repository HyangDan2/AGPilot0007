import { test, expect } from '@playwright/test';
import { resolve } from 'node:path';

const FIXTURE = resolve(process.cwd(), 'public/samples/portrait_test.png');

/**
 * WO-P1-CORRECTIVE: the real editor must paint the subject on the image and
 * commit each stroke as one history entry. Pixel-level blur/erase parity is
 * covered by lens-blur-editor.spec (harness) and lens-blur-render.spec (GPU).
 */
test('subject paint flows through the editor with one-step undo', async ({ page, browserName }) => {
  test.skip(browserName !== 'chromium', 'Subject painting runs in Chromium');

  const state = () =>
    page.evaluate(async () => {
      const load = (id: string) => import(/* @vite-ignore */ id);
      const { useEditorStore } = (await load('/src/stores/editorStore.ts')) as any;
      const store = useEditorStore.getState();
      const lensBlur = store.lensBlur;
      const subject = lensBlur.subjectMask ?? null;
      const brush = (id: string) => {
        const mask = subject?.find((candidate: any) => candidate.id === id);
        return mask && mask.kind === 'brush' ? mask.strokes.length : 0;
      };
      return {
        hasImage: store.image !== null,
        enabled: lensBlur.enabled,
        painting: store.isLensBlurDepthEditing,
        masks: subject?.length ?? 0,
        addStrokes: brush('lens-subject-brush'),
        cutStrokes: brush('lens-cut-brush'),
      };
    });

  await page.goto('/');
  await page.locator('input[type=file]').first().setInputFiles(FIXTURE);
  await expect(page.getByTestId('image-workspace')).toBeVisible();
  await expect(page.locator('[data-testid="image-workspace"] canvas:not([data-detail-loupe])')).toBeVisible();
  await expect.poll(async () => (await state()).hasImage).toBe(true);
  // Let the decode/reset pipeline settle before editing lens state.
  await page.waitForTimeout(500);

  await page.getByTestId('lens-blur-enabled').check();
  await page.getByTestId('lens-aperture').fill('2');
  await expect.poll(async () => (await state()).enabled).toBe(true);

  await page.getByTestId('lens-subject-paint').click();
  const overlay = page.getByTestId('lens-blur-overlay');
  await expect(overlay).toBeVisible();
  await expect(page.getByTestId('lens-paint-mode-subject')).toBeVisible();

  const box = (await overlay.boundingBox())!;
  const paintAcross = async () => {
    const startX = box.x + box.width * 0.4;
    const startY = box.y + box.height * 0.45;
    await page.mouse.move(startX, startY);
    await page.mouse.down();
    await page.mouse.move(startX + box.width * 0.2, startY, { steps: 8 });
    await page.mouse.up();
  };

  await paintAcross();
  let current = await state();
  expect(current.enabled).toBe(true);
  expect(current.masks).toBe(1);
  expect(current.addStrokes).toBe(1);
  await expect(page.getByTestId('lens-blur-stroke')).toHaveCount(1);
  await expect(page.getByTestId('lens-depth-status')).toContainText('1 stroke');

  await page.getByTestId('lens-paint-mode-erase').click();
  await paintAcross();
  current = await state();
  expect(current.masks).toBe(2);
  expect(current.cutStrokes).toBe(1);

  await page.getByRole('button', { name: 'Undo' }).first().click();
  current = await state();
  expect(current.cutStrokes).toBe(0);
  expect(current.addStrokes).toBe(1);

  await page.getByRole('button', { name: 'Undo' }).first().click();
  current = await state();
  expect(current.masks).toBe(0);
});