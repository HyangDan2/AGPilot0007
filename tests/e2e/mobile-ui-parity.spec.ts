import { test, expect, type Page } from '@playwright/test';
import { copyFile, mkdir, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';

const VIEWPORTS = [
  { width: 390, height: 844, name: '390x844' },
  { width: 430, height: 932, name: '430x932' },
];

const RAW = [
  '.private/raw-samples/R0000357.DNG',
  '.private/raw-fixtures/R0000357.DNG',
  'poc/q03-imaging/testdata/dng/R0000357.DNG',
].find((candidate) => existsSync(candidate));
const CLIP = path.resolve('.private/video-fixtures/clip.mp4');
const SHOTS = 'docs/screenshots/hotfix-01';

const openEditor = async (page: Page) => {
  await page.goto('/');
  await page.getByRole('button', { name: /Portrait/ }).filter({ visible: true }).first().click();
  await expect(page.getByTestId('image-workspace')).toBeVisible({ timeout: 30000 });
  await page.waitForTimeout(500);
};

const openTools = async (page: Page) => {
  await page.getByTestId('mobile-tools-open').click();
  await expect(page.getByTestId('mobile-tools-panel')).toBeVisible();
};

const state = (page: Page) =>
  page.evaluate(async () => {
    const { useEditorStore } = await import('/src/stores/editorStore' + '.ts');
    const s = useEditorStore.getState();
    return {
      rotation: s.geometry.rotation,
      straighten: s.geometry.straighten,
      lensEnabled: s.lensBlur.enabled,
      depthEditing: s.isLensBlurDepthEditing,
      hasDevelop: !!s.develop,
    };
  });

const shot = async (page: Page, name: string, browserName: string) => {
  if (browserName !== 'chromium') return;
  await mkdir(SHOTS, { recursive: true });
  await page.screenshot({ path: path.join(SHOTS, `${name}.png`) });
};

test.describe('Mobile UI feature parity (WO-P1-HOTFIX-01)', () => {
  test.skip(({ isMobile }) => !isMobile, 'mobile profiles only');

  for (const vp of VIEWPORTS) {
    test(`${vp.name} — Tools sheet opens only the subject-matte lens blur; legacy Geometry, Local Masks and lens controls are gone`, async ({ page, browserName }) => {
      await page.setViewportSize({ width: vp.width, height: vp.height });
      await openEditor(page);
      await openTools(page);

      const panel = page.getByTestId('mobile-tools-panel');

      // HOTFIX — Mobile Legacy UI Removal: the Tools sheet keeps only the subject
      // matte × PSF lens blur; Geometry, Local Masks and the legacy lens blur
      // controls have no renderer and no entry point on the phone.
      await expect(panel.getByTestId('lens-blur-section')).toBeVisible();
      await expect(panel.getByTestId('geometry-panel')).toHaveCount(0);
      await expect(panel.getByTestId('mask-panel')).toHaveCount(0);
      for (const legacy of [
        'lens-subject-paint',
        'lens-focus-range',
        'lens-focus-plane',
        'lens-blades',
        'geometry-overlay',
        'mask-editing-overlay',
      ]) {
        await expect(page.getByTestId(legacy)).toHaveCount(0);
      }
      await expect(panel.getByTestId('lens-blur-panel')).toContainText('Auto subject');

      // Sheet keeps the photo viewport usable: the sheet top stays below half of
      // the canvas, so most of the image remains visible above it.
      const canvas = (await page.locator('[data-testid="image-workspace"] canvas').first().boundingBox())!;
      const sheet = (await page.getByTestId('adjustment-sheet').boundingBox())!;
      expect(sheet.y - canvas.y).toBeGreaterThanOrEqual(canvas.height / 2);
      expect(sheet.y).toBeGreaterThanOrEqual(vp.height * 0.4);
      await shot(page, `${vp.name}-tools-legacy-removed`, browserName);

      // No menu entry either: the header overflow menu must not offer crop,
      // geometry, masks or the old lens blur controls.
      await page.getByRole('button', { name: 'More options' }).click();
      const menu = page.getByRole('menu');
      await expect(menu).toBeVisible();
      await expect(menu.getByText(/geometry|local masks?|straighten|crop|perspective|radial depth|paint subject/i)).toHaveCount(0);
      await page.keyboard.press('Escape');

      // New lens blur stays reachable: enabling it is the only lens state that
      // writes to the store from the sheet.
      await panel.getByTestId('lens-blur-section').scrollIntoViewIfNeeded();
      await panel.getByTestId('lens-blur-enabled').check();
      await expect.poll(async () => (await state(page)).lensEnabled).toBe(true);
      await shot(page, `${vp.name}-tools-lens`, browserName);
      await panel.getByTestId('lens-blur-enabled').uncheck();
      await expect.poll(async () => (await state(page)).lensEnabled).toBe(false);

      // Export stays enabled for the active photo.
      await expect(page.getByRole('button', { name: 'Export photo' })).toBeEnabled();

      // Scroll containment: the tools panel scrolls inside the sheet instead of the page.
      const scrolled = await page.getByTestId('adjustment-sheet').locator('.overflow-y-auto').evaluate((el) => {
        el.scrollTop = el.scrollHeight;
        return el.scrollHeight > el.clientHeight && el.scrollTop > 0;
      });
      expect(scrolled).toBe(true);
    });

    test(`${vp.name} — workspace entries and video open from the Tools sheet without control overlap`, async ({ page }, info) => {
      test.skip(!existsSync(CLIP), `video fixture missing at ${CLIP}`);
      test.setTimeout(90000);
      await page.setViewportSize({ width: vp.width, height: vp.height });
      const dir = path.resolve(`.private/hotfix-01/ws/${info.project.name}-${vp.name}`);
      await mkdir(dir, { recursive: true });
      const png = Buffer.from(
        await page.evaluate(() => {
          const canvas = document.createElement('canvas');
          canvas.width = 64;
          canvas.height = 48;
          canvas.getContext('2d')!.fillRect(0, 0, 64, 48);
          return canvas.toDataURL().split(',')[1];
        }),
        'base64',
      );
      await writeFile(path.join(dir, 'photo-0.png'), png);
      await copyFile(CLIP, path.join(dir, 'clip.mp4'));

      await openEditor(page);
      await openTools(page);
      await page.getByTestId('mobile-open-workspace').click();
      const modal = page.getByRole('dialog', { name: 'Open photo or workspace' });
      await expect(modal).toBeVisible();
      await modal.getByTestId('workspace-folder-input').setInputFiles(dir);
      await expect(page.getByTestId('workspace-strip')).toBeAttached();
      await page.getByRole('button', { name: 'Close adjustments', exact: true }).click();
      await expect(page.getByTestId('adjustment-sheet')).toHaveCount(0);

      // Floating workspace tools stay clear of the photo itself.
      const canvas = (await page.locator('[data-testid="image-workspace"] canvas').first().boundingBox())!;
      for (const id of ['batch-export-open', 'exif-open', 'recommend-open']) {
        await expect(page.getByTestId(id)).toBeVisible();
        const box = (await page.getByTestId(id).boundingBox())!;
        const overlaps = box.y < canvas.y + canvas.height && box.y + box.height > canvas.y;
        expect(overlaps).toBe(false);
      }

      await openTools(page);
      const section = page.getByTestId('mobile-workspace-section');
      await expect(section).toBeVisible();
      await expect(section).toContainText('1 videos');
      await section.getByRole('button', { name: 'Open clip.mp4', exact: true }).click();
      await expect(page.getByTestId('video-workspace')).toBeVisible({ timeout: 20000 });
    });

    test(`${vp.name} — RAW develop panel opens inside the Tools sheet`, async ({ page, browserName }) => {
      test.skip(!RAW || browserName !== 'chromium', 'local RAW fixture + Chromium only');
      test.setTimeout(180000);
      await page.setViewportSize({ width: vp.width, height: vp.height });
      await page.goto('/');
      await page.locator('input[type=file]').first().setInputFiles(RAW!);
      await expect(page.getByTestId('image-workspace')).toBeVisible({ timeout: 120000 });
      await openTools(page);
      const panel = page.getByTestId('mobile-tools-panel');
      await panel.getByTestId('develop-section').scrollIntoViewIfNeeded();
      await expect(panel.getByTestId('develop-panel').filter({ visible: true })).toBeVisible({ timeout: 120000 });
      await expect(panel.getByTestId('develop-exposure')).toBeVisible();
      await expect.poll(async () => (await state(page)).hasDevelop).toBe(true);
      await shot(page, `${vp.name}-tools-develop`, browserName);
    });
  }
});