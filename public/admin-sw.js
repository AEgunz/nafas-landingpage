// Notifications de l'application admin. Pas de cache : l'admin montre toujours les données du moment.
self.addEventListener('install', function () { self.skipWaiting(); });
self.addEventListener('activate', function (e) { e.waitUntil(self.clients.claim()); });

self.addEventListener('push', function (e) {
  var d = {};
  try { d = e.data.json(); } catch (x) {}
  e.waitUntil(self.registration.showNotification(d.title || 'ShriShop', {
    body: d.body || '',
    tag: d.tag,
    renotify: Boolean(d.tag),
    lang: d.lang === 'en' ? 'en' : 'ar',
    dir: d.lang === 'en' ? 'ltr' : 'rtl',
    icon: '/assets/app-192.png',
    badge: '/assets/app-badge.png',
    vibrate: [200, 100, 200],
    data: { view: d.view === 'track' || d.view === 'messages' ? d.view : 'orders' }
  }));
});

self.addEventListener('notificationclick', function (e) {
  e.notification.close();
  var view = (e.notification.data || {}).view || 'orders';
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(function (list) {
    var open = list.find(function (c) { return new URL(c.url).pathname.indexOf('/admin') === 0; });
    if (!open) return self.clients.openWindow('/admin#' + view);
    open.postMessage({ view: view });
    return open.focus();
  }));
});
