declare const __OPENTV_MOUNTED__: boolean;

/**
 * Registers the shell cache so a reload during a server restart shows the app's own
 * "service is away" panel instead of the browser's connection-refused page.
 * The hosted build runs inside someone else's shell and must not own a worker.
 */
export function registerShellCache() {
  if (typeof __OPENTV_MOUNTED__ !== 'undefined' && __OPENTV_MOUNTED__) return;
  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return;
  if (!import.meta.env.PROD) return;
  window.addEventListener('load', () => {
    navigator.serviceWorker
      .register('/sw.js', { scope: '/' })
      .catch(() => { /* fail-open: without a worker a reload simply shows the browser error page as before */ });
  });
}
