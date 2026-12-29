// Keeps the till opening without internet. API calls are never cached here.
const CACHE = 'tablekart-v1';
self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(['/', '/icon.svg', '/manifest.webmanifest'])).then(() => self.skipWaiting()));
});
self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});
// The meal plan's day-before notice.
self.addEventListener('push', (e) => {
  const data = e.data?.json() ?? {};
  e.waitUntil(self.registration.showNotification(data.title || 'Tablekart', {
    body: data.body, icon: '/icon-192.png', // One tag for each plan, so two plans on one phone do not hide each other.
    tag: data.url, data: { url: data.url },
  }));
});
self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  // Only a meal plan page of this site may be opened.
  const { origin, pathname } = new URL(e.notification.data?.url || '/', location.origin);
  if (origin !== location.origin || !pathname.startsWith('/my-plan/')) return;
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((open) => {
    const page = open.find((c) => new URL(c.url).pathname === pathname);
    return page ? page.focus() : self.clients.openWindow(pathname);
  }));
});
self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin || url.pathname.startsWith('/api')) return;
  const keep = (key) => (res) => {
    if (res.ok) {
      const copy = res.clone();
      e.waitUntil(caches.open(CACHE).then((c) => c.put(key, copy)));
    }
    return res;
  };
  if (e.request.mode === 'navigate') e.respondWith(fetch(e.request).then(keep('/')).catch(() => caches.match('/')));
  else e.respondWith(caches.match(e.request).then((hit) => hit || fetch(e.request).then(keep(e.request))));
});
