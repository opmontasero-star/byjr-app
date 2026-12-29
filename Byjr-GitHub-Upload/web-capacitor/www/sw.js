// Network-First with Offline Shell Fallback Service Worker
// - Online: ALWAYS fetches the latest live app/CSS/JS from Render & refreshes the offline cache
// - Offline: Opens the full Byjr UI immediately from the cached shell (zero internet needed!)
const CACHE_NAME = 'byjr-offline-shell-20261227-103';
const PRECACHE_URLS = [
  '/app',
  '/manifest.json',
  '/assets/styles.css?v=2.4.0&b=20261227-103',
  '/assets/app.js?v=2.4.0&b=20261227-103',
  '/assets/byjr-ringtone.mp3',
  '/assets/logo.jpg',
  '/assets/channel-salem.jpg',
  '/assets/channel-masirah.jpg',
  '/assets/channel-masirah-live.jpg',
  '/assets/channel-rijal-allah.jpg',
  '/assets/tabs-wave-byjr.svg',
  '/assets/chat-doodle-byjr.svg',
];

self.addEventListener('install', (e) => {
  e.waitUntil(
    caches.open(CACHE_NAME)
      .then((cache) => cache.addAll(PRECACHE_URLS).catch(() => {}))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/ws') || url.pathname.startsWith('/uploads/')) {
    return;
  }

  const isShellAsset =
    req.mode === 'navigate' ||
    url.pathname === '/app' ||
    url.pathname === '/manifest.json' ||
    url.pathname.startsWith('/assets/');

  if (!isShellAsset) return;

  // Network-First: fresh live updates when online, instant cached shell when offline!
  e.respondWith(
    fetch(req)
      .then((res) => {
        if (res && res.ok) {
          const copy = res.clone();
          caches.open(CACHE_NAME).then((cache) => {
            cache.put(req, copy).catch(() => {});
            if (url.pathname === '/app') {
              cache.put('/app', res.clone()).catch(() => {});
            }
          });
        }
        return res;
      })
      .catch(async () => {
        const cached = await caches.match(req, { ignoreSearch: false }) || await caches.match(req, { ignoreSearch: true });
        if (cached) return cached;
        if (req.mode === 'navigate' || url.pathname === '/app') {
          const appShell = await caches.match('/app');
          if (appShell) return appShell;
        }
        return new Response('Offline', { status: 503 });
      })
  );
});
