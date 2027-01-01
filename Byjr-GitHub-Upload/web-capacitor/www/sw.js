// Network-First with Offline Shell Fallback Service Worker
// - Online: ALWAYS fetches the latest live app/CSS/JS from Render & refreshes the offline cache
// - Offline: Opens the full Byjr UI immediately from the cached shell (zero internet needed!)
const CACHE_NAME = 'byjr-offline-shell-20261227-141';
const PRECACHE_URLS = [
  '/app',
  '/manifest.json',
  '/assets/styles.css?v=2.4.0&b=20261227-141',
  '/assets/app.js?v=2.4.0&b=20261227-141',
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

// =========================================================================
// WHATSAPP-STYLE BACKGROUND WEB PUSH (Messages + Ringing Incoming Calls)
// Works even when Byjr tab/app is COMPLETELY CLOSED or phone is locked!
// =========================================================================
self.addEventListener('push', (event) => {
  let payload = {};
  try {
    payload = event.data ? event.data.json() : {};
  } catch {
    payload = { title: 'بيجر • Byjr', body: event.data ? event.data.text() : 'لديك إشعار جديد' };
  }

  const isCall = payload.type === 'call';
  const title = payload.title || (isCall ? '📞 مكالمة واردة • بيجر' : 'رسالة جديدة • بيجر');
  const options = {
    body: payload.body || (isCall ? 'مكالمة واردة الآن — اضغط للرد' : 'أرسل لك رسالة جديدة'),
    icon: payload.icon || '/assets/logo.jpg',
    badge: '/assets/logo.jpg',
    tag: payload.tag || (isCall ? `byjr-call-${payload.call_id || 'ring'}` : `byjr-msg-${payload.conversation_id || 'new'}`),
    renotify: true,
    requireInteraction: isCall ? true : false,
    silent: false,
    vibrate: isCall ? [500, 200, 500, 200, 700, 200, 700] : [200, 100, 200],
    dir: 'rtl',
    lang: 'ar',
    data: {
      type: payload.type || 'message',
      conversation_id: payload.conversation_id || 0,
      call_id: payload.call_id || 0,
      url: isCall
        ? `/app?call=${payload.call_id || 1}`
        : (payload.conversation_id ? `/app?conv=${payload.conversation_id}` : '/app'),
    },
  };
  if (isCall) {
    options.actions = [
      { action: 'answer', title: '📞 رد الآن' },
      { action: 'decline', title: '✖ إغلاق' },
    ];
  }
  event.waitUntil(self.registration.showNotification(title, options));
});

self.addEventListener('notificationclick', (event) => {
  const notif = event.notification;
  const data = (notif && notif.data) || {};
  notif.close();
  if (event.action === 'decline') {
    return;
  }
  const targetUrl = data.url || '/app';
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clientsArr) => {
      for (const client of clientsArr) {
        if (client.url && client.url.includes('/app')) {
          try {
            client.postMessage({ type: 'byjr_push_click', payload: data });
          } catch {}
          return client.focus();
        }
      }
      if (self.clients.openWindow) {
        return self.clients.openWindow(targetUrl);
      }
    })
  );
});
