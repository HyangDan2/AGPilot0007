/**
 * Service-worker update handover.
 *
 * A deployed hotfix only reaches a device when the running page picks it up.
 * The PWA precache keeps the previous build's shell until a new worker takes
 * control, so a phone that had the beta app opened before a deploy could keep
 * showing the old UI (the mobile legacy-UI UAT failure). Here the page reloads
 * once when a new worker claims it, and asks the browser to check for a new
 * worker when the app returns to the foreground.
 */
const RELOAD_FLAG = 'agpilot0007.pwa.update-reloaded';

export function installServiceWorkerUpdateHandover(): void {
  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return;

  // Only a page that was already controlled can be "updating"; a first install
  // must not reload the freshly opened app.
  const hadController = Boolean(navigator.serviceWorker.controller);
  let reloading = false;

  const reloadOnce = () => {
    if (!hadController || reloading) return;
    try {
      if (sessionStorage.getItem(RELOAD_FLAG) === '1') return;
      sessionStorage.setItem(RELOAD_FLAG, '1');
    } catch {
      // Private mode: fall through, `reloading` still guards this page.
    }
    reloading = true;
    window.location.reload();
  };

  navigator.serviceWorker.addEventListener('controllerchange', reloadOnce);
  navigator.serviceWorker.addEventListener('message', (event: MessageEvent) => {
    const type = (event.data as { type?: string } | null)?.type;
    if (type === 'AGPILOT0007_SW_ACTIVATED') reloadOnce();
  });

  const checkForUpdate = () => {
    if (document.visibilityState !== 'visible') return;
    void navigator.serviceWorker
      .getRegistration()
      .then((registration) => registration?.update())
      .catch(() => undefined);
  };

  void navigator.serviceWorker.ready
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
