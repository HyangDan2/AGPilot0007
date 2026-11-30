import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { DecodedImage } from '../src/engine/image/decoder';

/**
 * P0 iOS crash hotfix — integration check of items 1 and 2 on the real panel:
 * with a phone user agent the panel may probe WebGPU but must never prewarm the
 * matte model while the sheet opens, and the Auto subject click is what starts
 * the download (using the 1024 px preview, not the full-resolution decode).
 */

const runner = {
  prewarmCalls: 0,
  segments: [] as { source: unknown; guide: unknown }[],
  prewarm: vi.fn(async () => {
    runner.prewarmCalls += 1;
    return { createMs: 1, warmupMs: 1 };
  }),
  segment: vi.fn(async (source: unknown, _progress: unknown, guide: unknown) => {
    runner.segments.push({ source, guide });
    return {
      alpha: new Uint8Array(4),
      width: 2,
      height: 2,
      lowAlpha: new Uint8Array(4),
      lowSize: 2,
      retryCrops: 0,
      inferMs: 1,
      refineMs: 1,
      createMs: 1,
      warmupMs: 1,
    };
  }),
  refine: vi.fn(),
  cancel: vi.fn(),
  releaseIdle: vi.fn(),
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

function charDevice(ua: string, touchPoints = 5) {
  Object.defineProperty(navigator, 'userAgent', { configurable: true, value: ua });
  Object.defineProperty(navigator, 'maxTouchPoints', { configurable: true, value: touchPoints });
  // A WebGPU adapter is present, so a prewarm *would* run if the policy allowed it.
  Object.defineProperty(navigator, 'gpu', {
    configurable: true,
    value: { requestAdapter: async () => ({ features: { has: () => true } }) },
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
  useMaskUiStore.setState({ matteAlpha: null, matteStatus: 'idle', mattePhotoKey: null, matteByPhoto: {}, mattePhotoOrder: [] });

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
  // The panel treats a missing IntersectionObserver as "visible now", which is
  // exactly the state an already-open adjustments sheet is in.
  try {
    delete (globalThis as any).IntersectionObserver;
    delete (window as any).IntersectionObserver;
    // No idle scheduler in the test environment: the panel then falls back to
    // its 200 ms timer, which is the behaviour we want to observe.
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
});

describe('LensBlurPanel matte loading policy', () => {
  it('never prewarms the model on a phone-class device', async () => {
    charDevice(IPHONE_UA);
    const { resetDeviceProfileCache } = await import('../src/engine/platform/deviceProfile');
    resetDeviceProfileCache();

    await mountPanel();

    expect(runner.prewarmCalls).toBe(0);
    expect(runner.prewarm).not.toHaveBeenCalled();
    // The panel is honest about it instead of claiming a model is ready.
    expect(container.textContent).toContain('Loads on Auto subject');
  });

  it('warms the model on desktop, where the idle prewarm is allowed', async () => {
    // A desktop browser: no touch-first pointer, so the coarse-pointer hint of
    // the test DOM must not be what decides the profile.
    charDevice(DESKTOP_UA, 0);
    const { resetDeviceProfileCache } = await import('../src/engine/platform/deviceProfile');
    resetDeviceProfileCache();

    await mountPanel();

    expect(runner.prewarmCalls).toBe(1);
    // Desktop keeps the shipped idle warm-up label.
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
    expect(auto!.disabled).toBe(false);
    await act(async () => {
      auto!.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(runner.segment).toHaveBeenCalledTimes(1);
    // Source and guide are the 1024 px preview: no full-resolution bitmap is
    // created for the model on mobile.
    expect(runner.segments[0].source).toBe(preview);
    expect(runner.segments[0].guide).toBe(preview);
  });
});
