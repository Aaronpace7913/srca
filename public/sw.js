// Service worker: keeps the app working with no signal.
// Strategy: serve the saved copy first (fast, works offline), then refresh it in the background.
// Bump VERSION whenever you change cached files so phones pick up the new version.
const VERSION = 'srca-v45';
const FILES = ['./', './icon-192.png', './icon-512.png', './favicon.ico',
  './brand/logo/svg/srca-logo-full-color.svg', './brand/logo/svg/srca-logo-full-white.svg', './brand/logo/svg/srca-icon-color.svg',
  './fonts/lora-latin-700-normal.woff2', './fonts/source-sans-3-latin-400-normal.woff2', './fonts/source-sans-3-latin-700-normal.woff2'];
// Photos are NOT pre-downloaded: each one is saved for offline use only after someone views it,
// so installing the app never costs extra data.

self.addEventListener('install', e => {
  e.waitUntil(caches.open(VERSION).then(c => c.addAll(FILES)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', e => {
  e.waitUntil(caches.keys()
    .then(keys => Promise.all(keys.filter(k => k !== VERSION).map(k => caches.delete(k))))
    .then(() => self.clients.claim()));
});

self.addEventListener('fetch', e => {
  if (e.request.method !== 'GET') return; // never cache uploads or API writes
  const url = new URL(e.request.url);
  // Live data and the connection check always go to the network: a saved copy would say
  // "online" when the phone has no signal, and staff data should never sit in a cache.
  if (url.origin !== location.origin || url.pathname.startsWith('/api/') || url.pathname === '/site-editor' || url.searchParams.has('ping')) return;
  e.respondWith(caches.open(VERSION).then(async cache => {
    const saved = await cache.match(e.request, { ignoreSearch: true });
    const fresh = fetch(e.request).then(res => {
      if (res.ok) cache.put(e.request, res.clone());
      return res;
    }).catch(() => saved);
    return saved || fresh;
  }));
});
