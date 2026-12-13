/* Lombodo Admin service worker — léger, ne casse jamais les commandes.
   Pages et API : network-first (données toujours fraîches).
   Assets statiques : cache-first avec mise à jour en arrière-plan. */
const CACHE = 'lombodo-admin-v2';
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

/* Push : notification instantanée à chaque nouvelle commande (envoyée par
   la fonction Supabase notify-order via Web Push / VAPID). */
self.addEventListener('push', (event) => {
  let data = {};
  try { data = event.data ? event.data.json() : {}; } catch (e) { data = {}; }
  const title = data.title || 'Lombodo';
  const options = {
    body: data.body || '',
    icon: '/assets/icon-192.png',
    badge: '/assets/icon-192.png',
    dir: 'auto',
    lang: 'ar',
    data: { url: data.url || '/admin.html', orderId: data.orderId || null }
  };
  if (data.orderId) options.tag = 'lombodo-order-' + data.orderId;
  event.waitUntil(self.registration.showNotification(title, options));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const target = (event.notification.data && event.notification.data.url) || '/admin.html';
  event.waitUntil(
    clients.matchAll({ type: 'window', includeUncontrolled: true }).then((list) => {
      for (const client of list) {
        if (client.url.includes('/admin') && 'focus' in client) return client.focus();
      }
      return clients.openWindow(target);
    })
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
