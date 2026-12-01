import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { DecodedImage } from '../src/engine/image/decoder';
import type { LensBlurState } from '../src/engine/contracts/lensBlur';

/**
 * WO-HF-02 · WO-05 — the lens blur panel in depth mode.
 *
 * Checks the product surface the work order names: the mode toggle keeps the
 * shipped lens panel intact, depth mode adds `Focus point` / `Focus range` and
 * an explicit analysis step, and leaving depth mode hands the depth session
 * back (WO-04).
 */

const TIMINGS = {
  cacheMs: 1,
  downloadMs: 0,
  verifyMs: 2,
  moduleMs: 10,
  sessionMs: 1200,
  warmupMs: 40,
  inferMs: 2100,
  normalizeMs: 8,
  releaseMs: 0,
  totalMs: 3361,
};

const depthRunner = {
  hasSession: false,
  gridSize: 392,
  run: vi.fn(async (_source: unknown, _options?: unknown) => ({
    field: { width: 4, height: 4, data: new Float32Array(16).fill(0.4) },
    modelId: 'depth-anything-v2-small-q4f16',
    inputSize: 392,
    provider: 'wasm' as const,
    inferMs: 2100,
    timings: TIMINGS,
    sessionReused: false,
  })),
  releaseSession: vi.fn(async (_reason?: string) => undefined),
};

vi.mock('../src/engine/optical/depthClient', () => ({
  DepthRunError: class DepthRunError extends Error {
    readonly code: string;
    constructor(code: string, message: string) {
      super(message);
      this.code = code;
    }
  },
  getDepthRunner: () => depthRunner,
}));

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const IPHONE_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/131.0.6778.73 Mobile/15E148 Safari/604.1';

let root: Root | null = null;
let container: HTMLDivElement;
const patches: Partial<LensBlurState>[] = [];

function charDevice() {
  Object.defineProperty(navigator, 'userAgent', { configurable: true, value: IPHONE_UA });
  Object.defineProperty(navigator, 'maxTouchPoints', { configurable: true, value: 5 });
  Object.defineProperty(navigator, 'gpu', { configurable: true, value: undefined });
}

async function mountPanel(extra: Partial<LensBlurState> = {}, options: { seedDepth?: boolean } = {}) {
  const { LensBlurPanel } = await import('../src/components/optical/LensBlurPanel');
  const { useMaskUiStore } = await import('../src/stores/maskUiStore');
  const { useEditorStore } = await import('../src/stores/editorStore');
  const { useDepthUiStore } = await import('../src/stores/depthUiStore');
  const { normalizeLensBlur } = await import('../src/engine/contracts/lensBlur');

  const preview = { width: 1024, height: 768 } as unknown as HTMLCanvasElement;
  const image = {
    workspaceKey: 'photo-depth-1',
    sourceUrl: 'blob:photo-depth-1',
    name: 'photo.jpg',
    originalWidth: 1200,
    originalHeight: 900,
    previewCanvas: preview,
    previewWidth: 1024,
    previewHeight: 768,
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
  useDepthUiStore.setState({
    status: 'idle',
    progress: null,
    phase: null,
    transfer: null,
    timings: null,
    model: null,
    error: null,
    failure: null,
    field: null,
    version: 0,
    photoKey: null,
    byPhoto: {},
    photoOrder: [],
    ...(options.seedDepth
      ? {
          field: { width: 4, height: 4, data: new Float32Array(16).fill(0.4) },
          photoKey: 'photo-depth-1',
          model: { id: 'depth-anything-v2-small-q4f16', grid: 392, inferMs: 2100 },
          status: 'ready' as const,
        }
      : {}),
  });

  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(
      <LensBlurPanel
        state={normalizeLensBlur({ enabled: true, ...extra })}
        onChange={(patch) => patches.push(patch)}
      />,
    );
  });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 50));
  });
}

beforeEach(() => {
  patches.length = 0;
  depthRunner.run.mockClear();
  depthRunner.releaseSession.mockClear();
  depthRunner.hasSession = false;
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
  const { clearDepthResults } = await import('../src/engine/optical/depthResultCache');
  clearDepthResults();
});

const button = (testId: string) => container.querySelector<HTMLButtonElement>(`[data-testid="${testId}"]`);

/** React tracks the input value, so a range change must go through the native setter. */
function setRangeValue(element: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
  setter?.call(element, value);
  element.dispatchEvent(new Event('input', { bubbles: true }));
}

describe('LensBlurPanel depth mode (WO-05)', () => {
  it('offers both blur modes and keeps the shipped controls', async () => {
    const { resetDeviceProfileCache } = await import('../src/engine/platform/deviceProfile');
    resetDeviceProfileCache();
    charDevice();
    await mountPanel();
    expect(button('lens-blur-mode-subject')?.getAttribute('aria-pressed')).toBe('true');
    expect(button('lens-blur-mode-depth')?.getAttribute('aria-pressed')).toBe('false');
    // Shipped controls stay in the panel.
    expect(container.querySelector('[data-testid="lens-blur-amount"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="lens-aperture"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="lens-bokeh-shape"]')).not.toBeNull();
    // No depth controls while subject mode is active.
    expect(container.querySelector('[data-testid="depth-section"]')).toBeNull();

    await act(async () => {
      button('lens-blur-mode-depth')!.click();
    });
    expect(patches).toContainEqual({ blurMode: 'depth' });
  });

  it('asks for an explicit depth analysis and then shows focus controls', async () => {
    const { resetDeviceProfileCache } = await import('../src/engine/platform/deviceProfile');
    resetDeviceProfileCache();
    charDevice();
    await mountPanel({ blurMode: 'depth' });

    const analyze = button('depth-analyze');
    expect(analyze).not.toBeNull();
    expect(container.querySelector('[data-testid="depth-hint"]')?.textContent).toContain('Depth Anything V2 Small');
    expect(container.querySelector('[data-testid="depth-focus"]')).toBeNull();

    await act(async () => {
      analyze!.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(depthRunner.run).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[data-testid="depth-status"]')?.textContent).toContain('Ready');
    const focus = container.querySelector<HTMLInputElement>('[data-testid="depth-focus"]');
    const range = container.querySelector<HTMLInputElement>('[data-testid="depth-focus-range"]');
    expect(focus).not.toBeNull();
    expect(range).not.toBeNull();
    // Auto until the user moves it: the engine focuses on the subject.
    expect(container.querySelector('[data-testid="depth-focus-value"]')?.textContent).toBe('Auto');

    await act(async () => {
      setRangeValue(focus!, '0.7');
      setRangeValue(range!, '0.35');
    });
    expect(patches).toContainEqual({ depthFocus: 0.7 });
    expect(patches).toContainEqual({ depthFocusRange: 0.35 });
  });

  it('calls a matte-less depth frame a scene focus and moves to the subject when the matte lands', async () => {
    const { resetDeviceProfileCache } = await import('../src/engine/platform/deviceProfile');
    resetDeviceProfileCache();
    charDevice();
    await mountPanel({ blurMode: 'depth' });

    const { useDepthUiStore } = await import('../src/stores/depthUiStore');
    const { useMaskUiStore } = await import('../src/stores/maskUiStore');

    // `Analyze depth` finishes first: a person in the middle at relative depth
    // 0.25 on a 0.8 background, and no subject matte yet.
    const grid = 8;
    const depth = new Float32Array(grid * grid).fill(0.8);
    const alpha = new Uint8Array(grid * grid);
    for (let y = 2; y < 6; y++) {
      for (let x = 2; x < 6; x++) {
        depth[y * grid + x] = 0.25;
        alpha[y * grid + x] = 255;
      }
    }
    await act(async () => {
      useDepthUiStore.getState().setDepthField(
        { width: grid, height: grid, data: depth },
        { modelId: 'depth-anything-v2-small-q4f16', grid: 392, inferMs: 3040 },
      );
    });

    const source = () => container.querySelector('[data-testid="depth-focus-source"]');
    // The plane is the scene median, not the subject: the label has to say so.
    expect(source()?.getAttribute('data-focus-source')).toBe('fallback');
    expect(source()?.textContent).toContain('no subject matte');
    expect(source()?.textContent).not.toContain('Focused on the subject');
    expect(container.querySelector('[data-testid="depth-focus-fallback-hint"]')).not.toBeNull();

    // `Auto subject` completes: the user never touched the focus point.
    await act(async () => {
      useMaskUiStore.getState().setMatteAlpha(alpha, { width: grid, height: grid, lowAlpha: null });
    });

    expect(source()?.getAttribute('data-focus-source')).toBe('subject');
    expect(source()?.textContent).toContain('Focused on the subject');
    expect(source()?.textContent).toContain('depth 0.25');
    expect(container.querySelector('[data-testid="depth-focus-fallback-hint"]')).toBeNull();
    // The auto-focus link: the slider followed the subject without a click.
    const focus = container.querySelector<HTMLInputElement>('[data-testid="depth-focus"]');
    expect(Number(focus?.value)).toBeCloseTo(0.25, 2);
    expect(container.querySelector('[data-testid="depth-focus-value"]')?.textContent).toBe('Auto');
    // Still Auto, so nothing was written to the recipe: the engine derives the
    // same plane for the render.
    expect(patches).toEqual([]);
  });

  it('resets the focus to the subject and releases the depth session when leaving depth mode', async () => {
    const { resetDeviceProfileCache } = await import('../src/engine/platform/deviceProfile');
    resetDeviceProfileCache();
    charDevice();
    await mountPanel({ blurMode: 'depth', depthFocus: 0.3, depthFocusRange: 0.1 }, { seedDepth: true });
    depthRunner.hasSession = true;

    const auto = button('depth-focus-auto');
    expect(auto).not.toBeNull();
    await act(async () => {
      auto!.click();
    });
    expect(patches).toContainEqual({ depthFocus: null, depthFocusRange: null });

    await act(async () => {
      button('lens-blur-mode-subject')!.click();
    });
    expect(patches).toContainEqual({ blurMode: 'subject' });
    expect(depthRunner.releaseSession).toHaveBeenCalledWith('mode');
  });
});
