// Network first, cache fallback: the app and last-seen data still open offline.
const CACHE = 'learn-v1';
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));
self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.pathname === '/api/events') return;
  e.respondWith(
    fetch(e.request).then((res) => {
      if (res.ok) { const copy = res.clone(); caches.open(CACHE).then((c) => c.put(e.request, copy)); }
      return res;
    }).catch(() => caches.match(e.request).then((r) => r || new Response('offline', { status: 503 })))
  );
});

// daily review reminder from the server
self.addEventListener('push', (e) => {
  const m = e.data?.json() || {};
  e.waitUntil(self.registration.showNotification(m.title || 'Learn', { body: m.body || '', icon: '/icon-192.png', data: { url: m.url || '/' }, tag: 'review' }));
});
self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  const url = new URL(e.notification.data?.url || '/', self.location.origin).href;
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((cs) => {
    const c = cs[0];
    return c ? c.navigate(url).then((w) => (w || c).focus()) : self.clients.openWindow(url);
  }));
});
