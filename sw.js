// App shell cache so the app opens with no connection, plus a cache of cover
// images (keyed without the token, which changes every hour). Audio is never
// cached here: downloaded books live in IndexedDB.
const VERSION = 'v10';
const SHELL = `shell-${VERSION}`;
const COVERS = 'covers-v1';
const FILES = [
  './', 'index.html', 'styles.css', 'manifest.webmanifest',
  'js/app.js', 'js/api.js', 'js/db.js', 'js/sync.js', 'js/player.js', 'js/downloads.js', 'js/shelves.js', 'js/goodreads.js',
  'icons/icon.svg', 'icons/apple-touch-icon.png', 'icons/icon-192.png', 'icons/icon-512.png',
];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(SHELL).then((c) => c.addAll(FILES)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil((async () => {
    for (const k of await caches.keys()) if (k.startsWith('shell-') && k !== SHELL) await caches.delete(k);
    await self.clients.claim();
  })());
});

function coverKey(url) {
  const u = new URL(url);
  u.searchParams.delete('token');
  return u.toString();
}

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);

  if (url.origin === self.location.origin) {
    // Network first for the app itself (so updates land), cache when offline.
    e.respondWith((async () => {
      try {
        const res = await fetch(req);
        if (res.ok) (await caches.open(SHELL)).put(req, res.clone());
        return res;
      } catch {
        return (await caches.match(req, { ignoreSearch: true })) || (await caches.match('index.html'));
      }
    })());
    return;
  }

  if (/\/api\/items\/[^/]+\/cover/.test(url.pathname)) {
    e.respondWith((async () => {
      const cache = await caches.open(COVERS);
      const key = coverKey(req.url);
      const hit = await cache.match(key);
      // Ask for a CORS response so it can be cached without opaque-size padding.
      const net = fetch(req.url, { mode: 'cors', credentials: 'omit' })
        .then((res) => { if (res.ok) cache.put(key, res.clone()); return res; })
        .catch(() => fetch(req).catch(() => null));
      return hit || (await net) || new Response('', { status: 504 });
    })());
  }
});
