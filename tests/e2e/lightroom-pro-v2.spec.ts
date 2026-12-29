import { test, expect } from '@playwright/test';
import { resolve } from 'node:path';

const SAMPLE_PORTRAIT = resolve(process.cwd(), 'public/samples/film_test_portrait.jpg');

test.describe('Film Studio v2.0 — Lightroom Pro, 1-Page Home & Film Studio MCP E2E', () => {
  test('1-page HomeScreen renders 9 film profiles, feature matrix, and opens photo cleanly', async ({ page }) => {
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(String(e)));

    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto('/');

    await expect(page.getByRole('heading', { name: 'Film Studio', exact: true })).toBeVisible();
    await expect(page.getByTestId('home-film-strip')).toBeVisible();
    await expect(page.getByTestId('home-feature-matrix')).toBeVisible();

    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    );
    expect(overflow).toBeLessThanOrEqual(0);

    await page.getByTestId('home-file-input').setInputFiles(SAMPLE_PORTRAIT);
    await expect(page.locator('[data-testid="image-workspace"] canvas').first()).toBeVisible({ timeout: 15000 });
    await expect(page.getByTestId('docked-histogram')).toBeVisible();
    await expect(page.getByTestId('history-snapshots-panel')).toBeVisible();
    await expect(page.getByTestId('crop-transform-panel')).toBeVisible();
    await expect(page.getByTestId('pro-develop-panel')).toBeVisible();
    expect(errors).toEqual([]);
  });

  test('Interactive 3x3 Crop Overlay (R), Spot Heal Overlay (Q), Shortcuts (?), and Header Grid switcher', async ({ page }) => {
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(String(e)));

    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto('/');
    await page.getByTestId('home-file-input').setInputFiles(SAMPLE_PORTRAIT);
    await expect(page.locator('[data-testid="image-workspace"] canvas').first()).toBeVisible({ timeout: 15000 });

    // Crop Overlay via R / toggle
    await page.getByTestId('crop-overlay-toggle').click();
    await expect(page.getByTestId('crop-overlay')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('crop-overlay')).toBeHidden();

    // Spot Heal Overlay via toggle
    await page.getByTestId('spot-heal-toggle').click();
    await expect(page.getByTestId('spot-heal-overlay')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('spot-heal-overlay')).toBeHidden();

    // Shortcuts modal via Header ? button
    await page.getByTestId('header-shortcuts-btn').click();
    await expect(page.getByTestId('shortcuts-modal')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('shortcuts-modal')).toBeHidden();

    // Header Grid / Develop switcher
    await page.getByTestId('header-mode-grid').click();
    await expect(page.getByTestId('library-grid-view')).toBeVisible();
    await page.getByTestId('header-mode-develop').click();
    await expect(page.getByTestId('library-grid-view')).toBeHidden();

    expect(errors).toEqual([]);
  });

  test('Film Studio MCP bridge (2025-11-25) drives live WebGL2 Pro Develop & spatial shader', async ({ page }) => {
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(String(e)));

    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto('/');
    await page.getByTestId('home-file-input').setInputFiles(SAMPLE_PORTRAIT);
    await expect(page.locator('[data-testid="image-workspace"] canvas').first()).toBeVisible({ timeout: 15000 });
    await page.waitForTimeout(500);

    const sampleMean = () =>
      page.evaluate(() => {
        const c = document.querySelector<HTMLCanvasElement>('[data-testid="image-workspace"] canvas');
        if (!c) return null;
        const tmp = document.createElement('canvas');
        tmp.width = 48;
        tmp.height = 48;
        const ctx = tmp.getContext('2d')!;
        ctx.drawImage(c, 0, 0, 48, 48);
        const d = ctx.getImageData(0, 0, 48, 48).data;
        let sum = 0;
        for (let i = 0; i < d.length; i += 4) sum += d[i] + d[i + 1] + d[i + 2];
        return sum / (d.length / 4 * 3);
      });

    const before = await sampleMean();
    expect(before).not.toBeNull();

    const mcp = await page.evaluate(async () => {
      const bridge = (window as unknown as { __FILM_STUDIO_MCP__?: {
        handleMessage: (req: unknown) => Promise<{ result?: Record<string, unknown> }>;
        callTool: (name: string, args?: Record<string, unknown>) => Promise<{ isError?: boolean; structuredContent?: unknown }>;
      } }).__FILM_STUDIO_MCP__;
      if (!bridge) return null;
      const init = await bridge.handleMessage({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-11-25' },
      });
      const list = await bridge.handleMessage({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
      const grade = await bridge.callTool('film_studio_set_pro_develop', {
        presence: { vibrance: 60, texture: 25, clarity: 30, dehaze: 20 },
        colorGrading: {
          shadows: { hue: 210, saturation: 40, luminance: -8 },
          highlights: { hue: 38, saturation: 35, luminance: 5 },
          blending: 55,
          balance: 0,
        },
        denoise: { luminance: 15, color: 20, defringe: 10 },
        postCropVignette: { amount: -45, midpoint: 50, roundness: 0, feather: 50 },
      });
      return {
        serverName: (init.result?.serverInfo as { name?: string } | undefined)?.name,
        protocolVersion: init.result?.protocolVersion,
        toolCount: (list.result?.tools as unknown[] | undefined)?.length,
        gradeError: grade?.isError ?? false,
      };
    });

    expect(mcp).toEqual({
      serverName: 'Film Studio MCP',
      protocolVersion: '2025-11-25',
      toolCount: 16,
      gradeError: false,
    });

    await page.waitForTimeout(500);
    const after = await sampleMean();
    expect(after).not.toBeNull();
    expect(Math.abs((after as number) - (before as number))).toBeGreaterThan(3);
    expect(errors).toEqual([]);
  });

  test('Mobile 390x844 1-page HomeScreen and Editor have zero horizontal overflow', async ({ page }) => {
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(String(e)));

    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto('/');
    await expect(page.getByRole('heading', { name: 'Film Studio', exact: true })).toBeVisible();
    const homeOverflow = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    );
    expect(homeOverflow).toBeLessThanOrEqual(0);

    await page.getByTestId('home-file-input').setInputFiles(SAMPLE_PORTRAIT);
    await expect(page.locator('[data-testid="image-workspace"] canvas').first()).toBeVisible({ timeout: 15000 });
    const editorOverflow = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    );
    expect(editorOverflow).toBeLessThanOrEqual(0);
    expect(errors).toEqual([]);
  });
});
