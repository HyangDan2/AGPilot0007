/**
 * Beta-only service-worker activation handover (imported by the generated SW
 * through vite-plugin-pwa `workbox.importScripts`).
 *
 * Beta windows opened before a deploy keep running the previous precached
 * shell. Messaging them lets a current build reload itself; a pre-hotfix build
 * has no listener, so those windows are navigated once, which makes them load
 * the build this worker just activated instead of the cached legacy UI.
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
      for (const client of windows) {
        try {
          await client.navigate(client.url);
        } catch {
          // Navigation is best effort; the client reloads on its next launch.
        }
      }
    })(),
  );
});
