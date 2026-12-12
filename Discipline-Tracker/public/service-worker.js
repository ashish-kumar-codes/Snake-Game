const CACHE = 'discipline-v2';
const SHELL = ['/', '/index.html', '/app.js', '/manifest.json',
  '/assets/icons/icon-192.png', '/assets/icons/icon-512.png'];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', e => {
  e.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', e => {
  const req = e.request;
  const url = new URL(req.url);
  if (req.method !== 'GET' || url.origin !== location.origin || url.pathname.startsWith('/api')) return;
  e.respondWith(
    fetch(req)
      .then(res => {
        const copy = res.clone();
        caches.open(CACHE).then(c => c.put(req, copy));
        return res;
      })
      .catch(() => caches.match(req).then(r => r || caches.match('/index.html')))
  );
});

// ---------------------------------------------------------------- Web Push
self.addEventListener('push', event => {
  let data = {};
  try { data = event.data ? event.data.json() : {}; } catch { data = { title: 'Discipline', body: event.data && event.data.text() }; }
  const type = data.type === 'gym' ? 'gym' : 'water';
  // If the app is open and visible it shows its own popup + sound; avoid a duplicate.
  const quiet = self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(cs =>
    !data.force && cs.some(c => c.visibilityState === 'visible'));
  const title = (type === 'gym' ? '\uD83C\uDFCB\uFE0F ' : '\uD83D\uDCA7 ') + (data.title || 'Discipline');
  event.waitUntil(quiet.then(skip => skip ? null : self.registration.showNotification(title, {
    body: data.body || '',
    icon: '/assets/icons/icon-192.png',
    badge: type === 'gym' ? '/assets/icons/badge-gym.png' : '/assets/icons/badge-water.png',
    tag: data.tag || type,
    renotify: true,
    requireInteraction: true,
    vibrate: [200, 100, 200, 100, 300],
    actions: data.actions || [],
    data: { type, itemId: data.itemId || type }
  })));
});

self.addEventListener('notificationclick', event => {
  const n = event.notification;
  const info = n.data || {};
  n.close();
  event.waitUntil((async () => {
    if (event.action === 'snooze') {
      const sub = await self.registration.pushManager.getSubscription();
      if (sub) {
        await fetch('/api/push/snooze', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ endpoint: sub.endpoint, itemId: info.itemId })
        }).catch(() => {});
      }
      return;
    }
    const drank = event.action === 'drank';
    const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    if (clients.length) {
      const c = clients[0];
      await c.focus();
      if (drank) c.postMessage({ type: 'drank' });
      return;
    }
    await self.clients.openWindow(drank ? '/?drank=1' : '/');
  })());
});

self.addEventListener('pushsubscriptionchange', event => {
  // The page re-subscribes the next time it opens (see app.js initPush).
  event.waitUntil(self.clients.matchAll({ type: 'window' }).then(cs => cs.forEach(c => c.postMessage({ type: 'resubscribe' }))));
});
