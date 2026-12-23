self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));
self.addEventListener('push', (event) => {
  let message = {};
  try {
    message = event.data ? event.data.json() : {};
  } catch (e) {
    message = {};
  }
  event.waitUntil(self.registration.showNotification(message.title || 'AI factory', {
    body: message.body || '할 일을 확인해주세요.',
    tag: message.tag || 'todo',
    icon: '/icon-512.png',
    data: { url: message.url || '/#/inbox' },
  }));
});
self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const target = new URL(event.notification.data.url, self.location.origin);
  if (target.origin !== self.location.origin) return;
  event.waitUntil((async () => {
    const pages = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const page = pages[0];
    if (!page) return self.clients.openWindow(target.href);
    page.postMessage({ open: target.hash });
    return page.focus();
  })());
});
