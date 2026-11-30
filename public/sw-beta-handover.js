/**
 * Beta-only service-worker activation handover (imported by the generated SW
 * through vite-plugin-pwa `workbox.importScripts`).
 *
 * Beta windows opened before a deploy keep running the previous precached
 * shell. This worker tells every window that a new build is now active, and
 * the page reloads itself once (src/pwa.ts) so the new shell is what stays on
 * screen.
 *
 * P0.2 — it must NOT call `client.navigate()` from here. A navigation started
 * inside the activate event is held until this worker finishes activating, and
 * `event.waitUntil` is waiting for that navigation: the two wait on each other,
 * so the tab sits at "Loading" (title: "Loading <url>", page unresponsive) until
 * the user reloads by hand. That was the "freezes only on the very first load,
 * a refresh fixes it" report — every first install and every deploy activation
 * hit it, and the reload right after worked because the worker was already
 * active. The document owns its own reload, which cannot deadlock this way.
 */
self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      for (const client of windows) {
        try {
          client.postMessage({ type: 'AGPILOT0007_SW_ACTIVATED' });
        } catch {
          // A client can disappear mid-iteration; the rest still get the message.
        }
      }
    })(),
  );
});
