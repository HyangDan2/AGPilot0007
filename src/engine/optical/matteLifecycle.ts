/**
 * WO-HF-02 · WO-01 — session release at the end of a visit.
 *
 * P0.1 keeps one session alive between runs on purpose (rebuilding the graph
 * next to memory the browser has not reclaimed is what killed the iOS tab). The
 * remaining hole was the other end of the visit: a phone that is backgrounded,
 * navigated away from or reloaded kept the session (weights + kernels + GPU/WASM
 * arenas) resident, so the *next* visit started with the previous one's memory
 * still held and the first inference could hit the tab cap.
 *
 * This attaches the two events WebKit and Chromium both fire before a tab is
 * frozen or discarded — `pagehide` (window) and a hidden `visibilitychange`
 * (document) — and releases the session, keeping the worker and the runtime
 * module (the cheap half) alive. Weights stay in Cache Storage, so the next
 * `Auto subject` rebuilds without a download.
 *
 * Mobile-only by policy: on desktop the idle prewarm is a deliberate feature, and
 * releasing it every time the user switches tab would throw that away.
 */

export interface MatteSessionHost {
  addEventListener(type: string, listener: (event: unknown) => void): void;
  removeEventListener(type: string, listener: (event: unknown) => void): void;
}

export interface MatteSessionRunner {
  releaseSession(reason?: 'idle' | 'clear' | 'photo-change' | 'manual' | 'hidden'): Promise<unknown>;
}

export interface MatteSessionReleaseOptions {
  /** Window/document-like targets; defaults to the globals when present. */
  windowHost?: MatteSessionHost | null;
  documentHost?: MatteSessionHost | null;
  mobile?: boolean;
}

/**
 * Installs the release listeners and returns the cleanup function. Returns a
 * no-op cleanup when the device is not phone-class or the globals are missing
 * (unit tests, worker scopes), so callers can attach it unconditionally.
 */
export function installMatteSessionRelease(
  runner: MatteSessionRunner,
  options: MatteSessionReleaseOptions = {},
): () => void {
  const mobile =
    options.mobile ??
    (typeof navigator !== 'undefined' &&
      typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(pointer: coarse)').matches);
  if (!mobile) return () => undefined;

  const windowHost =
    options.windowHost !== undefined
      ? options.windowHost
      : typeof window !== 'undefined'
        ? (window as unknown as MatteSessionHost)
        : null;
  const documentHost =
    options.documentHost !== undefined
      ? options.documentHost
      : typeof document !== 'undefined'
        ? (document as unknown as MatteSessionHost)
        : null;

  let released = false;
  const release = () => {
    // One release per hide cycle: `pagehide` and `visibilitychange` both fire
    // for the same navigation.
    if (released) return;
    released = true;
    void runner.releaseSession('hidden').catch(() => undefined);
  };
  const onVisibility = () => {
    const state = (documentHost as unknown as { visibilityState?: string } | null)?.visibilityState;
    if (state === 'hidden') release();
  };
  const onVisible = () => {
    // A returning tab may run again; allow the next hide to release.
    const state = (documentHost as unknown as { visibilityState?: string } | null)?.visibilityState;
    if (state === 'visible') released = false;
  };

  windowHost?.addEventListener('pagehide', release);
  documentHost?.addEventListener('visibilitychange', onVisibility);
  documentHost?.addEventListener('visibilitychange', onVisible);

  return () => {
    windowHost?.removeEventListener('pagehide', release);
    documentHost?.removeEventListener('visibilitychange', onVisibility);
    documentHost?.removeEventListener('visibilitychange', onVisible);
  };
}
