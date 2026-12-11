/**
 * Service-worker update handover (page side).
 *
 * A deployed hotfix only reaches a device when the running page picks it up.
 * The PWA precache keeps the previous build's shell until a new worker takes
 * control, so a phone that had the beta app opened before a deploy could keep
 * showing the old UI (the mobile legacy-UI UAT failure). Here the page reloads
 * once when a new worker claims it, and asks the browser to check for a new
 * worker when the app returns to the foreground.
 *
 * P0.2 — the reload is the page's own. The worker used to navigate its clients
 * from inside the activate event, which deadlocked the navigation and left the
 * tab at "Loading" until a manual refresh (the "freezes only on the first load"
 * report). Two rules keep that from coming back:
 *
 *  1. Only this page reloads itself, and only after `serviceWorker.ready`
 *     confirms the new worker is active — reloading while it is still
 *     activating hands the navigation to a worker that cannot serve it yet.
 *  2. A first install never reloads the freshly opened app: there was no
 *     controller when this page started, so there is nothing stale to replace.
 */
const RELOAD_FLAG = 'agpilot0007.pwa.update-reloaded';
/** How long to wait for `serviceWorker.ready` before reloading regardless. */
const READY_TIMEOUT_MS = 3_000;
/** Lets a just-committed click or paint settle before the document reloads. */
const SETTLE_MS = 50;

export interface UpdateHandoverOptions {
  /** Test seam: perform the reload. Defaults to `window.location.reload()`. */
  reload?: () => void;
  readyTimeoutMs?: number;
  settleMs?: number;
  /**
   * When true, a newly activated worker will not interrupt the user with an
   * immediate reload (e.g. while a photo is open in the editor). Instead,
   * `onUpdatePending` receives a callback to apply the reload safely later.
   */
  shouldDeferReload?: () => boolean;
  onUpdatePending?: (applyReload: () => void) => void;
}

export function installServiceWorkerUpdateHandover(options: UpdateHandoverOptions = {}): void {
  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return;

  const registrationApi = navigator.serviceWorker;
  const reload = options.reload ?? (() => window.location.reload());
  const readyTimeoutMs = options.readyTimeoutMs ?? READY_TIMEOUT_MS;
  const settleMs = options.settleMs ?? SETTLE_MS;
  const shouldDeferReload = options.shouldDeferReload;
  const onUpdatePending = options.onUpdatePending;

  // Only a page that was already controlled can be "updating"; a first install
  // must not reload the freshly opened app.
  const hadController = Boolean(registrationApi.controller);
  let reloading = false;
  let pendingNotified = false;

  // The document reloads itself, after the new worker is active.
  const reloadOnce = (force = false) => {
    if (!hadController || reloading) return;
    try {
      if (sessionStorage.getItem(RELOAD_FLAG) === '1') return;
    } catch {
      // Private mode: fall through, `reloading` still guards this page.
    }
    if (!force && shouldDeferReload?.()) {
      if (!pendingNotified) {
        pendingNotified = true;
        onUpdatePending?.(() => reloadOnce(true));
      }
      return;
    }
    try {
      sessionStorage.setItem(RELOAD_FLAG, '1');
    } catch {
      // Private mode: fall through, `reloading` still guards this page.
    }
    reloading = true;
    void Promise.race([
      registrationApi.ready.then(
        () => undefined,
        () => undefined,
      ),
      new Promise<void>((resolve) => setTimeout(resolve, readyTimeoutMs)),
    ])
      .then(() => new Promise<void>((resolve) => setTimeout(resolve, settleMs)))
      .then(() => reload());
  };

  registrationApi.addEventListener('controllerchange', () => reloadOnce(false));
  registrationApi.addEventListener('message', (event: MessageEvent) => {
    const type = (event.data as { type?: string } | null)?.type;
    if (type === 'AGPILOT0007_SW_ACTIVATED') reloadOnce(false);
  });

  const checkForUpdate = () => {
    if (document.visibilityState !== 'visible') return;
    void registrationApi
      .getRegistration()
      .then((registration) => registration?.update())
      .catch(() => undefined);
  };

  void registrationApi.ready
    .then(() => {
      checkForUpdate();
      window.addEventListener('focus', checkForUpdate);
      document.addEventListener('visibilitychange', checkForUpdate);
      window.setInterval(checkForUpdate, 5 * 60 * 1000);
      // Let a later deploy reload this session too.
      window.setTimeout(() => {
        try {
          sessionStorage.removeItem(RELOAD_FLAG);
        } catch {
          // ignore
        }
      }, 30_000);
    })
    .catch(() => undefined);
}
