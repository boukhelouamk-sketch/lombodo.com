/* Lombodo Admin service worker — léger, ne casse jamais les commandes.
   Pages et API : network-first (données toujours fraîches).
   Assets statiques : cache-first avec mise à jour en arrière-plan. */
const CACHE = 'lombodo-admin-v1';
const STATIC_ASSETS = [
  '/admin.html',
  '/manifest.json',
  '/assets/icon-192.png',
  '/assets/icon-512.png',
  '/assets/icon-maskable-512.png',
  '/assets/apple-touch-icon.png',
  '/assets/logo.jpg'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE).then((cache) => cache.addAll(STATIC_ASSETS)).then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return; // POST/PUT/DELETE : réseau direct, jamais de cache
  const url = new URL(request.url);

  // API (Supabase, GitHub) et tout cross-origin : réseau direct, sans cache
  if (url.origin !== self.location.origin) return;

  const isPage = request.mode === 'navigate' || url.pathname.endsWith('.html') || url.pathname === '/';
  const isData = url.pathname.endsWith('.json') && url.pathname !== '/manifest.json';

  if (isPage || isData) {
    // Network-first : page/données fraîches, cache seulement en secours hors-ligne
    event.respondWith(
      fetch(request)
        .then((res) => {
          const copy = res.clone();
          caches.open(CACHE).then((cache) => cache.put(request, copy));
          return res;
        })
        .catch(() => caches.match(request).then((hit) => hit || caches.match('/admin.html')))
    );
    return;
  }

  // Assets statiques (images, manifest, css, js) : cache-first + revalidation
  event.respondWith(
    caches.match(request).then((hit) => {
      const network = fetch(request)
        .then((res) => {
          if (res && res.status === 200) {
            const copy = res.clone();
            caches.open(CACHE).then((cache) => cache.put(request, copy));
          }
          return res;
        })
        .catch(() => hit);
      return hit || network;
    })
  );
});
