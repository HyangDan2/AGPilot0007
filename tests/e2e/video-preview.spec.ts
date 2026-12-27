import { test, expect } from '@playwright/test';
import { existsSync } from 'node:fs';
import path from 'node:path';

// Local-only fixture (never committed): ffmpeg testsrc clip.
const FIXTURE = path.resolve('poc/q03-imaging/testdata/video/h264_aac_720p_6s.mp4');

test.use({
  channel: 'chromium',
  launchOptions: { args: ['--use-angle=metal', '--enable-precise-memory-info', '--js-flags=--expose-gc', '--autoplay-policy=no-user-gesture-required'] },
});

test('live grading renders frames in motion, applies a grade change within ~2 frames, and releases on dispose', async ({ page }, info) => {
  test.skip(!existsSync(FIXTURE), `video fixture missing at ${FIXTURE}`);
  test.skip(info.project.name !== 'chromium', 'desktop chromium only');
  test.setTimeout(120000);
  const errors: string[] = [];
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(message.text());
  });
  page.on('pageerror', (error) => errors.push(error.message));

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/');
  await page.waitForTimeout(1200);

  await page.evaluate(async (fixtureUrl) => {
    const engineModule = '/src/components/video/q03Engine.ts';
    const storeModule = '/src/stores/editorStore.ts';
    const { startQ03LivePreview } = await import(engineModule);
    const { useEditorStore } = await import(storeModule);
    const bytes = new Uint8Array(await (await fetch(fixtureUrl)).arrayBuffer());
    const file = new File([bytes], 'preview.mp4', { type: 'video/mp4' });
    const video = document.createElement('video');
    video.muted = true;
    video.playsInline = true;
    video.src = URL.createObjectURL(file);
    document.body.appendChild(video);
    await new Promise<void>((resolve, reject) => {
      video.onloadeddata = () => resolve();
      video.onerror = () => reject(new Error('fixture failed to load'));
    });
    const canvas = document.createElement('canvas');
    canvas.id = 'preview-canvas';
    canvas.style.cssText = 'position:fixed;left:0;top:0;z-index:1';
    document.body.appendChild(canvas);

    const meanOf = () => {
      const context = canvas.getContext('2d')!;
      const data = context.getImageData(0, 0, canvas.width, canvas.height).data;
      let sum = 0;
      let sumSquares = 0;
      const pixels = data.length / 4;
      for (let index = 0; index < data.length; index += 4) {
        const value = (data[index] + data[index + 1] + data[index + 2]) / 3;
        sum += value;
        sumSquares += value * value;
      }
      const mean = sum / pixels;
      return { mean, stdDev: Math.sqrt(Math.max(0, sumSquares / pixels - mean * mean)) };
    };
    const frames: Window['__previewE2E']['frames'] = [];
    const statuses: string[] = [];
    useEditorStore.getState().setAdjustment('exposure', 0);
    const player = await startQ03LivePreview({
      file,
      video,
      canvas,
      profile: 'desktop',
      maxLongSide: 1280,
      onFrame: () => frames.push({ ...meanOf(), at: performance.now() }),
      onStatus: (status: { kind: string }) => statuses.push(status.kind),
    });
    const state: Window['__previewE2E'] = { player, video, canvas, frames, statuses };
    window.__previewE2E = state;
    video.currentTime = 0.2;
    await video.play();
    player.start();
    await new Promise<void>((resolve, reject) => {
      const started = performance.now();
      const poll = () => {
        if (frames.length >= 5) resolve();
        else if (performance.now() - started > 15000) reject(new Error(`only ${frames.length} preview frames rendered`));
        else setTimeout(poll, 50);
      };
      poll();
    });
    state.ready = true;
    state.firstShot = canvas.toDataURL();
  }, `/@fs${FIXTURE}`);

  await expect.poll(() => page.evaluate(() => window.__previewE2E?.ready ?? false), { timeout: 30000 }).toBe(true);

  const firstShot = await page.locator('#preview-canvas').screenshot();
  const motion = await page.evaluate(async () => {
    const state = window.__previewE2E;
    const target = state.frames.length + 8;
    await new Promise<void>((resolve, reject) => {
      const started = performance.now();
      const poll = () => {
        if (state.frames.length >= target) resolve();
        else if (performance.now() - started > 15000) reject(new Error('frames stalled'));
        else setTimeout(poll, 50);
      };
      poll();
    });
    return {
      secondShot: state.canvas.toDataURL(),
      frames: state.frames.length,
      dropped: state.player.stats().dropped,
      stepsDown: state.player.stats().stepsDown,
      resolution: { width: state.canvas.width, height: state.canvas.height },
      first: state.frames[0],
      latest: state.frames[state.frames.length - 1],
      statuses: [...new Set(state.statuses)],
    };
  });
  const secondShot = await page.locator('#preview-canvas').screenshot();
  expect(Buffer.compare(firstShot, secondShot)).not.toBe(0);
  expect(motion.secondShot).not.toBe(await page.evaluate(() => window.__previewE2E.firstShot));
  expect(motion.resolution).toEqual({ width: 1280, height: 720 });
  expect(motion.first.stdDev).toBeGreaterThan(5);
  // The first rendered frame pays LUT/shader compile, so one presented frame
  // may be dropped there by design; sustained dropping is the failure.
  expect(motion.dropped).toBeLessThanOrEqual(Math.ceil(motion.frames * 0.25));
  expect(motion.statuses).not.toContain('decode-error');
  expect(motion.statuses).not.toContain('renderer-error');

  const grade = await page.evaluate(async () => {
    const state = window.__previewE2E;
    const storeModule = '/src/stores/editorStore.ts';
    const { useEditorStore } = await import(storeModule);
    const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 34));
    const beforeIndex = state.frames.length;
    const baseline = state.frames[state.frames.length - 1].mean;
    useEditorStore.getState().setAdjustment('exposure', 1.5);
    const started = performance.now();
    while (performance.now() - started < 15000) {
      await settle();
      if (state.frames.length - beforeIndex >= 1) {
        const latest = state.frames[state.frames.length - 1];
        if (Math.abs(latest.mean - baseline) > 8) break;
      }
    }
    const afterIndex = state.frames.length;
    const changed = state.frames[state.frames.length - 1];
    useEditorStore.getState().setAdjustment('exposure', 0);
    return {
      framesToChange: afterIndex - beforeIndex,
      baselineMean: baseline,
      changedMean: changed.mean,
      delta: changed.mean - baseline,
    };
  });
  expect(Math.abs(grade.delta)).toBeGreaterThan(8);
  expect(grade.framesToChange).toBeLessThanOrEqual(3);

  const disposed = await page.evaluate(async () => {
    const state = window.__previewE2E;
    const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
    const memory = (performance as Performance & { memory?: { usedJSHeapSize: number } }).memory;
    state.player.stop();
    state.video.pause();
    window.gc?.();
    await sleep(150);
    const before = memory?.usedJSHeapSize ?? null;
    state.player.dispose();
    window.gc?.();
    await sleep(300);
    window.gc?.();
    await sleep(100);
    const after = memory?.usedJSHeapSize ?? null;
    return { before, after, canvasWidth: state.canvas.width, canvasHeight: state.canvas.height, active: state.player.active };
  });
  expect(disposed.canvasWidth).toBe(0);
  expect(disposed.canvasHeight).toBe(0);
  expect(disposed.active).toBe(false);
  if (disposed.before !== null && disposed.after !== null) {
    expect(disposed.after - disposed.before).toBeLessThan(12 * 1024 * 1024);
  }

  info.annotations.push({
    type: 'live-preview',
    description: [
      `resolution ${motion.resolution.width}x${motion.resolution.height}`,
      `frames ${motion.frames}`,
      `drops ${motion.dropped} / steps ${motion.stepsDown}`,
      `stdDev ${motion.latest.stdDev.toFixed(1)}`,
      `exposure +1.5 delta ${grade.delta.toFixed(1)} in ${grade.framesToChange} frames`,
      `heap ${disposed.before ?? 'n/a'} -> ${disposed.after ?? 'n/a'}`,
    ].join(' · '),
  });
  expect(errors.filter((text) => !/WebKitBlobResource|Failed to load resource/.test(text))).toEqual([]);
});

declare global {
  interface Window {
    __previewE2E: {
      player: {
        stop(): void;
        dispose(): void;
        readonly active: boolean;
        stats(): { frames: number; dropped: number; stepsDown: number; resolution: { width: number; height: number } };
      };
      video: HTMLVideoElement;
      canvas: HTMLCanvasElement;
      frames: Array<{ mean: number; stdDev: number; at: number }>;
      statuses: string[];
      ready?: boolean;
      firstShot?: string;
    };
    gc?: () => void;
  }
}