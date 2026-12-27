import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installServiceWorkerUpdateHandover } from '../src/pwa';

/**
 * P0.2 — initial-load freeze.
 *
 * The beta worker used to navigate its clients from inside `activate`, which
 * deadlocked the navigation: the tab stayed at "Loading" until a manual refresh.
 * These tests pin the two rules that replace it:
 *  - the document reloads itself, and only after the new worker is active;
 *  - a first install never reloads the page it just opened.
 */

interface FakeContainer {
  controller: unknown;
  ready: Promise<unknown>;
  addEventListener(type: string, listener: (event: MessageEvent) => void): void;
  getRegistration(): Promise<{ update(): Promise<void> }>;
}

function fakeContainer(hasController: boolean) {
  const listeners = new Map<string, Set<(event: MessageEvent) => void>>();
  let releaseReady: () => void = () => {};
  const ready = new Promise<unknown>((resolve) => {
    releaseReady = () => resolve({});
  });
  const update = vi.fn(async () => {});
  const container: FakeContainer = {
    controller: hasController ? { scriptURL: '/AGPilot0007/beta/sw.js' } : null,
    ready,
    addEventListener(type, listener) {
      const set = listeners.get(type) ?? new Set();
      set.add(listener);
      listeners.set(type, set);
    },
    getRegistration: async () => ({ update }),
  };
  return {
    container,
    releaseReady: () => releaseReady(),
    dispatch(type: string, data?: unknown) {
      for (const listener of listeners.get(type) ?? []) {
        listener({ data } as MessageEvent);
      }
    },
    update,
  };
}

const originalServiceWorker = Object.getOwnPropertyDescriptor(navigator, 'serviceWorker');

function install(hasController: boolean, reload: () => void) {
  const fake = fakeContainer(hasController);
  Object.defineProperty(navigator, 'serviceWorker', {
    value: fake.container,
    configurable: true,
    writable: true,
  });
  installServiceWorkerUpdateHandover({ reload, readyTimeoutMs: 3_000, settleMs: 50 });
  return fake;
}

let reload: ReturnType<typeof vi.fn>;

beforeEach(() => {
  vi.useFakeTimers();
  sessionStorage.clear();
  reload = vi.fn();
});

afterEach(() => {
  vi.useRealTimers();
  sessionStorage.clear();
  if (originalServiceWorker) Object.defineProperty(navigator, 'serviceWorker', originalServiceWorker);
  else delete (navigator as { serviceWorker?: unknown }).serviceWorker;
});

describe('service-worker update handover (page side)', () => {
  it('does not reload a page that was opened without a controller (first install)', async () => {
    const fake = install(false, reload);
    fake.dispatch('message', { type: 'AGPILOT0007_SW_ACTIVATED' });
    fake.dispatch('controllerchange');
    fake.releaseReady();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(reload).not.toHaveBeenCalled();
  });

  it('reloads the page itself once the new worker is active', async () => {
    const fake = install(true, reload);
    fake.dispatch('message', { type: 'AGPILOT0007_SW_ACTIVATED' });

    // Still activating: the navigation must not be handed to it yet.
    await vi.advanceTimersByTimeAsync(100);
    expect(reload).not.toHaveBeenCalled();

    fake.releaseReady();
    await vi.advanceTimersByTimeAsync(100);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('coalesces message + controllerchange into a single reload', async () => {
    const fake = install(true, reload);
    fake.dispatch('message', { type: 'AGPILOT0007_SW_ACTIVATED' });
    fake.dispatch('controllerchange');
    fake.dispatch('message', { type: 'AGPILOT0007_SW_ACTIVATED' });
    fake.releaseReady();
    await vi.advanceTimersByTimeAsync(200);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('ignores unrelated worker messages', async () => {
    const fake = install(true, reload);
    fake.dispatch('message', { type: 'SOMETHING_ELSE' });
    fake.releaseReady();
    await vi.advanceTimersByTimeAsync(200);
    expect(reload).not.toHaveBeenCalled();
  });

  it('does not reload twice in the same session', async () => {
    sessionStorage.setItem('agpilot0007.pwa.update-reloaded', '1');
    const fake = install(true, reload);
    fake.dispatch('message', { type: 'AGPILOT0007_SW_ACTIVATED' });
    fake.releaseReady();
    await vi.advanceTimersByTimeAsync(200);
    expect(reload).not.toHaveBeenCalled();
  });

  it('reloads even if `serviceWorker.ready` never settles', async () => {
    const fake = install(true, reload);
    fake.dispatch('message', { type: 'AGPILOT0007_SW_ACTIVATED' });
    await vi.advanceTimersByTimeAsync(3_200);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('defers reload while editor is active and reloads only when applied manually', async () => {
    const fake = fakeContainer(true);
    Object.defineProperty(navigator, 'serviceWorker', {
      value: fake.container,
      configurable: true,
      writable: true,
    });
    let pendingApply: (() => void) | null = null;
    installServiceWorkerUpdateHandover({
      reload,
      readyTimeoutMs: 3_000,
      settleMs: 50,
      shouldDeferReload: () => true,
      onUpdatePending: (apply) => {
        pendingApply = apply;
      },
    });

    fake.dispatch('message', { type: 'AGPILOT0007_SW_ACTIVATED' });
    fake.dispatch('controllerchange');
    fake.releaseReady();
    await vi.advanceTimersByTimeAsync(500);

    expect(reload).not.toHaveBeenCalled();
    expect(pendingApply).toBeTypeOf('function');

    pendingApply!();
    await vi.advanceTimersByTimeAsync(100);
    expect(reload).toHaveBeenCalledTimes(1);
  });
});

describe('beta handover worker script', () => {
  const source = readFileSync(resolve(__dirname, '../public/sw-beta-handover.js'), 'utf8');
  // The file's own doc comment explains the removed call, so the guard reads
  // the executable lines only.
  const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

  it('never navigates a client from the activate event', () => {
    // `client.navigate()` inside `activate` deadlocks the navigation; the page
    // reloads itself instead (see src/pwa.ts).
    expect(code).not.toMatch(/\.navigate\s*\(/);
    expect(code).not.toMatch(/location\.reload/);
  });

  it('tells open windows that a new build is active', () => {
    expect(code).toContain("addEventListener('activate'");
    expect(code).toContain('AGPILOT0007_SW_ACTIVATED');
    expect(code).toMatch(/postMessage\s*\(/);
  });
});
