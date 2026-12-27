import { test, expect, type Page } from '@playwright/test';
import { copyFile, mkdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';

const VIEWPORTS = [
  { width: 390, height: 844, name: '390x844' },
  { width: 430, height: 932, name: '430x932' },
];
const CLIP = path.resolve('.private/video-fixtures/clip.mp4');
const clipMissing = !existsSync(CLIP);
const SHOTS = 'docs/screenshots/hotfix-02';

const openEditor = async (page: Page) => {
  await page.goto('/');
  await page.getByRole('button', { name: /Portrait/ }).filter({ visible: true }).first().click();
  await expect(page.getByTestId('image-workspace')).toBeVisible({ timeout: 30000 });
};

const openVideoViaPicker = async (page: Page) => {
  await page.getByTestId('header-file-input').setInputFiles(CLIP);
  await expect(page.getByTestId('video-workspace')).toBeVisible({ timeout: 30000 });
  await expect(page.getByTestId('video-player')).toBeVisible({ timeout: 30000 });
};

const filmState = (page: Page) =>
  page.evaluate(async () => {
    const { useEditorStore } = await import('/src/stores/editorStore' + '.ts');
    return { activeFilmId: useEditorStore.getState().activeFilmId };
  });

const gradeState = (page: Page) =>
  page.evaluate(async () => {
    const { useEditorStore } = await import('/src/stores/editorStore' + '.ts');
    const state = useEditorStore.getState();
    return { exposure: state.adjustments.exposure, temperature: state.adjustments.temperature };
  });

const shot = async (page: Page, name: string, browserName: string) => {
  if (browserName !== 'chromium') return;
  await mkdir(SHOTS, { recursive: true });
  await page.screenshot({ path: path.join(SHOTS, `${name}.png`) });
};

test.describe('Mobile video access (WO-P1-CORRECTIVE Phase B)', () => {
  test.skip(({ isMobile }) => !isMobile, 'mobile profiles only');

  for (const vp of VIEWPORTS) {
    test(`${vp.name} — a picked video opens directly, reuses the film strip and compares original vs graded`, async ({ page, browserName }) => {
      test.skip(clipMissing, `video fixture missing at ${CLIP}`);
      test.setTimeout(120000);
      await page.setViewportSize({ width: vp.width, height: vp.height });
      await openEditor(page);
      await openVideoViaPicker(page);

      // Player, film strip, trim, compare and export are all on the video screen.
      await expect(page.getByTestId('video-film-strip')).toBeVisible();
      await expect(page.getByTestId('video-compare')).toBeVisible();
      await expect(page.getByTestId('video-trim-summary')).toContainText('3.00s', { timeout: 20000 });
      await expect(page.getByTestId('video-export')).toBeVisible();
      await shot(page, `${vp.name}-video-player`, browserName);

      // Controls live below the player, never on top of it.
      const player = (await page.getByTestId('video-player').boundingBox())!;
      for (const id of ['video-compare', 'video-film-strip', 'video-trim-summary']) {
        const box = (await page.getByTestId(id).boundingBox())!;
        const overlaps = box.y < player.y + player.height && box.y + box.height > player.y && box.x < player.x + player.width && box.x + box.width > player.x;
        expect(overlaps, `${id} must not cover the video`).toBe(false);
      }

      // Film strip is the same FILM_LIST and the same EditorStore film state.
      await expect(page.getByTestId('video-film-FS-001')).toHaveAttribute('aria-pressed', 'true');
      await page.getByTestId('video-film-FS-003').click();
      await expect(page.getByTestId('video-film-FS-003')).toHaveAttribute('aria-pressed', 'true');
      await expect(page.getByTestId('video-film-FS-001')).toHaveAttribute('aria-pressed', 'false');
      await expect.poll(async () => (await filmState(page)).activeFilmId).toBe('FS-003');
      await shot(page, `${vp.name}-video-film`, browserName);

      // Compare toggle works while paused and while playing.
      await expect(page.getByTestId('video-compare-graded')).toHaveAttribute('aria-pressed', 'true');
      await page.getByTestId('video-compare-original').click();
      await expect(page.getByTestId('video-compare-original')).toHaveAttribute('aria-pressed', 'true');
      await expect(page.getByTestId('video-graded-preview')).not.toBeVisible();
      await page.getByTestId('video-compare-graded').click();
      await page.getByTestId('video-play').click();
      await expect(page.getByRole('button', { name: 'Pause video' })).toBeVisible();
      await page.getByTestId('video-compare-original').click();
      await expect(page.getByTestId('video-compare-original')).toHaveAttribute('aria-pressed', 'true');
      await expect(page.getByTestId('video-player')).toBeVisible();
      await page.getByRole('button', { name: 'Pause video' }).click();
      await shot(page, `${vp.name}-video-compare`, browserName);

      // Closing returns to the photo editor; reopening keeps the film selection.
      await page.getByRole('button', { name: 'Close video workspace' }).click();
      await expect(page.getByTestId('video-workspace')).toHaveCount(0);
      await openVideoViaPicker(page);
      await expect(page.getByTestId('video-film-FS-003')).toHaveAttribute('aria-pressed', 'true');
      await page.getByRole('button', { name: 'Close video workspace' }).click();
    });

    test(`${vp.name} — Light & Color sliders live in the video overlay and apply during playback`, async ({ page, browserName }) => {
      test.skip(clipMissing, `video fixture missing at ${CLIP}`);
      test.setTimeout(120000);
      await page.setViewportSize({ width: vp.width, height: vp.height });
      await openEditor(page);
      await openVideoViaPicker(page);

      // Collapsed: only an in-flow toggle, nothing over the video.
      const player = (await page.getByTestId('video-player').boundingBox())!;
      const toggle = page.getByTestId('video-grade-toggle');
      await expect(toggle).toHaveAttribute('aria-expanded', 'false');
      await expect(page.getByTestId('video-grade-sheet')).toHaveCount(0);
      const toggleBox = (await toggle.boundingBox())!;
      expect(toggleBox.y < player.y + player.height && toggleBox.y + toggleBox.height > player.y).toBe(false);

      // Play first, then grade: the store is the single grade state and changes land while playing.
      // Count playback events in-page: a 3 s clip finishes while evaluates round-trip on a
      // busy render thread, so sampling currentTime can miss the window entirely.
      await page.getByTestId('video-player').evaluate((element) => {
        const video = element as HTMLVideoElement;
        const counter = window as unknown as { __videoPlaybackEvents?: number };
        counter.__videoPlaybackEvents = 0;
        video.addEventListener('timeupdate', () => { counter.__videoPlaybackEvents = (counter.__videoPlaybackEvents ?? 0) + 1; });
        video.addEventListener('ended', () => { counter.__videoPlaybackEvents = (counter.__videoPlaybackEvents ?? 0) + 100; });
      });
      await page.getByTestId('video-play').click();
      await expect(page.getByRole('button', { name: 'Pause video' })).toBeVisible();

      await toggle.click();
      const sheet = page.getByTestId('video-grade-sheet');
      await expect(sheet).toBeVisible();
      const sheetBox = (await sheet.boundingBox())!;
      expect(sheetBox.y).toBeGreaterThanOrEqual(player.y + player.height / 2);
      await sheet.getByTestId('video-slider-exposure').fill('0.8');
      await expect.poll(async () => (await gradeState(page)).exposure).toBeCloseTo(0.8, 5);
      // The playhead actually advanced under the grade.
      await expect.poll(() => page.getByTestId('video-player').evaluate(() => (window as unknown as { __videoPlaybackEvents?: number }).__videoPlaybackEvents ?? 0)).toBeGreaterThan(0);

      // The merged live grade keeps the graded canvas visible during playback.
      await expect.poll(() => page.getByTestId('video-graded-preview').isVisible()).toBe(true);
      await sheet.evaluate((element) => { element.scrollTop = 0; });
      await shot(page, `${vp.name}-video-grade`, browserName);

      // Paused still path re-renders the graded frame at the playhead.
      await sheet.getByRole('button', { name: 'Close grade panel' }).click();
      const playButton = page.getByTestId('video-play');
      if ((await playButton.getAttribute('aria-label')) === 'Pause video') await playButton.click();
      await expect.poll(() => page.getByTestId('video-graded-preview').getAttribute('data-state')).toBe('rendered');
      await expect(page.getByTestId('video-graded-preview')).toBeVisible();

      // Reset restores the Light & Color defaults only.
      await toggle.click();
      await sheet.getByTestId('video-grade-reset').click();
      await expect.poll(async () => (await gradeState(page)).exposure).toBe(0);
      await sheet.getByRole('button', { name: 'Close grade panel' }).click();
      await expect(sheet).toHaveCount(0);
    });

    test(`${vp.name} — a video-only folder opens the video workspace automatically`, async ({ page }, info) => {
      test.skip(clipMissing, `video fixture missing at ${CLIP}`);
      test.setTimeout(90000);
      await page.setViewportSize({ width: vp.width, height: vp.height });
      const dir = path.resolve(`.private/hotfix-02/ws/${info.project.name}-${vp.name}`);
      await mkdir(dir, { recursive: true });
      await copyFile(CLIP, path.join(dir, 'solo.mp4'));

      await openEditor(page);
      await page.getByTestId('mobile-tools-open').click();
      await page.getByTestId('mobile-open-workspace').click();
      const modal = page.getByRole('dialog', { name: 'Open photo or workspace' });
      await expect(modal).toBeVisible();
      await modal.getByTestId('workspace-folder-input').setInputFiles(dir);

      // No photo in the folder: the first video opens without another click.
      await expect(page.getByTestId('video-workspace')).toBeVisible({ timeout: 30000 });
      await expect(page.getByTestId('video-player')).toBeVisible();
      await expect(page.getByTestId('video-trim-summary')).toContainText('3.00s', { timeout: 20000 });

      // The video screen stacks above the mobile sheet, which may still be open.
      const layering = await page.evaluate(() => {
        const video = document.querySelector('[data-testid="video-workspace"]') as HTMLElement | null;
        const sheet = document.getElementById('mobile-adjustment-sheet');
        const z = (el: Element | null) => (el ? Number(getComputedStyle(el).zIndex) || 0 : 0);
        return { video: z(video), sheet: z(sheet) };
      });
      expect(layering.video).toBeGreaterThan(layering.sheet);

      const box = (await page.getByTestId('video-workspace').boundingBox())!;
      expect(box.width).toBeGreaterThanOrEqual(vp.width - 1);
      await shot(page, `${vp.name}-video-workspace`, info.project.name === 'mobile-chromium' ? 'chromium' : 'other');

      await page.getByRole('button', { name: 'Close video workspace' }).click();
      await expect(page.getByTestId('video-workspace')).toHaveCount(0);
      await expect(page.getByTestId('image-workspace')).toBeVisible();
    });
  }
});