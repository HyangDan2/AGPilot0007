import { test, expect, type Page } from '@playwright/test';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';

// Q00 product acceptance for WO-P1-CORRECTIVE at the final tip. Untracked, removed after the run.
const CLIP = path.resolve('.private/video-fixtures/clip.mp4');
const RAW = path.resolve('.private/raw-fixtures/R0000357.DNG');
const SHOTS = path.resolve('.private/acceptance-cp5f');

const openEditor = async (page: Page) => {
  await page.goto('/');
  await page.getByRole('button', { name: /Portrait/ }).filter({ visible: true }).first().click();
  await expect(page.getByTestId('image-workspace')).toBeVisible({ timeout: 30000 });
};

const canvasHash = (page: Page) =>
  page.getByTestId('video-graded-preview').evaluate((element) => {
    const canvas = element as HTMLCanvasElement;
    const data = canvas.toDataURL('image/png');
    let hash = 0;
    for (let index = 0; index < data.length; index += 7) hash = (hash * 31 + data.charCodeAt(index)) | 0;
    return `${canvas.width}x${canvas.height}:${hash}`;
  });

const viewportShotHash = async (page: Page) => {
  const box = (await page.getByTestId('image-workspace').boundingBox())!;
  const buffer = await page.screenshot({ clip: box });
  return createHash('sha1').update(buffer).digest('hex');
};

const shot = async (page: Page, name: string) => {
  await mkdir(SHOTS, { recursive: true });
  await page.screenshot({ path: path.join(SHOTS, `${name}.png`) });
};

const setRange = async (page: Page, testId: string, value: number) => {
  await page.getByTestId(testId).evaluate((element, next) => {
    const input = element as HTMLInputElement;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    setter.call(input, String(next));
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
  }, value);
};

test.describe('S1 video — desktop product acceptance', () => {
  test.skip(({ isMobile }) => isMobile, 'desktop scenarios');

  test('Open menu path, graded frame on open, film switch, live grade during playback, compare, trim, export', async ({ page }) => {
    test.skip(!existsSync(CLIP), 'clip fixture missing');
    test.setTimeout(180000);
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    page.on('console', (message) => { if (message.type() === 'error') errors.push(message.text()); });

    await openEditor(page);

    // PO path 1: Header "Open" → dialog → Photo → file chooser → video file.
    await page.getByRole('button', { name: 'Open photo', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: 'Open photo or workspace' });
    await expect(dialog).toBeVisible();
    const chooser = page.waitForEvent('filechooser');
    await dialog.getByRole('button', { name: 'Photo', exact: true }).click();
    (await chooser).setFiles(CLIP);
    await expect(page.getByTestId('video-workspace')).toBeVisible({ timeout: 30000 });
    await expect(page.getByTestId('video-player')).toBeVisible({ timeout: 30000 });

    // Fix proof: a freshly opened clip is graded without any interaction.
    await expect.poll(() => page.getByTestId('video-graded-preview').getAttribute('data-state'), { timeout: 30000 }).toBe('rendered');
    await expect(page.getByTestId('video-graded-preview')).toBeVisible();
    const openedHash = await canvasHash(page);
    await shot(page, 's1-desktop-open-graded');

    // Film profile switch re-grades the paused frame.
    await page.getByTestId('video-film-FS-002').click();
    await expect(page.getByTestId('video-film-FS-002')).toHaveAttribute('aria-pressed', 'true');
    await expect.poll(async () => page.evaluate(async () => (await import('/src/stores/editorStore' + '.ts')).useEditorStore.getState().activeFilmId)).toBe('FS-002');
    await expect.poll(() => canvasHash(page), { timeout: 15000 }).not.toBe(openedHash);

    // Playback: graded canvas stays visible while the clip is in motion.
    // Slow the 3 s fixture so the playing window survives evaluate latency (test-only).
    await page.getByTestId('video-play').click();
    await expect(page.getByRole('button', { name: 'Pause video' })).toBeVisible();
    await page.getByTestId('video-player').evaluate((element) => { (element as HTMLVideoElement).playbackRate = 0.25; });
    await expect.poll(() => page.getByTestId('video-graded-preview').isVisible(), { timeout: 15000 }).toBe(true);

    // PO requirement: slider changes apply immediately during playback.
    await expect(page.getByTestId('video-grade-section')).toBeVisible();
    const playingHash = await canvasHash(page);
    await setRange(page, 'video-slider-exposure', 0.8);
    await expect.poll(async () => page.evaluate(async () => (await import('/src/stores/editorStore' + '.ts')).useEditorStore.getState().adjustments.exposure), { timeout: 10000 }).toBeCloseTo(0.8, 5);
    await expect.poll(() => canvasHash(page), { timeout: 15000 }).not.toBe(playingHash);
    await expect(page.getByRole('button', { name: 'Pause video' })).toBeVisible();
    await shot(page, 's1-desktop-grade-playing');

    await page.getByTestId('video-grade-reset').click();
    await expect.poll(async () => page.evaluate(async () => (await import('/src/stores/editorStore' + '.ts')).useEditorStore.getState().adjustments.exposure)).toBe(0);

    // Original stops the live grade while playing; Graded restores it.
    await page.getByTestId('video-compare-original').click();
    await expect(page.getByTestId('video-graded-preview')).toBeHidden();
    await expect(page.getByTestId('video-player')).toBeVisible();
    await page.getByTestId('video-compare-graded').click();
    await expect.poll(() => page.getByTestId('video-graded-preview').isVisible(), { timeout: 15000 }).toBe(true);

    // Pause: the still re-renders graded.
    await page.getByRole('button', { name: 'Pause video' }).click();
    await expect.poll(() => page.getByTestId('video-graded-preview').getAttribute('data-state'), { timeout: 15000 }).toBe('rendered');
    await expect(page.getByTestId('video-graded-preview')).toBeVisible();

    // Trim: in/out drive the summary.
    await setRange(page, 'video-trim-in', 0.5);
    await setRange(page, 'video-trim-out', 2.5);
    await expect(page.getByTestId('video-trim-summary')).toContainText('0.50s');
    await expect(page.getByTestId('video-trim-summary')).toContainText('2.50s');

    // Export the trimmed clip.
    const download = page.waitForEvent('download', { timeout: 120000 });
    await page.getByTestId('video-export').click();
    await expect(page.getByTestId('video-done')).toBeVisible({ timeout: 120000 });
    const saved = await download;
    expect(saved.suggestedFilename()).toMatch(/\.(mp4|webm)$/);
    expect((await saved.path()) !== null).toBe(true);

    expect(errors).toEqual([]);
  });

  test('dragging a video onto the viewport opens the video workspace', async ({ page }) => {
    test.skip(!existsSync(CLIP), 'clip fixture missing');
    test.setTimeout(90000);
    await openEditor(page);
    const base64 = readFileSync(CLIP).toString('base64');
    await page.evaluate((data) => {
      const bytes = Uint8Array.from(atob(data), (char) => char.charCodeAt(0));
      const file = new File([bytes], 'clip.mp4', { type: 'video/mp4' });
      const transfer = new DataTransfer();
      transfer.items.add(file);
      const target = document.querySelector('[data-testid="image-workspace"]')!;
      target.dispatchEvent(new DragEvent('dragover', { dataTransfer: transfer, bubbles: true, cancelable: true }));
      target.dispatchEvent(new DragEvent('drop', { dataTransfer: transfer, bubbles: true, cancelable: true }));
    }, base64);
    await expect(page.getByTestId('video-workspace')).toBeVisible({ timeout: 30000 });
    await expect(page.getByTestId('video-graded-preview')).toHaveAttribute('data-state', 'rendered', { timeout: 30000 });
  });
});

test.describe('S2 lens — desktop product acceptance', () => {
  test.skip(({ isMobile }) => isMobile, 'desktop scenarios');

  test('paint the subject, defocus and erase brushes, controls, preview change, export', async ({ page }) => {
    test.skip(!existsSync(RAW), 'RAW fixture missing');
    test.setTimeout(180000);
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));

    await openEditor(page);
    await page.getByTestId('header-file-input').setInputFiles(RAW);
    await expect(page.getByTestId('develop-section')).toBeVisible({ timeout: 90000 });

    const lens = page.getByTestId('lens-blur-section');
    await lens.scrollIntoViewIfNeeded();
    await page.getByTestId('lens-blur-enabled').check();

    // No subject painted yet: the radial/legacy depth model must not be the default subject source.
    await expect(page.getByTestId('lens-depth-status')).toContainText('Not painted');

    const beforePaint = await viewportShotHash(page);

    // Paint the subject on the image.
    await page.getByTestId('lens-subject-paint').click();
    await expect(page.getByTestId('lens-subject-paint')).toHaveAttribute('aria-pressed', 'true');
    await expect(page.getByTestId('lens-blur-overlay')).toBeVisible();
    const box = (await page.getByTestId('lens-blur-overlay').boundingBox())!;
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    for (let step = 1; step <= 6; step += 1) {
      await page.mouse.move(box.x + box.width / 2 + step * 8, box.y + box.height / 2 + step * 4);
    }
    await page.mouse.up();
    await expect(page.getByTestId('lens-depth-status')).toContainText('Subject');
    await expect.poll(async () => page.evaluate(async () => (await import('/src/stores/editorStore' + '.ts')).useEditorStore.getState().lensBlur.subjectMask !== null)).toBe(true);

    // Defocus and eraser brushes are reachable while the session is active.
    await page.getByTestId('lens-paint-mode-defocus').click();
    await page.getByTestId('lens-paint-mode-erase').click();
    await page.getByTestId('lens-paint-mode-subject').click();
    await page.getByTestId('lens-subject-paint').click();
    await expect(page.getByTestId('lens-subject-paint')).toHaveAttribute('aria-pressed', 'false');

    // Blur strength, bokeh shape, feather and halo change the preview.
    await setRange(page, 'lens-blur-amount', 1.5);
    await setRange(page, 'lens-edge-feather', 0.8);
    await setRange(page, 'lens-halo-suppression', 1);
    await setRange(page, 'lens-aperture', 2.8);
    await page.getByTestId('lens-bokeh-shape').selectOption({ index: 1 });
    await expect(page.getByTestId('lens-depth-status')).toContainText('Subject');
    await expect.poll(() => viewportShotHash(page), { timeout: 15000 }).not.toBe(beforePaint);
    await shot(page, 's2-desktop-lens-subject');

    // Engine internals stay under Advanced (collapsed by default).
    await expect(page.getByTestId('lens-advanced')).not.toHaveAttribute('open', /.*/);

    // Export with the lens on succeeds end to end (Stage A: Prepare Photo → Stage B: Download).
    await page.getByRole('button', { name: 'Export photo' }).click();
    await page.getByRole('button', { name: 'Prepare Photo' }).click();
    await expect(page.getByRole('button', { name: 'Download File' })).toBeVisible({ timeout: 120000 });
    const download = page.waitForEvent('download', { timeout: 60000 });
    await page.getByRole('button', { name: 'Download File' }).click();
    const saved = await download;
    expect(saved.suggestedFilename()).toMatch(/\.(png|jpe?g)$/);
    expect(errors).toEqual([]);
  });
});

test.describe('S3 mobile — product acceptance at 390/430', () => {
  test.skip(({ isMobile }) => !isMobile, 'mobile profiles only');

  for (const viewport of [{ width: 390, height: 844 }, { width: 430, height: 932 }]) {
    test(`${viewport.width} — Film tab sliders, tool tabs, video grade sheet without overlap`, async ({ page, browserName }) => {
      test.skip(!existsSync(CLIP), 'clip fixture missing');
      test.setTimeout(180000);
      await page.setViewportSize(viewport);
      await openEditor(page);

      // Film tab carries the film-strength slider again (Phase B regression fix).
      await page.getByTestId('mobile-tools-open').click();
      for (const tab of ['film', 'light', 'color', 'texture', 'tools']) {
        await expect(page.getByTestId(`mobile-tab-${tab}`)).toBeVisible();
      }
      await page.getByTestId('mobile-tab-film').click();
      const sheet = page.getByTestId('adjustment-sheet');
      await expect(sheet.getByTestId('slider-filmStrength')).toBeVisible();
      await sheet.getByTestId('slider-filmStrength').evaluate((element) => {
        const input = element as HTMLInputElement;
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
        setter.call(input, '60');
        input.dispatchEvent(new Event('input', { bubbles: true }));
        input.dispatchEvent(new Event('change', { bubbles: true }));
      });
      await expect.poll(async () => page.evaluate(async () => (await import('/src/stores/editorStore' + '.ts')).useEditorStore.getState().adjustments.filmStrength)).toBe(60);

      // Tools tab surfaces the phase-1 blocks (lens reachable on mobile).
      await page.getByTestId('mobile-tab-tools').click();
      const toolsPanel = page.getByTestId('mobile-tools-panel');
      await expect(toolsPanel.getByTestId('phase-tools')).toBeVisible();
      await expect(toolsPanel.getByTestId('lens-blur-section')).toBeVisible();

      // Video: play, open the in-overlay grade sheet, change exposure mid-playback.
      await page.getByTestId('header-file-input').setInputFiles(CLIP);
      await expect(page.getByTestId('video-workspace')).toBeVisible({ timeout: 30000 });
      await expect(page.getByTestId('video-graded-preview')).toHaveAttribute('data-state', 'rendered', { timeout: 30000 });
      await page.getByTestId('video-play').click();
      await expect(page.getByRole('button', { name: 'Pause video' })).toBeVisible();
      // Slow the 3 s fixture so grading interactions fit inside the playing window (test-only).
      await page.getByTestId('video-player').evaluate((element) => { (element as HTMLVideoElement).playbackRate = 0.25; });

      const playerBox = (await page.getByTestId('video-player').boundingBox())!;
      const toggle = page.getByTestId('video-grade-toggle');
      await expect(toggle).toBeVisible();
      const toggleBox = (await toggle.boundingBox())!;
      expect(toggleBox.y < playerBox.y + playerBox.height && toggleBox.y + toggleBox.height > playerBox.y).toBe(false);
      await toggle.click();
      const gradeSheet = page.getByTestId('video-grade-sheet');
      await expect(gradeSheet).toBeVisible();
      const sheetBox = (await gradeSheet.boundingBox())!;
      expect(sheetBox.y).toBeGreaterThanOrEqual(playerBox.y + playerBox.height / 2);
      await gradeSheet.getByTestId('video-slider-exposure').evaluate((element) => {
        const input = element as HTMLInputElement;
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
        setter.call(input, '0.8');
        input.dispatchEvent(new Event('input', { bubbles: true }));
        input.dispatchEvent(new Event('change', { bubbles: true }));
      });
      await expect.poll(async () => page.evaluate(async () => (await import('/src/stores/editorStore' + '.ts')).useEditorStore.getState().adjustments.exposure), { timeout: 10000 }).toBeCloseTo(0.8, 5);
      await expect(page.getByTestId('video-graded-preview')).toBeVisible();
      await shot(page, `s3-${viewport.width}-video-grade`);

      // Paused still renders graded at the playhead.
      await page.getByRole('button', { name: 'Close grade panel' }).click();
      await page.getByRole('button', { name: 'Pause video' }).click();
      await expect.poll(() => page.getByTestId('video-graded-preview').getAttribute('data-state'), { timeout: 15000 }).toBe('rendered');
      await expect(page.getByTestId('video-graded-preview')).toBeVisible();
      await shot(page, `s3-${viewport.width}-video-paused`);
    });
  }
});