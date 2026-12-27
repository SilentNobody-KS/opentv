/*
 * Keeps the app shell in memory for the one case the React app cannot cover:
 * the page itself is refreshed while the local server is restarting, which
 * otherwise leaves Chromium's own "connection refused" page behind.
 *
 * Network always wins. The cache is only a fallback, refreshed on every
 * successful navigation, so no stale shell survives a normal page load.
 */
const SHELL_CACHE = 'opentv-shell-v2';
const ASSET_CACHE = 'opentv-asset-v2';
const SHELL_URL = '/index.html';

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    // Warm the shell (and the hashed chunks it references) while the server is still up, so the
    // very first reload after a crash already has something to show instead of an error page.
    try {
      const shell = await fetch('/', { cache: 'reload' });
      if (!shell.ok) return;
      const html = await shell.clone().text();
      const cache = await caches.open(SHELL_CACHE);
      await cache.put(SHELL_URL, shell.clone());
      const assetCache = await caches.open(ASSET_CACHE);
      const refs = [...html.matchAll(/(?:src|href)="(\/assets\/[^"]+)"/g)].map((match) => match[1]);
      await Promise.all(refs.map(async (path) => {
        try {
          const response = await fetch(path, { cache: 'reload' });
          if (response.ok) await assetCache.put(path, response);
        } catch { /* fail-open: the asset is fetched normally when the server is back */ }
      }));
    } catch { /* fail-open: install must never block the app on a cold or offline server */ }
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(
      keys
        .filter((key) => key !== SHELL_CACHE && key !== ASSET_CACHE)
        .map((key) => caches.delete(key)),
    );
    await self.clients.claim();
  })());
});

async function networkFirstShell(request) {
  const cache = await caches.open(SHELL_CACHE);
  try {
    const response = await fetch(request);
    const type = response.headers.get('content-type') || '';
    if (response.ok && type.includes('text/html')) {
      await cache.put(SHELL_URL, response.clone());
    }
    return response;
  } catch (error) {
    const cached = await cache.match(SHELL_URL);
    if (cached) return cached;
    throw error;
  }
}

async function cacheFirstAsset(request) {
  const cache = await caches.open(ASSET_CACHE);
  const cached = await cache.match(request);
  if (cached) return cached;
  const response = await fetch(request);
  if (response.ok) await cache.put(request, response.clone());
  return response;
}

function isAsset(pathname) {
  return pathname.startsWith('/assets/') || pathname === '/site.webmanifest';
}

self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname === '/sw.js' || url.pathname.startsWith('/api') || url.pathname.startsWith('/mcp')) return;
  if (url.pathname === '/project-analysis' || url.pathname.startsWith('/project-analysis/')) return;
  if (request.mode === 'navigate') {
    event.respondWith(networkFirstShell(request));
    return;
  }
  if (isAsset(url.pathname)) event.respondWith(cacheFirstAsset(request));
});
