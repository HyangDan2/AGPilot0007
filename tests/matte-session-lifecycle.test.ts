import { describe, expect, it, vi } from 'vitest';
import {
  installMatteSessionRelease,
  type MatteSessionHost,
} from '../src/engine/optical/matteLifecycle';

/**
 * WO-HF-02 · WO-01 — session release at the end of a phone visit.
 *
 * The policy keeps one session alive between runs; this covers the other end —
 * a backgrounded, navigated-away or reloaded tab released its session instead of
 * carrying weights/arenas into the next visit.
 */

function fakeHost(options: { visibilityState?: string } = {}) {
  const listeners = new Map<string, Set<(event: unknown) => void>>();
  const host: MatteSessionHost & {
    fire: (type: string) => void;
    count: () => number;
    visibilityState?: string;
  } = {
    visibilityState: options.visibilityState ?? 'visible',
    addEventListener(type, listener) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type)?.add(listener);
    },
    removeEventListener(type, listener) {
      listeners.get(type)?.delete(listener);
    },
    fire(type) {
      for (const listener of listeners.get(type) ?? []) listener({});
    },
    count() {
      return [...listeners.values()].reduce((total, set) => total + set.size, 0);
    },
  };
  return host;
}

function fakeRunner() {
  const runner = {
    releaseSession: vi.fn(async (_reason?: string) => undefined),
  };
  return runner;
}

describe('installMatteSessionRelease', () => {
  it('releases once when a phone tab is page-hidden', () => {
    const windowHost = fakeHost();
    const documentHost = fakeHost({ visibilityState: 'hidden' });
    const runner = fakeRunner();
    const cleanup = installMatteSessionRelease(runner, { windowHost, documentHost, mobile: true });

    windowHost.fire('pagehide');
    documentHost.fire('visibilitychange');

    expect(runner.releaseSession).toHaveBeenCalledTimes(1);
    expect(runner.releaseSession).toHaveBeenCalledWith('hidden');
    cleanup();
    expect(windowHost.count()).toBe(0);
    expect(documentHost.count()).toBe(0);
  });

  it('releases on a hidden visibilitychange and lets the next hide release again', () => {
    const windowHost = fakeHost();
    const documentHost = fakeHost({ visibilityState: 'hidden' });
    const runner = fakeRunner();
    const cleanup = installMatteSessionRelease(runner, { windowHost, documentHost, mobile: true });

    documentHost.fire('visibilitychange');
    expect(runner.releaseSession).toHaveBeenCalledTimes(1);

    documentHost.visibilityState = 'visible';
    documentHost.fire('visibilitychange');
    expect(runner.releaseSession).toHaveBeenCalledTimes(1);

    documentHost.visibilityState = 'hidden';
    documentHost.fire('visibilitychange');
    expect(runner.releaseSession).toHaveBeenCalledTimes(2);
    cleanup();
  });

  it('ignores a visible event and does nothing on desktop', () => {
    const windowHost = fakeHost();
    const documentHost = fakeHost({ visibilityState: 'visible' });
    const desktopRunner = fakeRunner();
    const cleanupDesktop = installMatteSessionRelease(desktopRunner, {
      windowHost,
      documentHost,
      mobile: false,
    });
    expect(windowHost.count()).toBe(0);
    expect(documentHost.count()).toBe(0);
    windowHost.fire('pagehide');
    expect(desktopRunner.releaseSession).not.toHaveBeenCalled();
    cleanupDesktop();

    const mobileRunner = fakeRunner();
    const mobileWindow = fakeHost();
    const mobileDocument = fakeHost({ visibilityState: 'visible' });
    const cleanupMobile = installMatteSessionRelease(mobileRunner, {
      windowHost: mobileWindow,
      documentHost: mobileDocument,
      mobile: true,
    });
    mobileDocument.fire('visibilitychange');
    expect(mobileRunner.releaseSession).not.toHaveBeenCalled();
    cleanupMobile();
  });

  it('does not surface a release failure', async () => {
    const windowHost = fakeHost();
    const documentHost = fakeHost({ visibilityState: 'hidden' });
    const runner = { releaseSession: vi.fn(async () => Promise.reject(new Error('gone'))) };
    const cleanup = installMatteSessionRelease(runner, { windowHost, documentHost, mobile: true });
    expect(() => documentHost.fire('visibilitychange')).not.toThrow();
    cleanup();
  });
});
