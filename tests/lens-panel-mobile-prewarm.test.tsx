import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { DecodedImage } from '../src/engine/image/decoder';

/**
 * P0.1 — integration check of the panel policy on a phone-class device:
 *
 *  - the model is never prewarmed while the sheet opens (P0 hotfix, kept),
 *  - `Auto subject` works without a WebGPU adapter (mobile runs U2-Netp/WASM),
 *  - a run in flight disables the button,
 *  - a photo with a cached result is applied without a second inference,
 *  - `Regenerate` is the only path that runs the model again.
 */

const TIMINGS = {
  cacheMs: 2,
  downloadMs: 0,
  verifyMs: 3,
  moduleMs: 0,
  sessionMs: 0,
  warmupMs: 0,
  inferMs: 900,
  cleanMs: 4,
  refineMs: 6,
  releaseMs: 0,
  totalMs: 915,
};

const runner = {
  prewarmCalls: 0,
  releaseCalls: [] as string[],
  expectedModelId: 'u2netp-320-fp32-compat',
  prewarm: vi.fn(async () => {
    runner.prewarmCalls += 1;
    return { createMs: 1, warmupMs: 1 };
  }),
  segments: [] as { source: unknown; guide: unknown }[],
  segment: vi.fn(async (source: unknown, _progress: unknown, guide: unknown) => {
    runner.segments.push({ source, guide });
    return {
      alpha: new Uint8Array(4),
      width: 2,
      height: 2,
      lowAlpha: new Uint8Array(4),
      lowSize: 2,
      retryCrops: 0,
      inferMs: 900,
      refineMs: 6,
      createMs: 0,
      warmupMs: 0,
      modelId: 'u2netp-320-fp32-compat',
      provider: 'wasm' as const,
      sessionReused: true,
      timings: TIMINGS,
    };
  }),
  refine: vi.fn(),
  cancel: vi.fn(),
  releaseIdle: vi.fn(),
  releaseSession: vi.fn(async (reason: string) => {
    runner.releaseCalls.push(reason);
  }),
};

vi.mock('../src/engine/optical/matteClient', () => ({
  MatteRunError: class MatteRunError extends Error {
    readonly code: string;
    constructor(code: string, message: string) {
      super(message);
      this.code = code;
    }
  },
  getSubjectMatteRunner: () => runner,
}));

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const IPHONE_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/131.0.6778.73 Mobile/15E148 Safari/604.1';
const DESKTOP_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

let root: Root | null = null;
let container: HTMLDivElement;

function charDevice(ua: string, touchPoints = 5, webgpu = true) {
  Object.defineProperty(navigator, 'userAgent', { configurable: true, value: ua });
  Object.defineProperty(navigator, 'maxTouchPoints', { configurable: true, value: touchPoints });
  Object.defineProperty(navigator, 'gpu', {
    configurable: true,
    value: webgpu ? { requestAdapter: async () => ({ features: { has: () => true } }) } : undefined,
  });
}

function fakePreview(width: number, height: number) {
  const canvas = { width, height };
  return canvas as unknown as HTMLCanvasElement;
}

async function mountPanel() {
  const { LensBlurPanel } = await import('../src/components/optical/LensBlurPanel');
  const { useMaskUiStore } = await import('../src/stores/maskUiStore');
  const { useEditorStore } = await import('../src/stores/editorStore');
  const { normalizeLensBlur } = await import('../src/engine/contracts/lensBlur');

  const preview = fakePreview(1024, 768);
  const image = {
    workspaceKey: 'photo-1',
    sourceUrl: 'blob:photo-1',
    name: 'photo.jpg',
    originalWidth: 1200,
    originalHeight: 900,
    previewCanvas: preview,
    previewWidth: 1024,
    previewHeight: 768,
    // Mobile keeps a canvas stand-in here after the P0 fix.
    originalElement: preview as unknown as HTMLImageElement,
  } as DecodedImage;
  useEditorStore.setState({ image });
  useMaskUiStore.setState({
    matteAlpha: null,
    matteStatus: 'idle',
    mattePhotoKey: null,
    matteByPhoto: {},
    mattePhotoOrder: [],
    matteTimings: null,
    matteModel: null,
  });

  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(
      <LensBlurPanel state={normalizeLensBlur({ enabled: true })} onChange={() => undefined} />,
    );
  });
  // Let the visibility effect, the adapter probe and any idle warm-up run.
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 400));
  });
  return { preview, image };
}

beforeEach(() => {
  runner.prewarmCalls = 0;
  runner.prewarm.mockClear();
  runner.segments = [];
  runner.segment.mockClear();
  runner.cancel.mockClear();
  runner.releaseSession.mockClear();
  runner.releaseCalls = [];
  try {
    delete (globalThis as any).IntersectionObserver;
    delete (window as any).IntersectionObserver;
    delete (globalThis as any).requestIdleCallback;
    delete (window as any).requestIdleCallback;
  } catch {
    // ignore
  }
});

afterEach(async () => {
  if (root) {
    const current = root;
    root = null;
    await act(async () => current.unmount());
  }
  container?.remove();
  document.body.innerHTML = '';
  const { clearMatteResults } = await import('../src/engine/optical/matteResultCache');
  clearMatteResults();
});

describe('LensBlurPanel mobile matte policy (P0.1)', () => {
  it('never prewarms the model on a phone-class device', async () => {
    charDevice(IPHONE_UA);
    const { resetDeviceProfileCache } = await import('../src/engine/platform/deviceProfile');
    resetDeviceProfileCache();

    await mountPanel();

    expect(runner.prewarmCalls).toBe(0);
    expect(runner.prewarm).not.toHaveBeenCalled();
    expect(container.textContent).toContain('Loads on Auto subject');
  });

  it('runs Auto subject on a phone without any WebGPU adapter', async () => {
    charDevice(IPHONE_UA, 5, false);
    const { resetDeviceProfileCache } = await import('../src/engine/platform/deviceProfile');
    resetDeviceProfileCache();

    await mountPanel();
    const auto = container.querySelector<HTMLButtonElement>('[data-testid="matte-auto"]');
    expect(auto).not.toBeNull();
    expect(auto!.disabled).toBe(false);
    await act(async () => {
      auto!.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(runner.segment).toHaveBeenCalledTimes(1);
    expect(container.textContent).not.toMatch(/WebGPU unavailable/);
  });

  it('warms the model on desktop, where the idle prewarm is allowed', async () => {
    charDevice(DESKTOP_UA, 0);
    const { resetDeviceProfileCache } = await import('../src/engine/platform/deviceProfile');
    resetDeviceProfileCache();

    await mountPanel();

    expect(runner.prewarmCalls).toBe(1);
    expect(container.textContent).toMatch(/Model ready|Preparing model/);
  });

  it('starts the download only when Auto subject is pressed, from the preview canvas', async () => {
    charDevice(IPHONE_UA);
    const { resetDeviceProfileCache } = await import('../src/engine/platform/deviceProfile');
    resetDeviceProfileCache();

    const { preview } = await mountPanel();
    expect(runner.prewarmCalls).toBe(0);

    const auto = container.querySelector<HTMLButtonElement>('[data-testid="matte-auto"]');
    expect(auto).not.toBeNull();
    await act(async () => {
      auto!.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(runner.segment).toHaveBeenCalledTimes(1);
    expect(runner.segments[0].source).toBe(preview);
    expect(runner.segments[0].guide).toBe(preview);
  });

  it('disables the run button while a run is in flight', async () => {
    charDevice(IPHONE_UA);
    const { resetDeviceProfileCache } = await import('../src/engine/platform/deviceProfile');
    resetDeviceProfileCache();

    let settle: (value: unknown) => void = () => undefined;
    runner.segment.mockImplementationOnce(
      (source: unknown, _progress: unknown, guide: unknown) =>
        new Promise((resolve) => {
          runner.segments.push({ source, guide });
          settle = resolve;
        }) as never,
    );

    await mountPanel();
    const auto = container.querySelector<HTMLButtonElement>('[data-testid="matte-auto"]')!;
    await act(async () => {
      auto.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    const busy = container.querySelector<HTMLButtonElement>('[data-testid="matte-auto"]');
    expect(busy?.disabled).toBe(true);

    await act(async () => {
      settle({
        alpha: new Uint8Array(4),
        width: 2,
        height: 2,
        lowAlpha: new Uint8Array(4),
        lowSize: 2,
        retryCrops: 0,
        inferMs: 1,
        refineMs: 1,
        createMs: 0,
        warmupMs: 0,
        modelId: 'u2netp-320-fp32-compat',
        provider: 'wasm',
        sessionReused: false,
        timings: TIMINGS,
      });
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  });

  it('reuses a cached result for the same photo and only Regenerate re-runs the model', async () => {
    charDevice(IPHONE_UA);
    const { resetDeviceProfileCache } = await import('../src/engine/platform/deviceProfile');
    const { writeMatteResult } = await import('../src/engine/optical/matteResultCache');
    resetDeviceProfileCache();

    writeMatteResult('photo-1', 'u2netp-320-fp32-compat', {
      alpha: Uint8Array.from([1, 2, 3, 4]),
      lowAlpha: Uint8Array.from([5, 6, 7, 8]),
      width: 2,
      height: 2,
      lowSize: 2,
    });

    await mountPanel();
    const auto = container.querySelector<HTMLButtonElement>('[data-testid="matte-auto"]')!;
    await act(async () => {
      auto.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    // Cached: no model run at all, and the panel says so.
    expect(runner.segment).not.toHaveBeenCalled();
    expect(container.querySelector('[data-testid="matte-cache-note"]')).not.toBeNull();

    const regenerate = container.querySelector<HTMLButtonElement>('[data-testid="matte-regenerate"]');
    expect(regenerate).not.toBeNull();
    await act(async () => {
      regenerate!.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(runner.segment).toHaveBeenCalledTimes(1);
  });
});
