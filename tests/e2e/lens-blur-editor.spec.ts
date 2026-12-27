import { test, expect } from '@playwright/test';

const MOUNT_HARNESS = async () => {
  const load = (id: string) => import(/* @vite-ignore */ id);
  const pick = (module: any) => module?.default ?? module;
  const React: any = pick(await load('/@id/react'));
  const reactDom: any = pick(await load('/@id/react-dom/client'));
  const { LensBlurPanel } = await load('/src/components/optical/LensBlurPanel.tsx');
  const { LensBlurOverlay } = await load('/src/components/optical/LensBlurOverlay.tsx');
  const { normalizeLensBlur } = await load('/src/engine/contracts/lensBlur.ts');

  let state = normalizeLensBlur({
    enabled: true,
    focusPlane: 0.5,
    focusRange: 0.2,
    aperture: 2.8,
    bladeCount: 6,
    rotationDeg: 0,
    quality: 'preview',
    highlightBoost: 0,
    depthMask: null,
  });

  const host = document.createElement('div');
  host.id = 'lens-harness';
  host.style.cssText =
    'position:fixed;left:0;top:0;z-index:99999;display:flex;gap:16px;background:#0b0d11;padding:16px';
  const frame = document.createElement('div');
  frame.id = 'lens-frame';
  frame.style.cssText =
    'position:relative;width:400px;height:300px;background:linear-gradient(135deg,#333,#777)';
  const panel = document.createElement('div');
  panel.style.cssText = 'width:360px;height:560px;overflow:auto;display:flex';
  host.appendChild(frame);
  host.appendChild(panel);
  document.body.appendChild(host);

  const frameRoot = reactDom.createRoot(frame);
  const panelRoot = reactDom.createRoot(panel);
  const render = () => {
    (window as any).__lensState = state;
    frameRoot.render(
      React.createElement(LensBlurOverlay, {
        depthMask: state.depthMask,
        onDepthMaskChange: (depthMask: any) => {
          state = { ...state, depthMask };
          render();
        },
      }),
    );
    panelRoot.render(
      React.createElement(LensBlurPanel, {
        state,
        onChange: (patch: any) => {
          state = { ...state, ...patch };
          render();
        },
      }),
    );
  };
  render();
  return true;
};

const MOUNT_SUBJECT_HARNESS = async () => {
  const load = (id: string) => import(/* @vite-ignore */ id);
  const pick = (module: any) => module?.default ?? module;
  const React: any = pick(await load('/@id/react'));
  const reactDom: any = pick(await load('/@id/react-dom/client'));
  const { LensBlurPanel } = await load('/src/components/optical/LensBlurPanel.tsx');
  const { LensBlurOverlay } = await load('/src/components/optical/LensBlurOverlay.tsx');
  const { normalizeLensBlur } = await load('/src/engine/contracts/lensBlur.ts');
  const { useMaskUiStore } = await load('/src/stores/maskUiStore.ts');

  useMaskUiStore.getState().setLensPaintMode('subject');
  useMaskUiStore.getState().setLensBrushRadius(0.12);

  let state = normalizeLensBlur({
    enabled: true,
    focusPlane: 0.5,
    focusRange: 0.2,
    aperture: 2,
    bladeCount: 6,
    rotationDeg: 0,
    quality: 'export',
    highlightBoost: 0,
    depthMask: null,
    subjectMask: null,
    edgeFeather: 0.3,
    haloSuppression: 1,
    blurAmount: 2,
  });

  const host = document.createElement('div');
  host.id = 'lens-subject-harness';
  host.style.cssText =
    'position:fixed;left:0;top:0;z-index:99999;display:flex;gap:16px;background:#0b0d11;padding:16px';
  const frame = document.createElement('div');
  frame.id = 'lens-subject-frame';
  frame.style.cssText =
    'position:relative;width:400px;height:300px;background:linear-gradient(135deg,#333,#777)';
  const panel = document.createElement('div');
  panel.style.cssText = 'width:360px;height:640px;overflow:auto;display:flex';
  host.appendChild(frame);
  host.appendChild(panel);
  document.body.appendChild(host);

  const frameRoot = reactDom.createRoot(frame);
  const panelRoot = reactDom.createRoot(panel);
  const render = () => {
    (window as any).__lensState = state;
    const { lensPaintMode, lensBrushRadius } = useMaskUiStore.getState();
    frameRoot.render(
      React.createElement(LensBlurOverlay, {
        subjectMask: state.subjectMask,
        onSubjectMaskChange: (subjectMask: any) => {
          state = { ...state, subjectMask };
          render();
        },
        mode: lensPaintMode,
        brushRadius: lensBrushRadius,
      }),
    );
    panelRoot.render(
      React.createElement(LensBlurPanel, {
        state,
        painting: true,
        onPaintingChange: () => undefined,
        onChange: (patch: any) => {
          state = { ...state, ...patch };
          render();
        },
      }),
    );
  };
  useMaskUiStore.subscribe(render);
  render();
  return true;
};

const lensState = (page: any) => page.evaluate(() => (window as any).__lensState);

test('lens blur panel edits focus, aperture and quality', async ({ page }) => {
  test.skip(test.info().project.name !== 'chromium', 'Desktop lens blur harness runs in Chromium');
  await page.goto('/');
  await page.evaluate(MOUNT_HARNESS);
  await expect(page.getByTestId('lens-blur-panel')).toBeVisible();
  await page.getByTestId('lens-advanced').locator('summary').click();

  await page.getByTestId('lens-focus-plane').fill('0.3');
  expect((await lensState(page)).focusPlane).toBeCloseTo(0.3, 6);

  await page.getByTestId('lens-focus-range').fill('0.45');
  expect((await lensState(page)).focusRange).toBeCloseTo(0.45, 6);

  await page.getByTestId('lens-aperture').fill('1.4');
  expect((await lensState(page)).aperture).toBeCloseTo(1.4, 6);

  await page.getByTestId('lens-blades').fill('9');
  expect((await lensState(page)).bladeCount).toBe(9);

  await page.getByTestId('lens-rotation').fill('-30');
  expect((await lensState(page)).rotationDeg).toBeCloseTo(-30, 6);

  await page.getByTestId('lens-highlight-boost').fill('1.2');
  expect((await lensState(page)).highlightBoost).toBeCloseTo(1.2, 6);

  await page.getByTestId('lens-quality').selectOption('export');
  expect((await lensState(page)).quality).toBe('export');

  await page.getByTestId('lens-blur-enabled').uncheck();
  expect((await lensState(page)).enabled).toBe(false);
});

test('painting creates a depth mask that plans a depth field', async ({ page, browserName }) => {
  test.skip(browserName !== 'chromium', 'Depth mask painting runs in Chromium');
  await page.goto('/');
  await page.evaluate(MOUNT_HARNESS);
  await expect(page.getByTestId('lens-blur-overlay')).toBeVisible();

  const frame = page.getByTestId('lens-blur-overlay');
  const box = (await frame.boundingBox())!;
  const startX = box.x + box.width * 0.3;
  const startY = box.y + box.height * 0.6;
  await page.mouse.move(startX, startY);
  await page.mouse.down();
  await page.mouse.move(startX + 90, startY - 40, { steps: 8 });
  await page.mouse.up();

  const state = await lensState(page);
  expect(state.depthMask).toHaveLength(1);
  expect(state.depthMask[0].kind).toBe('brush');
  const stroke = state.depthMask[0].strokes[0];
  expect(stroke.points.length).toBeGreaterThan(1);
  expect(stroke.points[0].x).toBeCloseTo(0.3, 1);
  expect(stroke.points[0].y).toBeCloseTo(0.6, 1);
  await expect(page.getByTestId('lens-blur-stroke')).toHaveCount(1);
  await expect(page.getByTestId('lens-depth-status')).toContainText('1 stroke');

  const plan = await page.evaluate(async () => {
    const { planLensBlur } = await import('../../src/engine/optical/lensBlur');
    const state = (window as any).__lensState;
    const planned = planLensBlur(state, { width: 96, height: 72 }, { maxTextureSize: 4096, maxTaps: 8 });
    return planned
      ? {
          hasDepth: planned.depth instanceof Float32Array,
          depthLength: planned.depth?.length ?? 0,
          size: planned.width * planned.height,
        }
      : null;
  });
  expect(plan).not.toBeNull();
  expect(plan!.hasDepth).toBe(true);
  expect(plan!.depthLength).toBe(plan!.size);

  await page.getByTestId('lens-depth-clear').click();
  expect((await lensState(page)).depthMask).toBeNull();
});

test('painting a subject blurs the background and the eraser restores it', async ({ page, browserName }) => {
  test.skip(browserName !== 'chromium', 'Subject painting runs in Chromium');
  await page.goto('/');
  await page.evaluate(MOUNT_SUBJECT_HARNESS);
  await expect(page.getByTestId('lens-blur-overlay')).toBeVisible();
  await expect(page.getByTestId('lens-paint-mode-subject')).toBeVisible();

  const frame = page.getByTestId('lens-blur-overlay');
  const box = (await frame.boundingBox())!;
  const paintAcross = async () => {
    const startX = box.x + box.width * 0.4;
    const startY = box.y + box.height * 0.5;
    await page.mouse.move(startX, startY);
    await page.mouse.down();
    await page.mouse.move(startX + 80, startY, { steps: 8 });
    await page.mouse.up();
  };

  const probe = () =>
    page.evaluate(async () => {
      const { planLensBlur, blurRgbaReference } = await import('../../src/engine/optical/lensBlur');
      const state = (window as any).__lensState;
      const plan = planLensBlur(state, { width: 96, height: 72 }, { maxTextureSize: 4096, maxTaps: 8 });
      if (!plan || !plan.depth) return null;
      const width = 96;
      const height = 72;
      const src = new Float32Array(width * height * 4);
      for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
          const index = (y * width + x) * 4;
          const value = (x + y) % 2 === 0 ? 1 : 0.2;
          src[index] = value;
          src[index + 1] = value;
          src[index + 2] = value;
          src[index + 3] = 1;
        }
      }
      const blurred = blurRgbaReference(src, width, height, plan);
      const at = (x: number, y: number) => ({
        depth: plan.depth![y * width + x],
        diff: Math.abs(blurred[(y * width + x) * 4] - src[(y * width + x) * 4]),
      });
      return { center: at(48, 36), corner: at(4, 4), hasDepth: true };
    });

  await paintAcross();
  let state = await lensState(page);
  expect(state.subjectMask).toHaveLength(1);
  expect(state.subjectMask[0].id).toBe('lens-subject-brush');
  expect(state.subjectMask[0].blend).toBe('add');
  expect(state.subjectMask[0].strokes[0].points.length).toBeGreaterThan(1);
  await expect(page.getByTestId('lens-depth-status')).toContainText('1 stroke');
  await expect(page.getByTestId('lens-blur-stroke')).toHaveCount(1);

  const painted = await probe();
  expect(painted).not.toBeNull();
  expect(painted!.center.depth).toBeLessThan(0.25);
  expect(painted!.center.diff).toBeLessThan(0.001);
  expect(painted!.corner.depth).toBeGreaterThan(0.9);
  expect(painted!.corner.diff).toBeGreaterThan(0.02);

  await page.getByTestId('lens-paint-mode-erase').click();
  await paintAcross();
  state = await lensState(page);
  expect(state.subjectMask).toHaveLength(2);
  expect(state.subjectMask[1].id).toBe('lens-cut-brush');
  expect(state.subjectMask[1].blend).toBe('subtract');
  await expect(page.getByTestId('lens-blur-stroke')).toHaveCount(2);

  const erased = await probe();
  expect(erased).not.toBeNull();
  expect(erased!.center.depth).toBeGreaterThan(0.8);
  expect(erased!.center.diff).toBeGreaterThan(0.02);

  await page.getByTestId('lens-paint-mode-defocus').click();
  expect(await page.evaluate(() => (window as any).__lensState !== undefined)).toBe(true);
  await expect(page.getByTestId('lens-paint-mode-defocus')).toHaveAttribute('aria-pressed', 'true');
});
